'use strict';
// 右上角的文件面板 (📁) 打开时就在这个标签的项目目录，和右边栏「项目」显示的目录一样 (以前一直从主目录开始)：
// 项目目录 = 手动填的 / Agent 干活的目录 / 终端所在的目录，是 git 仓库就用仓库根目录 (见 66-right-bar.js 的 projInfo)。
// 每次打开都回到项目目录；终端换了目录、右边栏还没刷新时，打开文件面板右边栏也跟着换，两边一致；
// 找目录的过程中自己输了路径 / 关掉了面板，不被顶掉、不重新弹出。
// 模拟的 SSH 服务器：命令在本机真的跑 (真的 git 仓库、/proc 里找这个标签的进程)，SFTP 读本机文件
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync, spawn } = require('child_process');
const { Server, utils: { sftp: { STATUS_CODE } } } = require('ssh2');
const { BASE, ok, wait, run, launch, hostKey, addHost } = require('./helpers');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-sp-')));
const repo = path.join(home, 'proj'), other = path.join(home, 'other');
fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
fs.mkdirSync(other);
const g = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' }).toString();
g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
fs.writeFileSync(path.join(repo, 'sub', 'b.txt'), 'b\n');
g('add', '-A'); g('commit', '-qm', 'init');
fs.writeFileSync(path.join(other, 'only-other.txt'), 'x\n');
fs.writeFileSync(path.join(home, 'in-home.txt'), 'x\n');

let execDelay = 0; // 找项目目录 (git rev-parse) 慢一点：模拟慢的主机
const kids = [];
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => {
    const s = acc();
    s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
    s.on('shell', (a) => { a().write('$ '); });
    s.on('exec', (a, r, info) => {
      const ch = a();
      if (info.command.includes('hook.log') || info.command === 'sh') return;
      const go = () => {
        const p = execFile('sh', ['-c', info.command], { cwd: home, env: { HOME: home, PATH: process.env.PATH }, encoding: 'buffer', maxBuffer: 1 << 26 }, () => {});
        p.stdout.on('data', (d) => ch.write(d));
        p.on('close', (code) => { ch.exit(code || 0); ch.end(); });
      };
      if (execDelay && info.command.includes('rev-parse')) setTimeout(go, execDelay); else go();
    });
    s.on('sftp', (accept) => {
      const sf = accept();
      const hs = new Map(); let next = 1;
      const abs = (p) => path.resolve(home, p);
      const handle = (v) => { const h = Buffer.alloc(4); h.writeUInt32BE(next); hs.set(next++, v); return h; };
      const get = (h) => hs.get(h.readUInt32BE());
      const attrs = (st) => ({ mode: st.mode, uid: 0, gid: 0, size: st.size, atime: st.atimeMs / 1000 | 0, mtime: st.mtimeMs / 1000 | 0 });
      const nf = (id) => sf.status(id, STATUS_CODE.NO_SUCH_FILE);
      sf.on('REALPATH', (id, p) => { const r = abs(p); if (!fs.existsSync(r)) return nf(id); sf.name(id, [{ filename: r, longname: r, attrs: {} }]); });
      sf.on('STAT', (id, p) => { try { sf.attrs(id, attrs(fs.statSync(abs(p)))); } catch { nf(id); } });
      sf.on('LSTAT', (id, p) => { try { sf.attrs(id, attrs(fs.lstatSync(abs(p)))); } catch { nf(id); } });
      sf.on('OPENDIR', (id, p) => { const l = abs(p); if (!fs.existsSync(l) || !fs.statSync(l).isDirectory()) return nf(id); sf.handle(id, handle({ dir: l, done: false })); });
      sf.on('READDIR', (id, h) => {
        const d = get(h);
        if (!d || d.done) return sf.status(id, STATUS_CODE.EOF);
        d.done = true;
        sf.name(id, fs.readdirSync(d.dir).map((n) => ({ filename: n, longname: n, attrs: attrs(fs.lstatSync(path.join(d.dir, n))) })));
      });
      sf.on('CLOSE', (id, h) => { hs.delete(h.readUInt32BE()); sf.status(id, STATUS_CODE.OK); });
    });
  }));
}).listen(2391, '127.0.0.1');

