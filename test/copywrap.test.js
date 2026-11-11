'use strict';
// 手机复制面板：程序自己按屏幕宽度折的行 (Claude Code 写的是真换行，终端不知道是连着的) 复制时接回去。
// 假主机按终端的列数，照 Claude Code 的折法 (测试机上看过真的 Claude Code 2.1 在 44 列下的输出) 输出：
// 一个词一行放不下才在最右边切开、续行缩进和这一段开头一样 (列表项多出「- 」的宽度，引用带着「▎ 」)，别的在空格处折
const { BASE, ok, wait, launch, hostKey } = require('./helpers');
const { webkit, devices } = require('playwright-core');
const { cellWidth } = require('../public/cellwidth');
const { Server } = require('ssh2');

const cells = (s) => [...s].reduce((n, c) => n + cellWidth(c), 0);
// 照 wrap-ansi (hard) 的折法：放得下的词接在后面，放不下换行；比一行还长的词从这一行剩下的地方开始，按格切开
function wrap(text, width) {
  const rows = [''];
  let w = 0;
  for (const word of text.split(' ')) {
    const ww = cells(word);
    if (w && w + 1 + ww <= width) { rows[rows.length - 1] += ' ' + word; w += 1 + ww; continue; }
    if (ww <= width) { if (w) rows.push(''); rows[rows.length - 1] = word; w = ww; continue; }
    if (w && w + 2 <= width) { rows[rows.length - 1] += ' '; w++; } else if (w) { rows.push(''); w = 0; }
    for (const ch of word) {
      if (w + cellWidth(ch) > width) { rows.push(''); w = 0; }
      rows[rows.length - 1] += ch;
      w += cellWidth(ch);
    }
  }
  return rows;
}
// 一段：第一行前面是 first，续行前面是 cont
const para = (cols, first, cont, text) => wrap(text, cols - cells(first)).map((r, i) => (i ? cont : first) + r);

const URL1 = 'https://github.com/example-user/example-repo/blob/main/public/app/60-copy-panel.js?plain=1#L120-L140';
const URL2 = 'https://example.com/a/very/long/path/that/does/not/fit/on/one/line?query=string&x=1';
const PATH = '/data/workspace/some/very/long/directory/name/that/keeps/going/file.txt';
const CMD = 'curl -fsSL https://example.com/install/script/with/a/very/long/path/that/keeps/going/and/going/setup.sh | bash';
const ZH = '这是一段比较长的中文说明用来看在窄屏上怎样把长句子切成几行复制出来的时候是不是每一行都带着换行和前面的缩进';
const QZ = '引用里的一段很长很长的文字看看引用折行之后每一行前面是什么样子还要再长一点才能折成两行以上';

// 正好写满一行 (c 格) 的英文，切在空格处
function enRow(c) {
  const words = [];
  for (let w = 0, i = 0; ; i++) { const x = ['how', 'Claude', 'wraps', 'words', 'at', 'the', 'edge'][i % 7]; if (w + (w ? 1 : 0) + x.length > c - 2) break; words.push(x); w += (w ? 1 : 0) + x.length; }
  const en = words.join(' ');
  return en + 'x'.repeat(c - 2 - en.length); // 补到正好写满
}

let cols = 0, sent = null;
function content(c) {
  const out = [];
  const add = (rows) => { out.push(...rows, ''); };
  // 1. 「下面是链接：」后面另起一行的网址：网址接成一整行，前面的换行不能去掉
  add([...para(c, '● ', '  ', '下面是链接：'), ...para(c, '  ', '  ', URL1)]);
  // 2. 中文长句 (中间没有空格)：写满一行就切
  add(para(c, '  ', '  ', ZH));
  // 3. 中文里夹着英文单词：英文单词后面那段中文放不下，在空格处折过去 (补回空格)
  const fill = '中'.repeat(Math.floor((c - 2 - 6) / 2)), mixed = `${fill} Code 在窄屏上怎样把长句子切成几行`;
  add(para(c, '  ', '  ', mixed));
  // 4. 列表项里的网址 (续行缩进 4 格)、5. 引用 (续行带着「▎ 」)、6. 句子中间的长路径、7. 长命令
  add(para(c, '  - ', '    ', '第二项 ' + URL2));
  add(para(c, '  ▎ ', '  ▎ ', QZ));
  add(para(c, '  ', '  ', '路径 ' + PATH));
  add(para(c, '  ', '  ', CMD));
  // 8. 正好写满一行的英文 (切在空格处)：不接 (接上会少一个空格)
  add(['  ' + enRow(c), '  a narrow terminal screen.']);
  // 9. 写满一行的中文注释后面跟着命令：不接
  add(['  # ' + '安'.repeat(Math.floor((c - 4) / 2)), '  npm install']);
  // 10. 分隔线、11. 一整行等号：不接
  add(['─'.repeat(c), '❯ hi']);
  add(['='.repeat(c), 'next']);
  // 12. 各种长度的续行 (第一行写满、第二行 3 ~ c 格)：面板比终端窄时 (手机上常见)，续行要和整行一样切 (见 gridView 的 pend)，
  //     以前先去掉缩进再切，有的续行少切一段，后面的行整体偏、长按定位不对，续行最右边几格还被挡住
  for (let n = 3; n <= c; n++) add(para(c, '  ', '  ', 'https://example.com/' + 'p'.repeat(c + n - 24)));
  // 最后再来一遍网址 (长按的时候要在屏幕上，下面再垫几行，不在最底下：面板里太靠下的行停不到手指那么低)
  add(para(c, '  ', '  ', URL1));
  for (let i = 1; i <= 10; i++) out.push(`  第 ${i} 行`);
  return out;
}

