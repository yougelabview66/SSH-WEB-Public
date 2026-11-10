'use strict';
// @env DAEMON_AUTO_RECONNECT=0
// @env SSHWEBD_DIR=/tmp/sshweb-dl-bin
// 常驻会话 (sshwebd) 在 Linux 主机上：连上时认出是 Linux、什么架构，把 Linux 版传到 ~/.ssh-web/sshwebd-<哈希> (加执行权限)，
// 开一个不要终端的通道跑 bridge，终端在守护进程里。用不用 tmux 都行：
// - 不用 tmux：往上滚取的是服务器上这个终端的记录；项目目录按会话的 SSHWEBD_SESSION 在 /proc 里找
// - 用 tmux：历史走 tmux capture-pane，按 tmux 客户端环境里的 SSHWEBD_SESSION 找 pane (换了标签接上也找得到)；
//   敲 tmux / 接上时里面开着 tmux 都提示一次「不用再开 tmux」
// 钩子事件里的 tabs 是第一次开这个会话的标签，daemon 是会话编号：交给现在接着它的标签。
// 模拟的主机把命令在本机临时目录里真的执行 (HOME、TMUX_TMPDIR 都在临时目录，不碰本机真实的 tmux)；
// macOS 主机 (uname 报 Darwin) 传 macOS 版：服务器上没有就说清楚缺哪个版本、改用普通终端；
// 有就同样开常驻会话 (模拟的主机还是在本机执行命令，拿 Linux 版冒充 macOS 版)，没有 /proc 的那些走守护进程报的、服务器上的终端记录
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Server, utils: { sftp: { OPEN_MODE, STATUS_CODE } } } = require('ssh2');
const WebSocket = require('ws');
const { BASE, ok, wait, run, hostKey, addHost, killUnder, fakeAgent, FAKE_AGENT_ARGS, FAKE_AGENT_SH } = require('./helpers');

const BIN_DIR = '/tmp/sshweb-dl-bin'; // 服务器上的 Linux 版 (见开头的 @env)
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-dl-')));
const tmuxDir = path.join(home, 'tmux'); // tmux 的 socket 放这里 (TMUX_TMPDIR)，不碰本机的 tmux 服务
fs.mkdirSync(tmuxDir);
killUnder(home); // 中途出错退出时也结束这里起的守护进程
const macHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-dlm-'))); // 冒充 macOS 的那台的家目录 (守护进程、会话和 Linux 那台分开)
killUnder(macHome);
const until = async (fn, ms) => { for (const end = Date.now() + ms; !fn() && Date.now() < end;) await wait(100); };
const ENV = { HOME: home, PATH: process.env.PATH, TMUX_TMPDIR: tmuxDir, SHELL: '/bin/sh', SSHWEBD_IDLE: '3s', LANG: 'C.UTF-8' };
const hasTmux = (() => { try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true; } catch { return false; } })();

// Linux 版 sshwebd：用 sshwebd/ 的源码编，放到 SSHWEBD_DIR (服务器按 uname -m 挑)
function buildBin() {
  const go = ['/root/.local/go/bin/go', '/usr/local/go/bin/go', 'go'].find((g) => { try { execFileSync(g, ['version'], { stdio: 'ignore' }); return true; } catch { return false; } });
  if (!go) return false;
  const arch = { x64: 'amd64', arm64: 'arm64', arm: 'armv7' }[process.arch];
  fs.rmSync(BIN_DIR, { recursive: true, force: true });
  fs.mkdirSync(BIN_DIR, { recursive: true });
  execFileSync(go, ['build', '-o', path.join(BIN_DIR, `sshwebd-linux-${arch}`), '.'], { cwd: path.join(__dirname, '..', 'sshwebd'), env: { ...process.env, CGO_ENABLED: '0' }, stdio: 'ignore' });
  return true;
}
const BIN = buildBin();

