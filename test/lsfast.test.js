'use strict';
// 手机 / 平板上滑开历史画面要流畅 (v1.86.0)，功能照旧：
// - 输入栏整条往下滑走 (位移，高度不变)，滑的时候终端区域只变一次大小 (以前 0.2 秒里每帧都变，每帧整页重排、重算样式)
// - 前面的历史先留好整段的空位，再分几次生成、放进空位：打开后马上往上翻，翻得过去 (不用停在已有内容的顶上等)，内容和原文一字不差
// - 补上去的块在屏幕外先不排版 (content-visibility)，每块留的高度和真排出来的一样 (iPhone 的 Safari 上差一点画面就跳)
// - 滑到最上面第一行照样画出来；搜索能跳到前面还没排版的块里；手指按住时 (历史还没放进页面) 长按，复制面板照样是整段历史
const { BASE, ok, wait, launch, post, devices, hostKey, waitFor } = require('./helpers');
const { webkit } = require('playwright-core');
const { Server } = require('ssh2');

// 像 Claude Code 输出的 3000 行历史：带颜色 / 粗体 / 背景色、中文、比手机宽的表格、长行、表情
const C = (t, c) => `\x1b[${c}m${t}\x1b[0m`;
const H = [];
for (let i = 1; H.length < 3000; i++) {
  if (i % 40 === 0) {
    H.push('┌──────────────┬──────────────┬────────────────────────────────────────────────────┐');
    H.push(`│ ${C('文件', 1)}         │ ${C('状态', 1)}         │ 说明                                               │`);
    H.push('├──────────────┼──────────────┼────────────────────────────────────────────────────┤');
    for (let r = 0; r < 4; r++) H.push(`│ src/f${i}_${r}.js  │ ${C('已修改', 32)}       │ 把第 ${i} 行附近的判断挪到外面，免得每次都重新算一遍      │`);
    H.push('└──────────────┴──────────────┴────────────────────────────────────────────────────┘');
    continue;
  }
  const k = i % 6;
  if (k === 0) H.push(`${C('●', '38;5;174')} ${C(`我来看一下这个文件里的实现，然后修改第 ${i} 行附近的逻辑`, 1)}${i % 50 === 0 ? ' ✅ 🚀' : ''}`);
  else if (k === 1) H.push(`  ${C('⎿', 90)}  ${C('+', 32)} ${C(`const v${i} = await fetchSomething(${i}); // 读取配置并检查是否有效`, '48;5;22')}`);
  else if (k === 2) H.push(`  ${C('⎿', 90)}  ${C('-', 31)} ${C(`const v${i} = fetchSomethingOld(${i});`, '48;5;52')}`);
  else H.push(`    ${C('line', 36)} ${C(String(i), 33)} 普通输出 ${C('很长的一行 Claude 输出 '.repeat(i % 4 + 1), 90)}`);
}
H.length = 3000;
H[49] = `${C('NEEDLE-EARLY', 35)} 前面的历史里的记号`; // 搜索用：在最前面那几块里 (打开时还没排版)
const hist = H.join('\n') + '\n';
const PLAIN = H.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
let replyDelay = 0; // 历史晚这么多毫秒才回 (模拟远的主机)

new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => {
    const s = acc();
    s.on('pty', (a) => a()); s.on('window-change', (a) => a && a()); s.on('env', (a) => a && a());
    s.on('shell', (a) => {
      const st = a();
      st.on('data', (d) => { const k = String(d); if (k.includes('\x1b[<64;')) st.write('\x1b7\x1b[1;30H\x1b[7m[5/300]\x1b[0m\x1b8'); if (k === 'q') st.write('\x1b7\x1b[1;30H\x1b[K\x1b8'); });
      st.write('\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[H\x1b[2J' + H.slice(-60).join('\r\n') + '\x1b[999;1H\x1b[42m[main] 0:bash*\x1b[K\x1b[0m');
    });
    s.on('exec', (a, r, info) => {
      const ch = a();
      if (info.command.includes('hook.log')) return;
      if (info.command === 'echo %OS%;$env:OS') { ch.write('%OS%\n'); ch.exit(0); ch.end(); return; }
      if (info.command === 'sh') { // 常驻的 sh：读进来的每段脚本执行一次，最后打印结束标记和退出码
        let buf = '';
        ch.on('data', (d) => {
          buf += d;
          let m;
          while ((m = /printf '\\n%s %s\\n' '(\w+)' "\$\?"\n/.exec(buf))) {
            buf = buf.slice(m.index + m[0].length);
            const res = hist + `\n${m[1]} 0\n`;
            const reply = () => {
              for (let i = 0; i < res.length - 12; i += 50000) ch.write(res.slice(i, Math.min(i + 50000, res.length - 12)));
              ch.write(res.slice(-12));
            };
            if (replyDelay) setTimeout(reply, replyDelay); else reply();
          }
        });
        return;
      }
      ch.write(hist); ch.exit(0); ch.end();
    });
  }));
}).listen(2260, '127.0.0.1');

