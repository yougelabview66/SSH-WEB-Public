'use strict';
// 电脑重启后恢复常驻会话 (sshwebd 1.0.0、v1.85.68)：sshwebd 把会话存到主机的 ~/.ssh-web/sessions/ (目录、最近 1MB 输出)，
// 电脑重启 / 守护进程被结束后，有人接时在原来的目录重新打开、补上之前的输出；SSH-WEB 再继续里面 Agent 的对话。
// - A：开着的标签，里面 Claude Code 在跑 (钩子报的) → 主机「断电」后自动重连，恢复、在原来的目录执行 claude --resume <对话>
// - B：关标签时选了「保留在后台」→ 存着；新标签的选择框里写着「电脑重启前的」，点了恢复 (补上之前的输出、原来的目录)
// - C：关标签时选了「结束会话」→ 存的马上删，不再出现
// - 服务和主机一起重启 (NAS 每天关机)：恢复的标签照样接回，再恢复一次、再继续对话
// 要重启服务，所以这个测试自己启动一个服务 (同 daemonagent)。常驻会话用真的 sshwebd (Linux 版)，
// 模拟的主机把命令在本机临时目录里执行；「断电」= 结束临时目录下跑着的 sshwebd 和 shell (SIGKILL)；claude 是个假的脚本
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Server, utils: { sftp: { OPEN_MODE, STATUS_CODE } } } = require('ssh2');
const WebSocket = require('ws');
const { ok, wait, run, hostKey, killUnder } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const BIN_DIR = '/tmp/sshweb-dr-bin';
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-test-'));
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-dr-')));
killUnder(home);
const until = async (fn, ms) => { for (const end = Date.now() + ms; !fn() && Date.now() < end;) await wait(100); return fn(); };

function buildBin() {
  const go = ['/root/.local/go/bin/go', '/usr/local/go/bin/go', 'go'].find((g) => { try { execFileSync(g, ['version'], { stdio: 'ignore' }); return true; } catch { return false; } });
  if (!go) return false;
  const arch = { x64: 'amd64', arm64: 'arm64', arm: 'armv7' }[process.arch];
  fs.rmSync(BIN_DIR, { recursive: true, force: true });
  fs.mkdirSync(BIN_DIR, { recursive: true });
  execFileSync(go, ['build', '-o', path.join(BIN_DIR, `sshwebd-linux-${arch}`), '.'], { cwd: path.join(ROOT, 'sshwebd'), env: { ...process.env, CGO_ENABLED: '0' }, stdio: 'ignore' });
  return true;
}

