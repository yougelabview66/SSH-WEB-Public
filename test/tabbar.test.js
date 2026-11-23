'use strict';
// 标签多到放不下：不显示滚动条 (不把标签压矮)、两边渐隐 + ‹ › 箭头、滚轮左右翻、▾ 全部标签
const { BASE, ok, wait, shot, hostKey, chromium, devices, keepSide } = require('./helpers');
const { Server } = require('ssh2');
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => { const s = acc(); s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
    s.on('shell', (a) => { const st = a(); st.write('$ '); }); }));
}).listen(2252, '127.0.0.1');
(async () => {
  await fetch(BASE + '/api/hosts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '家里的NAS服务器', host: '127.0.0.1', port: 2252, username: 'u', password: 'x' }) });
  // 像 Windows 电脑一样显示占地方的滚动条 (无头浏览器默认藏起来，复现不出标签被压矮)
  const browser = keepSide(await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'], ignoreDefaultArgs: ['--hide-scrollbars'] }));
  const errors = [];
  const p = await (await browser.newContext({ viewport: { width: 1280, height: 600 } })).newPage(); p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
  const st = () => p.evaluate(() => {
    const t = document.getElementById('tabs'), a = document.querySelector('.tab.active');
    const ar = a.getBoundingClientRect(), tr = t.getBoundingClientRect();
    return { tabH: Math.round(a.getBoundingClientRect().height), barH: document.getElementById('tabbar').clientHeight, x: Math.round(t.scrollLeft),
      l: t.classList.contains('more-l'), r: t.classList.contains('more-r'), arrows: !document.getElementById('tabsL').classList.contains('hidden'),
      list: !document.getElementById('btnTabList').classList.contains('hidden'), lDis: document.getElementById('tabsL').disabled, rDis: document.getElementById('tabsR').disabled,
      inView: ar.left >= tr.left + (t.classList.contains('more-l') ? 20 : 0) - 1 && ar.right <= tr.right - (t.classList.contains('more-r') ? 20 : 0) + 1,
      pos: [Math.round(ar.left - tr.left), Math.round(tr.right - ar.right)], focus: document.activeElement.id };
  });
  for (let i = 0; i < 3; i++) { await p.locator('.host').first().click(); await wait(500); }
  let s = await st();
  ok(!s.arrows && !s.list && !s.l && !s.r, '标签放得下时：没有箭头、没有 ▾、不渐隐');
  for (let i = 0; i < 11; i++) { await p.locator('.host').first().click(); await wait(400); }
  await wait(800);
  s = await st();
  ok(s.tabH >= s.barH - 1, `14 个标签放不下时，标签高度不被压矮 (${s.tabH}px / 标签栏 ${s.barH}px)`);
  ok(s.arrows && s.list, '放不下时：显示 ‹ › 箭头和 ▾');
  ok(s.l && !s.r && !s.lDis && s.rDis, '停在最右边 (新开的标签)：左边渐隐、右箭头变灰 ' + JSON.stringify(s));
  ok(s.inView, '当前标签完整露出来，不停在渐隐的地方 ' + JSON.stringify(s.pos));
  await p.screenshot({ path: shot('tabbar.png'), clip: { x: 0, y: 0, width: 1280, height: 50 } });
  // 滚轮上下滚 = 左右翻
  const tb = await p.locator('#tabs').boundingBox();
  await p.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
  const x0 = s.x;
  await p.mouse.wheel(0, -400); await wait(400);
  s = await st();
  ok(s.x < x0 && s.r, `鼠标在标签栏上滚轮往上 → 标签往左翻 (${x0} → ${s.x})，右边也出现渐隐`);
  // 箭头
  await p.click('#dInput');
  const x1 = s.x; await p.click('#tabsL'); await wait(700);
  s = await st();
  ok(s.x < x1 && s.focus === 'dInput', `点 ‹ 往左翻 (${x1} → ${s.x})，焦点留在输入框`);
  await p.click('#tabsR'); await wait(700);
  ok((await st()).x > s.x, '点 › 往右翻');
  // ▾ 全部标签
  await p.click('#btnTabList'); await wait(300);
  const rows = await p.locator('#tabListPop .dp-tab').allTextContents();
  ok(await p.isVisible('#tabListPop') && rows.length === 14 && rows[13].includes('家里的NAS服务器-14') && await p.locator('#tabListPop .dp-tab.cur').count() === 1,
    `点 ▾ 列出全部 14 个标签 (带状态)，当前标签高亮: ${rows[0].replace(/\s+/g, ' ').trim()} …`);
  await p.screenshot({ path: shot('tablist.png'), clip: { x: 700, y: 0, width: 580, height: 600 } });
  await p.locator('#tabListPop .dp-tab').first().click(); await wait(500);
  s = await st();
  ok(await p.isHidden('#tabListPop') && await p.evaluate(() => document.querySelector('.tab.active .title').textContent) === '家里的NAS服务器-1', '点列表里的第 1 个 → 切过去，列表关掉');
  ok(s.x === 0 && s.inView && !s.l && s.focus === 'dInput', '切到的标签滚进视野 (到最左边)，焦点留在输入框 ' + JSON.stringify(s));
  await p.click('#btnTabList'); await wait(200); await p.keyboard.press('Escape'); await wait(200);
  ok(await p.isHidden('#tabListPop'), 'Esc 关掉列表');
  await p.click('#btnTabList'); await wait(200); await p.mouse.click(600, 400); await wait(200);
  ok(await p.isHidden('#tabListPop'), '点别处关掉列表');
  // Alt+← 循环到最后一个也要滚进视野
  await p.keyboard.press('Alt+ArrowLeft'); await wait(400);
  s = await st();
  ok(s.inView && s.x > 0, 'Alt+← 跳到最后一个标签，它也完整露出来 ' + JSON.stringify(s));
  // 关掉标签到放得下 → 箭头 / ▾ 消失
  while (await p.locator('.tab').count() > 3) { await p.locator('.tab.active .x').click(); await wait(250); }
  await wait(400); s = await st();
  ok(!s.arrows && !s.list && !s.l && !s.r, '关到放得下时箭头、▾、渐隐都消失');
  // 按住标签的这一下里标签挪了位置 (左边的标签冒出 🔔 变宽，后面的都往右挪)，松开时鼠标已经在左边那个标签上了：
  // 浏览器不发 click，以前点了没反应；现在松开时切到按下的那个
  {
    const tabs = await p.locator('.tab').all();
    const left = tabs[1], target = tabs[2];
    if (await p.evaluate(() => document.querySelector('.tab.active') === document.querySelectorAll('.tab')[2])) { await tabs[0].click(); await wait(300); }
    const tb2 = await target.boundingBox();
    const want = (await target.locator('.title').textContent());
    await p.mouse.move(tb2.x + 4, tb2.y + tb2.height / 2);
    await p.mouse.down();
    await left.evaluate((el) => el.classList.add('ring')); await wait(50); // 左边那个冒出 🔔
    const over = await p.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('.tab')?.querySelector('.title')?.textContent, [tb2.x + 4, tb2.y + tb2.height / 2]);
    await p.mouse.up(); await wait(300);
    const now = await p.evaluate(() => document.querySelector('.tab.active .title').textContent);
    ok(over !== want && now === want, `按住标签时它被挤走了 (松开时鼠标在「${over}」上)：照样切到按下的「${want}」(现在 ${now})`);
    await left.evaluate((el) => el.classList.remove('ring'));
    // 普通点一下照常切
    const n0 = await p.evaluate(() => document.querySelector('.tab:not(.active) .title').textContent);
    await p.locator('.tab', { hasText: n0 }).click(); await wait(300);
    ok(await p.evaluate(() => document.querySelector('.tab.active .title').textContent) === n0, '普通点一下照常切过去');
    // 拖动换位置：只排顺序，不切到拖的那个标签 (v1.85.61)
    const order = () => p.evaluate(() => [...document.querySelectorAll('.tab .title')].map((x) => x.textContent));
    const act = () => p.evaluate(() => document.querySelector('.tab.active .title').textContent);
    await p.locator('.tab').nth(0).click(); await wait(300);
    const a0 = await act(), o0 = await order();
    const t1 = await p.locator('.tab').nth(1).boundingBox(), t2 = await p.locator('.tab').nth(2).boundingBox();
    await p.mouse.move(t1.x + t1.width / 2, t1.y + t1.height / 2); await p.mouse.down();
    await p.mouse.move(t2.x + t2.width - 5, t1.y + t1.height / 2, { steps: 8 }); await p.mouse.up(); await wait(500);
    const o1 = await order(), saved = (await (await fetch(BASE + '/api/sessions')).json()).map((x) => `${x.title}-${x.n}`);
    ok(o1[2] === o0[1] && o1[1] === o0[2] && await act() === a0 && JSON.stringify(saved) === JSON.stringify(o1),
      `拖动第 2 个标签到最后：换了位置、记到服务端，当前标签还是 ${a0}，不切到拖的那个: ` + JSON.stringify([o0, o1, await act()]));
    // 手抖：按下后挪了 6px (算拖起来了) 又没换位置，照样算点了这个标签
    const tb = await p.locator('.tab').nth(2).boundingBox(), want2 = (await order())[2];
    await p.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2); await p.mouse.down();
    await p.mouse.move(tb.x + tb.width / 2 + 6, tb.y + tb.height / 2, { steps: 3 }); await p.mouse.up(); await wait(400);
    ok(await act() === want2 && JSON.stringify(await order()) === JSON.stringify(o1), `按下后手抖挪了几像素、位置没变：照样切到 ${want2}`);
    // 在下方输入框打着字去点标签：按下时焦点不离开输入框 (不触发 blur)，切过去后焦点还在输入框，打的字还在 (v1.85.62)
    await p.click('#dInput'); await p.keyboard.type('abc');
    await p.evaluate(() => { window.__blurs = 0; document.getElementById('dInput').addEventListener('blur', () => { window.__blurs++; }); });
    const to3 = (await order()).find((x) => x !== want2);
    const tb3 = await p.locator('.tab', { hasText: to3 }).boundingBox();
    await p.mouse.move(tb3.x + tb3.width / 2, tb3.y + tb3.height / 2); await p.mouse.down();
    const midFocus = await p.evaluate(() => document.activeElement.id);
    await p.mouse.up(); await wait(400);
    const f3 = await p.evaluate(() => ({ blurs: window.__blurs, focus: document.activeElement.id, text: document.getElementById('dInput').value }));
    ok(await act() === to3 && midFocus === 'dInput' && f3.blurs === 0 && f3.focus === 'dInput',
      `打着字去点标签：按下时焦点还在输入框、一次都没离开，切到 ${to3} 后焦点在输入框: ` + JSON.stringify({ midFocus, ...f3 }));
    await p.evaluate(() => { document.getElementById('dInput').value = ''; });
  }
  // 手机：没有箭头 (手指滑)，有 ▾
  const m = await (await browser.newContext({ ...devices['Pixel 7'] })).newPage(); m.on('pageerror', (e) => errors.push(e.message));
  await m.goto(BASE + '/'); await m.waitForSelector('.tab'); await wait(1000);
  for (let i = 0; i < 5; i++) { await m.locator('#btnToggle').tap(); await wait(300); await m.locator('.host').first().tap(); await wait(600); }
  await wait(600);
  const ms = await m.evaluate(() => ({ arrows: !document.getElementById('tabsL').classList.contains('hidden'), list: !document.getElementById('btnTabList').classList.contains('hidden'),
    tabH: document.querySelector('.tab').getBoundingClientRect().height, barH: document.getElementById('tabbar').clientHeight, n: document.querySelectorAll('.tab').length }));
  ok(!ms.arrows && ms.list && ms.tabH >= ms.barH - 1, `手机：${ms.n} 个标签放不下时不显示箭头 (手指滑)，有 ▾，标签高度不变`);
  const mr = await m.evaluate(() => { const t = document.getElementById('tabs'), a = document.querySelector('.tab.active').getBoundingClientRect(), c = t.getBoundingClientRect();
    return { r: t.classList.contains('more-r'), right: Math.round(c.right - a.right) }; });
  ok(!mr.r && Math.abs(mr.right) <= 1, '手机：标签栏很窄时，新开的最后一个标签也完整露出来 (滚到底、右边不渐隐) ' + JSON.stringify(mr));
  // 手指滑标签栏 (浏览器自己滑，带惯性)，滑完马上点标签：抬起手指就切过去，不等 click (惯性中浏览器不发 click，v1.85.65)；
  // 只有 touch 事件、没有 pointer 事件 (iPhone 惯性中可能这样) 也认；从 × 上开始滑不算点 ×；长按拖动照旧排序
  {
    const cdp = await m.context().newCDPSession(m);
    const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    const swipe = async (x0, x1, y, ms = 120, steps = 4) => {
      await touch('touchStart', x0, y);
      for (let i = 1; i <= steps; i++) { await touch('touchMove', Math.round(x0 + (x1 - x0) * i / steps), y); await wait(ms / steps); }
      await touch('touchEnd');
    };
    let dialogs = 0;
    m.on('dialog', (d) => { dialogs++; d.dismiss(); });
    const tb = await m.locator('#tabs').boundingBox(), y = Math.round(tb.y + tb.height / 2);
    const sl = () => m.evaluate(() => document.getElementById('tabs').scrollLeft);
    const actM = () => m.evaluate(() => document.querySelector('.tab.active .title').textContent);
    const touchAction = await m.evaluate(() => getComputedStyle(document.getElementById('tabs')).touchAction);
    const fx0 = Math.round(tb.x + tb.width * 0.08), fx1 = Math.round(tb.x + tb.width * 0.92);
    const s0 = await sl();
    await swipe(fx0, fx1, y); await wait(30);
    // 按在一个不是当前标签的标签正中 (这一项里 × 先不接点击：滚动中算好位置到手指按下标签栏可能还在挪，别落到 × 上)
    await m.addStyleTag({ content: '.tab .x { pointer-events: none !important; }' });
    await m.evaluate(() => { window.__down = null; document.getElementById('tabs').addEventListener('pointerdown', (e) => { window.__down = window.__down || e.target.closest('.tab')?.querySelector('.title')?.textContent; }, true); });
    const a0 = await actM(), d0 = dialogs;
    const c = await m.evaluate(([a, y]) => { const t = document.getElementById('tabs').getBoundingClientRect();
      for (const f of [0.5, 0.3, 0.7, 0.15, 0.85]) { const tab = document.elementFromPoint(Math.round(t.left + t.width * f), y)?.closest('.tab');
        if (tab && tab.querySelector('.title').textContent !== a) { const r = tab.getBoundingClientRect(); return { x: Math.round(Math.min(Math.max(r.left + r.width / 2, t.left + 4), t.right - 4)), y }; } }
      return { x: Math.round(t.left + t.width / 2), y }; }, [a0, y]);
    const s1 = await sl();
    await touch('touchStart', c.x, c.y); await wait(60); await touch('touchEnd'); await wait(400);
    const after = await actM(), down = await m.evaluate(() => window.__down);
    await m.evaluate(() => [...document.querySelectorAll('style')].find((x) => x.textContent.includes('.tab .x { pointer-events'))?.remove());
    ok(touchAction === 'auto' && s1 < s0 - 50 && down && down !== a0 && after === down && dialogs === d0,
      `手机：标签栏是浏览器自己滑的 (touch-action ${touchAction}，${s0} → ${s1})，滑完马上点标签：切到点的「${down}」(现在 ${after})`);
    // 只有 touch 事件 (没有 pointer 事件)：照样算点了标签
    const tOnly = await m.evaluate(() => {
      const t = document.getElementById('tabs').getBoundingClientRect(), a = document.querySelector('.tab.active .title').textContent;
      const el = [...document.querySelectorAll('.tab .title')].find((e) => { const r = e.getBoundingClientRect(); return e.textContent !== a && r.left >= t.left && r.right <= t.right; })
        || [...document.querySelectorAll('.tab .title')].find((e) => e.textContent !== a);
      el.scrollIntoView({ inline: 'nearest' });
      const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      const tc = new Touch({ identifier: 9, target: el, clientX: x, clientY: y });
      el.dispatchEvent(new TouchEvent('touchstart', { touches: [tc], changedTouches: [tc], bubbles: true }));
      el.dispatchEvent(new TouchEvent('touchend', { touches: [], changedTouches: [tc], bubbles: true }));
      return { want: el.textContent, now: document.querySelector('.tab.active .title').textContent };
    });
    ok(tOnly.now === tOnly.want, `手机：只有 touch 事件、没有 pointer 事件 (iPhone 惯性中可能这样)：照样切到「${tOnly.want}」`);
    // 从 × 上开始滑：只是滑，不弹「关闭」确认框，标签一个不少
    await wait(500);
    const n0 = await m.locator('.tab').count(), d1 = dialogs;
    const xb = await m.evaluate(() => { const t = document.getElementById('tabs').getBoundingClientRect();
      const el = [...document.querySelectorAll('.tab .x')].find((e) => { const r = e.getBoundingClientRect(); return r.left > t.left + 5 && r.right < t.right - 5; });
      const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; });
    await swipe(xb.x, Math.max(xb.x - 120, Math.round(tb.x + 2)), xb.y); await wait(1500);
    ok(dialogs === d1 && await m.locator('.tab').count() === n0, '手机：从 × 上开始滑：没弹「关闭」确认框、标签没少');
    // 长按一个标签拖到右边：换了位置，当前标签不变 (手机上标签栏只放得下一个标签：屏幕放宽一点，还是手机的排版)
    await m.setViewportSize({ width: 740, height: 900 }); await wait(500);
    await m.evaluate(() => { document.getElementById('tabs').scrollLeft = 0; }); await wait(300);
    const ord = () => m.evaluate(() => [...document.querySelectorAll('.tab .title')].map((x) => x.textContent));
    const a1 = await actM(), o0 = await ord(), d2 = dialogs;
    const lp = await m.evaluate((a) => { const t = document.getElementById('tabs').getBoundingClientRect();
      const els = [...document.querySelectorAll('.tab')];
      const i = els.findIndex((e, k) => { const r = e.querySelector('.title').getBoundingClientRect(), n = els[k + 1]?.getBoundingClientRect();
        return e.querySelector('.title').textContent !== a && n && r.left > t.left + 2 && r.right < t.right - 2 && n.left + n.width / 2 < t.right - 2; });
      if (i < 0) return null;
      const r = els[i].querySelector('.title').getBoundingClientRect(), n = els[i + 1].getBoundingClientRect();
      return { i, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), to: Math.round(Math.min(n.right - 4, t.right - 3)) }; }, a1);
    if (!lp) throw new Error('手机：找不到两个都露出来的相邻标签 (长按拖动那项)');
    await touch('touchStart', lp.x, lp.y); await wait(500);
    for (let k = 1; k <= 8; k++) { await touch('touchMove', Math.round(lp.x + (lp.to - lp.x) * k / 8), lp.y); await wait(30); }
    await touch('touchEnd'); await wait(500);
    const o1 = await ord();
    ok(o1[lp.i + 1] === o0[lp.i] && o1[lp.i] === o0[lp.i + 1] && await actM() === a1 && dialogs === d2,
      `手机：长按标签拖到右边：「${o0[lp.i]}」换到后面，当前标签还是 ${a1}`);
  }
  await m.screenshot({ path: shot('tabbar-mobile.png'), clip: { x: 0, y: 0, width: 740, height: 50 } });
  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await browser.close(); process.exit();
})().catch((e) => { console.error(e); process.exit(1); });