let conns = [], darwinShells = 0, tmuxAsks = 0; // tmuxAsks：服务端去主机上查 tmux (抓历史的脚本) 的次数
function server(port, darwin) {
  const h = darwin ? macHome : home, env = { ...ENV, HOME: h };
  new Server({ hostKeys: [hostKey()] }, (c) => {
    conns.push(c);
    c.on('error', () => {});
    c.on('authentication', (ctx) => ctx.accept());
    c.on('ready', () => c.on('session', (acc) => {
      const s = acc();
      s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
      s.on('shell', (a) => { darwinShells++; a().write('mac$ '); });
      s.on('exec', (a, r, info) => {
        const ch = a(), cmd = info.command;
        if (darwin && cmd === 'uname -sm') { ch.write('Darwin arm64\n'); ch.exit(0); ch.end(); return; }
        // 命令在本机临时目录里真的执行 (bridge 这种一直跑的：通道的输入输出接上，通道关了就结束它)
        if (cmd.includes('tmux list-clients')) tmuxAsks++;
        const pr = spawn('sh', ['-c', cmd], { cwd: h, env });
        pr.stdin.on('error', () => {}); // 进程已经结束还有输入过来：写入失败是异步报的 (EPIPE)，try 接不住，会让整个测试崩掉
        ch.on('data', (d) => { if (String(d).includes('tmux list-clients')) tmuxAsks++; try { pr.stdin.write(d); } catch {} });
        ch.on('end', () => { try { pr.stdin.end(); } catch {} });
        pr.stdout.on('data', (d) => { try { ch.write(d); } catch {} });
        pr.stderr.on('data', (d) => { try { ch.stderr.write(d); } catch {} });
        pr.on('exit', (code) => { try { ch.exit(code || 0); ch.end(); } catch {} });
        ch.on('close', () => { try { pr.kill('SIGKILL'); } catch {} });
      });
      s.on('sftp', (accept) => {
        const sf = accept();
        const hs = new Map(); let next = 1;
        const loc = (p) => (p === '.' || p === '' ? h : p);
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
        sf.on('WRITE', (id, h, off, data) => { try { fs.writeSync(get(h).fd, data, 0, data.length, off); okr(id); } catch (e) { err(id, e); } });
        sf.on('CLOSE', (id, h) => { const f = get(h); if (f && f.fd != null) fs.closeSync(f.fd); hs.delete(h.readUInt32BE()); okr(id); });
        sf.on('RENAME', (id, a, b) => { try { fs.renameSync(loc(a), loc(b)); okr(id); } catch (e) { err(id, e); } });
        sf.on('REMOVE', (id, p) => { try { fs.unlinkSync(loc(p)); okr(id); } catch (e) { err(id, e); } });
        sf.on('SETSTAT', (id, p, a) => { try { if (a && a.mode != null) fs.chmodSync(loc(p), a.mode & 0o7777); okr(id); } catch (e) { err(id, e); } });
        sf.on('FSETSTAT', (id) => okr(id));
      });
    }));
  }).listen(port, '127.0.0.1');
}
server(2341, false);
server(2342, true);

// 一个标签 (直接用 WebSocket，和网页一样的消息)
function tab(hostId, cols = 100, rows = 30) {
  const ws = new WebSocket(BASE.replace('http', 'ws') + '/ws');
  const t = { ws, out: '', msgs: [], picks: [] };
  ws.on('message', (d, bin) => {
    if (bin) { t.out += d.toString(); return; }
    const m = JSON.parse(d);
    t.msgs.push(m);
    if (m.type === 'daemon-pick') t.picks.push(m);
  });
  ws.on('open', () => ws.send(JSON.stringify({ type: 'connect', hostId, title: 'DL', cols, rows })));
  t.send = (o) => ws.send(JSON.stringify(o));
  t.type = (s) => t.send({ type: 'data', data: s });
  t.last = (type) => [...t.msgs].reverse().find((m) => m.type === type);
  t.sid = () => t.msgs.find((m) => m.type === 'attached')?.session?.id;
  t.hist = () => new Promise((resolve) => {
    const n = t.msgs.length;
    t.send({ type: 'tmux-history', lines: 3000 });
    const iv = setInterval(() => { const m = t.msgs.slice(n).find((x) => x.type === 'tmux-history'); if (m) { clearInterval(iv); resolve(m); } }, 50);
    setTimeout(() => { clearInterval(iv); resolve(null); }, 8000);
  });
  return t;
}
const post = (u, b) => fetch(BASE + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json());