// 模拟的主机：命令在 home 里真的执行 (常驻会话、读钩子事件的 tail)，传 sshwebd 用 SFTP (同 tabrestore)
function host(port) {
  // SSHWEBD_STOPPING：这个文件在 = 主机正在关机 (sshwebd 1.0.1 起这时不恢复、不新开，见 sshwebd/stopping.go)
  const env = { HOME: home, PATH: `${home}/bin:${process.env.PATH}`, SHELL: '/bin/sh', SSHWEBD_IDLE: '60s', LANG: 'C.UTF-8', SSHWEBD_STOPPING: path.join(home, 'stopping') };
  const conns = new Set();
  const srv = new Server({ hostKeys: [hostKey()] }, (c) => {
    conns.add(c); c.on('close', () => conns.delete(c));
    c.on('error', () => {});
    c.on('authentication', (ctx) => ctx.accept());
    c.on('ready', () => c.on('session', (acc) => {
      const s = acc();
      s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
      s.on('shell', (a) => a().write('ag$ '));
      s.on('exec', (a, r, info) => {
        const ch = a();
        const pr = spawn('sh', ['-c', info.command], { cwd: home, env });
        pr.stdin.on('error', () => {});
        ch.on('data', (d) => { try { pr.stdin.write(d); } catch {} });
        ch.on('end', () => { try { pr.stdin.end(); } catch {} });
        pr.stdout.on('data', (d) => { try { ch.write(d); } catch {} });
        pr.stderr.on('data', (d) => { try { ch.stderr.write(d); } catch {} });
        pr.on('exit', (code) => { try { ch.exit(code || 0); ch.end(); } catch {} });
        ch.on('close', () => { try { pr.kill('SIGKILL'); } catch {} });
      });
      s.on('sftp', (accept) => {
        const sf = accept();
        const hs = new Map(); let next = 1;
        const loc = (p) => (p === '.' || p === '' ? home : p);
        const handle = (v) => { const h = Buffer.alloc(4); h.writeUInt32BE(next); hs.set(next++, v); return h; };
        const get = (h) => hs.get(h.readUInt32BE());
        const okr = (id) => sf.status(id, STATUS_CODE.OK);
        const err = (id, e) => sf.status(id, e && e.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE);
        const attrs = (st) => ({ mode: st.mode, uid: 0, gid: 0, size: st.size, atime: st.atimeMs / 1000 | 0, mtime: st.mtimeMs / 1000 | 0 });
        const fsFlags = (f) => (f & OPEN_MODE.READ && f & OPEN_MODE.WRITE ? fs.constants.O_RDWR : f & OPEN_MODE.WRITE ? fs.constants.O_WRONLY : fs.constants.O_RDONLY)
          | (f & OPEN_MODE.CREAT ? fs.constants.O_CREAT : 0) | (f & OPEN_MODE.TRUNC ? fs.constants.O_TRUNC : 0) | (f & OPEN_MODE.EXCL ? fs.constants.O_EXCL : 0);
        sf.on('REALPATH', (id, p) => { const r = loc(p).replace(/\/+$/, '') || '/'; sf.name(id, [{ filename: r, longname: r, attrs: {} }]); });
        sf.on('STAT', (id, p) => { try { sf.attrs(id, attrs(fs.statSync(loc(p)))); } catch (e) { err(id, e); } });
        sf.on('LSTAT', (id, p) => { try { sf.attrs(id, attrs(fs.lstatSync(loc(p)))); } catch (e) { err(id, e); } });
        sf.on('FSTAT', (id, h) => { try { sf.attrs(id, attrs(fs.fstatSync(get(h).fd))); } catch (e) { err(id, e); } });
        sf.on('MKDIR', (id, p) => { try { fs.mkdirSync(loc(p)); okr(id); } catch (e) { err(id, e); } });
        sf.on('OPEN', (id, p, flags) => { try { sf.handle(id, handle({ fd: fs.openSync(loc(p), fsFlags(flags), 0o644) })); } catch (e) { err(id, e); } });
        sf.on('OPENDIR', (id, p) => { const l = loc(p); if (!fs.existsSync(l)) return err(id, { code: 'ENOENT' }); sf.handle(id, handle({ dir: l, done: false })); });
        sf.on('READDIR', (id, h) => {
          const d = get(h);
          if (!d || d.done) return sf.status(id, STATUS_CODE.EOF);
          d.done = true;
          sf.name(id, fs.readdirSync(d.dir).map((n) => ({ filename: n, longname: n, attrs: attrs(fs.lstatSync(path.join(d.dir, n))) })));
        });
        sf.on('READ', (id, h, off, len) => { const buf = Buffer.alloc(len); const n = fs.readSync(get(h).fd, buf, 0, len, off); if (!n) return sf.status(id, STATUS_CODE.EOF); sf.data(id, buf.subarray(0, n)); });
        sf.on('WRITE', (id, h, off, d) => { try { fs.writeSync(get(h).fd, d, 0, d.length, off); okr(id); } catch (e) { err(id, e); } });
        sf.on('CLOSE', (id, h) => { const f = get(h); if (f && f.fd != null) fs.closeSync(f.fd); hs.delete(h.readUInt32BE()); okr(id); });
        sf.on('RENAME', (id, a, b) => { try { fs.renameSync(loc(a), loc(b)); okr(id); } catch (e) { err(id, e); } });
        sf.on('REMOVE', (id, p) => { try { fs.unlinkSync(loc(p)); okr(id); } catch (e) { err(id, e); } });
        sf.on('SETSTAT', (id, p, a) => { try { if (a && a.mode != null) fs.chmodSync(loc(p), a.mode & 0o7777); okr(id); } catch (e) { err(id, e); } });
        sf.on('FSETSTAT', (id) => okr(id));
      });
    }));
  }).listen(port, '127.0.0.1');
  // drop：断开连着的 SSH (主机还在：模拟刚开机的机器忙、探测没回话被当成断了)
  return { close: () => { srv.close(); for (const c of conns) c.end(); }, drop: () => { for (const c of conns) c.end(); } };
}

