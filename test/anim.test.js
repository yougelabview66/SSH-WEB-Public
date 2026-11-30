'use strict';
// 界面打开 / 关闭的动画 (v1.86.53，项目负责人 2026-11-30「其他的界面打开关闭能否也加上动画？」「主机标签切换也能加上动画吗？还有侧边栏各种子面板，更多菜单这些」)：
// 见 public/app/04-anim.js。打开时加 anim-in (淡入、挪一点)，关闭时先留着播 anim-out 再真藏起来 (播的时候不挡点击)；主机标签切换淡入 (tab-swapin)；
// 系统设了减少动画的都不播。自动化测试的浏览器默认不播退场的 (老测试关了马上看藏没藏)，这里打开 localStorage 的 sshweb.animOut 测
const { BASE, ok, wait, launch, hostKey } = require('./helpers');
const { Server } = require('ssh2');
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => { const s = acc(); s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
    s.on('shell', (a) => { const st = a(); st.write('$ '); }); }));
}).listen(2451, '127.0.0.1');
(async () => {
  await fetch(BASE + '/api/hosts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'ANIM', host: '127.0.0.1', port: 2451, username: 'u', password: 'x' }) });
  const browser = await launch();
  const errors = [];
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(() => { try { localStorage.setItem('sshweb.animOut', '1'); } catch {} });
  const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
  for (let i = 0; i < 2; i++) { await p.locator('.host', { hasText: 'ANIM' }).click(); await wait(900); }
  // 每 10ms 记一下：这个元素有没有 anim-in / anim-out、看不看得见 (display)、能不能点 (pointer-events)
  const watch = (sel, ms = 400) => p.evaluate(([sel, ms]) => new Promise((res) => {
    const seen = new Set(); const t0 = performance.now(); let lastShown = 0, hidAt = -1, wasShown = false;
    const tick = () => { const e = document.querySelector(sel), now = performance.now() - t0;
      if (e) { if (e.classList.contains('anim-in')) seen.add('in'); if (e.classList.contains('anim-out')) { seen.add('out'); if (getComputedStyle(e).pointerEvents === 'none') seen.add('nopoint'); }
        if (hidAt < 0 && e.classList.contains('hidden') && wasShown) hidAt = now; // 关了 (逻辑上) 的那一下
        if (getComputedStyle(e).display !== 'none') { lastShown = now; wasShown = true; } }
      // lastShown：最后还看得见的时候；stay：关了以后还留着多久 (播退场)
      if (now < ms) setTimeout(tick, 5); else res({ seen: [...seen].sort().join(','), lastShown: Math.round(lastShown), stay: hidAt < 0 ? -1 : Math.round(lastShown - hidAt) }); };
    tick(); }), [sel, ms]);
  // ⋯ 更多：打开往下滑出来，关上淡出 (0.1 秒左右以后才真藏起来，播的时候不挡点击)
  let w = watch('#morePop'); await p.click('#btnMore'); const mOpen = await w;
  w = watch('#morePop'); await wait(50); await p.keyboard.press('Escape'); const mClose = await w;
  const mHidden = await p.evaluate(() => document.getElementById('morePop').classList.contains('hidden') && getComputedStyle(document.getElementById('morePop')).display === 'none');
  ok(/in/.test(mOpen.seen) && /out/.test(mClose.seen) && /nopoint/.test(mClose.seen) && mClose.stay >= 60 && mClose.stay < 250 && mHidden,
    `「⋯ 更多」菜单：打开有入场动画，关上留一下播退场 (不挡点击) 再藏起来: ${JSON.stringify({ mOpen, mClose, mHidden })}`);
  // 弹窗 (历史命令)：打开时背景淡入、里面往上挪一点；关上反过来
  w = watch('#history'); await p.click('#btnHistory'); const hOpen = await w;
  const hAnim = await p.evaluate(() => getComputedStyle(document.querySelector('#history > *')).animationName);
  w = watch('#history'); await wait(50); await p.keyboard.press('Escape'); const hClose = await w;
  ok(/in/.test(hOpen.seen) && /out/.test(hClose.seen) && hClose.stay >= 60 && hClose.stay < 250 && await p.evaluate(() => getComputedStyle(document.getElementById('history')).display === 'none'),
    `弹窗 (历史命令)：打开有入场动画，关上播退场再藏起来: ${JSON.stringify({ hOpen, hClose, hAnim })}`);
  // 主机标签切换：换上来的那个淡入
  const sw = p.evaluate(() => new Promise((res) => { let hit = ''; const t0 = performance.now(); const tick = () => { const t = document.querySelector('.term.active'); if (t?.classList.contains('tab-swapin')) hit = t.querySelector('.term-box') ? 'yes' : 'term';
    if (performance.now() - t0 < 400) setTimeout(tick, 10); else res(hit); }; tick(); }));
  await p.keyboard.press('Alt+1'); const swapped = await sw;
  ok(swapped === 'yes' && await p.evaluate(() => document.querySelector('.tab.active .title')?.textContent) === 'ANIM-1', `切换主机标签：换上来的那个淡入一下: ${swapped}`);
  // 系统设了减少动画：都不播，关上马上藏起来
  await p.emulateMedia({ reducedMotion: 'reduce' });
  w = watch('#morePop'); await p.click('#btnMore'); const rOpen = await w;
  w = watch('#morePop'); await wait(50); await p.keyboard.press('Escape'); const rClose = await w;
  ok(rOpen.seen === '' && rClose.seen === '' && rClose.stay !== -1 && rClose.stay < 20, `系统设了减少动画：菜单开关都不播动画，关上马上藏起来: ${JSON.stringify({ rOpen, rClose })}`);
  ok(!errors.length, '页面没报错: ' + errors.join(' | '));
  await browser.close();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
