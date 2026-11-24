'use strict';
// 复制面板的代码块「复制」按钮 (60-copy-panel.js 的 placeCodeBlocks、lib/code-blocks.js)：Claude Code 在窄屏上把长命令
// 按屏幕宽度在空格处折成几行 (真换行)、续行前面只带回复的两格缩进 (测试机上看过真的 Claude Code 2.1.319 在 44 列下的样子)，
// 从屏幕上复制出来执行就出错。服务端从会话文件 (~/.claude/projects/<项目目录>/<对话号>.jsonl，SFTP 读) 拿回复的代码块原文，
// 网页把它和屏幕上的几行对上 (去掉空白后一样)，在代码块上面放按钮，点了复制原文；手动选中整段再「复制选中」也给原文。
// 这个标签以前聊过的对话 (退出了、换了对话，屏幕上还留着) 也认；会话文件不在项目目录下时挨个目录找
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Server, utils: { sftp: { STATUS_CODE } } } = require('ssh2');
const { webkit, devices } = require('playwright-core');
const { BASE, ok, wait, run, launch, hostKey, addHost } = require('./helpers');
const { cellWidth } = require('../public/cellwidth');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-cb-')));
fs.mkdirSync(path.join(home, '.ssh-web'), { recursive: true });
fs.writeFileSync(path.join(home, '.ssh-web', 'hook.sh'), '#!/bin/sh\n'); // 装了钩子
const PROJ = '/home/demo/proj';
const S_OLD = '11111111-2222-3333-4444-555555555555', S_NEW = '66666666-7777-8888-9999-000000000000';

const B_OLD = 'echo old-conversation-block && ls -la /var/log/some/directory/that/is/long';
const B1 = 'sudo apt-get update && sudo apt-get install -y --no-install-recommends ca-certificates curl gnupg lsb-release';
const B2 = 'sudo docker run -d --name test-container \\\n  --restart unless-stopped \\\n  -p 8080:80 -v /data/workspace/test:/data \\\n  nginx:latest';
const B3 = "cat <<'EOT' | sudo tee /etc/apt/apt.conf.d/99example >/dev/null\nAPT::Sandbox::User \"root\";\n\nEOT";
const fence = (code) => '```bash\n' + code + '\n```';
const L = (o) => JSON.stringify(o);
const conv = (id, text) => [
  L({ type: 'user', sessionId: id, message: { role: 'user', content: '帮我装一下' } }),
  L({ type: 'assistant', sessionId: id, message: { id: 'm1', role: 'assistant', content: [{ type: 'thinking', thinking: '```\n思考里的不算\n```' }] } }),
  L({ type: 'assistant', sessionId: id, message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text }] } }),
].join('\n') + '\n';
// 新的对话在项目目录下 (按目录直接找到)；旧的放在别的目录下 (按目录找不到，挨个目录找)
fs.mkdirSync(path.join(home, '.claude/projects/-home-demo-proj'), { recursive: true });
fs.mkdirSync(path.join(home, '.claude/projects/-home-demo-other'), { recursive: true });
fs.writeFileSync(path.join(home, '.claude/projects/-home-demo-proj', S_NEW + '.jsonl'),
  conv(S_NEW, `运行下面的命令：\n\n${fence(B1)}\n\n多行的：\n\n${fence(B2)}\n\n写配置文件：\n\n${fence(B3)}\n`));
fs.writeFileSync(path.join(home, '.claude/projects/-home-demo-other', S_OLD + '.jsonl'), conv(S_OLD, `以前的对话：\n\n${fence(B_OLD)}\n`));