new Server({ hostKeys: [hostKey()] }, (conn) => {
  conn.on('authentication', (ctx) => ctx.accept());
  conn.on('ready', () => conn.on('session', (acc) => {
    const s = acc();
    let st = null, timer = 0;
    // 终端大小定下来 (0.8 秒没再变) 才按它的列数输出
    const later = () => { clearTimeout(timer); timer = setTimeout(() => { if (!st) return; sent = cols; st.write('\x1b[2J\x1b[3J\x1b[H' + content(cols).join('\r\n') + '\r\n$ '); }, 800); };
    s.on('pty', (a, r, info) => { cols = info.cols; a(); });
    s.on('window-change', (a, r, info) => { cols = info.cols; a && a(); later(); });
    s.on('shell', (a) => { st = a(); later(); });
  }));
}).listen(2375, '127.0.0.1');

async function check(engine, device) {
  const browser = engine ? await engine.launch() : await launch();
  const ctx = await browser.newContext({ ...devices[device] });
  // 终端用 DOM 画 (不用 WebGL)，测试才读得出屏幕上的字
  await ctx.addInitScript(() => { const g = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (t, ...a) { return /webgl/.test(t) ? null : g.call(this, t, ...a); }; });
  const m = await ctx.newPage(); const errors = []; m.on('pageerror', (e) => errors.push(e.message));
  await m.goto(BASE + '/'); await m.waitForSelector('#app:not(.hidden)');
  await m.tap('#btnToggle'); await m.locator('.host', { hasText: 'W' }).first().tap();
  for (let i = 0; i < 40 && !(sent && await m.evaluate(() => /\$\s*$/.test(document.querySelector('.term.active .xterm-rows')?.textContent.trimEnd() || ''))); i++) await wait(250);
  await wait(300);
  ok(sent > 20, `${device}：终端 ${sent} 列 (按这个列数折的行)`);
  await m.locator('.mkeys button[data-k=copy]').tap(); await wait(500);
  // shown：面板里显示的每一行 (面板放不下终端那么多格时，长行还会再切开显示，那种切口不算)
  const r = await m.evaluate(() => {
    const p = document.getElementById('copyText'), q = p.cloneNode(true);
    q.querySelectorAll('.ls-wrap:not([data-j])').forEach((x) => x.remove());
    return { all: p.lsCopy, shown: q.textContent };
  });
  const all = r.all || '';
  const has = (s) => all.includes(s);
  const c = sent;
  ok(has('● 下面是链接：\n  ' + URL1 + '\n'), `${device}：另起一行的长网址接成一整行，「下面是链接：」后面的换行还在`);
  ok(has('  ' + ZH + '\n'), `${device}：中文长句接成一整行`);
  ok(has(`  ${'中'.repeat(Math.floor((c - 2 - 6) / 2))} Code 在窄屏上怎样把长句子切成几行\n`), `${device}：中文里夹着英文单词、在空格处折的，补回空格接上`);
  ok(has('  - 第二项 ' + URL2 + '\n'), `${device}：列表项里的网址接上 (续行的 4 格缩进去掉)`);
  ok(has('  ▎ ' + QZ + '\n'), `${device}：引用接上 (续行的「▎ 」去掉)`);
  ok(has('  路径 ' + PATH + '\n') && has('  ' + CMD + '\n'), `${device}：句子中间的长路径、长命令接上`);
  ok(has('  ' + enRow(c) + '\n  a narrow terminal screen.'), `${device}：正好写满一行的英文不接`);
  ok(/安\n {2}npm install/.test(all), `${device}：写满一行的中文注释后面的命令不接`);
  ok(has('─'.repeat(c) + '\n❯ hi') && has('='.repeat(c) + '\nnext'), `${device}：分隔线、一整行等号后面的换行还在`);
  // 面板里照终端的样子显示：每行和终端一样 (网址照样切成几行)
  const rows = r.shown.split('\n');
  const urlRows = para(c, '  ', '  ', URL1);
  ok(urlRows.length >= 2 && urlRows.every((u) => rows.includes(u)), `${device}：面板里照终端的样子显示 (网址照样是 ${urlRows.length} 行)`);
  // 面板里每一行都放得下 (续行最右边不被挡住)，显示的行数和换算行号时按原文数的一样 (每行按面板放得下的格数切，框线行不切)
  const lay = await m.evaluate(() => { const p = document.getElementById('copyText'); return { cols: p.lsCols, text: p.lsText, shown: p.textContent }; });
  const segs = (row) => { if (/[\u2500-\u257f]/.test(row)) return 1; let n = 1, w = 0; for (const ch of row) { const cw = cellWidth(ch); if (cw && w + cw > lay.cols) { n++; w = 0; } w += cw; } return n; };
  const want = lay.text.split('\n').reduce((n, row) => n + segs(row), 0), got = lay.shown.split('\n');
  const wide = got.filter((l) => !/[\u2500-\u257f]/.test(l) && cells(l) > lay.cols);
  ok(got.length === want && !wide.length, `${device}：面板 ${lay.cols} 格 (终端 ${c} 列)，显示 ${got.length} 行、按原文数是 ${want} 行，放不下的行 ${wide.length} 个 ${wide.slice(0, 2).join(' | ')}`);
  // 选中网址那几行复制 (系统菜单的「拷贝」)：一整条网址
  const sel = await m.evaluate(() => {
    const p = document.getElementById('copyText');
    const w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    let n, start = null, end = null;
    while ((n = w.nextNode())) {
      if (!start && n.data.includes('https://github.com/')) start = [n, n.data.indexOf('https://github.com/')];
      if (start && n.data.includes('L120-L140')) { end = [n, n.data.indexOf('L120-L140') + 9]; break; }
    }
    if (!start || !end) return null;
    const rg = document.createRange(); rg.setStart(...start); rg.setEnd(...end);
    const s = getSelection(); s.removeAllRanges(); s.addRange(rg);
    const shown = s.toString();
    let dt = null;
    try { dt = new DataTransfer(); } catch {}
    const e = new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true });
    p.dispatchEvent(e);
    return { shown, copied: dt ? dt.getData('text/plain') : null };
  });
  ok(sel && sel.shown.includes('\n') && (sel.copied === null || sel.copied === URL1), `${device}：选中切开的网址复制出来是一整条 (${sel?.copied === null ? '这个浏览器造不出剪贴板数据，只看了选中' : sel?.copied})`);
  await m.evaluate(() => { getSelection().removeAllRanges(); document.getElementById('copyText').blur(); });
  await m.tap('#copyClose'); await wait(300);
  // 长按网址的最后一行：复制面板里手指处还是这一行 (续行开头的缩进包进了接回去的换行里，定位不能乱)
  const sb = await m.locator('.term.active .xterm-screen').boundingBox();
  const termRows = await m.evaluate(() => [...document.querySelectorAll('.term.active .xterm-rows > div')].map((d) => d.textContent.replace(/\u00a0/g, ' ').trimEnd()));
  const tail = urlRows[urlRows.length - 1], at = termRows.lastIndexOf(tail);
  if (at >= 0) {
    const y = Math.round(sb.y + (at + 0.5) * (sb.height / termRows.length));
    const cdp = engine ? null : await ctx.newCDPSession(m);
    if (cdp) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: sb.x + 60, y }] }); await wait(700);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await wait(800);
      const line = await m.evaluate((y) => {
        const pre = document.getElementById('copyText'), x = pre.getBoundingClientRect().left + 20;
        const rg = document.caretRangeFromPoint(x, y), r = document.createRange();
        if (!rg || !pre.contains(rg.startContainer)) return '';
        r.setStart(pre, 0); r.setEnd(rg.startContainer, rg.startOffset);
        return pre.textContent.split('\n')[(r.toString().match(/\n/g) || []).length];
      }, y);
      ok(line === tail, `${device}：长按网址的最后一行，复制面板里手指处还是这一行 (「${line}」)`);
      await m.tap('#copyClose'); await wait(300);
    }
  } else ok(false, `${device}：终端屏幕上找不到网址的最后一行 ${JSON.stringify(termRows.slice(-16))}`);
  ok(errors.length === 0, `${device}：无页面错误 ${errors.join('; ')}`);
  await browser.close();
}

(async () => {
  await fetch(BASE + '/api/hosts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'W', host: '127.0.0.1', port: 2375, username: 'u', password: 'x' }) });
  await check(null, 'Pixel 7');
  sent = null;
  await check(webkit, 'iPhone 13');
  process.exit();
})().catch((e) => { console.error(e); process.exit(1); });