// 历史视图里的文字 (切长行插进去的换行不算)
const domText = () => {
  const pre = document.querySelector('.term.active .ls-body');
  let t = '';
  const w = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) if (!n.parentElement.closest('.ls-wrap')) t += n.data;
  return t;
};
// 先不排版的块：留的高度 = 真排出来的高度 (一块一块让它排出来量)
const heights = () => {
  const pre = document.querySelector('.term.active .ls-body');
  const blocks = [...pre.children].filter((d) => d.style.contentVisibility === 'auto');
  const bad = [];
  let tbl = 0;
  for (const d of blocks) {
    const want = parseFloat(d.style.containIntrinsicBlockSize.split(' ')[1]);
    if (d.querySelector('.ls-tbl')) tbl++;
    d.style.contentVisibility = 'visible';
    const got = d.getBoundingClientRect().height;
    if (!(Math.abs(got - want) <= 0.02)) bad.push(`${want.toFixed(2)}≠${got.toFixed(2)}`);
  }
  return { n: blocks.length, tbl, bad };
};

(async () => {
  await post('/api/hosts', { name: 'LSF', host: '127.0.0.1', port: 2260, username: 'u', password: 'x' });
  const errors = [];
  const openHost = async (p) => {
    await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)'); await wait(800);
    const shut = await p.evaluate(() => { const a = document.getElementById('app'); return a.classList.contains('side-closed') || (!a.classList.contains('side-open') && document.querySelector('.host').getBoundingClientRect().right <= 0); });
    if (shut) { await p.tap('#btnToggle'); await wait(500); }
    await p.locator('.host', { hasText: ':2260' }).first().tap();
    await p.waitForSelector('.term.active .xterm-screen', { timeout: 15000 });
    await wait(2500);
  };
  const viewOpen = (p) => waitFor(p, () => !!document.querySelector('.term.active .ls-body'), null, 8000).then(() => true, () => false);
  const settled = (p) => waitFor(p, (l0) => document.getElementById('app').classList.contains('ls-open') && !!document.querySelector('.term.active .ls-body')?.textContent.startsWith(l0), PLAIN.split('\n')[0], 8000).then(() => true, () => false);

  for (const [who, dev, fakeIphone] of [['安卓手机', 'Pixel 7', false], ['手机 (按 iPhone 的走法)', 'Pixel 7', true], ['平板', 'iPad Pro 11 landscape', false]]) {
    const browser = await launch();
    const ctx = await browser.newContext({ ...devices[dev] });
    // iPhone 的 Safari 不会在上面的内容变高时自己保持画面不动 (scroll anchoring)：网页自己校正，走的是另一条路
    if (fakeIphone) await ctx.addInitScript(() => { const sup = CSS.supports.bind(CSS); CSS.supports = (a, b) => (/overflow-anchor/.test(a) ? false : sup(a, b)); });
    const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push(e.message));
    await openHost(p);
    const cdp = await ctx.newCDPSession(p);
    const box = await p.locator('.term.active .term-box').boundingBox();
    const x = box.x + box.width / 2, y0 = box.y + 120;
    const swipe = async () => {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
      for (let i = 1; i <= 15; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 + i * 20 }] }); await wait(20); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    // 记下：终端区域的高度变化、输入栏滑走时每帧的位置和高度、往历史视图里放了几次
    const record = () => p.evaluate(() => {
      const R = window.__r = { terms: [], bar: [], adds: 0, open: false };
      const terms = document.getElementById('terms'), bar = document.getElementById('mobileBar'), app = document.getElementById('app');
      R.bar0 = Math.round(bar.getBoundingClientRect().height);
      new ResizeObserver(() => { if (R.open && !R.stop) R.terms.push(Math.round(terms.getBoundingClientRect().height)); }).observe(terms);
      const tick = () => { if (app.classList.contains('ls-bar-out')) { const r = bar.getBoundingClientRect(); R.bar.push([Math.round(r.top), Math.round(r.height)]); } if (!R.stop) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      new MutationObserver((ms, ob) => {
        const pre = document.querySelector('.term.active .ls-body');
        if (pre) { ob.disconnect(); R.open = true; const f0 = document.createRange(); f0.selectNodeContents(pre); const fr = f0.cloneContents(); fr.querySelectorAll('.ls-wrap').forEach((e) => e.remove()); R.initLines = (fr.textContent.match(/\n/g) || []).length + 1; new MutationObserver(() => { if (!R.stop) R.adds++; }).observe(pre, { childList: true }); }
      }).observe(document.body, { childList: true, subtree: true });
    });

    // 1. 滑开：输入栏整条往下滑走，终端区域只变一次大小；历史只放进页面一次，内容一字不差
    await record();
    await swipe();
    ok(await viewOpen(p) && await settled(p), `${who}：滑开历史画面，输入栏收完、前面的历史补上了`);
    await wait(800);
    const R = await p.evaluate(() => { window.__r.stop = true; return { ...window.__r, full: Math.round(document.getElementById('terms').getBoundingClientRect().height), barNow: document.getElementById('mobileBar').offsetHeight, out: document.getElementById('app').classList.contains('ls-bar-out') }; });
    ok(R.terms.length <= 1 && (R.terms[0] ?? R.full) === R.full, `${who}：输入栏滑走的时候终端区域只变一次大小 (一下子变到全高 ${R.full}px，以前每帧都变): ${JSON.stringify(R.terms)}`);
    const tops = R.bar.map((b) => b[0]);
    ok(R.bar.length >= 3 && R.bar.every((b) => b[1] === R.bar0) && tops.every((t, i) => !i || t >= tops[i - 1]) && tops[tops.length - 1] > tops[0],
      `${who}：输入栏整条往下滑走 (高度一直是 ${R.bar0}px，不被压扁): ${JSON.stringify(R.bar.slice(0, 12))}`);
    ok(R.barNow === 0 && !R.out, `${who}：滑完输入栏藏起来 (高 ${R.barNow}px)`);
    ok(await p.evaluate(domText) === PLAIN, `${who}：历史视图里的文字和原文一字不差 (分几次生成、放进空位，顺序没乱)`);

    // 2. 搜索前面的记号：跳到还没排版的那块，匹配的字在画面里
    const lazyN = await p.evaluate(() => [...document.querySelectorAll('.term.active .ls-body > div')].filter((d) => d.style.contentVisibility === 'auto').length);
    ok(lazyN >= 20, `${who}：补上去的块在屏幕外先不排版 (${lazyN} 块)`);
    await p.tap('#btnMore'); await p.tap('#btnSearch'); await wait(300);
    await p.fill('.term.active .tsearch input', 'NEEDLE-EARLY'); await p.press('.term.active .tsearch input', 'Enter'); await wait(600);
    const found = await p.evaluate(() => {
      const pre = document.querySelector('.term.active .ls-body'), pr = pre.getBoundingClientRect();
      const w = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = w.nextNode()) && !n.data.includes('NEEDLE-EARLY'));
      const r = document.createRange(); r.selectNodeContents(n); const b = r.getBoundingClientRect();
      return { info: document.querySelector('.term.active .tsearch .ts-info')?.textContent, top: Math.round(b.top - pr.top), h: Math.round(pr.height), w: Math.round(b.width) };
    });
    ok(found.info === '1/1' && found.w > 0 && found.top >= 0 && found.top < found.h, `${who}：搜索前面的记号，跳到那里、匹配的字在画面里: ${JSON.stringify(found)}`);
    await p.press('.term.active .tsearch input', 'Escape'); await wait(300);

    // 3. 滑到最上面：第一行照样画出来 (不是空白)
    await p.evaluate(() => { document.querySelector('.term.active .ls-body').scrollTop = 0; });
    await wait(400);
    const top = await p.evaluate(() => {
      const pre = document.querySelector('.term.active .ls-body'), pr = pre.getBoundingClientRect(), first = pre.firstElementChild;
      const rg = document.caretRangeFromPoint(pr.left + 60, pr.top + 10);
      return { text: rg?.startContainer.nodeType === 3 && first.contains(rg.startContainer), line: first.textContent.split('\n')[0] };
    });
    ok(top.text && top.line === PLAIN.split('\n')[0], `${who}：滑到最上面，第一行画出来了: ${JSON.stringify(top)}`);

    // 4. 每块留的高度和真排出来的一样 (含表格条带)
    const hs = await p.evaluate(heights);
    // 手机上表格比屏幕宽，放进横滑条带 (平板放得下，没有条带)
    ok(hs.n >= 20 && (who === '平板' || hs.tbl > 0) && hs.bad.length === 0, `${who}：先不排版的块留的高度和真排出来的一样 (${hs.n} 块，其中 ${hs.tbl} 块有表格条带；不一样的 ${JSON.stringify(hs.bad.slice(0, 5))})`);

    // 5. 刚打开、手指马上按在历史视图上 (iPhone 上这时先不留空位、不补)，长按出复制面板：照样是整段历史 (没补的当场补完)。
    // 历史晚 0.4 秒才回，打开它的那一下早就松手了；历史视图一出来就按上去 (页面里直接发触摸事件，同一时刻)
    await p.locator('.term.active .ls-close').tap(); await waitFor(p, () => !document.querySelector('.term.active .lscroll'), null, 3000).catch(() => {}); await wait(800);
    await record();
    await p.evaluate(() => {
      new MutationObserver((ms, ob) => {
        const pre = document.querySelector('.term.active .ls-body');
        if (!pre) return;
        ob.disconnect();
        const r = pre.getBoundingClientRect();
        window.__t = new Touch({ identifier: 7, target: pre, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 });
        pre.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [window.__t], targetTouches: [window.__t], changedTouches: [window.__t] }));
      }).observe(document.body, { childList: true, subtree: true });
    });
    replyDelay = 400;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
    for (let i = 1; i <= 5; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 + i * 25 }] }); await wait(16); }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await viewOpen(p);
    replyDelay = 0;
    await wait(1200);
    const cp = await p.evaluate(() => ({ shown: !document.getElementById('copyPanel').classList.contains('hidden'), info: document.getElementById('copyInfo').textContent }));
    ok(cp.shown && cp.info.startsWith('3000 行'), `${who}：刚打开手指就按着、长按，复制面板里是整段历史 (${cp.info})`);
    ok(await p.evaluate(domText) === PLAIN, `${who}：这时历史视图里的文字也和原文一字不差`);
    await p.evaluate(() => { const pre = document.querySelector('.term.active .ls-body'); pre?.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [window.__t] })); });
    await p.tap('#copyClose'); await wait(300);

    // 6. 打开后马上用手指往上翻 (连甩几下)：翻得过一开始放上的那几屏，接着看到更前面的历史，不用停在那儿等 (项目负责人反馈 v1.86.0 要等)。
    // CPU 调慢 4 倍 (接近手机)：测试机太快，不调慢的话手指还没按上去前面的历史就补完了，测不出来
    await p.locator('.term.active .ls-close').tap(); await waitFor(p, () => !document.querySelector('.term.active .lscroll'), null, 3000).catch(() => {}); await wait(800);
    // 历史晚 0.5 秒才回：打开它的那一下已经松手了，历史画面一出来马上按上去往上甩 (同手机上「打开后马上往上翻」)
    await record();
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    replyDelay = 500;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
    for (let i = 1; i <= 5; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 + i * 25 }] }); await wait(16); }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await p.waitForSelector('.term.active .ls-body', { timeout: 8000 });
    replyDelay = 0;
    // 画面最上面那一行是原文的第几行 (切长行插进去的换行不算)；一开始放上的最前面那行是第几行
    const lineNo = () => {
      const pre = document.querySelector('.term.active .ls-body'), r = pre.getBoundingClientRect(), rg = document.caretRangeFromPoint(r.left + 60, r.top + 10);
      if (!rg || !pre.contains(rg.startContainer)) return -1;
      const x = document.createRange(); x.setStart(pre, 0); x.setEnd(rg.startContainer, rg.startOffset);
      const f = x.cloneContents(); f.querySelectorAll('.ls-wrap').forEach((e) => e.remove());
      return (f.textContent.match(/\n/g) || []).length;
    };
    const firstNo = PLAIN.split('\n').length - await p.evaluate(() => window.__r.initLines); // 一开始放上的最前面那行是原文的第几行 (数行数：表格的框线行每张表都一样，不能按文字找)
    const vb = await p.locator('.term.active .ls-body').boundingBox();
    for (let k = 0; k < 5; k++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: vb.x + vb.width / 2, y: vb.y + 80 }] });
      for (let i = 1; i <= 6; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: vb.x + vb.width / 2, y: vb.y + 80 + i * 60 }] }); await wait(16); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await wait(120);
    }
    await wait(600);
    const at = await p.evaluate(lineNo);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    // 要是还得等着补，会停在一开始放上的最前面那行 (以前就是这样)
    ok(firstNo > 0 && at >= 0 && at < firstNo - 20, `${who}：打开后马上往上翻，翻过一开始放上的内容 (从第 ${firstNo + 1} 行开始的)，接着看到前面的 (现在在第 ${at + 1} 行)，不用停下来等`);
    ok(await p.evaluate(domText) === PLAIN, `${who}：翻的时候补上的历史也一字不差`);
    await ctx.close(); await browser.close();
  }

  // Safari 的引擎 (WebKit，模拟 iPhone)：没法模拟手指滑，直接给终端发一下往上的滚轮 (手机上手指滑也是换成滚轮交给终端，
  // 见 57-touch-scroll.js 的 sendWheel) 打开，按手机处理；核对补上去的块留的高度和真排出来的一样
  {
    const browser = await webkit.launch();
    const ctx = await browser.newContext({ ...devices['iPhone 13'] });
    await ctx.addInitScript(() => {
      const g = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (t, ...a) { return /webgl/.test(t) ? null : g.call(this, t, ...a); };
      const mm = window.matchMedia.bind(window);
      window.matchMedia = (q) => (q === '(pointer: coarse)' ? { matches: true, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} } : mm(q));
    });
    const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push('WebKit: ' + e.message));
    await openHost(p);
    const cv = await p.evaluate(() => CSS.supports('content-visibility', 'auto') && CSS.supports('contain-intrinsic-block-size', 'auto 1px'));
    await p.evaluate(() => {
      const t = document.querySelector('.term.active .xterm-screen'), r = t.getBoundingClientRect();
      t.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, deltaMode: WheelEvent.DOM_DELTA_LINE, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true }));
    });
    const opened = await viewOpen(p);
    await waitFor(p, () => document.querySelector('.term.active .ls-body')?.textContent.startsWith('  ⎿'), null, 8000).catch(() => {});
    await wait(500);
    ok(opened && await p.evaluate(domText) === PLAIN, 'iPhone (WebKit)：打开历史画面，文字和原文一字不差');
    // 一下子跳到中间 (搜索跳过去、键盘 Home / End、拖滚动条)：第一帧就画出来。Safari 上先不排版的块本来要到下一帧才排，
    // 跳过去的第一帧闪一下空白 —— 跳完马上截图和过一会儿截图一样才算没闪
    const clip = await p.locator('.term.active .ls-body').boundingBox();
    await p.evaluate(() => { const pre = document.querySelector('.term.active .ls-body'); pre.scrollTop = Math.round(pre.scrollHeight * 0.4); });
    const shot1 = await p.screenshot({ clip }); await wait(600); const shot2 = await p.screenshot({ clip });
    ok(shot1.equals(shot2), `iPhone (WebKit)：一下子跳到中间，第一帧就画出来，不闪空白 (跳完马上截图 ${shot1.length} 字节，过一会儿 ${shot2.length} 字节)`);
    if (cv) {
      const hs = await p.evaluate(heights);
      ok(hs.n >= 20 && hs.tbl > 0 && hs.bad.length === 0, `iPhone (WebKit)：先不排版的块留的高度和真排出来的一样 (${hs.n} 块，其中 ${hs.tbl} 块有表格条带；不一样的 ${JSON.stringify(hs.bad.slice(0, 5))})`);
    } else ok(true, 'iPhone (WebKit)：这个版本的 WebKit 不支持 content-visibility，照以前一次排完 (跳过高度核对)');
    await ctx.close(); await browser.close();
  }

  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  process.exit();
})().catch((e) => { console.error('✘ ' + (e.stack || e)); process.exit(1); });