// 结束 home 下跑着的程序 (sshwebd 和会话里的 shell)
function powerOff(dir) {
  for (const p of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(p)) continue;
    let hit = false;
    try { const cwd = fs.readlinkSync(`/proc/${p}/cwd`); hit = fs.readlinkSync(`/proc/${p}/exe`).startsWith(dir + '/') || cwd === dir || cwd.startsWith(dir + '/'); } catch { continue; }
    if (hit) try { process.kill(+p, 'SIGKILL'); } catch {}
  }
}

let srv = null, srvOut = '', port = 0, base = '';
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
});
async function start() {
  srvOut = '';
  srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: data, HOSTKEY_POLICY: 'off', AUTH_PASSWORD: '', SSHWEBD_DIR: BIN_DIR, SSHWEB_KILLED_KEEP: '4000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', (d) => { srvOut += d; });
  srv.stderr.on('data', (d) => { srvOut += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) return; } catch {}
    await wait(150);
  }
  throw new Error('服务没有启动');
}
const stop = () => new Promise((resolve) => { srv.once('exit', resolve); srv.kill(); });
process.on('exit', () => { try { srv && srv.kill(); } catch {} powerOff(home); for (const d of [data, home]) fs.rmSync(d, { recursive: true, force: true }); });

// 一个标签 (直接用 WebSocket，和网页一样的消息)；first：connect 或 attach
function tab(first) {
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
  const t = { ws, out: '', msgs: [], picks: [] };
  ws.on('error', () => {});
  ws.on('message', (d, bin) => {
    if (bin) { t.out += d.toString(); return; }
    const m = JSON.parse(d);
    t.msgs.push(m);
    if (m.type === 'snapshot' && typeof m.data === 'string') t.out += m.data;
    if (m.type === 'daemon-pick') t.picks.push(m);
  });
  ws.on('open', () => ws.send(JSON.stringify({ cols: 100, rows: 30, pageId: 'p' + Math.random().toString(36).slice(2, 8), ...first })));
  t.send = (o) => ws.send(JSON.stringify(o));
  t.type = (s) => t.send({ type: 'data', data: s });
  t.last = (type) => [...t.msgs].reverse().find((m) => m.type === type);
  t.sid = () => t.msgs.find((m) => m.type === 'attached')?.session?.id;
  t.up = () => t.last('status')?.status === 'connected';
  t.did = () => t.last('params')?.params?.daemonId;
  t.agent = () => t.last('agent')?.agent; // 服务端说这个标签里在跑的 Agent (没说过是 undefined)
  return t;
}
const api = (method, u, b) => fetch(base + u, { method, headers: { 'content-type': 'application/json' }, ...(b && { body: JSON.stringify(b) }) }).then((r) => r.json());
const hookLog = path.join(home, '.cache', 'ssh-web', 'hook.log');
const hook = (did, ev) => fs.appendFileSync(hookLog, JSON.stringify({ v: 2, t: Math.floor(Date.now() / 1000), agent: 'claude', tabs: '', daemon: did, pane: '', session_id: 'conv-' + did, ...ev }) + '\n');