// ---- 照 Claude Code 的样子画：回复两格缩进，代码行按屏幕宽度在空格处折开，续行只带回复的缩进；放不下的长词按格切开
const cells = (s) => [...s].reduce((n, c) => n + cellWidth(c), 0);
function wrapCode(line, cols) {
  const ind = /^ */.exec(line)[0], rows = [];
  let cur = '  ' + ind, w = cells(cur), fresh = true;
  for (const word of line.slice(ind.length).split(' ')) {
    const ww = cells(word);
    if (!fresh && w + 1 + ww <= cols) { cur += ' ' + word; w += 1 + ww; continue; }
    if (!fresh) { rows.push(cur); cur = '  '; w = 2; }
    fresh = false;
    for (const ch of word) { if (w + cellWidth(ch) > cols) { rows.push(cur); cur = '  '; w = 2; } cur += ch; w += cellWidth(ch); }
  }
  rows.push(cur);
  return rows;
}
const code = (c, cols) => c.split('\n').flatMap((l) => (l ? wrapCode(l, cols) : ['']));
const screen = (cols) => [
  '● 以前的对话：', '', ...code(B_OLD, cols), '',
  '❯ 帮我装一下', '',
  '● 运行下面的命令：', '', ...code(B1, cols), '',
  '  多行的：', '', ...code(B2, cols), '',
  '  写配置文件：', '', ...code(B3, cols), '',
  '  屏幕上有、记录里没有的代码：', '', '  echo not-in-transcript', '',
  '$ ',
];

// ---- 模拟主机：shell 照列数画上面的屏幕；exec 只认读钩子事件的 tail；SFTP 在 home 下
let cols = 80, tailCh = null;
new Server({ hostKeys: [hostKey()] }, (conn) => {
  conn.on('authentication', (ctx) => ctx.accept());
  conn.on('ready', () => conn.on('session', (acc) => {
    const s = acc();
    let st = null, timer = 0;
    const later = () => { clearTimeout(timer); timer = setTimeout(() => st && st.write('\x1b[2J\x1b[3J\x1b[H' + screen(cols).join('\r\n')), 600); };
    s.on('pty', (a, r, info) => { cols = info.cols; a(); });
    s.on('window-change', (a, r, info) => { cols = info.cols; a && a(); later(); });
    s.on('shell', (a) => { st = a(); later(); });
    s.on('exec', (a, r, info) => {
      const ch = a();
      if (info.command.includes('tail -n 0 -F')) { tailCh = ch; ch.write('SSHWEB_HOOKS=1\n'); return; }
      ch.exit(1); ch.end();
    });
    s.on('sftp', (accept) => {
      const sf = accept();
      const hs = new Map(); let next = 1;
      const abs = (p) => path.resolve(home, p);
      const handle = (v) => { const h = Buffer.alloc(4); h.writeUInt32BE(next); hs.set(next++, v); return h; };
      const get = (h) => hs.get(h.readUInt32BE());
      const err = (id, e) => sf.status(id, e && e.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE);
      const attrs = (st) => ({ mode: st.mode, uid: 0, gid: 0, size: st.size, atime: st.atimeMs / 1000 | 0, mtime: st.mtimeMs / 1000 | 0 });
      sf.on('REALPATH', (id, p) => { const x = abs(p); sf.name(id, [{ filename: x, longname: x, attrs: {} }]); });
      sf.on('STAT', (id, p) => { try { sf.attrs(id, attrs(fs.statSync(abs(p)))); } catch (e) { err(id, e); } });
      sf.on('LSTAT', (id, p) => { try { sf.attrs(id, attrs(fs.lstatSync(abs(p)))); } catch (e) { err(id, e); } });
      sf.on('OPENDIR', (id, p) => { try { sf.handle(id, handle({ dir: abs(p), list: fs.readdirSync(abs(p)), done: false })); } catch (e) { err(id, e); } });
      sf.on('READDIR', (id, h) => {
        const d = get(h);
        if (!d || d.done) return sf.status(id, STATUS_CODE.EOF);
        d.done = true;
        sf.name(id, d.list.map((n) => ({ filename: n, longname: n, attrs: attrs(fs.statSync(path.join(d.dir, n))) })));
      });
      sf.on('OPEN', (id, p) => { try { sf.handle(id, handle({ fd: fs.openSync(abs(p), 'r') })); } catch (e) { err(id, e); } });
      sf.on('READ', (id, h, off, len) => { const buf = Buffer.alloc(len); const n = fs.readSync(get(h).fd, buf, 0, len, off); if (!n) return sf.status(id, STATUS_CODE.EOF); sf.data(id, buf.subarray(0, n)); });
      sf.on('CLOSE', (id, h) => { const f = get(h); if (f && f.fd != null) fs.closeSync(f.fd); hs.delete(h.readUInt32BE()); sf.status(id, STATUS_CODE.OK); });
    });
  }));
}).listen(2376, '127.0.0.1');