run(async () => {
  await addHost('SP', 2391);
  const browser = await launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(() => { try { localStorage.setItem('sshweb.hfOn', '0'); } catch {} }); // 状态悬浮窗会挡住文件面板的按钮
  const p = await ctx.newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
  await p.locator('.host', { hasText: 'SP' }).first().click(); await p.waitForSelector('.tab.active .dot.ok'); await wait(800);
  const sid = (await (await fetch(BASE + '/api/sessions')).json())[0].id;
  // 终端里「正在跑的程序」：带这个标签的标记 (LC_SSHWEB)，当前目录在 cwd
  const runIn = (cwd) => { const k = spawn('sleep', ['300'], { cwd, env: { LC_SSHWEB: sid, PATH: process.env.PATH }, stdio: 'ignore' }); kids.push(k); return k; };
  let k = runIn(path.join(repo, 'sub'));
  await wait(300);

  const SF = '.term.active .sftp', RB = '#rightBar';
  const sfPath = () => p.inputValue(`${SF} .path`);
  const names = () => p.$$eval(`${SF} .frow .fn`, (xs) => xs.map((x) => x.textContent));
  const rbRoot = () => p.evaluate(() => { const i = document.querySelector('#rightBar .rb-dir input'); return i.value || i.placeholder; });
  const waitPath = async (want, ms = 8000) => { for (let t = 0; t < ms && await sfPath().catch(() => '') !== want; t += 100) await wait(100); return sfPath(); };
  const waitRb = async (want, ms = 8000) => { for (let t = 0; t < ms && await rbRoot() !== want; t += 100) await wait(100); return rbRoot(); };
  const openSf = async () => { await p.click('#btnSftp'); await p.waitForSelector(`${SF} .frow`, { timeout: 10000 }).catch(() => {}); };
  const closeSf = async () => { await p.click(`${SF} [data-a=close]`); await wait(300); };

  // 1. 第一次打开：在项目目录 (终端在仓库的子目录里 → 仓库根目录)，不是主目录
  await openSf();
  let sp = await waitPath(repo);
  ok(sp === repo && (await names()).includes('a.txt') && !(await names()).includes('in-home.txt'), `第一次打开文件面板：在项目目录 (仓库根目录)，不在主目录: ${sp}`);
  // 2. 打开右边栏「项目」：显示的是同一个目录
  await p.click('#btnMore'); await p.click('#btnProj'); await p.waitForSelector(`${RB} .pf-row`);
  ok(await rbRoot() === repo && await sfPath() === repo, `右边栏「项目」和文件面板是同一个目录: ${await rbRoot()} / ${await sfPath()}`);
  // 3. 在文件面板里进了子文件夹，关掉再打开：回到项目目录
  await p.dblclick(`${SF} .frow.dir:has-text("sub")`);
  sp = await waitPath(path.join(repo, 'sub'));
  ok(sp === path.join(repo, 'sub'), '双击进子文件夹: ' + sp);
  await closeSf(); await openSf();
  sp = await waitPath(repo);
  ok(sp === repo, '关掉再打开：回到项目目录: ' + sp);
  // 4. 终端换到别的目录 (不是仓库)，右边栏还显示着原来的：打开文件面板 → 新目录，右边栏也跟着换，两边一样
  await closeSf();
  k.kill(); k = runIn(other); await wait(300);
  ok(await rbRoot() === repo, '终端换了目录、还没打开文件面板：右边栏还是原来的目录 (不会自己刷新)');
  await openSf();
  sp = await waitPath(other);
  const rb = await waitRb(other);
  await p.waitForSelector(`${RB} .pf-row[data-rel="only-other.txt"]`, { timeout: 8000 }).catch(() => {});
  ok(sp === other && rb === other && (await names()).includes('only-other.txt') && await p.locator(`${RB} .pf-row[data-rel="only-other.txt"]`).count() === 1
    && await p.textContent(`${RB} .rb-src`) === '终端所在的目录',
  `终端换了目录：打开文件面板就在新目录，右边栏也换过去了，两边一样: ${sp} / ${rb}`);
  // 5. 右边栏手动填了项目目录：文件面板打开也在那里；清空 (自动) 后回到自动找的目录
  await p.fill(`${RB} .rb-dir input`, repo); await p.press(`${RB} .rb-dir input`, 'Enter');
  await p.waitForSelector(`${RB} .pf-row[data-rel="a.txt"]`, { timeout: 8000 }).catch(() => {});
  await closeSf(); await openSf();
  sp = await waitPath(repo);
  ok(sp === repo && await p.textContent(`${RB} .rb-src`) === '手动指定', '右边栏手动指定了项目目录：文件面板打开也在那里: ' + sp);
  await p.fill(`${RB} .rb-dir input`, ''); await p.press(`${RB} .rb-dir input`, 'Enter');
  await p.waitForSelector(`${RB} .pf-row[data-rel="only-other.txt"]`, { timeout: 8000 }).catch(() => {});
  await closeSf(); await openSf();
  sp = await waitPath(other);
  ok(sp === other && await rbRoot() === other, '清空手动目录 (自动)：文件面板、右边栏都回到自动找的目录: ' + sp);
  // 6. 主机慢 (找项目目录要 1.5 秒)：打开后马上自己输了路径回车，找到项目目录后不把它顶掉
  await closeSf();
  execDelay = 1500;
  await p.click('#btnSftp'); await wait(200);
  await p.fill(`${SF} .path`, home); await p.press(`${SF} .path`, 'Enter');
  await wait(2500);
  sp = await sfPath();
  ok(sp === home && (await names()).includes('in-home.txt'), '找项目目录的过程中自己输了路径：不被项目目录顶掉: ' + sp);
  // 打开马上又关掉：找到项目目录后面板不会自己再出来
  await closeSf();
  await p.click('#btnSftp'); await wait(150); await p.click(`${SF} [data-a=close]`);
  await wait(2500);
  ok(await p.locator(SF).count() === 0 && !(await p.evaluate(() => document.getElementById('btnSftp').classList.contains('on'))), '打开马上又关掉：找到项目目录后面板不会自己再出来');
  // 慢的时候打开：先显示「加载中…」，找到后到项目目录
  await p.click('#btnSftp'); await wait(300);
  const loading = await p.textContent(`${SF} .sftp-list`);
  sp = await waitPath(other);
  ok(/加载中/.test(loading) && sp === other, `主机慢：先显示「加载中…」，找到后到项目目录: ${JSON.stringify(loading)} → ${sp}`);
  execDelay = 0;
  await closeSf();

  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await browser.close();
  for (const x of kids) x.kill();
  fs.rmSync(home, { recursive: true, force: true });
});