run(async () => {
  if (!BIN) { ok(true, '(没有 Go：跳过 Linux 常驻会话测试)'); return; }
  // 装了钩子 (有 hook.sh 就读事件)
  fs.mkdirSync(path.join(home, '.ssh-web'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ssh-web', 'hook.sh'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(home, '.profile'), "PS1='$ '\n");
  const host = await addHost('DL', 2341, { winDaemon: true });

  // ---- 0. 主机上已经跑着旧版守护进程 (以前传上来的，没有会话)：连上时换成新版
  const go = ['/root/.local/go/bin/go', '/usr/local/go/bin/go', 'go'].find((g) => { try { execFileSync(g, ['version'], { stdio: 'ignore' }); return true; } catch { return false; } });
  const oldBin = path.join(home, 'sshwebd-old');
  execFileSync(go, ['build', '-ldflags', '-X main.version=0.1.0', '-o', oldBin, '.'], { cwd: path.join(__dirname, '..', 'sshwebd'), env: { ...process.env, CGO_ENABLED: '0' }, stdio: 'ignore' });
  const oldD = spawn(oldBin, ['serve'], { env: { ...ENV, SSHWEBD_IDLE: '60s' }, stdio: 'ignore', detached: true });
  oldD.unref();
  await wait(800);
  // ---- 1. 连上：认出 Linux，传 Linux 版 (加执行权限)，新建常驻会话
  const a = tab(host.id);
  await until(() => /新建常驻会话 \d/.test(a.out) && a.last('status')?.status === 'connected', 20000);
  let oldGone = false; try { process.kill(oldD.pid, 0); } catch { oldGone = true; }
  ok(/主机上的 sshwebd 是旧版 0\.1\.0，换成 \d/.test(a.out) && oldGone, '主机上跑着旧版守护进程、没有会话：换成新版: ' + JSON.stringify(a.out.slice(0, 300)));
  const up = fs.readdirSync(path.join(home, '.ssh-web')).find((n) => /^sshwebd-v[0-9.]+(-\d+)?$/.test(n));
  ok(a.out.includes('新建常驻会话 1') && up && (fs.statSync(path.join(home, '.ssh-web', up)).mode & 0o111), '认出 Linux：传 sshwebd-v<版本> (有执行权限)，新建常驻会话: ' + JSON.stringify([up, a.out.slice(-120)]));
  const h = (await (await fetch(BASE + '/api/hosts')).json()).find((x) => x.id === host.id);
  ok(h && h.os === 'linux', '记下这台是 Linux (主机列表上标「常驻」): ' + JSON.stringify(h && h.os));
  await until(() => /\$ $/.test(a.out), 5000);
  a.type('echo hi-$((40+2)) s=$SSHWEBD_SESSION\r');
  await until(() => a.out.includes('hi-42 s=1'), 5000);
  ok(a.out.includes('hi-42 s=1'), '打字、输出通；会话里有 SSHWEBD_SESSION');

  // ---- 2. 不用 tmux：历史取自服务器上的终端记录；项目目录按 SSHWEBD_SESSION 在 /proc 里找
  a.type("printf '\\033[32mGREEN-%s\\033[0m\\n' $((1+1))\r");
  await until(() => a.out.includes('GREEN-2'), 5000);
  const tq0 = tmuxAsks;
  let hs = await a.hist();
  ok(hs?.ok && hs.data.includes('hi-42 s=1') && hs.data.includes('\x1b[0;32mGREEN-2'), '不用 tmux：往上滚取到服务器上的终端记录 (带颜色): ' + JSON.stringify((hs?.data || hs?.reason || '').slice(-120)));
  ok(tmuxAsks === tq0, `终端在普通屏幕上：直接给服务器上的记录，不先去主机上查有没有 tmux (查了 ${tmuxAsks - tq0} 次)`);
  fs.mkdirSync(path.join(home, 'proj'));
  // 以前同号会话 (守护进程重启前的会话 1) 留下的后台进程：会话号一样、创建时间不一样，不能认成这个会话的
  fs.mkdirSync(path.join(home, 'stale-dir'));
  fakeAgent(home);
  const stale = spawn(path.join(home, 'claude'), FAKE_AGENT_ARGS, { cwd: path.join(home, 'stale-dir'), env: { SSHWEBD_SESSION: '1', SSHWEBD_STARTED: '123', PATH: process.env.PATH }, stdio: 'ignore' });
  a.type('cd proj\r'); await wait(800);
  const pi = await post('/api/project/info', { sid: a.sid(), dir: '' });
  ok(pi.source === 'terminal' && /\/proj$/.test(pi.root || pi.dir || ''), '项目目录：常驻会话里 cd 过去的目录 (按会话号 + 创建时间找进程，不认以前同号会话留下的): ' + JSON.stringify(pi));
  // 选择框里每个会话的目录也一样：同号、创建时间不一样的 Agent 进程 (stale-dir) 不算
  const pk = tab(host.id);
  await until(() => pk.picks.length, 15000);
  const row = pk.picks[0]?.sessions?.find((x) => x.id === '1');
  ok(row && /\/proj$/.test(row.cwd), '选择框里的目录：按会话号 + 创建时间找进程，不显示以前同号会话的 Agent 目录: ' + JSON.stringify(row?.cwd));
  await fetch(BASE + '/api/sessions/' + pk.sid(), { method: 'DELETE' }); pk.ws.close(); await wait(500);
  stale.kill();

  // ---- 3. 钩子：事件里 tabs 是旧标签、daemon 是会话编号 → 交给现在接着它的标签
  fs.mkdirSync(path.join(home, '.cache', 'ssh-web'), { recursive: true });
  await wait(1500);
  fs.appendFileSync(path.join(home, '.cache', 'ssh-web', 'hook.log'), JSON.stringify({ v: 2, t: Math.floor(Date.now() / 1000), agent: 'claude', tabs: 'old-tab', daemon: '1', pane: '', hook_event_name: 'UserPromptSubmit', prompt: '整理代码' }) + '\n');
  await until(() => /整理代码/.test(a.last('state')?.detail || ''), 5000);
  ok(/在做：整理代码/.test(a.last('state')?.detail || ''), '钩子事件按 daemon (会话编号) 交给现在接着它的标签: ' + JSON.stringify(a.last('state')));
  // Agent 报了它干活的目录 → 项目目录用它；Agent 退出 (SessionEnd) / 被直接杀掉 → 不再停在它的目录，回到终端所在的目录。
  // 每次读项目信息都在主机上看一眼 Agent 还在不在：在常驻会话里跑一个假的 claude (见 helpers.js 的 fakeAgent)
  const agentDir = path.join(home, 'agent-dir'); fs.mkdirSync(agentDir);
  const hookLine = (ev) => fs.appendFileSync(path.join(home, '.cache', 'ssh-web', 'hook.log'), JSON.stringify({ v: 2, t: Math.floor(Date.now() / 1000), agent: 'claude', tabs: 'old-tab', daemon: '1', pane: '', ...ev }) + '\n');
  const projInfo = () => post('/api/project/info', { sid: a.sid(), dir: '' });
  a.type(`"$HOME/claude" ${FAKE_AGENT_SH} &\r`); await wait(800);
  hookLine({ hook_event_name: 'PreToolUse', tool_name: 'Bash', command: 'ls', cwd: agentDir });
  await until(() => a.msgs.some((m) => m.type === 'agent-cwd'), 5000);
  let pj = await projInfo();
  ok(pj.source === 'agent' && /agent-dir$/.test(pj.root || pj.dir || ''), 'Agent 报了干活的目录、Agent 还在：项目目录用它: ' + JSON.stringify(pj));
  const nAgent = a.msgs.filter((m) => m.type === 'agent-cwd').length;
  a.type('kill $!\r'); await wait(500);
  hookLine({ hook_event_name: 'SessionEnd', reason: 'exit' });
  await until(() => a.msgs.filter((m) => m.type === 'agent-cwd').length > nAgent, 5000);
  pj = await projInfo();
  ok(pj.source === 'terminal' && /\/proj$/.test(pj.root || pj.dir || ''), 'Agent 退出 (SessionEnd)：项目目录回到终端所在的目录: ' + JSON.stringify(pj));
  // 被直接杀掉 (没报 SessionEnd)：打开 / 刷新右边栏时发现 Agent 不在了，不再用它的目录
  a.type(`"$HOME/claude" ${FAKE_AGENT_SH} &\r`); await wait(800);
  hookLine({ hook_event_name: 'PreToolUse', tool_name: 'Bash', command: 'ls', cwd: agentDir }); await wait(1000);
  pj = await projInfo();
  const live = pj.source === 'agent' && /agent-dir$/.test(pj.root || pj.dir || '');
  a.type('kill -9 $!\r'); await wait(800);
  pj = await projInfo();
  ok(live && pj.source === 'terminal' && /\/proj$/.test(pj.root || pj.dir || ''), 'Agent 被直接杀掉、没报 SessionEnd：读项目信息时发现它不在了，回到终端所在的目录: ' + JSON.stringify(pj));

  // ---- 4. 断网 → 重新连上：接回同一个会话，只补发断开期间的输出
  a.type('sleep 1; echo after-drop-$((1+1))\r'); await wait(300);
  for (const c of conns) c.end();
  await until(() => a.out.includes('连接已断开'), 5000);
  await wait(1500);
  a.send({ type: 'reconnect' });
  await until(() => a.out.includes('after-drop-2'), 15000);
  ok(a.out.includes('接上常驻会话 1') && a.out.includes('after-drop-2') && a.out.split('hi-42 s=1').length - 1 === 1, '断网后重新连上：接回同一个会话，补上断开期间的输出，之前的不重发');

  // ---- 5. 用 tmux：敲 tmux 提示一次；历史走 tmux capture-pane；换个标签接上也找得到 pane
  if (hasTmux) {
    a.type('tmux -f /dev/null new -s t\r');
    await until(() => a.msgs.some((m) => m.type === 'toast'), 5000);
    ok(/不用再开 tmux/.test(a.msgs.find((m) => m.type === 'toast')?.text || ''), '在常驻会话里敲 tmux：提示一次不用再开 (开着也没问题)');
    await wait(1500);
    a.type('seq 1 40 | sed s/^/tline-/\r'); await wait(1200);
    const tq1 = tmuxAsks;
    hs = await a.hist();
    ok(tmuxAsks > tq1, '开着 tmux (终端在备用屏幕上)：照旧去主机上找 tmux 的 pane');
    ok(hs?.ok && /tline-1\n/.test(hs.data) && hs.data.includes('tline-40'), '常驻会话里开着 tmux：历史走 tmux capture-pane: ' + JSON.stringify((hs?.data || hs?.reason || '').slice(-80)));
    // 关掉标签，再开一个标签接上这个会话 (LC_SSHWEB 还是第一个标签的，按 SSHWEBD_SESSION 照样找得到)
    await fetch(BASE + '/api/sessions/' + a.sid(), { method: 'DELETE' });
    a.ws.close(); await wait(800);
    const b = tab(host.id);
    await until(() => b.picks.length, 15000);
    b.send({ type: 'daemon-pick-response', id: '1' });
    await until(() => b.out.includes('接上常驻会话 1') && b.last('status')?.status === 'connected', 15000);
    await until(() => b.msgs.some((m) => m.type === 'toast'), 5000);
    ok(/不用再开 tmux/.test(b.msgs.find((m) => m.type === 'toast')?.text || ''), '接上时里面开着 tmux：也提示一次');
    hs = await b.hist();
    ok(hs?.ok && hs.data.includes('tline-40'), '换了标签接上：照样找得到这个会话里的 tmux pane: ' + JSON.stringify((hs?.data || hs?.reason || '').slice(-60)));
    try { execFileSync('tmux', ['kill-server'], { env: ENV, stdio: 'ignore' }); } catch {}
    await wait(800);
    b.type('exit\r');
    await until(() => /常驻会话 1 已结束/.test(b.out), 8000);
    b.ws.close();
  } else {
    ok(true, '(没有 tmux：跳过常驻会话里开 tmux 的部分)');
    a.type('exit\r');
    await until(() => /常驻会话 1 已结束/.test(a.out), 8000);
    a.ws.close();
  }

  // ---- 5b. 断线期间会话被别的标签接走了：重新连上时不去抢，提示一句、弹列表重新选
  const d = tab(host.id);
  await until(() => (d.picks.length || /新建常驻会话 \d/.test(d.out)), 15000);
  if (d.picks.length) d.send({ type: 'daemon-pick-response', id: '' });
  await until(() => /新建常驻会话 \d/.test(d.out) && d.last('status')?.status === 'connected', 15000);
  const did = /新建常驻会话 (\d+)/.exec(d.out)[1];
  for (const c of conns) c.end();
  await until(() => d.out.includes('连接已断开'), 5000);
  await wait(800);
  const e = tab(host.id);
  await until(() => e.picks.length, 15000);
  ok((e.picks[0].sessions || []).some((x) => x.id === did), '断线期间：这个会话没人接着，别的新标签的列表里有它');
  e.send({ type: 'daemon-pick-response', id: did });
  await until(() => e.out.includes(`接上常驻会话 ${did}`) && e.last('status')?.status === 'connected', 15000);
  d.out = '';
  d.send({ type: 'reconnect' });
  await until(() => d.picks.length, 15000);
  const dp = d.picks[0] || {};
  const busy = (dp.sessions || []).find((x) => x.id === did);
  ok(/之前接着的常驻会话 \d+ 已经被标签「DL-\d+」接上了/.test(d.out) && /已经被标签「DL-\d+」接上了/.test(dp.note || '') && /^标签「DL-\d+」$/.test(busy?.busy || '') && busy.tags?.includes(e.sid()),
    '重新连上时会话已经被别的标签接走：不去抢，提示一句是哪个标签、弹列表重新选 (列表里标明它在哪个标签用着): ' + JSON.stringify(dp));
  // 别的标签正用着：没确认强制删除不删；没确认强制连接不接
  d.send({ type: 'daemon-pick-response', kill: did });
  await until(() => d.picks.length > 1, 8000);
  ok(/要删除请再确认/.test(d.picks[1]?.note || '') && (d.picks[1].sessions || []).some((x) => x.id === did), '删除还有连接的会话 (网页上没确认强制删除)：不删，再问一次: ' + JSON.stringify(d.picks[1]?.note));
  d.send({ type: 'daemon-pick-response', id: did });
  await until(() => d.picks.length > 2, 8000);
  ok(/接上了/.test(d.picks[2]?.note || '') && !d.out.includes(`接上常驻会话 ${did}`), '选别的标签正用着的会话 (没确认一起用)：再问一次，不接');
  // 确认「在这里也打开」：两个标签显示同一个终端
  d.send({ type: 'daemon-pick-response', id: did, share: true });
  await until(() => d.out.includes(`接上常驻会话 ${did}`) && d.last('status')?.status === 'connected', 15000);
  e.type('echo shared-$((6*7))\r');
  await until(() => d.out.includes('shared-42'), 5000);
  ok(d.out.includes('shared-42'), '确认在这里也打开：两个标签接着同一个会话，那边打的字这边也看得到');
  const tz = (t) => t.msgs.filter((m) => m.type === 'toast').map((m) => m.text);
  ok(tz(d).some((x) => /这个常驻会话也在标签「DL-\d+」里打开着/.test(x)) && tz(e).some((x) => new RegExp(`常驻会话 ${did} 在标签「DL-\\d+」里也打开了`).test(x)),
    '同一个常驻会话在两个标签里打开：两边都提示一句: ' + JSON.stringify([tz(d), tz(e)]));
  // 一起用的会话断线后：照样接回去，不算被接走
  for (const c of conns) c.end();
  await until(() => d.out.includes('连接已断开') && e.out.includes('连接已断开'), 5000);
  await wait(800);
  const np = d.picks.length;
  d.out = '';
  d.send({ type: 'reconnect' });
  await until(() => d.out.includes(`接上常驻会话 ${did}`) && d.last('status')?.status === 'connected', 15000);
  ok(d.picks.length === np, '一起用的会话断线后重新连上：直接接回去，不弹列表');
  // 都有人用着：新标签也弹列表 (还有连接的标明在哪)，选「新建会话」
  const f2 = tab(host.id);
  await until(() => f2.picks.length, 15000);
  ok(f2.picks.length && f2.picks[0].sessions.every((x) => x.busy), '会话都有标签用着：新开标签也弹列表 (标明在哪接着): ' + JSON.stringify(f2.picks[0]?.sessions));
  f2.send({ type: 'daemon-pick-response', id: '' });
  await until(() => /新建常驻会话 \d/.test(f2.out) && f2.last('status')?.status === 'connected', 15000);
  await fetch(BASE + '/api/sessions/' + f2.sid(), { method: 'DELETE' });
  f2.ws.close(); await wait(800);
  // 选择框点「退出」：关掉这个标签
  const g = tab(host.id);
  await until(() => g.picks.length, 15000);
  ok(!g.picks[0].sessions[0].busy && g.picks[0].sessions.at(-1).busy, '列表里没人用的排前面，别的标签用着的排后面');
  g.send({ type: 'daemon-pick-response', cancel: true });
  await until(() => g.msgs.some((x) => x.type === 'terminated'), 8000);
  ok(g.msgs.some((x) => x.type === 'terminated') && !(await (await fetch(BASE + '/api/sessions')).json()).some((x) => x.id === g.sid()), '选择框点「退出」：这个标签关掉 (服务端也没了)');
  g.ws.close();
  const h2 = tab(host.id);
  await until(() => h2.picks.length, 15000);
  const fid = h2.picks[0].sessions[0].id;
  h2.send({ type: 'daemon-pick-response', kill: fid });
  await until(() => h2.picks.length > 1, 8000);
  ok(/^已结束：/.test(h2.picks[1].note || '') && !h2.picks[1].sessions.some((x) => !x.busy) && !/新建常驻会话/.test(h2.out), '删掉最后一个没人用的：不自动新建，接着问 (新建还是退出): ' + JSON.stringify(h2.picks[1]));
  h2.send({ type: 'daemon-pick-response', cancel: true });
  await until(() => h2.msgs.some((x) => x.type === 'terminated'), 8000);
  h2.ws.close();
  // 关标签时选「结束会话」，但别的标签也接着这个会话：只关标签，会话留给别的标签
  const x2 = tab(host.id);
  await until(() => x2.picks.length || /新建常驻会话/.test(x2.out), 15000);
  x2.send({ type: 'daemon-pick-response', id: did, share: true });
  await until(() => x2.out.includes(`接上常驻会话 ${did}`) && x2.last('status')?.status === 'connected', 15000);
  d.out = '';
  x2.send({ type: 'close', kill: true });
  await until(() => x2.msgs.some((m) => m.type === 'terminated'), 8000);
  d.type('echo still-$((5*5))\r');
  await until(() => d.out.includes('still-25'), 5000);
  ok(x2.msgs.some((m) => m.type === 'terminated') && d.out.includes('still-25') && !d.out.includes('已结束'), '关标签选「结束会话」时别的标签也接着：只关这个标签，会话不结束');
  x2.ws.close();
  // 只有自己接着：关标签选「结束会话」就结束
  d.send({ type: 'close', kill: true });
  await until(() => d.msgs.some((m) => m.type === 'terminated'), 8000);
  await wait(500);
  const y = tab(host.id);
  await until(() => /新建常驻会话 \d/.test(y.out) || y.picks.length, 15000);
  ok(!y.picks.length && !(y.picks[0]?.sessions || []).some((x) => x.id === did), `只有自己接着时关标签选「结束会话」：常驻会话 ${did} 结束了 (新标签没有可接的，直接新建)`);
  // 强制删除还有连接的会话：结束它，接着它的标签也关掉，选择框原地刷新
  const yid = /新建常驻会话 (\d+)/.exec(y.out)[1];
  const w = tab(host.id);
  await until(() => w.picks.length, 15000);
  ok((w.picks[0].sessions || []).some((x) => x.id === yid && x.busy), '列表里有别的标签接着的会话');
  w.send({ type: 'daemon-pick-response', kill: yid, force: true, keep: true });
  await until(() => w.picks.length > 1 && y.msgs.some((m) => m.type === 'terminated'), 8000);
  ok(/^已结束：.*关掉了接着它的标签「DL-\d+」/.test(w.picks[1]?.note || '') && y.msgs.some((m) => m.type === 'terminated') && !w.msgs.some((m) => m.type === 'prompt-done'),
    '强制删除还有连接的会话：结束它，接着它的标签也关掉，选择框不关、原地刷新: ' + JSON.stringify(w.picks[1]?.note));
  w.send({ type: 'daemon-pick-response', cancel: true });
  await until(() => w.msgs.some((m) => m.type === 'terminated'), 8000);
  w.ws.close(); y.ws.close(); d.ws.close(); e.ws.close();

  // ---- 5c. 会话号会重复用：断线期间原来的会话结束了、同号的新会话开起来了，重新连上时不把新的当成原来那个
  const r1 = tab(host.id);
  await until(() => r1.picks.length || /新建常驻会话 \d/.test(r1.out), 15000);
  if (r1.picks.length) r1.send({ type: 'daemon-pick-response', id: '' });
  await until(() => /新建常驻会话 \d/.test(r1.out) && r1.last('status')?.status === 'connected', 15000);
  const rid = /新建常驻会话 (\d+)/.exec(r1.out)[1];
  for (const c of conns) c.end();
  await until(() => r1.out.includes('连接已断开'), 5000);
  const dbin = path.join(home, '.ssh-web', fs.readdirSync(path.join(home, '.ssh-web')).find((n) => /^sshwebd-v[0-9.]+(-\d+)?$/.test(n)));
  execFileSync(dbin, ['kill', rid], { env: ENV });
  await wait(1200);
  const r2 = tab(host.id);
  await until(() => r2.picks.length || /新建常驻会话 \d/.test(r2.out), 15000);
  if (r2.picks.length) r2.send({ type: 'daemon-pick-response', id: '' });
  await until(() => /新建常驻会话 \d/.test(r2.out) && r2.last('status')?.status === 'connected', 15000);
  const reused = /新建常驻会话 (\d+)/.exec(r2.out)[1] === rid;
  r1.out = '';
  r1.send({ type: 'reconnect' });
  await until(() => r1.last('status')?.status === 'connected' && /(新建|接上)常驻会话/.test(r1.out) || r1.picks.length, 15000);
  ok(reused && r1.out.includes(`之前接着的常驻会话 ${rid} 已经不在了`) && !r1.out.includes(`接上常驻会话 ${rid}`), `会话号 ${rid} 被新会话重复用了：重新连上时说原来的不在了，不接到新的上面: ` + JSON.stringify(r1.out.slice(0, 200)));
  for (const t of [r1, r2]) { t.type('exit\r'); }
  await wait(1500);
  r1.ws.close(); r2.ws.close();

  // ---- 5d. 改过大小的会话：换个标签接上 (同服务重启后，整段从头补发) 照当时的大小重放，历史和一直接着的标签一字不差。
  // 以前一律按新标签自己的大小重放，按别的宽度画的 Claude Code 界面在历史里全乱了 (光标上移、擦行擦错了行)
  // Claude Code 式的重画：按宽度 w 画「一行刚好占满的分隔线 + 一段 1.5 倍宽的长行 (占两行) + 状态行」，
  // 光标上移 4 行、擦到底再画下一帧。宽度对的话最后只剩一帧；按别的宽度重放，长行占的行数不同，就擦错行
  {
    fs.writeFileSync(path.join(home, 'draw.sh'), String.raw`w=$1; t=$2
  line=$(printf "%"$w"s" "" | tr " " "-"); long=$(printf "%$((w + w / 2))s" "" | tr " " "$t")
  i=0; while [ $i -lt 5 ]; do printf "%s
  %s
  [%s] step %d
  " "$line" "$long" "$t" "$i"; printf "[4A[J"; i=$((i + 1)); done
  printf "%s
  %s
  [%s] done
  " "$line" "$long" "$t"
  `);
    const plain = (h) => String(h?.data || '').replace(/\x1b\[[0-9;]*m/g, '').split('\n').map((l) => l.replace(/\s+$/, ''));
    // 从第一次画开始比 (前面是各自「正在连接 / 接上常驻会话」的提示，本来就不一样)
    const fromDraw = (h) => { const l = plain(h); const i = l.findIndex((x) => x.includes('draw.sh" 100 A')); return i < 0 ? [] : l.slice(i); };
    const rg = tab(host.id);
    await until(() => rg.picks.length || /新建常驻会话 \d/.test(rg.out), 15000);
    if (rg.picks.length) rg.send({ type: 'daemon-pick-response', id: '' });
    await until(() => /新建常驻会话 \d/.test(rg.out) && rg.last('status')?.status === 'connected', 15000);
    const gid = /新建常驻会话 (\d+)/.exec(rg.out)[1];
    rg.type('sh "$HOME/draw.sh" 100 A\r'); await until(() => rg.out.includes('[A] done'), 8000);
    rg.send({ type: 'resize', cols: 60, rows: 30 }); await wait(600);
    rg.type('sh "$HOME/draw.sh" 60 B\r'); await until(() => rg.out.includes('[B] done'), 8000); await wait(500);
    const hg = fromDraw(await rg.hist());
    const rh = tab(host.id, 60, 30); // 新标签，同样 60 列 (补完改回自己的大小时不会再重排一次)
    await until(() => rh.picks.length, 15000);
    rh.send({ type: 'daemon-pick-response', id: gid, share: true }); // 另一个标签还接着：同网页上点「强制连接」
    await until(() => rh.out.includes(`接上常驻会话 ${gid}`) && rh.last('status')?.status === 'connected', 15000); await wait(1500);
    const hh = fromDraw(await rh.hist());
    const diff = (a, b) => { const i = a.findIndex((x, k) => x !== b[k]); return i < 0 && a.length === b.length ? '' : JSON.stringify({ at: i, keep: a.slice(Math.max(0, i - 1), i + 3), replay: b.slice(Math.max(0, i - 1), i + 3) }); };
    ok(hg.length > 5 && hg.some((x) => x.includes('[A] done')) && hg.some((x) => x.includes('[B] done')) && !diff(hg, hh),
      `改过大小 (100 → 60 列) 的会话换个标签从头补发：历史和一直接着的标签一字不差 (${hg.length} 行) ` + diff(hg, hh));
    // 两个标签一起接着、h 改了大小：g 的终端记录跟着改 (守护进程告诉它)，之后按新宽度画的也不乱
    rh.send({ type: 'resize', cols: 80, rows: 30 }); await wait(600);
    rh.type('sh "$HOME/draw.sh" 80 C\r'); await until(() => rg.out.includes('[C] done') && rh.out.includes('[C] done'), 8000); await wait(500);
    const g2 = fromDraw(await rg.hist()), h2 = fromDraw(await rh.hist());
    ok(g2.some((x) => x.includes('[C] done')) && !diff(g2, h2), '两个标签一起接着、另一个改了大小：这边的历史跟着按新大小记，两边一字不差 ' + diff(g2, h2));
    for (const t of [rg, rh]) t.type('exit\r');
    await wait(1000);
    rg.ws.close(); rh.ws.close();
  }

  // ---- 6. macOS 主机 (uname 报 Darwin arm64)
  // 服务器上没有 macOS 版 (直接跑源码、没编)：说清楚缺哪个版本，改用普通终端；记下是 macOS (主机列表照样标「常驻」)
  fs.writeFileSync(path.join(macHome, '.profile'), "PS1='$ '\n");
  const mac = await addHost('MAC', 2342, { winDaemon: true });
  const m = tab(mac.id);
  await until(() => m.out.includes('mac$') && m.last('status')?.status === 'connected', 15000);
  const hm = (await (await fetch(BASE + '/api/hosts')).json()).find((x) => x.id === mac.id);
  ok(darwinShells === 1 && m.out.includes('没有 darwin-arm64 版 sshwebd') && hm?.os === 'mac',
    'macOS、服务器上没有 macOS 版：说清楚缺 darwin-arm64 版，改用普通终端；记下是 macOS: ' + JSON.stringify([hm?.os, m.out.slice(-160)]));
  m.ws.close();
  // 有 macOS 版：传 sshwebd-v<版本> (加执行权限)，开常驻会话；往上滚取服务器上这个终端的记录 (同 Windows，不找 tmux)
  const linuxBin = fs.readdirSync(BIN_DIR).find((n) => n.startsWith('sshwebd-linux-'));
  fs.copyFileSync(path.join(BIN_DIR, linuxBin), path.join(BIN_DIR, 'sshwebd-darwin-arm64'));
  const m2 = tab(mac.id);
  await until(() => m2.out.includes('新建常驻会话 1') && m2.last('status')?.status === 'connected', 15000);
  const upm = fs.readdirSync(path.join(macHome, '.ssh-web')).find((n) => /^sshwebd-v[0-9.]+$/.test(n));
  ok(darwinShells === 1 && upm && (fs.statSync(path.join(macHome, '.ssh-web', upm)).mode & 0o111),
    'macOS：传 sshwebd-v<版本> (有执行权限)，新建常驻会话，不再开普通终端: ' + JSON.stringify([upm, darwinShells, m2.out.slice(-160)]));
  m2.type('echo MAC-$((40+2))\r');
  await until(() => m2.out.includes('MAC-42'), 8000);
  const mh = await m2.hist();
  ok(mh?.ok && mh.data.includes('MAC-42'), 'macOS 常驻会话：往上滚取到服务器上的终端记录: ' + JSON.stringify((mh?.data || mh?.reason || '').slice(-120)));
  // 关掉标签再开：会话还在，弹列表接回去
  await fetch(BASE + '/api/sessions/' + m2.sid(), { method: 'DELETE' });
  m2.ws.close(); await wait(800);
  const m3 = tab(mac.id);
  await until(() => m3.picks.length, 15000);
  ok(m3.picks[0]?.sessions?.some((x) => x.id === '1'), 'macOS：关了标签会话还在，新开标签列出来: ' + JSON.stringify(m3.picks[0]?.sessions?.map((x) => x.id)));
  m3.send({ type: 'daemon-pick-response', id: '1' });
  await until(() => m3.out.includes('接上常驻会话 1') && m3.out.includes('MAC-42'), 15000);
  ok(m3.out.includes('MAC-42'), 'macOS：接回去，补发之前的输出');
  m3.type('exit\r');
  await until(() => /常驻会话 1 已结束/.test(m3.out), 8000);
  m3.ws.close();

  for (const x of await (await fetch(BASE + '/api/sessions')).json()) await fetch(BASE + '/api/sessions/' + x.id, { method: 'DELETE' });
  await wait(4000); // 守护进程没事做了自己退出 (SSHWEBD_IDLE=3s)
  ok(/没有会话了，退出/.test(fs.readFileSync(path.join(home, '.ssh-web', 'sshwebd.log'), 'utf8')), '守护进程没有会话后自己退出');
  try { execFileSync('tmux', ['kill-server'], { env: ENV, stdio: 'ignore' }); } catch {}
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(macHome, { recursive: true, force: true });
  fs.rmSync(BIN_DIR, { recursive: true, force: true });
});