// 记下网页复制了什么 (剪贴板接口换成记录)
const SPY = () => {
  const w = async (t) => { window.__copied = t; };
  try { if (navigator.clipboard) navigator.clipboard.writeText = w; else Object.defineProperty(navigator, 'clipboard', { value: { writeText: w } }); } catch {}
  const g = HTMLCanvasElement.prototype.getContext; // 终端用 DOM 画 (不用 WebGL)，测试才读得出屏幕上的字
  HTMLCanvasElement.prototype.getContext = function (t, ...a) { return /webgl/.test(t) ? null : g.call(this, t, ...a); };
};

async function check(engine, device, first) {
  const browser = engine ? await engine.launch() : await launch();
  const ctx = await browser.newContext({ ...devices[device] });
  await ctx.addInitScript(SPY);
  const m = await ctx.newPage(); const errors = []; m.on('pageerror', (e) => errors.push(e.message));
  await m.goto(BASE + '/'); await m.waitForSelector('#app:not(.hidden)');
  const before = new Set((await (await fetch(BASE + '/api/sessions')).json()).map((x) => x.id));
  await m.tap('#btnToggle'); await m.locator('.host', { hasText: 'CB' }).first().tap(); // 每台设备开自己的标签 (别人的标签是锁着的)
  for (let i = 0; i < 40 && !(await m.evaluate(() => /\$\s*$/.test(document.querySelector('.term.active .xterm-rows')?.textContent.trimEnd() || ''))); i++) await wait(250);
  await wait(800);
  let emit;
  {
    // 钩子：这个标签先聊了旧对话 (退出了)，又开了新对话
    for (let i = 0; i < 40 && !tailCh; i++) await wait(250);
    const sid = (await (await fetch(BASE + '/api/sessions')).json()).find((x) => !before.has(x.id) && x.status === 'connected')?.id;
    emit = (ev) => tailCh.write(JSON.stringify({ v: 1, t: 1, tabs: sid, pane: '', ...ev }) + '\n');
    emit({ hook_event_name: 'SessionStart', session_id: S_OLD, proj: PROJ, cwd: PROJ, source: 'startup' }); await wait(300);
    emit({ hook_event_name: 'SessionEnd', session_id: S_OLD, reason: 'prompt_input_exit' }); await wait(300);
    emit({ hook_event_name: 'SessionStart', session_id: S_NEW, proj: PROJ, cwd: PROJ, source: 'startup' }); await wait(500);
    const r = await (await fetch(BASE + '/api/agent-sessions/code-blocks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sid }) })).json();
    const got = (r.blocks || []).map((b) => b.code);
    if (first) ok(JSON.stringify(got) === JSON.stringify([B_OLD, B1, B2, B3]) && r.blocks.every((b) => b.lang === 'bash'),
      '服务端：从会话文件读出代码块原文 (旧对话在别的目录下也找到了，思考里的不算)，旧的在前: ' + JSON.stringify(got).slice(0, 200));
  }
  ok(B1.length + 2 > cols && code(B1, cols).length >= 2, `${device}：终端 ${cols} 列，长命令在屏幕上折成了 ${code(B1, cols).length} 行`);
  await m.locator('.mkeys button[data-k=copy]').tap();
  for (let i = 0; i < 30 && !(await m.$('#copyText .cp-blk')); i++) await wait(200);
  await wait(400);
  // 每个按钮在哪：对上的代码块第一行上面那一行 (空行)
  const lay = await m.evaluate((firsts) => {
    const p = document.getElementById('copyText');
    const btns = [...p.querySelectorAll('.cp-blk')].map((b) => ({ k: +b.dataset.k, top: b.getBoundingClientRect().top, bottom: b.getBoundingClientRect().bottom, text: b.textContent }));
    // 代码块第一行的字在面板里的位置
    const w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT), at = [];
    let n;
    const want = [...firsts];
    while ((n = w.nextNode()) && want.length) {
      const i = n.data.indexOf(want[0]);
      if (i < 0) continue;
      const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 1);
      at.push(r.getBoundingClientRect().top); want.shift();
    }
    return { btns, at, hits: p._hits.map((h) => h.code), lh: parseFloat(p.style.lineHeight) };
  }, [B_OLD, B1, B2, B3].map((c) => c.split(' ')[0] + ' ' + c.split(' ')[1]));
  ok(lay.btns.length === 4 && JSON.stringify(lay.hits) === JSON.stringify([B_OLD, B1, B2, B3]),
    `${device}：屏幕上对上了 4 个代码块 (以前的对话也算；屏幕上有、记录里没有的不放): ${lay.btns.length} 个按钮`);
  const placed = lay.btns.every((b, i) => lay.at[i] != null && b.bottom <= lay.at[i] + 2 && lay.at[i] - b.top < lay.lh * 1.6);
  ok(placed && lay.btns.every((b) => b.text === ''), `${device}：按钮在每个代码块上面那一行 (空行)，不挡代码；按钮里没有字 (不混进复制的内容) ${JSON.stringify(lay.btns.map((b, i) => [Math.round(b.top), Math.round(lay.at[i])]))}`);
  await m.screenshot({ path: require('./helpers').shot(`copyblock-${device.replace(/\s/g, '')}.png`) });
  // 手机上面板和终端一样大：字号、行高同终端，一行放得下终端那么多列 (以前 12px、行距 1.45 倍、两边留边距，比终端小一圈)
  const sz = await m.evaluate(() => {
    const p = document.getElementById('copyText'), t = document.querySelector('.term.active .xterm-rows'), row = t.firstElementChild;
    return { pf: parseFloat(p.style.fontSize), tf: parseFloat(getComputedStyle(t).fontSize), plh: parseFloat(p.style.lineHeight), th: row.getBoundingClientRect().height,
      cols: p.lsCols, pl: p.getBoundingClientRect().left + parseFloat(getComputedStyle(p).paddingLeft), tl: t.getBoundingClientRect().left };
  });
  ok(sz.pf === sz.tf && Math.abs(sz.plh - sz.th) <= 1 && sz.cols === cols && Math.abs(sz.pl - sz.tl) <= 1,
    `${device}：复制面板和终端一样大 (字 ${sz.pf}/${sz.tf}px，行高 ${sz.plh}/${Math.round(sz.th)}px，${sz.cols}/${cols} 列，左边 ${Math.round(sz.pl)}/${Math.round(sz.tl)}px)`);

  // 点按钮：复制原文 (一整行的长命令、行尾 \ 都在原来的地方、heredoc 的 EOT 前面没有空格)
  for (const [k, want, what] of [[1, B1, '长命令是一整行'], [2, B2, '多行命令的 \\ 都在原来的行尾'], [3, B3, 'heredoc 的结束标记前面没有空格、中间的空行还在']]) {
    await m.evaluate(() => { window.__copied = null; });
    await m.locator(`#copyText .cp-blk[data-k="${k}"]`).tap(); await wait(400);
    const c = await m.evaluate(() => window.__copied);
    ok(c === want, `${device}：点第 ${k + 1} 个按钮复制原文，${what}: ${JSON.stringify(c).slice(0, 120)}`);
  }
  const toast = await m.textContent('#copyToast');
  const done = await m.evaluate(() => getComputedStyle(document.querySelector('#copyText .cp-blk[data-k="3"]'), '::before').content);
  ok(/已复制这段代码 \(4 行/.test(toast) && /已复制/.test(done), `${device}：提示复制了几行，按钮变成「已复制 ✓」: ${toast} / ${done}`);
  ok(await m.isVisible('#copyPanel') && await m.evaluate(() => document.activeElement?.id !== 'mInput'), `${device}：点按钮不关面板、不弹键盘`);

  // 手动选中整段 (从第一个字到最后一个字) 再「复制选中」：也给原文；选中的跨过按钮时，按钮不混进去
  const selectRange = (from, to) => m.evaluate(([a, b]) => {
    const p = document.getElementById('copyText'), w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    let n, s = null, e = null;
    while ((n = w.nextNode())) {
      if (!s && n.data.includes(a)) s = [n, n.data.indexOf(a)];
      if (s && n.data.includes(b)) e = [n, n.data.lastIndexOf(b) + b.length];
    }
    if (!s || !e) return false;
    const r = document.createRange(); r.setStart(...s); r.setEnd(...e);
    getSelection().removeAllRanges(); getSelection().addRange(r);
    return true;
  }, [from, to]);
  await m.evaluate(() => { window.__copied = null; });
  ok(await selectRange('sudo docker run', 'nginx:latest'), `${device}：选中第 3 段代码`);
  await m.tap('#copySel'); await wait(400);
  ok(await m.evaluate(() => window.__copied) === B2, `${device}：手动选中整段代码再「复制选中」：给原文`);
  await m.evaluate(() => { window.__copied = null; });
  await selectRange('多行的', 'nginx:latest');
  await m.tap('#copySel'); await wait(400);
  const mixed = await m.evaluate(() => window.__copied) || '';
  ok(mixed.startsWith('多行的') && mixed.includes('nginx:latest') && !mixed.includes('复制'), `${device}：选中的不止代码 (从「多行的」开始)：照屏幕上的字复制，跨过的按钮不混进去`);
  // 复制全部：照旧 (屏幕上的字)
  await m.evaluate(() => { window.__copied = null; });
  await m.tap('#copyAll'); await wait(400);
  const all = await m.evaluate(() => window.__copied) || '';
  ok(all.includes('● 运行下面的命令：') && all.includes('echo not-in-transcript'), `${device}：「复制全部」照旧复制屏幕上的全部文字`);

  // ---- 更快：上次拿到的代码块记着，再打开面板时和文字一起摆好按钮 (不等接口)；打开前就先去拿
  const reqs = [];
  m.on('request', (r) => { if (r.url().includes('/api/agent-sessions/code-blocks')) reqs.push(Date.now()); });
  await m.tap('#copyClose'); await wait(300);
  await m.route('**/api/agent-sessions/code-blocks', async (route) => { await wait(3000); await route.continue().catch(() => {}); }); // 接口很慢
  const t0 = Date.now();
  await m.locator('.mkeys button[data-k=copy]').tap();
  for (let i = 0; i < 40 && (await m.$$('#copyText .cp-blk')).length < 4; i++) await wait(25);
  const fast = Date.now() - t0;
  ok(fast < 1000 && (await m.$$('#copyText .cp-blk')).length === 4, `${device}：再打开面板，接口要 3 秒也马上有按钮 (用上次拿到的)：${fast}ms`);
  await m.tap('#copyClose'); await wait(5500); // 等刚才那个慢请求回来 (3 秒)，再过了「刚拿过」的 2 秒
  await m.unroute('**/api/agent-sessions/code-blocks');
  // 按下「复制」还没松手：已经去拿了
  let n0 = reqs.length;
  await m.locator('.mkeys button[data-k=copy]').dispatchEvent('pointerdown'); await wait(300);
  ok(reqs.length > n0, `${device}：按下按键栏的「复制」(还没松手) 就去拿代码块原文`);
  await wait(2500);
  // 长按：按住 0.3 秒 (面板还没开) 就去拿了；滑动的不拿 (只有 Chromium 能用 CDP 模拟触摸)
  const cdp = engine ? null : await ctx.newCDPSession(m);
  if (cdp) {
    const box = await m.locator('.term.active .term-box').boundingBox();
    n0 = reqs.length;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 60, y: box.y + 100 }] }); await wait(300);
    const early = reqs.length > n0 && await m.isHidden('#copyPanel');
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await wait(300);
    ok(early, `${device}：长按 0.3 秒 (面板还没打开) 就去拿代码块原文`);
    await wait(2500); n0 = reqs.length;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 60, y: box.y + 200 }] }); await wait(30);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: box.x + 60, y: box.y + 120 }] }); await wait(300);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await wait(200);
    ok(reqs.length === n0, `${device}：手指滑动不去拿`);
  }
  // Agent 回复完：先拿好
  await wait(2500); n0 = reqs.length;
  emit({ hook_event_name: 'UserPromptSubmit', session_id: S_NEW, prompt: '再来一段' }); await wait(500);
  emit({ hook_event_name: 'Stop', session_id: S_NEW }); await wait(2000);
  ok(reqs.length > n0, `${device}：Agent 回复完 (钩子报 Stop)，先把代码块原文拿好`);
  ok(errors.length === 0, `${device}：无页面错误 ${errors.join('; ')}`);
  await browser.close();
}

run(async () => {
  await addHost('CB', 2376);
  await check(null, 'Pixel 7', true);
  await check(webkit, 'iPhone 13', false);
});
