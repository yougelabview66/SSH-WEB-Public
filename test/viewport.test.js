'use strict';
// 手机：键盘弹出时输入栏在键盘上方；从后台回来 (键盘在后台收起了) 页面恢复占满屏幕，终端重新算行数
const { Server } = require('ssh2');
const { BASE, ok, wait, shot, launch, addHost, run, hostKey, devices } = require('./helpers');

let rows = 0, resizes = 0; // 主机上终端改大小的次数：每改一次 Claude Code 整屏重画一次
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => {
    const s = acc();
    s.on('pty', (a, r, info) => { rows = info.rows; a(); });
    s.on('window-change', (a, r, info) => { rows = info.rows; resizes++; a && a(); });
    s.on('shell', (a) => { const st = a(); for (let i = 1; i <= 100; i++) st.write(`line ${i}\r\n`); st.write('$ '); });
  }));
}).listen(2267, '127.0.0.1');

// 像 Claude Code 的界面：上面是回答，最下面是输入框 (上下两条线) 和状态行，光标停在输入框那一行 (下面还有两行)；
// 终端变矮后隔 60ms 整屏重画一次 (一整块，同真的 Claude Code 2.1：光标回左上角、逐行擦掉重画；变高不重画，也同它)
let ccRows = 0, ccResizes = 0;
const ccDraw = (st, r) => {
  let o = '\x1b[H\x1b[2J';
  for (let i = 1; i <= r - 4; i++) o += `回答第 ${i} 行\r\n`;
  st.write(o + '────────────\r\n❯ 输入\r\n────────────\r\n  STATUS 状态行\x1b[2A\x1b[5G');
};
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => {
    const s = acc(); let st = null;
    s.on('pty', (a, r, info) => { ccRows = info.rows; a(); });
    s.on('window-change', (a, r, info) => { const redraw = info.rows < ccRows || !ccResizes; ccRows = info.rows; ccResizes++; a && a(); if (st && redraw) setTimeout(() => ccDraw(st, ccRows), 60); }); // 刚连上第一次也画
    s.on('shell', (a) => { st = a(); ccDraw(st, ccRows); });
  }));
}).listen(2268, '127.0.0.1');

