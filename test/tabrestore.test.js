'use strict';
// 服务重启后恢复主机标签 (v1.85.32，项目负责人「nas 设置了每天定时关机，早上开机的时候 sshweb 打开里面的项目会没有」)：
// 开着的标签记在数据目录的 open-tabs.json，服务启动时用原来的 id 恢复、重新连上 (见 lib/session/index.js 的 restoreTabs)
// - 「NAS」：主机跟着关机，常驻会话里的程序都没了 → sshwebd 1.0.0 起会话存着 (见 sshwebd/persist.go)，两个标签都恢复原来的会话号，不弹选择框
//   (v1.85.67 以前是直接新开；恢复的细节见 daemonrestore)
// - 「别的主机」：常驻会话还在 → 接回原来那个，之前的输出补回来
// - 普通终端 → 新开；主机一开始连不上 → 自动重试，连上了
// - 改的名字、标签顺序、序号照旧；文件里没有密码
// - 不恢复：快速连接、主机没存密码时临时输入密码开的、关掉的、主机删掉了的
// - 重启期间一直开着的网页：标签还是那几个，画面不叠两份；刷新后当前标签还是原来那个
// 要重启服务，所以这个测试自己启动一个服务 (固定端口、同一个数据目录，同 restart)，不用 run.js 起的那个。
// 常驻会话用真的 sshwebd (Linux 版，同 daemonlinux)，模拟的主机把命令在本机临时目录里执行
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Server, utils: { sftp: { OPEN_MODE, STATUS_CODE } } } = require('ssh2');
const WebSocket = require('ws');
const { ok, wait, launch, run, hostKey, killUnder } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const BIN_DIR = '/tmp/sshweb-tr-bin';
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-test-'));
const nasHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-trn-')));
const otherHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-tro-')));
killUnder(nasHome); killUnder(otherHome);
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

