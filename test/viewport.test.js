'use strict';
// 手机：键盘弹出时输入栏在键盘上方；从后台回来 (键盘在后台收起了) 页面恢复占满屏幕，终端重新算行数
const { Server } = require('ssh2');
const { BASE, ok, wait, shot, launch, addHost, run, hostKey, devices } = require('./helpers');

let rows = 0;
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => {
    const s = acc();
    s.on('pty', (a, r, info) => { rows = info.rows; a(); });
    s.on('window-change', (a, r, info) => { rows = info.rows; a && a(); });
    s.on('shell', (a) => { const st = a(); for (let i = 1; i <= 100; i++) st.write(`line ${i}\r\n`); st.write('$ '); });
  }));
}).listen(2267, '127.0.0.1');

run(async () => {
  await addHost('VP', 2267);
  const browser = await launch();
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
  await wait(400);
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
    await new Promise((r) => setTimeout(r, 50));
    window.scrollTo = orig; delete vv.offsetTop; delete vv.scale;
    return { off, calls };
  }, scale);
  await wait(800); // 弹键盘后一秒内的几次重量做完
  const p1 = await push();
  l = await layout();
  ok(p1.off === 0 && p1.calls >= 1 && l.style === '400px' && l.barBottom === 400, `键盘开着时 iOS 又把页面往上推了 150px：马上拉回顶上，输入栏还贴着键盘 (${JSON.stringify(p1)})`);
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
    for (let i = 0; i < 5; i++) { vv.dispatchEvent(new Event('resize')); await new Promise((r) => setTimeout(r, 30)); }
    const during = { calls, h: document.getElementById('app').style.height };
    delete vv.scale;
    vv.dispatchEvent(new Event('resize'));
    window.scrollTo = orig;
    return { during, after: { calls: calls - during.calls, h: document.getElementById('app').style.height } };
  });
  ok(zoom.during.calls === 0 && zoom.during.h === '' && zoom.after.calls >= 1 && zoom.after.h === '400px',
    `双指放大中可视区域接连变化：不滚回左上角、不当成键盘 (${JSON.stringify(zoom.during)})；缩回原大小照常排回键盘上方 (${JSON.stringify(zoom.after)})`);
  await wait(1200);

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
  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await browser.close();
});
