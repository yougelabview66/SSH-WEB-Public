'use strict';
// 终端往上翻着时右下角的「回到实时画面」(.tmux-exit，56-copy-mode.js；tmux 复制模式、Claude Code 全屏往上翻着也是它)：
// 平板上手指按着时外框变亮 (.press，项目负责人 2026-12-06「CLI 模式下，在平板点击回到实时画面按钮，没有外面的一层白框」，v1.87.20)，
// 松手回到最底下、按钮藏起来；手机照旧不加 .press (按着时靠 :hover，项目负责人要手机保留原来的样子)。安卓平板、安卓手机 (Chromium，真的触摸)
const { BASE, ok, wait, launch, devices, hostKey } = require('./helpers');
const { Server } = require('ssh2');
const LINES = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\r\n') + '\r\n$ ';
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => { const s = acc(); s.on('pty', (a) => a()); s.on('window-change', (a) => a && a()); s.on('shell', (a) => a().write(LINES)); }));
}).listen(2436, '127.0.0.1');

(async () => {
  await fetch(BASE + '/api/hosts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'EP', host: '127.0.0.1', port: 2436, username: 'u', password: 'x' }) });
  const browser = await launch();
  for (const [who, dev, tablet] of [['安卓平板', 'Galaxy Tab S4 landscape', true], ['安卓手机', 'Pixel 7', false]]) {
    const ctx = await browser.newContext({ ...devices[dev] });
    const p = await ctx.newPage();
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
    await p.evaluate(() => document.querySelector('.host')?.click()); await wait(300);
    if (await p.isVisible('#modal')) await p.evaluate(() => document.querySelector('#hostForm button[type=submit]').click());
    await wait(2000);
    // 终端往上翻 (滚轮，普通 shell 是终端自己往上翻)
    const box = await p.evaluate(() => { const r = document.querySelector('.term.active .xterm-screen').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    await p.mouse.move(box.x, box.y);
    for (let i = 0; i < 6; i++) { await p.mouse.wheel(0, -300); await wait(80); }
    await wait(800);
    const shown = await p.evaluate(() => { const b = document.querySelector('.term.active .tmux-exit'); return !!b && !b.classList.contains('hidden') && b.dataset.mode; });
    ok(shown === 'term', `${who}：终端往上翻着，右下角出「回到实时画面」(term): ${shown}`);
    if (shown) {
      const cdp = await ctx.newCDPSession(p);
      const bc = await p.evaluate(() => { const r = document.querySelector('.term.active .tmux-exit').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: bc.x, y: bc.y }] }); await wait(250);
      const held = await p.evaluate(() => {
        const b = document.querySelector('.term.active .tmux-exit'), d = document.createElement('div');
        d.style.color = 'var(--muted)'; document.body.appendChild(d); const muted = getComputedStyle(d).color; d.remove();
        return { press: b.classList.contains('press'), lit: getComputedStyle(b).borderTopColor === muted };
      });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await wait(700);
      const after = await p.evaluate(() => { const b = document.querySelector('.term.active .tmux-exit'); return { hidden: b.classList.contains('hidden'), press: b.classList.contains('press') }; });
      ok(held.press === tablet && (!tablet || held.lit), `${who}：手指按着「回到实时画面」${tablet ? '外框变亮 (.press)' : '照旧不加 .press'}: ${JSON.stringify(held)}`);
      ok(after.hidden && !after.press, `${who}：松手回到最底下，按钮藏起来、不留亮框: ${JSON.stringify(after)}`);
    }
    ok(errors.length === 0, `${who}：无页面错误 ` + errors.join('; '));
    await ctx.close();
    for (const x of await (await fetch(BASE + '/api/sessions')).json()) await fetch(BASE + '/api/sessions/' + x.id, { method: 'DELETE' });
  }
  await browser.close();
  process.exit();
})().catch((e) => { console.error(e); process.exit(1); });
