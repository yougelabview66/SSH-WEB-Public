'use strict';
// 手机输入框：iPhone 长按空格键拖光标往右拖过了头，光标落进右边 📎 / ↵ 按钮的字里，输入框还聚焦着、打的字却哪儿也不去
// (项目负责人 2026-12-05「到最后光标会不见，好像焦点都丢了，得重新点击输入框才行，向左切换没有问题」)。
// v1.87.5：按钮不让放光标 (style.css)，万一落进输入栏里也放回输入框 (30-mobile-input.js)。WebKit (iPhone) 和 Chromium (安卓) 各跑一遍
const { BASE, ok, wait, launch, devices, hostKey } = require('./helpers');
const { webkit } = require('playwright-core');
const { Server } = require('ssh2');
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => { const s = acc(); s.on('pty', (a) => a()); s.on('window-change', (a) => a && a()); s.on('shell', (a) => a().write('$ ')); }));
}).listen(2294, '127.0.0.1');

(async () => {
  await fetch(BASE + '/api/hosts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'MC', host: '127.0.0.1', port: 2294, username: 'u', password: 'x' }) });
  for (const [who, mk, dev] of [['iPhone', () => webkit.launch(), devices['iPhone 13']], ['安卓', () => launch(), devices['Pixel 7']]]) {
    const browser = await mk();
    const errors = [];
    const p = await (await browser.newContext({ ...dev })).newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
    await p.evaluate(() => document.querySelector('.host')?.click()); await wait(300);
    if (await p.isVisible('#modal')) await p.evaluate(() => document.querySelector('#hostForm button[type=submit]').click());
    await wait(1500);
    const val = () => p.evaluate(() => document.getElementById('mInput').value.replace(/​/g, ''));
    const state = () => p.evaluate(() => { const el = document.getElementById('mInput'), sel = getSelection();
      return { active: document.activeElement === el ? 'mInput' : document.activeElement?.id || document.activeElement?.nodeName, inBox: el.contains(sel.anchorNode) && el.contains(sel.focusNode), s: el.selectionStart, e: el.selectionEnd, len: el.value.length }; });
    // 光标放进 ↵ 按钮的字里 (iPhone 上拖光标拖过了头就是这样)
    const intoSend = (from) => p.evaluate((from) => {
      const el = document.getElementById('mInput'), send = document.querySelector('#mForm button[type=submit]');
      const bt = [...send.childNodes].find((n) => n.nodeType === Node.TEXT_NODE);
      if (from == null) getSelection().collapse(bt, 1); else getSelection().setBaseAndExtent(el.firstChild, from, bt, 1);
    }, from);
    await p.tap('#mInput'); await p.keyboard.type('hello world'); await wait(200);

    // 输入框右边：空隙、📎、↵ 上不能放光标 (WebKit 照 user-select 算；Chromium 的 caretRangeFromPoint 不管 user-select，靠下面放回去)；左边落回输入框最前面
    const pts = await p.evaluate(() => {
      const el = document.getElementById('mInput'), ir = el.getBoundingClientRect(), ar = document.getElementById('mAttach').getBoundingClientRect(), sr = document.querySelector('#mForm button[type=submit]').getBoundingClientRect();
      const y = ir.top + ir.height / 2;
      const at = (x) => { const c = document.caretRangeFromPoint(x, y); return !c ? '无' : el.contains(c.startContainer) ? '输入框' : c.startContainer.parentElement?.closest('button') || c.startContainer.closest?.('button') ? '按钮' : '别处'; };
      return { 空隙: at((ir.right + ar.left) / 2), '📎': at(ar.left + 5), '↵': at((sr.left + sr.right) / 2), '↵右边': at(sr.right - 2), 左边: at(ir.left - 3) };
    });
    if (who === 'iPhone') ok(!Object.values(pts).includes('按钮') && pts.左边 === '输入框', `${who}：输入框右边的空隙、📎、↵ 上放不了光标，左边落回输入框: ${JSON.stringify(pts)}`);

    // 光标落进 ↵ (拖到最后一个字再往右)：停在文字最后，接着打的字接在后面 (项目负责人「我想让他保持在文字最后」)。
    // 先放在中间 (拖得快、上一次停在输入框里的位置还没到最后) 也是到最后
    const caretAt = (i) => p.evaluate((i) => getSelection().collapse(document.getElementById('mInput').firstChild, i), i);
    await caretAt(9); await wait(100);
    await intoSend(); await wait(150);
    const s1 = await state();
    await p.keyboard.type('XY'); await wait(200);
    ok(s1.active === 'mInput' && s1.inBox && s1.s === s1.len && s1.e === s1.len && await val() === 'hello worldXY', `${who}：拖光标往右落进 ↵ 按钮：停在文字最后，接着打的字接上 (以前光标不见、打的字哪儿也不去): ${JSON.stringify(s1)} ${JSON.stringify(await val())}`);

    // 手指往上偏，落进上面的按键栏 / 对话里：停在跑出去之前的位置 (不跳到最前面、最后)
    for (const [where, put] of [['按键栏', () => { const b = document.querySelector('#mobileBar .mkeys button'); getSelection().collapse(b, 0); }],
      ['对话里', () => { const d = document.createElement('div'); d.id = 'tmpUp'; d.textContent = 'chat text'; document.getElementById('app').prepend(d); getSelection().collapse(d.firstChild, 3); }]]) {
      await caretAt(6); await wait(100);
      await p.evaluate(put); await wait(150);
      const su = await state();
      await p.evaluate(() => document.getElementById('tmpUp')?.remove());
      ok(su.active === 'mInput' && su.inBox && su.s === 6 && su.e === 6, `${who}：拖光标时手指往上偏、光标落进${where}：停在跑出去之前的位置: ${JSON.stringify(su)}`);
    }

    // 选着一段、一头拖进 ↵：只收回那一头 (到最后)，另一头不动
    await intoSend(3); await wait(150);
    const s2 = await state();
    ok(s2.inBox && s2.s === 3 && s2.e === s2.len, `${who}：选着一段、一头拖进 ↵：那一头收回到输入框最后，起点不动: ${JSON.stringify(s2)}`);

    // 下面两项只在 Chromium 上测：WebKit 里焦点一到按钮上选区就清掉，之后放进按钮也不发 selectionchange (输入框已经没焦点，真机上键盘收起，
    // 不是这个 bug 的样子；按钮不能选以后拖光标也落不进去，见上面按位置找光标)
    if (who !== 'iPhone') {
      // 焦点也被按钮抢走了 (按选区挪焦点时可能这样)：焦点回到输入框，光标在最后
      await p.evaluate(() => { const el = document.getElementById('mInput'); getSelection().collapse(el.firstChild, 2); document.querySelector('#mForm button[type=submit]').focus(); });
      await intoSend(); await wait(150);
      const s3 = await state();
      ok(s3.active === 'mInput' && s3.inBox && s3.s === s3.len, `${who}：焦点跟着跑到 ↵ 上：回到输入框，光标在最后: ${JSON.stringify(s3)}`);

      // 键盘收着 (焦点不在输入栏)：落进 ↵ 也不去抢焦点 (不会自己弹键盘)
      await p.evaluate(() => document.activeElement?.blur()); await wait(150);
      await intoSend(); await wait(150);
      const s4 = await state();
      ok(s4.active !== 'mInput', `${who}：键盘收着时选区落进 ↵：不把焦点拉回输入框: ${JSON.stringify(s4)}`);
    }

    // 输入栏外面选字 (对话、终端里)：不管
    await p.tap('#mInput'); await wait(150);
    await p.evaluate(() => { const d = document.createElement('div'); d.id = 'tmpOut'; d.textContent = 'outside text'; document.body.appendChild(d); getSelection().setBaseAndExtent(d.firstChild, 0, d.firstChild, 7); });
    await wait(150);
    ok(await p.evaluate(() => String(getSelection())) === 'outside', `${who}：输入框聚焦着、在输入栏外面选字：不拉回输入框`);
    await p.evaluate(() => document.getElementById('tmpOut').remove());

    // 往左拖到最前面：照旧停在哨兵后面
    await p.tap('#mInput'); await wait(150);
    await p.evaluate(() => getSelection().collapse(document.getElementById('mInput').firstChild, 0)); await wait(150);
    await p.keyboard.type('A'); await wait(200);
    ok((await val()).startsWith('A') && await p.evaluate(() => document.getElementById('mInput').value.startsWith('​')), `${who}：往左拖到最前面照旧 (打的字在最前面，哨兵还在): ${JSON.stringify(await val())}`);

    ok(errors.length === 0, `${who}：无页面错误 ` + errors.join('; '));
    await browser.close();
  }
  process.exit();
})().catch((e) => { console.error(e); process.exit(1); });
