'use strict';
// 手机按键栏：没点 Ctrl，进到界面时 Ctrl 却像选中了 (项目负责人 2026-12-05「没有点 ctrl 的按钮，但有时候点进界面，就会显示这个键是选中状态，
// 默认焦点在输入框才对」)。v1.87.7 两处：
// 1. 触屏上 :hover 粘在手指点过的位置，界面一变就粘到挪过来的键上，button:hover 的亮框看着像选中：手机上按键栏的键不跟着 :hover 变 (style.css)；
// 2. 别处点了一下、浏览器补的 click 落到按键栏的键上，会把 Ctrl 真的打开：手指抬起后紧跟着来的 click 不算 (30-mobile-input.js)。
// 手指点按键栏照旧 (只算一次)，鼠标、键盘点照旧。WebKit (iPhone) 和 Chromium (安卓) 各跑一遍
const { BASE, ok, wait, launch, devices, hostKey } = require('./helpers');
const { webkit } = require('playwright-core');
const { Server } = require('ssh2');
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => { const s = acc(); s.on('pty', (a) => a()); s.on('window-change', (a) => a && a()); s.on('shell', (a) => a().write('$ ')); }));
}).listen(2295, '127.0.0.1');

(async () => {
  await fetch(BASE + '/api/hosts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'MG', host: '127.0.0.1', port: 2295, username: 'u', password: 'x' }) });
  for (const [who, mk, dev] of [['iPhone', () => webkit.launch(), devices['iPhone 13']], ['安卓', () => launch(), devices['Pixel 7']]]) {
    const browser = await mk();
    const errors = [];
    const p = await (await browser.newContext({ ...dev })).newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
    await p.evaluate(() => document.querySelector('.host')?.click()); await wait(300);
    if (await p.isVisible('#modal')) await p.evaluate(() => document.querySelector('#hostForm button[type=submit]').click());
    await wait(1500);
    const CTRL = '#mobileBar .mkeys [data-mod=ctrl]';
    const on = () => p.evaluate((s) => document.querySelector(s).classList.contains('on'), CTRL);
    const setOff = () => p.evaluate((s) => { const b = document.querySelector(s); if (b.classList.contains('on')) b.click(); }, CTRL); // button.click()：detail 0，照旧算
    const at = await p.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }, CTRL);
    // 手指在终端上点一下 (不碰按键栏)
    const tapTerm = async () => {
      const t = await p.evaluate(() => { const r = document.querySelector('.term.active').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 3 }; });
      await p.touchscreen.tap(t.x, t.y);
    };
    ok(await p.evaluate(() => matchMedia('(pointer: coarse)').matches) && !(await on()), `${who}：手机 (pointer: coarse)，Ctrl 一开始没开`);

    // 1. :hover 粘在 Ctrl 上 (鼠标移过去模拟)：边框和别的键一样，不变亮；开着的 Ctrl 照旧绿色
    await p.mouse.move(at.x, at.y); await wait(150);
    const hv = await p.evaluate((s) => { const b = document.querySelector(s), o = document.querySelector('#mobileBar .mkeys [data-k=esc]');
      return { hover: b.matches(':hover'), c: getComputedStyle(b).borderTopColor, other: getComputedStyle(o).borderTopColor }; }, CTRL);
    ok(hv.hover && hv.c === hv.other, `${who}：:hover 落在 Ctrl 上：边框和别的键一样，不变亮 (看着不像选中): ${JSON.stringify(hv)}`);
    await setOff(); await p.evaluate((s) => document.querySelector(s).click(), CTRL); await wait(100);
    const onC = await p.evaluate((s) => { const b = document.querySelector(s); return { c: getComputedStyle(b).borderTopColor, bg: getComputedStyle(b).backgroundColor }; }, CTRL);
    const green = await p.evaluate(() => { const d = document.createElement('div'); d.style.color = getComputedStyle(document.documentElement).getPropertyValue('--accent2'); document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c; });
    ok(await on() && onC.c === green && onC.bg === green, `${who}：开着的 Ctrl 照旧绿底绿框: ${JSON.stringify(onC)} ${green}`);
    await setOff(); await p.mouse.move(2, 2); await wait(150);

    // 2. 别处手指刚抬起，紧跟着补来的 click 落在 Ctrl 上 (界面变了)：不算，Ctrl 不开
    await tapTerm(); await p.mouse.click(at.x, at.y); await wait(150);
    ok(!(await on()), `${who}：别处手指抬起后紧跟着落到 Ctrl 上的 click 不算，Ctrl 没开`);
    await p.evaluate(() => document.getElementById('mInput').blur()); await wait(100);

    // 3. 手指点 Ctrl：开，只算一次 (随后补来的 click 也不会又关掉)；再点关
    await p.touchscreen.tap(at.x, at.y); await wait(150);
    const t1 = await on();
    await p.mouse.click(at.x, at.y); await wait(150); // 惯性滚动中 touchend 取消不了时浏览器同一下补的 click
    const t2 = await on();
    await p.touchscreen.tap(at.x, at.y); await wait(150);
    ok(t1 && t2 && !(await on()), `${who}：手指点 Ctrl 开、跟着补来的 click 不会又关掉、再点关: ${t1} ${t2}`);

    // 4. 鼠标 (手指早抬起了)、键盘 (Enter) 点照旧
    await wait(900);
    await p.mouse.click(at.x, at.y); await wait(150);
    const m1 = await on();
    await setOff();
    await tapTerm(); await p.evaluate((s) => document.querySelector(s).focus(), CTRL); await p.keyboard.press('Enter'); await wait(150);
    ok(m1 && await on(), `${who}：鼠标点 (手指早抬起了)、键盘 Enter 照旧开 Ctrl: ${m1}`);
    await setOff();

    // 5. 手指按着键时边框变亮，松手就灭 (不粘)；按着滑开 (在滑按键栏) 也灭；很快点一下过后也不留 (v1.87.9，项目负责人「快捷键点击也没边框了？」「加」)。
    // 安卓用 CDP 发真的触摸；WebKit 没有按住不放的接口，在页面里发合成的触摸事件
    const cdp = who === '安卓' ? await p.context().newCDPSession(p) : null;
    const touch = (type, x, y) => (cdp
      ? cdp.send('Input.dispatchTouchEvent', { type: { start: 'touchStart', move: 'touchMove', end: 'touchEnd' }[type], touchPoints: type === 'end' ? [] : [{ x, y, id: 7 }] })
      : p.evaluate(({ type, x, y }) => {
        const tg = type === 'start' ? (window.__tt = document.elementFromPoint(x, y)) : window.__tt;
        // WebKit 不让 new Touch：普通 Event 挂上手指列表 (处理里只用 target / clientX / clientY / identifier)
        const t = { identifier: 7, target: tg, clientX: x, clientY: y }, ev = new Event('touch' + type, { bubbles: true, cancelable: true });
        Object.defineProperties(ev, { touches: { value: type === 'end' ? [] : [t] }, targetTouches: { value: type === 'end' ? [] : [t] }, changedTouches: { value: [t] } });
        tg.dispatchEvent(ev);
      }, { type, x, y }));
    const ESC = '#mobileBar .mkeys [data-k=esc]';
    const escAt = () => p.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }, ESC);
    const look = () => p.evaluate((s) => { const b = document.querySelector(s); return { press: b.classList.contains('press'), c: getComputedStyle(b).borderTopColor }; }, ESC);
    const col = (v) => p.evaluate((v) => { const d = document.createElement('div'); d.style.color = `var(${v})`; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c; }, v);
    const bright = await col('--muted'), normal = await col('--border');
    await p.mouse.move(2, 2);
    let e = await escAt();
    await touch('start', e.x, e.y); await wait(60);
    const h1 = await look();
    await wait(300);
    const h2 = await look();
    await touch('end', e.x, e.y); await wait(250);
    const h3 = await look();
    ok(h1.press && h1.c === bright && h2.press && !h3.press && h3.c === normal, `${who}：手指按着 Esc 边框变亮、一直按着一直亮，松手就灭: ${JSON.stringify([h1, h2, h3])} 亮 ${bright} 平常 ${normal}`);
    await touch('start', e.x, e.y); await wait(60);
    const s1 = await look();
    await touch('move', e.x + 25, e.y); await wait(60);
    const s2 = await look();
    await touch('end', e.x + 25, e.y); await wait(200);
    ok(s1.press && !s2.press && s2.c === normal, `${who}：按着键滑开 (在滑按键栏)：马上灭: ${JSON.stringify([s1, s2])}`);
    e = await escAt();
    await p.touchscreen.tap(e.x, e.y); await wait(300);
    const q = await look();
    ok(!q.press && q.c === normal && !(await p.evaluate(() => document.querySelectorAll('#mobileBar .mkeys .press').length)), `${who}：很快点一下：过后不留亮框: ${JSON.stringify(q)}`);

    ok(errors.length === 0, `${who}：无页面错误 ` + errors.join('; '));
    await browser.close();
  }
  process.exit();
})().catch((e) => { console.error(e); process.exit(1); });