run(async () => {
  await addHost('VP', 2267);
  await addHost('CC', 2268);
  const browser = await launch(['--disable-webgl', '--disable-webgl2']); // 用 DOM 画终端：数得出整屏重画了几次
  const ctx = await browser.newContext({ ...devices['Pixel 7'] });
  const m = await ctx.newPage();
  const errors = []; m.on('pageerror', (e) => errors.push(e.message));
  await m.goto(BASE + '/'); await m.waitForSelector('#app:not(.hidden)');
  await m.tap('#btnToggle'); await m.locator('.host', { hasText: 'VP' }).tap(); await wait(1500);
  const layout = () => m.evaluate(() => {
    const app = document.getElementById('app'), bar = document.getElementById('mobileBar').getBoundingClientRect();
    return { style: app.style.height, appH: app.getBoundingClientRect().height, winH: document.documentElement.clientHeight, barBottom: Math.round(bar.bottom) };
  });
  const full = await layout(); const rows0 = rows;
  ok(full.style === '' && Math.abs(full.appH - full.winH) < 2 && Math.abs(full.barBottom - full.winH) < 2, `正常：页面占满屏幕，输入栏在最底下 (${full.appH} / ${full.winH})`);

  // 模拟键盘弹出：光标在输入栏里，可视区域变矮 (光标不在输入框里时键盘不可能开着，见 mobheight 测试)
  await m.evaluate(() => {
    document.getElementById('mInput').focus();
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => 400 });
    window.visualViewport.dispatchEvent(new Event('resize'));
  });
  await wait(500);
  let l = await layout();
  ok(l.style === '400px' && l.barBottom === 400 && rows < rows0, `键盘弹出：页面缩到可视区域 (400px)，输入栏在键盘上方，终端变成 ${rows} 行`);

  // iPhone 主屏幕 App 第一次弹键盘 (项目负责人 2026-11-26「输入法和输入框之间有一大片空白，收好再展开就没有」)：
  // 界面缩好、滚回顶上以后，iOS 晚一步又把页面往上推了一截，只报滚动 —— 马上拉回顶上 (以前不管，输入框下面空出被推上去的那一截)
  const push = (scale) => m.evaluate(async (scale) => {
    const vv = window.visualViewport, orig = window.scrollTo;
    let off = 150, calls = 0;
    Object.defineProperty(vv, 'offsetTop', { configurable: true, get: () => off });
    if (scale) Object.defineProperty(vv, 'scale', { configurable: true, get: () => scale });
    window.scrollTo = (x, y) => { calls++; if (!y) off = 0; };
    vv.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 300)); // 推完 0.1 秒没有新的滚动才拉回
    window.scrollTo = orig; delete vv.offsetTop; delete vv.scale;
    return { off, calls };
  }, scale);
  await wait(800); // 弹键盘后一秒内的几次重量做完
  const p1 = await push();
  l = await layout();
  ok(p1.off === 0 && p1.calls >= 1 && l.style === '400px' && l.barBottom === 400, `键盘开着时 iOS 又把页面往上推了 150px：推完拉回顶上，输入栏还贴着键盘 (${JSON.stringify(p1)})`);
  const p2 = await push(2);
  ok(p2.off === 150 && p2.calls === 0, '双指放大后拖着看 (也是滚动)：不拉回');
  // iOS 晚报键盘高度、不发可视区域变化 (第一次加载中文输入法时键盘又长高了一截)：弹出后一秒内再量几次，跟上
  await m.evaluate(() => { document.getElementById('mInput').blur(); delete window.visualViewport.height; });
  await wait(600);
  ok((await layout()).style === '', '收起键盘：页面恢复占满屏幕');
  await m.evaluate(() => {
    document.getElementById('mInput').focus();
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => 400 });
    window.visualViewport.dispatchEvent(new Event('resize'));
    setTimeout(() => Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => 360 }), 200);
  });
  await wait(1300);
  l = await layout();
  ok(l.style === '360px' && l.barBottom === 360, `键盘高度晚报、没有通知：一秒内再量时跟上 (${l.style}，输入栏底边 ${l.barBottom})`);

  // 弹键盘时跳帧 (项目负责人 2026-11-27「展开输入法的过程中有点跳帧，可能是多次刷新界面、调整输入框的位置」)：
  // 键盘开着、高度没变时，得到焦点后那一秒里的几次重量什么都不做 (以前每次都整屏重画终端、scrollTo)
  const idle = await m.evaluate(async () => {
    const rowsEl = document.querySelector('.term.active .xterm-rows'), orig = window.scrollTo;
    const touched = new Set();
    const mo = new MutationObserver((ms) => { for (const x of ms) { let n = x.target; while (n && n.parentNode !== rowsEl) n = n.parentNode; if (n) touched.add(n); } });
    mo.observe(rowsEl, { childList: true, subtree: true, characterData: true });
    let calls = 0;
    window.scrollTo = () => { calls++; };
    document.getElementById('mInput').dispatchEvent(new FocusEvent('focusin', { bubbles: true })); // 0.1 / 0.3 / 0.6 / 1 秒后再量
    await new Promise((r) => setTimeout(r, 1300));
    mo.disconnect(); window.scrollTo = orig;
    return { rows: rowsEl.children.length, redrawn: touched.size, calls, h: document.getElementById('app').style.height };
  });
  ok(idle.rows > 10 && idle.redrawn <= 2 && idle.calls === 0 && idle.h === '360px',
    `键盘开着、高度没变：得到焦点后的几次重量不整屏重画终端、不滚动 (${idle.redrawn} / ${idle.rows} 行重画过，scrollTo ${idle.calls} 次)`);

  // iOS 推页面是一段动画，一路报滚动：推的过程中不拉回 (以前每报一次拉一次，它接着推，输入框上下抖)，推完拉回一次
  const slow = await m.evaluate(async () => {
    const vv = window.visualViewport, orig = window.scrollTo;
    let off = 0, calls = 0;
    Object.defineProperty(vv, 'offsetTop', { configurable: true, get: () => off });
    window.scrollTo = (x, y) => { calls++; if (!y) off = 0; };
    for (let i = 1; i <= 15; i++) { off = i * 10; vv.dispatchEvent(new Event('scroll')); await new Promise((r) => setTimeout(r, 20)); }
    const during = calls;
    await new Promise((r) => setTimeout(r, 300));
    window.scrollTo = orig; delete vv.offsetTop;
    return { during, total: calls, off };
  });
  ok(slow.during === 0 && slow.total === 1 && slow.off === 0, `iOS 慢慢把页面推上去 (0.3 秒报 15 次滚动)：推的过程中不拉回，推完拉回顶上一次 (${JSON.stringify(slow)})`);

  await m.evaluate(() => {
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => 400 });
    window.visualViewport.dispatchEvent(new Event('resize'));
  });
  await wait(1200);
  // 双指放大、手指没松开 (项目负责人 2026-11-26「画面会出现闪烁，放手就不会」)：iOS 接连报可视区域变大小，
  // 不滚回左上角 (以前每次都 scrollTo(0, 0)、终端整屏重画，画面来回跳)；缩回原大小再照常排
  const zoom = await m.evaluate(async () => {
    const vv = window.visualViewport, orig = window.scrollTo;
    let calls = 0;
    window.scrollTo = () => { calls++; };
    Object.defineProperty(vv, 'scale', { configurable: true, get: () => 2 });
    Object.defineProperty(vv, 'offsetLeft', { configurable: true, get: () => 80 }); // 放大后看的是右下边一块
    Object.defineProperty(vv, 'offsetTop', { configurable: true, get: () => 120 });
    for (let i = 0; i < 5; i++) { vv.dispatchEvent(new Event('resize')); await new Promise((r) => setTimeout(r, 30)); }
    const during = { calls, h: document.getElementById('app').style.height };
    delete vv.scale; delete vv.offsetLeft; delete vv.offsetTop;
    vv.dispatchEvent(new Event('resize'));
    await new Promise((r) => setTimeout(r, 100));
    window.scrollTo = orig;
    return { during, after: { h: document.getElementById('app').style.height } };
  });
  ok(zoom.during.calls === 0 && zoom.during.h === '' && zoom.after.h === '400px',
    `双指放大中可视区域接连变化：不滚回左上角、不当成键盘 (${JSON.stringify(zoom.during)})；缩回原大小照常排回键盘上方 (${JSON.stringify(zoom.after)})`);
  await wait(1200);

  // 键盘高度分两步报 (先报键盘、0.06 秒后中文候选栏又长出来一截)：输入栏马上贴着键盘，终端先整个挪上去、贴着底
  // (Claude Code 的输入框不被挡住)，高度停稳了才改一次行数 —— 主机上只改一次大小 (以前两次，Claude Code 整屏重画两次)
  await m.evaluate(() => { document.getElementById('mInput').blur(); delete window.visualViewport.height; });
  await wait(800);
  const kbShot = () => m.evaluate(() => {
    const scr = document.querySelector('.term.active .xterm-screen').getBoundingClientRect(), bar = document.getElementById('mobileBar').getBoundingClientRect();
    return { h: document.getElementById('app').style.height, bar: Math.round(bar.top), gap: Math.round(bar.top - scr.bottom), tr: document.querySelector('.term.active .xterm').style.translate };
  });
  const z0 = resizes, rowsBefore = rows;
  await m.evaluate(() => {
    document.getElementById('mInput').focus();
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => 440 });
    window.visualViewport.dispatchEvent(new Event('resize'));
  });
  await wait(40);
  const s1 = await kbShot(); const n1 = resizes - z0;
  await m.evaluate(() => {
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => 400 });
    window.visualViewport.dispatchEvent(new Event('resize'));
  });
  await wait(60);
  const s2 = await kbShot(); const n2 = resizes - z0;
  await wait(700);
  const s3 = await kbShot(); const n3 = resizes - z0;
  ok(s1.h === '440px' && s2.h === '400px' && s2.bar === 400 - (await m.evaluate(() => document.getElementById('mobileBar').offsetHeight)),
    `高度分两步报：输入栏每次马上贴着键盘 (${s1.h} → ${s2.h})`);
  ok(s1.tr && s2.tr && s1.gap > -5 && s1.gap < 30 && s2.gap > -5 && s2.gap < 30 && n1 === 0 && n2 === 0,
    `停稳之前终端整个挪上去、贴着输入栏 (挪 ${s1.tr} / ${s2.tr}，终端底边到输入栏 ${s1.gap} / ${s2.gap}px)，还没改主机上的大小 (${n1} / ${n2} 次)`);
  // 终端量高度时把外框上面 4px 的内边距也算进去了 (fit 用外框的整个高度)，有时最后一行往下多出几像素、被外框裁掉，以前就这样 (v1.85.86 同样 -3px)
  ok(n3 === 1 && !s3.tr && s3.gap > -5 && s3.gap < 30 && rows < rowsBefore,
    `停稳以后改一次行数：主机上只改了 ${n3} 次大小 (${rowsBefore} → ${rows} 行)，终端回到原位、底边到输入栏 ${s3.gap}px`);
  // 停稳之前就挪到改完行数以后的位置 (项目负责人 2026-11-27「输入法完全展开之后，还有一个小的下降的动作」)：换上新行数的那一刻字不动
  ok(Math.abs(s2.gap - s3.gap) <= 1, `换上新行数的那一刻终端里的字不上下跳 (停稳前底边到输入栏 ${s2.gap}px，换上后 ${s3.gap}px)`);

  // 模拟在后台时键盘收起了，但浏览器没有通知：可视区域已恢复，页面还停在 400px
  await m.evaluate(() => { delete window.visualViewport.height; });
  l = await layout();
  ok(l.style === '400px', '(模拟) 切到后台再回来：页面还停在键盘弹出时的高度');
  await m.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await wait(800);
  l = await layout();
  ok(l.style === '' && Math.abs(l.appH - l.winH) < 2 && Math.abs(l.barBottom - l.winH) < 2, `回到前台：页面重新占满屏幕，输入栏回到最底下 (${l.appH} / ${l.winH})`);
  ok(rows === rows0, `终端重新算行数并通知服务器：${rows} 行 (和原来 ${rows0} 行一样)`);
  const gap = await m.evaluate(() => {
    const screen = document.querySelector('.term.active .xterm-screen').getBoundingClientRect();
    return Math.round(document.getElementById('mobileBar').getBoundingClientRect().top - screen.bottom);
  });
  ok(gap >= 0 && gap < 30, `终端内容和输入栏之间没有空一大块 (间隔 ${gap}px)`);
  await m.screenshot({ path: shot('viewport.png') });

  // 页面重新获得焦点 (比如从别的 App 切回来) 也会重新算
  await m.evaluate(() => { document.getElementById('app').style.height = '300px'; window.dispatchEvent(new Event('focus')); });
  await wait(800);
  l = await layout();
  ok(l.style === '' && Math.abs(l.appH - l.winH) < 2, '重新获得焦点：同样恢复占满屏幕');

  // 电脑：页面高度一直占满窗口；双指放大页面不会被当成键盘弹出；最小化再恢复 / 改变窗口大小终端跟着调整
  const d = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  d.on('pageerror', (e) => errors.push(e.message));
  await d.goto(BASE + '/'); await d.waitForSelector('.tab'); await wait(1500);
  const dl = () => d.evaluate(() => ({ style: document.getElementById('app').style.height, appH: document.getElementById('app').getBoundingClientRect().height, winH: document.documentElement.clientHeight }));
  let x = await dl();
  ok(x.style === '' && Math.abs(x.appH - x.winH) < 2, '电脑：页面占满窗口，不固定高度');
  await d.evaluate(() => {
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => 400 });
    Object.defineProperty(window.visualViewport, 'scale', { configurable: true, get: () => 2 });
    window.visualViewport.dispatchEvent(new Event('resize'));
  });
  await wait(300); x = await dl();
  ok(x.style === '' && Math.abs(x.appH - x.winH) < 2, '电脑：触控板双指放大页面 (可视区域变小) 不会被当成键盘弹出');
  await d.evaluate(() => { delete window.visualViewport.height; delete window.visualViewport.scale; });
  await d.click('.term.active .owner-notice button'); await wait(500); // 手机先开的 (在用)：电脑锁着，接管后才按电脑排版
  const r0 = rows;
  await d.setViewportSize({ width: 1000, height: 600 }); await wait(600);
  await d.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await wait(800);
  x = await dl();
  ok(x.style === '' && Math.abs(x.appH - 600) < 2 && rows < r0, `电脑：窗口变小 / 恢复显示后，页面和终端跟着调整 (终端 ${r0} → ${rows} 行)`);

  // 手机上弹键盘、终端变矮 (项目负责人 2026-11-27「展开输入法之后终端刷新画面，感觉还是有点闪烁，好像闪了几下才稳定」)：
  // 以前停稳后网页先改行数，xterm 删掉光标下面的两行 (输入框下边线、状态行)，等重画传回来才又出来 —— 一来一回跳两下。
  // 现在先告诉主机、等重画到了再一起换上：每一帧终端里看得到的最后一行都是状态行
  await m.tap('#btnToggle'); await m.locator('.host', { hasText: 'CC' }).tap(); await wait(1500);
  await m.evaluate(() => { document.getElementById('mInput').blur(); delete window.visualViewport.height; });
  await wait(1000);
  const cr0 = ccResizes, crows0 = ccRows;
  const flick = await m.evaluate(async () => {
    const box = document.querySelector('.term.active .term-box'), rowsEl = document.querySelector('.term.active .xterm-rows');
    const lastRow = () => {
      const b = box.getBoundingClientRect();
      let t = '';
      // 一行的中线在终端框里就算看得到 (fit 把框上面 4px 内边距也算进去了，最后一行有时往下多出几像素被裁掉，以前就这样)
      for (const r of rowsEl.children) { const rr = r.getBoundingClientRect(), c = (rr.top + rr.bottom) / 2; if (c >= b.top && c <= b.bottom && r.textContent.trim()) t = r.textContent.trim(); }
      return t;
    };
    const before = lastRow(), frames = [], t0 = performance.now();
    document.getElementById('mInput').focus();
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => 400 });
    window.visualViewport.dispatchEvent(new Event('resize'));
    await new Promise((done) => {
      const loop = () => {
        const x = document.querySelector('.term.active .xterm'), b = box.getBoundingClientRect(), last = rowsEl.lastElementChild.getBoundingClientRect();
        const vis = [...rowsEl.children].filter((r) => { const rr = r.getBoundingClientRect(), c = (rr.top + rr.bottom) / 2; return c >= b.top && c <= b.bottom && r.textContent.trim(); }).pop();
        const pos = vis ? Math.round((document.getElementById('mobileBar').getBoundingClientRect().top - vis.getBoundingClientRect().bottom) * 10) / 10 : null;
        frames.push([Math.round(performance.now() - t0), lastRow().slice(0, 16), rowsEl.children.length, x.style.translate || '-', Math.round(last.bottom - b.bottom), pos]);
        if (performance.now() - t0 < 1500) next(); else done();
      };
      // 每一帧画完 (浏览器把这一帧显示出来) 以后再看：在 requestAnimationFrame 里直接看可能排在 xterm 自己画之前，看到的是还没画完的中间状态
      const next = () => requestAnimationFrame(() => setTimeout(loop));
      next();
    });
    const ps = frames.map((f) => f[5]).filter((v) => v != null);
    const swapAt = frames.find((f) => f[2] !== frames[0][2])?.[0];
    return { swapAt, span: [Math.min(...ps), Math.max(...ps)], before, bad: frames.filter(([, t]) => !t.startsWith('STATUS')), n: frames.length, after: lastRow(), tr: document.querySelector('.term.active .xterm').style.translate };
  });
  ok(flick.before.startsWith('STATUS') && flick.n > 30 && !flick.bad.length && flick.after.startsWith('STATUS') && !flick.tr,
    `弹键盘终端变矮：每一帧最后一行都是状态行，不先没了再出来 (${flick.n} 帧，不是的 ${flick.bad.length} 帧 ${JSON.stringify(flick.bad.slice(0, 4))} … ${JSON.stringify(flick.bad.slice(-2))}；最后 ${JSON.stringify(flick.after)} ${flick.tr})`);
  ok(ccResizes - cr0 === 1 && ccRows < crows0, `主机上只改了一次大小 (${crows0} → ${ccRows} 行)`);
  // 改行数、整屏重画这一下重活等键盘动画 (iOS 约 0.3 秒) 放完再做 (项目负责人 2026-11-27「展开输入法的时候有时候还是感觉帧率不是很高」)
  ok(flick.swapAt >= 380 && flick.swapAt < 900, `弹键盘：改行数等键盘动画放完再做 (键盘开始弹以后 ${flick.swapAt}ms)`);
  ok(flick.span[1] - flick.span[0] <= 1, `弹键盘：状态行跟着输入栏一起上去，之后换上新行数也不上下跳 (状态行底边到输入栏 ${flick.span[0]} ~ ${flick.span[1]}px)`);
  // 收键盘：终端变高。光标不在最后一行 (下面还有输入框下边线、状态行)，xterm 在底下加空行、字不动，Claude Code 也不重画 ——
  // 字就停在原处，不先跟着输入栏下去、过一会儿又跳回来 (v1.85.87 ~ 89 是这样)
  const close = await m.evaluate(async () => {
    const box = document.querySelector('.term.active .term-box'), rowsEl = document.querySelector('.term.active .xterm-rows'), ps = [];
    const sample = () => {
      const b = box.getBoundingClientRect();
      const vis = [...rowsEl.children].filter((r) => { const rr = r.getBoundingClientRect(), c = (rr.top + rr.bottom) / 2; return c >= b.top && c <= b.bottom && r.textContent.trim(); }).pop();
      ps.push([vis?.textContent.trim().slice(0, 8), Math.round(vis.getBoundingClientRect().bottom * 10) / 10, rowsEl.children.length, Math.round(performance.now() - t0)]);
    };
    const t0 = performance.now();
    document.getElementById('mInput').blur(); delete window.visualViewport.height;
    window.visualViewport.dispatchEvent(new Event('resize'));
    await new Promise((done) => { const next = () => requestAnimationFrame(() => setTimeout(() => { sample(); if (performance.now() - t0 < 1200) next(); else done(); })); next(); });
    const v = ps.slice(2).map(([, p]) => p); // 头两帧：输入框刚失去焦点、键盘还没开始收
    return { swapAt: ps.find((p) => p[2] !== ps[0][2])?.[3], span: [Math.min(...v), Math.max(...v)], last: ps.at(-1), n: ps.length, h: document.getElementById('app').style.height };
  });
  ok(close.h === '' && close.last[0]?.startsWith('STATUS') && close.span[1] - close.span[0] <= 1,
    `收键盘：终端里的字停在原处，不先下去再跳回来 (状态行底边在 ${close.span[0]} ~ ${close.span[1]}px，${close.n} 帧)`);
  ok(close.swapAt >= 380 && close.swapAt < 900, `收键盘：重新排行数等键盘动画放完再做 (键盘开始收以后 ${close.swapAt}ms)`);
  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await browser.close();
});
