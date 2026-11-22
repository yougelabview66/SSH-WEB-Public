'use strict';
// 常驻会话里在跑的 Agent 记在会话信息里，服务重启后接回、新标签接上时照记着的还原，不等它再报事件 (v1.85.67)。
// 项目负责人 2026-11-20 更新 v1.85.66 后，Windows 主机的常驻会话里 Claude Code 开着，缩放窗口还是出绿框：
// 服务重启后它还没报事件，网页不知道标签里是它 (见 09-agents.js 的 ownCursor)，发过一条消息就没了。
// - A：Claude Code 开着 (光标在它的界面里) → 重启后接回就报 agent=claude；关掉标签、新标签从选择框接上也是
// - B：服务停着时它退出了 (退出事件没人读到，记着的还是它)，光标停在 shell 提示符上 → 不还原
// - C：重启前报过退出 (SessionEnd)，界面上跑着别的程序 → 不还原
// 要重启服务，所以这个测试自己启动一个服务 (固定端口、同一个数据目录，同 tabrestore)，不用 run.js 起的那个。
// 常驻会话用真的 sshwebd (Linux 版，同 daemonlinux)，模拟的主机把命令在本机临时目录里执行
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Server, utils: { sftp: { OPEN_MODE, STATUS_CODE } } } = require('ssh2');
const WebSocket = require('ws');
const { ok, wait, run, hostKey, killUnder } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const BIN_DIR = '/tmp/sshweb-da-bin';
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-test-'));
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-da-')));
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
  const env = { HOME: home, PATH: process.env.PATH, SHELL: '/bin/sh', SSHWEBD_IDLE: '60s', LANG: 'C.UTF-8' };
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
  return { close: () => { srv.close(); for (const c of conns) c.end(); } };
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
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: data, HOSTKEY_POLICY: 'off', AUTH_PASSWORD: '', SSHWEBD_DIR: BIN_DIR },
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
  if (!buildBin()) { ok(true, '(没有 Go：跳过常驻会话里的 Agent 重启后还原的测试)'); return; }
  fs.writeFileSync(path.join(home, '.profile'), "PS1='$ '\n");
  fs.mkdirSync(path.dirname(hookLog), { recursive: true });
  host(2401);
  port = await freePort(); base = `http://127.0.0.1:${port}`;
  await start();
  const h = await api('POST', '/api/hosts', { name: 'AG', host: '127.0.0.1', port: 2401, username: 'u', password: 'x', winDaemon: true });

  // ---- 1. 三个常驻会话
  const a = tab({ type: 'connect', hostId: h.id, title: 'AG' });
  await until(() => /新建常驻会话 \d/.test(a.out) && a.up(), 20000);
  const more = async () => {
    const t = tab({ type: 'connect', hostId: h.id, title: 'AG' });
    await until(() => t.picks.length, 15000);
    t.send({ type: 'daemon-pick-response', id: '' }); // 主机上已经有了：选新建
    await until(() => /新建常驻会话 \d/.test(t.out) && t.up(), 15000);
    return t;
  };
  const b = await more(), c = await more();
  await until(() => [a, b, c].every((t) => /\$ $/.test(t.out)), 5000);
  ok([a, b, c].every((t) => t.up() && t.did()) && new Set([a, b, c].map((t) => t.did())).size === 3, '开了三个常驻会话: ' + JSON.stringify([a, b, c].map((t) => t.did())));
  // A 里像 Claude Code 开着：光标停在它的界面里 (不是 shell 提示符)；C 里跑着别的程序；B 停在提示符上
  a.type("printf 'ui\\n  ? for shortcuts'; sleep 600\r");
  c.type("printf 'top\\n  load 0.1'; sleep 600\r");
  await until(() => a.out.includes('ui\r\n  ? for shortcuts') && c.out.includes('top\r\n  load 0.1'), 5000);

  // ---- 2. 钩子报了三个会话里都在跑 Claude Code；C 又报了退出
  await wait(1500); // 读钩子事件的通道开起来
  for (let i = 0; i < 8 && ![a, b, c].every((t) => t.agent() === 'claude'); i++) {
    for (const t of [a, b, c]) if (t.agent() !== 'claude') hook(t.did(), { hook_event_name: 'UserPromptSubmit', prompt: '整理代码' });
    await until(() => [a, b, c].every((t) => t.agent() === 'claude'), 2000);
  }
  ok([a, b, c].every((t) => t.agent() === 'claude'), '钩子报了三个会话里都在跑 Claude Code: ' + JSON.stringify([a, b, c].map((t) => t.agent())));
  hook(c.did(), { hook_event_name: 'SessionEnd', reason: 'exit' });
  ok(await until(() => c.agent() === '', 5000), 'C 报了退出');
  const info = JSON.parse(fs.readFileSync(path.join(data, 'tab-names.json'), 'utf8')).daemon || {};
  const runOf = (t) => Object.entries(info).find(([k]) => k.split('#')[1] === String(t.did()))?.[1]?.run; // 键是「主机#会话号#创建时间」
  ok(runOf(a) === 'claude' && runOf(c) === '', '会话信息里记下了在跑的 Agent (A 是 claude，C 退出了是空): ' + JSON.stringify(Object.values(info).map((x) => x.run)));

  // ---- 3. 服务重启 (B 里的 Claude Code 在服务停着时退出了：退出事件没人读到)
  const ids = { a: a.sid(), b: b.sid(), c: c.sid() }, dids = { a: a.did(), b: b.did(), c: c.did() };
  for (const t of [a, b, c]) t.ws.close();
  await stop();
  hook(dids.b, { hook_event_name: 'SessionEnd', reason: 'exit' });
  await start();
  const ra = tab({ type: 'attach', id: ids.a }), rb = tab({ type: 'attach', id: ids.b }), rc = tab({ type: 'attach', id: ids.c });
  await until(() => [ra, rb, rc].every((t) => t.up() && t.did()), 20000);
  ok([ra, rb, rc].every((t) => t.up()) && ra.did() === dids.a && rb.did() === dids.b && rc.did() === dids.c, '重启后三个标签都接回原来的常驻会话');
  ok(await until(() => ra.agent() === 'claude', 10000), 'A：重启后不等再报事件，就知道里面在跑 Claude Code: ' + JSON.stringify(ra.msgs.filter((m) => m.type === 'agent')));
  await wait(2000);
  ok(rb.agent() == null, 'B：光标停在 shell 提示符上 (服务停着时退出了)，不还原: ' + JSON.stringify(rb.msgs.filter((m) => m.type === 'agent')));
  ok(rc.agent() == null, 'C：重启前报过退出，不还原: ' + JSON.stringify(rc.msgs.filter((m) => m.type === 'agent')));
  // B 记着的「在跑」也清掉 (不然之后电脑重启了，恢复的会话里还会去继续它)
  const runNow = (did) => Object.entries(JSON.parse(fs.readFileSync(path.join(data, 'tab-names.json'), 'utf8')).daemon || {}).find(([k]) => k.split('#')[1] === String(did))?.[1]?.run;
  ok(await until(() => runNow(dids.b) === '', 5000) && runNow(dids.a) === 'claude', 'B：记着的「在跑」也清掉了，A 的还在: ' + JSON.stringify([runNow(dids.a), runNow(dids.b)]));

  // ---- 4. 关掉 A 的标签 (会话留着)，新标签从选择框接上它：也知道里面是 Claude Code
  await api('DELETE', '/api/sessions/' + ids.a);
  ra.ws.close(); await wait(600);
  const na = tab({ type: 'connect', hostId: h.id, title: 'AG' });
  await until(() => na.picks.length, 15000);
  na.send({ type: 'daemon-pick-response', id: dids.a });
  await until(() => na.up() && na.did() === dids.a, 15000);
  ok(na.did() === dids.a && await until(() => na.agent() === 'claude', 10000), '新标签从选择框接上 A：也知道里面在跑 Claude Code: ' + JSON.stringify(na.msgs.filter((m) => m.type === 'agent')));

  // ---- 5. 接回的 B 里又开了 Claude Code (报了事件)：照常
  hook(dids.b, { hook_event_name: 'SessionStart', source: 'startup' });
  for (let i = 0; i < 5 && rb.agent() !== 'claude'; i++) { await until(() => rb.agent() === 'claude', 2000); if (rb.agent() !== 'claude') hook(dids.b, { hook_event_name: 'UserPromptSubmit', prompt: '再来' }); }
  ok(rb.agent() === 'claude', 'B 里又开了 Claude Code：报了事件就照常知道');
  ok(!/Error|TypeError/.test(srvOut), '服务端没有报错' + (/Error/.test(srvOut) ? ': ' + srvOut.slice(-400) : ''));

  for (const t of [na, rb, rc]) t.ws.close();
  await stop();
});