// 模拟的主机：home 给了就能跑命令 (常驻会话)，普通终端写「name$ 」
function host(port, name, home) {
  const env = home && { HOME: home, PATH: process.env.PATH, SHELL: '/bin/sh', SSHWEBD_IDLE: '60s', LANG: 'C.UTF-8' };
  const conns = new Set();
  const srv = new Server({ hostKeys: [hostKey()] }, (c) => {
    conns.add(c); c.on('close', () => conns.delete(c));
    c.on('error', () => {});
    c.on('authentication', (ctx) => ctx.accept());
    c.on('ready', () => c.on('session', (acc) => {
      const s = acc();
      s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
      s.on('shell', (a) => a().write(`${name}$ `));
      s.on('exec', (a, r, info) => {
        const ch = a();
        if (!home) { ch.exit(1); ch.end(); return; }
        const pr = spawn('sh', ['-c', info.command], { cwd: home, env });
        pr.stdin.on('error', () => {});
        ch.on('data', (d) => { try { pr.stdin.write(d); } catch {} });
        ch.on('end', () => { try { pr.stdin.end(); } catch {} });
        pr.stdout.on('data', (d) => { try { ch.write(d); } catch {} });
        pr.stderr.on('data', (d) => { try { ch.stderr.write(d); } catch {} });
        pr.on('exit', (code) => { try { ch.exit(code || 0); ch.end(); } catch {} });
        ch.on('close', () => { try { pr.kill('SIGKILL'); } catch {} });
      });
      // 传 sshwebd 用 SFTP (同 daemonlinux)
      s.on('sftp', (accept) => {
        if (!home) return;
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

// 主机关机：这个家目录下跑着的程序 (sshwebd 和会话里的 shell) 都结束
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
process.on('exit', () => { try { srv && srv.kill(); } catch {} for (const d of [data, nasHome, otherHome]) fs.rmSync(d, { recursive: true, force: true }); });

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
  return t;
}
const api = (method, u, b) => fetch(base + u, { method, headers: { 'content-type': 'application/json' }, ...(b && { body: JSON.stringify(b) }) }).then((r) => r.json());

run(async () => {
  if (!buildBin()) { ok(true, '(没有 Go：跳过服务重启后恢复标签的测试)'); return; }
  for (const h of [nasHome, otherHome]) fs.writeFileSync(path.join(h, '.profile'), "PS1='$ '\n");
  host(2396, 'nas', nasHome);
  host(2397, 'ot', otherHome);
  host(2398, 'pl');
  let late = host(2399, 'lt');
  port = await freePort(); base = `http://127.0.0.1:${port}`;
  await start();
  const add = (name, p, extra = {}) => api('POST', '/api/hosts', { name, host: '127.0.0.1', port: p, username: 'u', password: 'x', ...extra });
  const nas = await add('NAS', 2396, { winDaemon: true });
  const other = await add('OT', 2397, { winDaemon: true });
  const plain = await add('PL', 2398);
  const lt = await add('LT', 2399);
  const nopw = await add('NP', 2398, { password: '' });
  const del = await add('DEL', 2398);

  // ---- 1. 重启前开着的标签
  const n1 = tab({ type: 'connect', hostId: nas.id, title: 'NAS' });
  await until(() => /新建常驻会话 \d/.test(n1.out) && n1.up(), 20000);
  const n2 = tab({ type: 'connect', hostId: nas.id, title: 'NAS' });
  await until(() => n2.picks.length, 15000);
  n2.send({ type: 'daemon-pick-response', id: '' }); // 主机上已经有一个：选新建
  await until(() => /新建常驻会话 \d/.test(n2.out) && n2.up(), 15000);
  const o = tab({ type: 'connect', hostId: other.id, title: 'OT' });
  await until(() => /新建常驻会话 1/.test(o.out) && o.up(), 20000);
  await until(() => /\$ $/.test(o.out), 5000);
  o.type('echo mark-$((6*7))\r');
  await until(() => o.out.includes('mark-42'), 5000);
  const p = tab({ type: 'connect', hostId: plain.id, title: 'PL' });
  const l = tab({ type: 'connect', hostId: lt.id, title: 'LT' });
  const np = tab({ type: 'connect', hostId: nopw.id, title: 'NP', password: 'typed-pw' }); // 主机没存密码，连接时弹窗输入的
  const q = tab({ type: 'connect', host: '127.0.0.1', port: 2398, username: 'u', password: 'x', title: 'Q' }); // 快速连接
  const d = tab({ type: 'connect', hostId: del.id, title: 'DEL' });
  const c = tab({ type: 'connect', hostId: plain.id, title: 'PL' });
  await until(() => [p, l, np, q, d, c].every((t) => t.up()), 15000);
  ok(n1.up() && n2.up() && o.up() && [p, l, np, q, d, c].every((t) => t.up()), '重启前开了 9 个标签，都连上了');
  p.send({ type: 'rename', suffix: '名字' });
  c.send({ type: 'close' }); // 关掉的
  await api('DELETE', '/api/hosts/' + del.id); // 主机删掉了
  const keep = [o.sid(), p.sid(), n1.sid(), n2.sid(), l.sid()];
  await api('PUT', '/api/sessions/order', { ids: [...keep, np.sid(), q.sid(), d.sid()] });
  const nasDid = [n1, n2].map((t) => t.last('params')?.params?.daemonId);
  const oDid = o.last('params')?.params?.daemonId;
  const before = (await api('GET', '/api/sessions')).find((x) => x.id === p.sid());

  // 网页 (电脑) 开着，当前标签切到 OT
  const browser = await launch();
  const pc = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  const errors = []; pc.on('pageerror', (e) => errors.push(e.message));
  await pc.addInitScript(() => {
    window.__terms = [];
    let T;
    Object.defineProperty(window, 'Terminal', { configurable: true, get: () => T, set: (v) => { T = class extends v { constructor(...a) { super(...a); window.__terms.push(this); } }; } });
  });
  await pc.goto(base + '/');
  await wait(1500);
  await pc.locator('.tab', { hasText: 'OT' }).click();
  await pc.waitForSelector('.tab.active .dot.ok');
  const marks = () => pc.evaluate(() => {
    const el = document.querySelector('.term.active');
    const t = window.__terms.find((x) => x.element && el.contains(x.element));
    const b = t.buffer.active; let s = '';
    for (let i = 0; i < b.length; i++) s += b.getLine(i).translateToString(true) + '\n';
    return (s.match(/^mark-42$/gm) || []).length;
  });
  await wait(800);
  ok(await marks() === 1, '重启前网页上 OT 的终端里有一行 mark-42');
  ok(await pc.locator('.tab').count() === 8, '网页上 8 个标签 (关掉的那个没了)');

  // ---- 2. 服务停了；NAS 跟着关机 (常驻会话都没了)，别的主机照常；LT 刚开机时连不上
  for (const t of [n1, n2, o, p, l, np, q, d]) t.ws.close();
  await stop();
  powerOff(nasHome);
  late.close();
  const file = fs.readFileSync(path.join(data, 'open-tabs.json'), 'utf8');
  const saved = JSON.parse(file);
  ok(JSON.stringify(saved.map((x) => x.id)) === JSON.stringify([...keep, d.sid()]), '记下的标签：保存了凭据的主机上开着的 (快速连接、临时输入密码的不记)，按标签顺序: ' + JSON.stringify(saved.map((x) => x.title)));
  ok(!/typed-pw|"x"|password/i.test(file), '记录里没有密码');
  ok(saved.find((x) => x.id === o.sid())?.daemonId === oDid && oDid, '记下了接着哪个常驻会话');

  await start();
  setTimeout(() => { late = host(2399, 'lt'); }, 2500); // 主机过一会儿才连得上

  // ---- 3. 恢复了哪些
  let list = await api('GET', '/api/sessions');
  ok(JSON.stringify(list.map((x) => x.id)) === JSON.stringify(keep), '重启后服务端照原样有这 5 个标签 (原来的 id、原来的顺序): ' + JSON.stringify(list.map((x) => x.title)));
  const rp = list.find((x) => x.id === p.sid());
  ok(rp?.suffix === '名字' && rp.n === before.n && rp.order === before.order, '改的名字、序号、顺序照旧: ' + JSON.stringify(rp));
  ok(/恢复了 5 个标签 \(1 个没恢复/.test(srvOut), '主机删掉了的不恢复，日志里记了恢复了几个: ' + JSON.stringify(srvOut.slice(0, 200)));

  // ---- 4. 没人打开也自己连上：NAS 的两个恢复存着的会话 (不弹选择框)，OT 接回原来的会话
  const a1 = tab({ type: 'attach', id: n1.sid() }), a2 = tab({ type: 'attach', id: n2.sid() }), ao = tab({ type: 'attach', id: o.sid() });
  const ap = tab({ type: 'attach', id: p.sid() }), al = tab({ type: 'attach', id: l.sid() });
  await until(() => [a1, a2, ao, ap].every((t) => t.up()), 20000);
  for (const [t, did] of [[a1, nasDid[0]], [a2, nasDid[1]]]) {
    ok(t.up() && t.out.includes(`恢复常驻会话 ${did}`) && t.out.includes('恢复了这个常驻会话') && !t.out.includes('已经不在了') && !t.picks.length,
      `NAS 关过机、常驻会话 ${did} 存着：恢复了，不弹选择框: ` + JSON.stringify(t.out.slice(-200)));
  }
  ok(JSON.stringify([a1, a2].map((t) => String(t.last('params')?.params?.daemonId))) === JSON.stringify(nasDid.map(String)), 'NAS 的两个标签恢复的还是原来的会话号');
  ok(ao.up() && ao.out.includes(`接上常驻会话 ${oDid}`) && /^mark-42\r?$/m.test(ao.out) && !ao.picks.length,
    'OT 的常驻会话还在：接回原来那个，之前的输出补回来了: ' + JSON.stringify(ao.out.slice(-200)));
  ok(ap.up() && ap.out.includes('pl$ '), '普通终端：新开一个');
  await until(() => /\$ $/.test(ao.out), 5000);
  ao.type('echo after-$((1+1))\r');
  ok(await until(() => ao.out.includes('after-2'), 5000), '接回去的常驻会话能打字');
  ok(await until(() => al.up(), 20000) && /服务重启过，自动重新连接/.test(al.out), '主机一开始连不上：自动重试，连上了: ' + JSON.stringify(al.out.slice(-200)));
  const gone = [np, q, d].map((t) => tab({ type: 'attach', id: t.sid() }));
  await until(() => gone.every((t) => t.last('gone')), 5000);
  ok(gone.every((t) => t.last('gone')), '快速连接、临时输入密码开的、主机删掉了的不恢复');

  // ---- 5. 重启期间一直开着的网页：标签还是那 5 个、都连上，OT 的画面换成新的 (不叠两份)
  await wait(1000);
  const tabs = await pc.locator('.tab').count(), live = await pc.locator('.tab .dot.ok').count();
  ok(tabs === 5 && live === 5, `一直开着的网页：剩恢复的 5 个标签，都连上了 (${tabs} 个，连着的 ${live} 个)`);
  ok(await pc.locator('.tab.active', { hasText: 'OT' }).count() === 1 && await marks() === 1, 'OT 还是当前标签，画面里 mark-42 只有一行 (旧画面换掉了，没叠两份)');
  await pc.reload();
  await pc.waitForSelector('.tab.active .dot.ok', { timeout: 15000 });
  ok(await pc.locator('.tab').count() === 5 && await pc.locator('.tab.active', { hasText: 'OT' }).count() === 1, '刷新后标签都在，当前标签还是 OT');
  ok(!errors.length, '页面没有报错' + (errors.length ? ': ' + errors.join(' | ') : ''));

  // ---- 6. 关掉的标签再重启也不回来；服务停的时候记下最后的样子
  ap.send({ type: 'close' });
  await wait(300);
  for (const t of [a1, a2, ao, al, ...gone]) t.ws.close();
  await browser.close();
  await stop();
  await start();
  list = await api('GET', '/api/sessions');
  ok(list.length === 4 && !list.some((x) => x.id === p.sid()), '关掉的标签再重启不回来: ' + JSON.stringify(list.map((x) => x.title)));
  await stop();
  powerOff(nasHome); powerOff(otherHome);
});