run(async () => {
  if (!buildBin()) { ok(true, '(没有 Go：跳过电脑重启后恢复常驻会话的测试)'); return; }
  fs.writeFileSync(path.join(home, '.profile'), "PS1='$ '\n");
  fs.mkdirSync(path.dirname(hookLog), { recursive: true });
  fs.mkdirSync(path.join(home, 'bin'));
  // 假的 claude：像真的一样过一会儿才画出东西 (home/fast 在的时候马上画：快的机器)，画完光标停在它的输入框「❯ 」里，
  // 下面一行是它的状态行 (同真的 Claude Code 的「? for shortcuts」)；收到一行就回一句 FAKE-GOT (自动发的「继续」)
  const ui = '\\r\\n\u276f \\r\\n  ? for shortcuts\\033[1A\\r\\033[2C';
  fs.writeFileSync(path.join(home, 'bin', 'claude'), `#!/bin/sh\n[ -e "$HOME/fast" ] || sleep 2.5\nprintf "FAKE-CLAUDE %s @ %s${ui}" "$*" "$(pwd)"\nwhile read -r l; do printf "FAKE-GOT %s${ui}" "$l"; done\n`, { mode: 0o755 });
  const projA = path.join(home, 'projA'), projB = path.join(home, 'projB');
  fs.mkdirSync(projA); fs.mkdirSync(projB);
  const savedIds = () => { try { return fs.readdirSync(path.join(home, '.ssh-web', 'sessions')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(home, '.ssh-web', 'sessions', f), 'utf8')).id).sort(); } catch { return []; } };
  const count = (s, w) => s.split(w).length - 1;
  // 服务端记着的这个常驻会话的信息 (tab-names.json 的 daemon 表，键是「主机#会话号#创建时间」)
  const infoOf = (did) => { try { return Object.entries(JSON.parse(fs.readFileSync(path.join(data, 'tab-names.json'), 'utf8')).daemon || {}).find(([k]) => k.split('#')[1] === String(did))?.[1] || {}; } catch { return {}; } };
  const hs = host(2402);
  port = await freePort(); base = `http://127.0.0.1:${port}`;
  await start();
  const h = await api('POST', '/api/hosts', { name: 'RS', host: '127.0.0.1', port: 2402, username: 'u', password: 'x', winDaemon: true });

  // ---- 1. 三个常驻会话，各自 cd 到一个目录、输出一行
  const a = tab({ type: 'connect', hostId: h.id, title: 'RS' });
  await until(() => /新建常驻会话 \d/.test(a.out) && a.up(), 20000);
  const more = async () => {
    const t = tab({ type: 'connect', hostId: h.id, title: 'RS' });
    await until(() => t.picks.length, 15000);
    t.send({ type: 'daemon-pick-response', id: '' });
    await until(() => /新建常驻会话 \d/.test(t.out) && t.up(), 15000);
    return t;
  };
  const b = await more(), c = await more();
  await until(() => [a, b, c].every((t) => /\$ $/.test(t.out)), 5000);
  a.type(`cd ${projA}; echo mark-$((1+1))a\r`);
  b.type(`cd ${projB}; echo mark-$((2+2))b\r`);
  c.type('echo mark-$((3+3))c\r');
  await until(() => a.out.includes('mark-2a') && b.out.includes('mark-4b') && c.out.includes('mark-6c'), 5000);
  const dids = { a: a.did(), b: b.did(), c: c.did() };
  ok(new Set(Object.values(dids)).size === 3, '开了三个常驻会话: ' + JSON.stringify(dids));

  // ---- 2. 钩子报 A 里在跑 Claude Code (对话 conv-<会话号>，在 projA)
  await wait(1500); // 读钩子事件的通道开起来
  for (let i = 0; i < 8 && a.agent() !== 'claude'; i++) {
    hook(dids.a, { hook_event_name: 'UserPromptSubmit', prompt: '整理代码', cwd: projA });
    await until(() => a.agent() === 'claude', 2000);
  }
  ok(a.agent() === 'claude', '钩子报了 A 里在跑 Claude Code');
  const ia = infoOf(dids.a);
  ok(ia.run === 'claude' && ia.sid === `conv-${dids.a}` && ia.cwd === projA, '服务端记着 A 里在跑的 Agent、对话、目录: ' + JSON.stringify(ia));

  // ---- 3. B 关标签时保留在后台，C 关标签时结束会话
  await api('DELETE', '/api/sessions/' + b.sid());
  c.send({ type: 'close', kill: true });
  ok(await until(() => savedIds().length === 2, 8000) && JSON.stringify(savedIds()) === JSON.stringify([dids.a, dids.b].sort()),
    '主机上存着 A、B (C 结束了马上删): ' + JSON.stringify(savedIds()));
  await wait(1500); // 每秒存一次
  const markA = count(a.out, 'mark-2a');
  const lastOf = (t) => t.out.slice(t.out.lastIndexOf('恢复了这个常驻会话')); // 最后一次恢复以后的输出

  // ---- 4. 主机「断电」重启：A 的标签自动重连，恢复会话，在 projA 继续对话。
  // 关机时 Claude Code 先被系统结束 (SessionEnd 的 reason 是 other)，这个退出事件还送到了服务端，接着主机才停：
  // 记着的「在跑」不能马上清 (项目负责人 2026-11-22 重启 NAS 时，恢复了会话却没继续对话)
  hook(dids.a, { hook_event_name: 'SessionEnd', reason: 'other', cwd: projA });
  ok(await until(() => a.agent() === '', 5000), 'A：关机时 Claude Code 被结束，服务端收到了退出事件');
  await wait(500);
  ok(infoOf(dids.a).run === 'claude', 'A：被系统结束的，记着的「在跑」先留着: ' + JSON.stringify(infoOf(dids.a)));
  powerOff(home);
  ok(await until(() => /恢复常驻会话 \d/.test(a.out) && a.up(), 30000), 'A 自动重连、恢复了常驻会话: ' + JSON.stringify(a.out.slice(-300)));
  // 继续命令发出去、灰字说了正在继续以后，Agent 还没画出来 SSH 就断了 (刚开机的机器忙，探测没回话被当成断了)：重连上接着等
  ok(await until(() => a.out.slice(a.out.lastIndexOf('恢复了这个常驻会话')).includes('正在继续电脑重启前的对话'), 15000), 'A：灰字说了正在继续');
  hs.drop();
  ok(a.did() === dids.a, 'A 还是原来的会话号');
  ok(await until(() => a.out.includes('恢复了这个常驻会话'), 5000), 'A 里有 sshwebd 补的说明');
  ok(await until(() => a.out.includes(`FAKE-CLAUDE --resume conv-${dids.a} @ ${projA}`), 15000), 'A 在原来的目录继续了 Claude Code 的对话: ' + JSON.stringify(a.out.slice(-400)));
  ok(count(a.out, 'mark-2a') === markA, '重启前已经收到过的输出没有再补一遍');
  {
    const t = a.out.slice(a.out.lastIndexOf('恢复了这个常驻会话')), i = t.indexOf('正在继续电脑重启前的对话：Claude Code 启动');
    ok(i > t.indexOf(`--resume conv-${dids.a}`) && i < t.indexOf('FAKE-CLAUDE --resume'), '继续命令发出去后、Agent 画出来之前，灰字说了正在继续: ' + JSON.stringify(t.slice(-400)));
    ok(t.includes('关机前它正在干活，起来以后自动发一句「继续」'), '关机前在干活：灰字里说了会自动发「继续」');
  }
  // 关机前它正在干活 (报过开始干活、没报做完)：继续起来、停在输入框里以后，自动发一句「继续」。
  // 中间断过一次、重连上的；它继续起来报的 SessionStart 没读到 (读钩子事件的通道跟着断了)，靠屏幕上它的状态行认出它起来了
  ok(await until(() => lastOf(a).includes('FAKE-GOT 继续刚才没做完的事（电脑重启过'), 20000) && /自动重新连接/.test(lastOf(a)),
    '关机前在干活的：中间断过一次、没读到它的事件，照样自动发了「继续」: ' + JSON.stringify(lastOf(a).slice(-400)));

  // ---- 4b. 关机途中服务又连上主机、恢复了一次、继续命令发出去了，Agent 还没起来 (没报事件) 主机就停了 → 下次恢复照样继续
  // (v1.85.70~71 继续命令一发出去就清掉记着的「在跑」，开机后就不继续了)
  const banners = count(a.out, '恢复了这个常驻会话');
  powerOff(home);
  ok(await until(() => count(a.out, '恢复了这个常驻会话') > banners && lastOf(a).includes(`FAKE-CLAUDE --resume conv-${dids.a} @ ${projA}`), 30000),
    '刚发出继续命令主机又停了：再恢复时照样继续: ' + JSON.stringify(lastOf(a).slice(-300)));

  // ---- 5. 新开标签：选择框里有存着的 B (写着电脑重启前的)，没有 C；选 B 恢复
  const d = tab({ type: 'connect', hostId: h.id, title: 'RS' });
  await until(() => d.picks.length, 15000);
  const rows = d.picks[0]?.sessions || [];
  const rb = rows.find((x) => x.id === dids.b);
  ok(rb && rb.saved && /电脑重启前的/.test(rb.when) && !rows.some((x) => x.id === dids.c) && rows.find((x) => x.id === dids.a && !x.saved),
    '选择框：B 是存着的 (电脑重启前的)，A 在跑，C 没有: ' + JSON.stringify(rows.map((x) => [x.id, x.saved, x.when])));
  d.send({ type: 'daemon-pick-response', id: dids.b });
  ok(await until(() => /恢复常驻会话 \d/.test(d.out) && d.up() && d.did() === dids.b, 15000), '选 B：恢复了它');
  ok(await until(() => d.out.includes('mark-4b') && d.out.includes('恢复了这个常驻会话'), 5000) && d.out.indexOf('mark-4b') < d.out.indexOf('恢复了这个常驻会话'), 'B：补上了重启前的输出，后面是说明');
  await until(() => /\$ $/.test(d.out), 5000);
  d.type('pwd\r');
  ok(await until(() => d.out.includes(projB + '\r\n'), 5000), 'B 在原来的目录: ' + JSON.stringify(d.out.slice(-200)));
  ok(!d.out.includes('FAKE-CLAUDE'), 'B 里原来没有 Agent：不自动继续');

  ok(infoOf(dids.a).run === 'claude', '继续命令发出去以后记着的「在跑」还留着 (继续起来的 Agent 自己再报；这时又关机了下次照样继续): ' + JSON.stringify(infoOf(dids.a)));
  ok(await until(() => !a.out.slice(a.out.lastIndexOf('恢复了这个常驻会话')).includes('没能自动继续'), 100), 'A：没有报没能继续');

  // ---- 6. 服务和主机一起重启 (NAS 每天关机)：恢复的两个标签照样接回、再恢复一次；A 里又报过 Claude Code，再继续一次
  for (let i = 0; i < 8 && infoOf(dids.a).run !== 'claude'; i++) {
    hook(dids.a, { hook_event_name: 'UserPromptSubmit', prompt: '再整理', cwd: projA });
    await until(() => infoOf(dids.a).run === 'claude', 2000);
  }
  ok(infoOf(dids.a).run === 'claude', '继续起来的 A 里又报了 Claude Code');
  await wait(1500);
  const ids = { a: a.sid(), d: d.sid() };
  fs.writeFileSync(path.join(home, 'fast'), ''); // 这次 Agent 马上就画出来 (快的机器)：不夹灰字进它的界面
  // NAS 关机：Claude Code 先被结束、退出事件送到了服务端，然后服务和主机一起停
  hook(dids.a, { hook_event_name: 'SessionEnd', reason: 'other', cwd: projA });
  await until(() => a.agent() === '', 5000);
  await wait(500);
  for (const t of [a, d]) t.ws.close();
  await stop();
  powerOff(home);
  await start();
  const ra = tab({ type: 'attach', id: ids.a }), rd = tab({ type: 'attach', id: ids.d });
  ok(await until(() => [ra, rd].every((t) => t.up()) && ra.did() === dids.a && rd.did() === dids.b, 30000), '服务和主机一起重启后，两个标签都接回原来的会话号');
  ok(await until(() => count(ra.out, '恢复了这个常驻会话') >= 3 && lastOf(ra).includes('FAKE-CLAUDE --resume'), 15000),
    'A 又恢复了一次、又继续了对话 (之前的输出也补上了): ' + JSON.stringify(ra.out.slice(-300)));
  ok(rd.out.includes('mark-4b') && count(rd.out, '恢复了这个常驻会话') >= 2 && !rd.out.includes('FAKE-CLAUDE'), 'B 也恢复了 (没有 Agent，不继续)');
  await wait(3500);
  ok(!lastOf(ra).includes('正在继续电脑重启前的对话'), 'Agent 马上就画出来了：不说「正在继续」: ' + JSON.stringify(lastOf(ra).slice(-300)));
  fs.rmSync(path.join(home, 'fast'));

  // ---- 7. 主机没关机时：自己退出 (/exit 等) 马上清掉记着的；被结束的，连接一直没断，过一会儿 (测试里 4 秒) 也清掉
  const setRun = async () => {
    for (let i = 0; i < 8 && infoOf(dids.a).run !== 'claude'; i++) {
      hook(dids.a, { hook_event_name: 'UserPromptSubmit', prompt: '接着来', cwd: projA });
      await until(() => infoOf(dids.a).run === 'claude', 2000);
    }
    await until(() => ra.agent() === 'claude', 3000);
    return infoOf(dids.a).run === 'claude';
  };
  ok(await setRun(), 'A 里又报了 Claude Code');
  hook(dids.a, { hook_event_name: 'SessionEnd', reason: 'prompt_input_exit', cwd: projA });
  ok(await until(() => ra.agent() === '' && infoOf(dids.a).run === '', 3000), '自己退出的：马上清掉记着的「在跑」: ' + JSON.stringify(infoOf(dids.a)));
  ok(await setRun(), 'A 里再开 Claude Code');
  hook(dids.a, { hook_event_name: 'SessionEnd', reason: 'other', cwd: projA });
  await until(() => ra.agent() === '', 3000);
  await wait(1500);
  const kept = infoOf(dids.a).run;
  ok(kept === 'claude' && await until(() => infoOf(dids.a).run === '', 6000), '被结束的、连接一直没断：先留着，过一会儿清掉: ' + JSON.stringify([kept, infoOf(dids.a).run]));
  // 退出不带原因 (pi、OpenCode 报的就这样)：分不出是不是自己退出的，同被结束的
  ok(await setRun(), 'A 里再开一次');
  hook(dids.a, { hook_event_name: 'SessionEnd', cwd: projA });
  await until(() => ra.agent() === '', 3000);
  await wait(1500);
  const kept2 = infoOf(dids.a).run;
  ok(kept2 === 'claude' && await until(() => infoOf(dids.a).run === '', 6000), '退出不带原因的：也先留着，过一会儿清掉: ' + JSON.stringify([kept2, infoOf(dids.a).run]));

  // ---- 8. 自己退出以后关机：不继续，恢复后终端里说一句为什么
  ok(await setRun(), 'A 里再开 Claude Code');
  hook(dids.a, { hook_event_name: 'SessionEnd', reason: 'prompt_input_exit', cwd: projA });
  await until(() => infoOf(dids.a).run === '', 3000);
  const b8 = count(ra.out, '恢复了这个常驻会话');
  powerOff(home);
  ok(await until(() => count(ra.out, '恢复了这个常驻会话') > b8 && /已经退出了 \(不到 1 分钟前：Claude[^)]*prompt_input_exit\)，不自动继续/.test(lastOf(ra)), 30000),
    '自己退出以后关机：恢复后说了为什么不继续: ' + JSON.stringify(lastOf(ra).slice(-300)));
  ok(!lastOf(ra).includes('FAKE-CLAUDE'), '自己退出以后关机：没有继续');

  // ---- 9. 关机前它已经做完了 (报了 Stop)、被关机结束：照样继续对话，但不自动发「继续」
  ok(await setRun(), 'A 里再开 Claude Code');
  hook(dids.a, { hook_event_name: 'Stop', last_assistant_message: '整理好了', cwd: projA });
  ok(await until(() => infoOf(dids.a).busy === false, 3000), '做完了：记着的不在干活: ' + JSON.stringify(infoOf(dids.a)));
  hook(dids.a, { hook_event_name: 'SessionEnd', reason: 'other', cwd: projA });
  await until(() => ra.agent() === '', 3000);
  await wait(500);
  const b9 = count(ra.out, '恢复了这个常驻会话');
  powerOff(home);
  ok(await until(() => count(ra.out, '恢复了这个常驻会话') > b9 && lastOf(ra).includes('FAKE-CLAUDE --resume'), 30000), '做完了再关机：照样继续对话: ' + JSON.stringify(lastOf(ra).slice(-300)));
  hook(dids.a, { hook_event_name: 'SessionStart', source: 'resume', cwd: projA });
  await wait(4000);
  ok(!lastOf(ra).includes('FAKE-GOT') && !lastOf(ra).includes('自动发一句'), '做完了再关机：不自动发「继续」: ' + JSON.stringify(lastOf(ra).slice(-300)));

  // ---- 10. 关机途中服务重连上来 (sshwebd 1.0.1)：主机正在关机，不恢复、不降级成普通终端；开机后自动接回、恢复
  fs.writeFileSync(path.join(home, 'stopping'), '');
  const b10 = count(ra.out, '恢复了这个常驻会话'), o10 = ra.out.length;
  powerOff(home);
  ok(await until(() => ra.out.slice(o10).includes('主机正在关机，开机后自动接回常驻会话'), 20000), '关机途中重连上来：说了主机正在关机: ' + JSON.stringify(ra.out.slice(o10).slice(-300)));
  await wait(1000);
  ok(count(ra.out, '恢复了这个常驻会话') === b10 && !/改用普通终端|修复 sshwebd/.test(ra.out.slice(o10)) && JSON.stringify(savedIds()).includes(`"${dids.a}"`),
    '关机途中：没恢复、没降级成普通终端，会话还存着: ' + JSON.stringify([ra.out.slice(o10).slice(-300), savedIds()]));
  fs.rmSync(path.join(home, 'stopping'));
  ok(await until(() => count(ra.out, '恢复了这个常驻会话') > b10 && ra.up() && ra.did() === dids.a, 40000), '开机后：自动接回、恢复了原来的会话: ' + JSON.stringify(ra.out.slice(-300)));
  ok(!/Error|TypeError/.test(srvOut), '服务端没有报错' + (/Error/.test(srvOut) ? ': ' + srvOut.slice(-400) : ''));

  for (const t of [ra, rd]) t.ws.close();
  await stop();
});
