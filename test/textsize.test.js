'use strict';
// 横屏时字不让手机浏览器自动放大 (v1.87.17，项目负责人 2026-12-06「手机横屏使用的时候，进入历史画面，那个字体变大的问题也修复一下」
// 「不单单是历史方面，实时画面有些字也是变大了」)：iPhone 横屏会把又宽、字又多的一块文字自动放大 (text-size-adjust 默认 auto)，
// 按块算，只有一部分字变大。整个页面设 100%：终端、历史视图 (照真的结构摆一份)、复制面板、对话都继承。
// 真的自动放大只有 iPhone 真机上有：测试机上的 WebKit (Linux 版) 连这个属性都不认，读不出来，就查 style.css 里整页设了 100%；
// 安卓 Chromium 认这个属性，查各处都继承到了。iPhone 横竖屏、安卓各跑一遍
const { BASE, ok, wait, launch, devices, hostKey } = require('./helpers');
const { webkit } = require('playwright-core');
const { Server } = require('ssh2');
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => { const s = acc(); s.on('pty', (a) => a()); s.on('window-change', (a) => a && a()); s.on('shell', (a) => a().write('$ ')); }));
}).listen(2434, '127.0.0.1');

(async () => {
  await fetch(BASE + '/api/hosts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'TS', host: '127.0.0.1', port: 2434, username: 'u', password: 'x' }) });
  for (const [who, mk, dev] of [['iPhone 横屏', () => webkit.launch(), devices['iPhone 13 landscape']], ['iPhone 竖屏', () => webkit.launch(), devices['iPhone 13']], ['安卓横屏', () => launch(), devices['Pixel 7 landscape']]]) {
    const browser = await mk();
    const errors = [];
    const p = await (await browser.newContext({ ...dev })).newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
    await p.evaluate(() => document.querySelector('.host')?.click()); await wait(300);
    if (await p.isVisible('#modal')) await p.evaluate(() => document.querySelector('#hostForm button[type=submit]').click());
    await wait(1500);
    const r = await p.evaluate(() => {
      const tsa = (e) => { if (!e) return 'missing'; const cs = getComputedStyle(e); return cs.webkitTextSizeAdjust || cs.textSizeAdjust || cs.getPropertyValue('-webkit-text-size-adjust') || cs.getPropertyValue('text-size-adjust'); };
      const box = document.querySelector('.term.active .term-box');
      const ls = document.createElement('div'); ls.className = 'lscroll'; ls.style.visibility = 'hidden';
      ls.innerHTML = '<pre class="ls-body">历史 history</pre>';
      box.appendChild(ls);
      const res = { supported: CSS.supports('-webkit-text-size-adjust', '100%') || CSS.supports('text-size-adjust', '100%'), html: tsa(document.documentElement), term: tsa(document.querySelector('.term.active .xterm')), hist: tsa(ls.querySelector('.ls-body')),
        copy: tsa(document.getElementById('copyText')), input: tsa(document.getElementById('mInput')), tabs: tsa(document.querySelector('.tab')) };
      ls.remove();
      return res;
    });
    const { supported, ...vals } = r;
    if (supported) ok(Object.values(vals).every((v) => v === '100%'), `${who}：整个页面 (终端、历史视图、复制面板、输入框、标签) 的字不自动放大 (text-size-adjust 100%): ${JSON.stringify(vals)}`);
    else {
      const rule = await p.evaluate(async () => {
        const css = await (await fetch(document.querySelector('link[rel=stylesheet][href*="style.css"]').href)).text();
        return /(^|\n)html\s*\{[^}]*-webkit-text-size-adjust:\s*100%[^}]*\btext-size-adjust:\s*100%/.test(css);
      });
      ok(rule, `${who}：这个 WebKit 不认 text-size-adjust (iPhone 真机认)，style.css 里整页 (html) 设了 -webkit-text-size-adjust / text-size-adjust 100%`);
    }
    ok(errors.length === 0, `${who}：无页面错误 ` + errors.join('; '));
    await browser.close();
  }
  process.exit();
})().catch((e) => { console.error(e); process.exit(1); });
