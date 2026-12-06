'use strict';
// 状态卡片不挡终端区里的子页面 (v1.87.18，项目负责人 2026-12-06「怎么安卓app有那种打开子页面被那个状态卡片挡住的问题？」，用的是安卓平板)：
// 手机 / 平板上开着文件面板、性能监控、搜索框时卡片藏起来，关掉后回来，切到别的标签也回来。手机、电脑照旧靠 style.css 的 main:has(...)；
// 安卓平板 App 里旧的 WebView (Chromium 105 以前) 不认 :has，卡片照样压在面板上，平板另外由 40-host-status.js 的 syncHfAway 藏 (.away)
// (项目负责人「手机桌面端上保留原本的写法，只有平板上面才用新的写法」：手机、电脑上不会有 .away)。
// 「旧 WebView」：页面里把带 :has 的样式规则都删掉来模拟。电脑上照旧：文件面板开着时卡片让到它左边，性能监控、搜索时不藏
const { BASE, ok, wait, launch, devices, hostKey } = require('./helpers');
const { Server } = require('ssh2');
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => { const s = acc(); s.on('pty', (a) => a()); s.on('window-change', (a) => a && a()); s.on('shell', (a) => a().write('$ ')); s.on('exec', (a) => { const st = a(); st.exit(0); st.end(); }); }));
}).listen(2435, '127.0.0.1');

const tablet = (w, h) => ({ viewport: { width: w, height: h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: devices['Galaxy Tab S4'].userAgent });
const CFG = [
  ['安卓平板竖屏 (旧 WebView)', tablet(800, 1280), true],
  ['安卓平板横屏 (旧 WebView)', tablet(1280, 800), true],
  ['安卓平板 Galaxy Tab S4 (旧 WebView)', { ...devices['Galaxy Tab S4'] }, true],
  ['安卓平板竖屏', tablet(800, 1280), false],
  ['安卓手机', devices['Pixel 7'], false],
  ['电脑', { viewport: { width: 1280, height: 800 } }, false],
];
const ITEMS = [['文件面板', '#btnSftp'], ['性能监控', '#btnMon'], ['搜索', '#btnSearch']];

(async () => {
  await fetch(BASE + '/api/hosts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'HA', host: '127.0.0.1', port: 2435, username: 'u', password: 'x' }) });
  const browser = await launch();
  for (const [who, dev, oldWv] of CFG) {
    const ctx = await browser.newContext(dev);
    await ctx.addInitScript(() => { try { localStorage.setItem('sshweb.hfOn', '1'); } catch {} });
    const p = await ctx.newPage();
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
    if (oldWv) {
      const n = await p.evaluate(() => {
        let n = 0;
        const del = (list, owner) => { for (let i = list.length - 1; i >= 0; i--) { const r = list[i]; if (r.cssRules && !r.selectorText) del(r.cssRules, r); else if (r.selectorText?.includes(':has(')) { owner.deleteRule(i); n++; } } };
        for (const sh of document.styleSheets) { try { del(sh.cssRules, sh); } catch {} }
        return n;
      });
      ok(n > 5, `${who}：模拟旧 WebView，删掉带 :has 的样式规则 ${n} 条`);
    }
    const connect = async () => {
      await p.evaluate(() => document.querySelector('.host')?.click()); await wait(300);
      if (await p.isVisible('#modal')) await p.evaluate(() => document.querySelector('#hostForm button[type=submit]').click());
      await wait(1500);
    };
    await connect();
    // 有 Agent 在干活时卡片的宽度 (手机 / 平板 250、电脑 375)
    const coarse = await p.evaluate(() => matchMedia('(pointer: coarse)').matches);
    await p.evaluate((w) => { document.getElementById('hostFloat').style.width = w + 'px'; }, coarse ? 250 : 375);
    const card = () => p.evaluate(() => {
      const f = document.getElementById('hostFloat'), r = f.getBoundingClientRect();
      const shown = !f.classList.contains('hidden') && getComputedStyle(f).display !== 'none' && r.width > 0;
      const pan = [...document.querySelectorAll('.term.active .sftp, .term.active .mon, .term.active .tsearch')].find((e) => e.getBoundingClientRect().width > 0);
      let cover = false;
      if (shown && pan) {
        const a = pan.getBoundingClientRect(), x1 = Math.max(a.left, r.left), x2 = Math.min(a.right, r.right), y1 = Math.max(a.top, r.top), y2 = Math.min(a.bottom, r.bottom);
        if (x2 > x1 && y2 > y1) cover = !!document.elementFromPoint((x1 + x2) / 2, (y1 + y2) / 2)?.closest('#hostFloat');
      }
      return { shown, cover, panel: !!pan, away: f.classList.contains('away') };
    });
    ok((await card()).shown, `${who}：状态卡片开着`);
    for (const [name, sel] of ITEMS) {
      await p.evaluate((s) => document.querySelector(s).click(), sel); await wait(600);
      const c1 = await card();
      // 平板由脚本藏 (.away)，手机、电脑不用 (只靠原来的 :has)
      ok(c1.away === /平板/.test(who), `${who}：${/平板/.test(who) ? '平板由脚本藏 (.away)' : '手机、电脑照旧只用原来的写法，没有 .away'}: ${JSON.stringify(c1)}`);
      if (coarse) ok(c1.panel && !c1.shown, `${who}：开着${name}时卡片藏起来，不压在上面: ${JSON.stringify(c1)}`);
      // 电脑上不变 (项目负责人「桌面端的暂时没问题，不用改」)：卡片照旧显示；文件面板、性能监控不重叠 (文件面板让到左边)，
      // 有 Agent 在干活时宽的卡片照旧会盖住搜索栏右边一截 (以前就这样)
      else ok(c1.panel && c1.shown && (name === '搜索' || !c1.cover), `${who}：电脑上开着${name}卡片照旧显示${name === '搜索' ? '' : '、不压在上面 (文件面板让到左边)'}: ${JSON.stringify(c1)}`);
      if (name === '文件面板' && coarse) {
        // 开着文件面板切到另一个标签：卡片回来；切回来又藏
        await connect(); await wait(300);
        const c2 = await card();
        await p.evaluate(() => document.querySelectorAll('#tabs .tab')[0].click()); await wait(500);
        const c3 = await card();
        ok(c2.shown && !c2.panel && !c3.shown && c3.panel, `${who}：开着文件面板切到别的标签卡片回来，切回来又藏: ${JSON.stringify([c2, c3])}`);
      }
      // 关掉：搜索按 Esc，别的再点一下按钮
      if (name === '搜索') await p.evaluate(() => document.querySelector('.term.active .tsearch [data-a=close]').click());
      else await p.evaluate((s) => document.querySelector(s).click(), sel);
      await wait(600);
      const c4 = await card();
      ok(!c4.panel && c4.shown && !c4.away, `${who}：关掉${name}后卡片回来: ${JSON.stringify(c4)}`);
    }
    ok(errors.length === 0, `${who}：无页面错误 ` + errors.join('; '));
    await ctx.close();
    for (const x of await (await fetch(BASE + '/api/sessions')).json()) await fetch(BASE + '/api/sessions/' + x.id, { method: 'DELETE' });
    await wait(300);
  }
  await browser.close();
  process.exit();
})().catch((e) => { console.error(e); process.exit(1); });
