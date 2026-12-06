'use strict';
// 手机上能点的东西，上面的字都不能长按选 (v1.87.16，项目负责人 2026-12-06「其他按钮也统一禁止长按选字」)。
// 长按选中按钮上的字，松手时按钮收起 / 重画，选区留在看不见的地方，iPhone 之后按、滑都改这个选区，整个界面像卡住
// (v1.87.15 修的「回到实时画面」就是这样)。查：页面上所有按钮 (连上主机后按键栏、标签、面板里的都算)，
// 加上点了就打开 / 关掉 / 重画的行和卡片 (动态生成的照真的结构摆一份)；内容 (输入框、复制面板、改动的代码行、普通文字) 照旧能选；
// 电脑上按钮、行都不变。WebKit (iPhone)、Chromium (安卓)、电脑各跑一遍
const { BASE, ok, wait, launch, devices, hostKey } = require('./helpers');
const { webkit } = require('playwright-core');
const { Server } = require('ssh2');
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => { const s = acc(); s.on('pty', (a) => a()); s.on('window-change', (a) => a && a()); s.on('shell', (a) => a().write('$ ')); }));
}).listen(2432, '127.0.0.1');

const ROWS = ['.dp-tab', '.dp-row', '.hrow .hmain', '.gp-file', '.pf-row', '.pf-hit', '.frow .fn', '.owner-notice', '.sidebar-foot .ver.old'];

(async () => {
  await fetch(BASE + '/api/hosts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'BS', host: '127.0.0.1', port: 2432, username: 'u', password: 'x' }) });
  for (const [who, mk, dev] of [['iPhone', () => webkit.launch(), devices['iPhone 13']], ['安卓', () => launch(), devices['Pixel 7']], ['电脑', () => launch(), null]]) {
    const browser = await mk();
    const errors = [];
    const p = await (await browser.newContext(dev ? { ...dev } : {})).newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
    await p.evaluate(() => document.querySelector('.host')?.click()); await wait(300);
    if (await p.isVisible('#modal')) await p.evaluate(() => document.querySelector('#hostForm button[type=submit]').click());
    await wait(1500);
    const r = await p.evaluate((ROWS) => {
      const sel = (el) => { const cs = getComputedStyle(el); return cs.webkitUserSelect || cs.userSelect; };
      const callout = (el) => getComputedStyle(el).getPropertyValue('-webkit-touch-callout');
      const name = (b) => b.id || b.dataset.k || b.dataset.a || b.dataset.op || b.className || b.title || b.textContent.trim().slice(0, 10);
      const btns = [...document.querySelectorAll('button')];
      const box = document.createElement('div');
      box.style.cssText = 'position:fixed;left:-9999px;top:0';
      box.innerHTML = '<div class="dp-tabs"><div class="dp-tab">卡片</div></div><div class="as-row dp-row">会话</div>'
        + '<div class="hrow"><div class="hmain"><div class="cmd">ls -la</div></div></div><div class="gp-file">a.js</div>'
        + '<div class="pf-row">b.js</div><div class="pf-hit">c.js</div><div class="frow"><span class="fn">d.txt</span></div>'
        + '<div class="owner-notice"><div class="owner-title">别的设备</div></div><div class="sidebar-foot"><span class="ver old">v9</span></div>'
        + '<div class="gp-diff"><div class="gl"><code>const a = 1;</code></div></div><div class="plain">普通文字</div>';
      document.body.appendChild(box);
      const res = {
        coarse: matchMedia('(pointer: coarse)').matches,
        n: btns.length, inBar: document.querySelectorAll('#mobileBar button').length,
        bad: btns.filter((b) => sel(b) !== 'none').map(name),
        badCo: btns.filter((b) => callout(b) && callout(b) !== 'none').map(name),
        none: btns.filter((b) => sel(b) === 'none').length,
        refresh: sel(document.querySelector('[data-a=refresh]')),
        rows: Object.fromEntries(ROWS.map((s) => [s, sel(box.querySelector(s))])),
        content: { gl: sel(box.querySelector('.gl code')), plain: sel(box.querySelector('.plain')),
          mInput: sel(document.getElementById('mInput')), copyText: sel(document.getElementById('copyText')) },
      };
      box.remove();
      return res;
    }, ROWS);
    const contentOk = Object.values(r.content).every((v) => v !== 'none');
    if (dev) {
      ok(r.coarse && r.n > 40 && r.inBar > 10, `${who}：手机 (pointer: coarse)，页面上有 ${r.n} 个按钮 (按键栏 ${r.inBar} 个)`);
      ok(r.bad.length === 0, `${who}：所有按钮上的字都不能长按选: ${JSON.stringify(r.bad)}`);
      ok(r.badCo.length === 0, `${who}：所有按钮长按都不弹系统菜单: ${JSON.stringify(r.badCo)}`);
      ok(Object.values(r.rows).every((v) => v === 'none'), `${who}：点了就打开 / 关掉 / 重画的行和卡片也不能选: ${JSON.stringify(r.rows)}`);
      ok(contentOk, `${who}：内容照旧能选 (改动的代码行、普通文字、输入框、复制面板): ${JSON.stringify(r.content)}`);
    } else {
      ok(!r.coarse && r.refresh !== 'none' && r.none < r.n, `${who}：电脑上按钮不变 (没专门设的照旧能选): 刷新 ${r.refresh}，${r.none}/${r.n} 个不能选`);
      ok(Object.values(r.rows).every((v) => v !== 'none') && contentOk, `${who}：电脑上行、卡片、内容都不变: ${JSON.stringify(r.rows)} ${JSON.stringify(r.content)}`);
    }
    ok(errors.length === 0, `${who}：无页面错误 ` + errors.join('; '));
    await browser.close();
  }
  process.exit();
})().catch((e) => { console.error(e); process.exit(1); });
