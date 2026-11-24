'use strict';
const { BASE, ok, wait, shot, launch, post, addHost, devices, hostKey } = require('./helpers');
const { Server, utils } = require('ssh2');
let got = '', rows = 0;
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => { const s = acc(); s.on('pty', (a, r, i) => { rows = i.rows; a(); }); s.on('window-change', (a, r, i) => { rows = i.rows; a && a(); });
    s.on('shell', (a) => { const st = a(); st.write('$ '); st.on('data', (d) => { got += d; }); }); }));
}).listen(2229, '127.0.0.1');
(async () => {
  await fetch(BASE + '/api/hosts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'L', host: '127.0.0.1', port: 2229, username: 'u', password: 'x' }) });
  const browser = await launch();
  const errors = [];
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
  await p.locator('.host', { hasText: 'L' }).click(); await wait(1200);
  const st = () => p.evaluate(() => {
    const main = document.querySelector('main').getBoundingClientRect(), bar = document.getElementById('deskBar'), b = bar.getBoundingClientRect();
    return { mode: document.getElementById('dMode').textContent, lift: Math.round(main.bottom - b.bottom), mainH: main.height, barTop: b.top,
      pos: getComputedStyle(bar).position,
      grip: getComputedStyle(document.getElementById('dGrip')).display !== 'none',
      tabbarBottom: document.getElementById('tabbar').getBoundingClientRect().bottom };
  });
  const tabT = () => p.evaluate(() => document.querySelector('.tab.active .title').textContent);
  let s = await st(); const rows0 = rows;
  ok(s.mode === '底部' && s.lift === 0 && !s.grip, `默认「底部」：贴底，无把手 (终端 ${rows0} 行)`);
  ok(await p.evaluate(() => !document.getElementById('deskSpace')), '「抬高」模式和下方留白已去掉');
  await p.screenshot({ path: shot('lift-0.png') });
  await p.click('#dMode'); await wait(500); s = await st();
  ok(s.mode === '浮动' && s.pos === 'absolute' && Math.abs(s.lift - s.mainH / 3) < 3 && s.grip, `点一下直接到「浮动」：盖在终端上，距底 ${s.lift}px ≈ main 的 1/3，显示把手`);
  ok(rows >= rows0, `浮动时输入栏不占位置，终端用满整个区域：${rows} 行 (底部模式 ${rows0} 行)`);
  ok(await p.evaluate(() => document.activeElement.id) === 'dInput', '切换后焦点在输入框');
  await p.screenshot({ path: shot('lift-2.png') });
  await p.click('#dMode'); await wait(300); s = await st();
  ok(s.mode === '底部' && s.lift === 0, '再点一下回到「底部」 (只有两种模式)');
  await p.click('#dMode'); await wait(300);
  // 浮动下发送 / 命令模式
  got = ''; await p.keyboard.type('echo hi'); await p.keyboard.press('Enter'); await wait(800); // 模拟的终端不回显：回车要等到上限 (0.4 秒起) 才写，见 lib/session/input.js
  ok(got === 'echo hi\r', '浮动模式下 Enter 发送');
  got = ''; await p.keyboard.type('/c'); await wait(200); ok(got === '/c' && await p.evaluate(() => document.getElementById('deskBar').classList.contains('cmd')), '浮动模式下命令模式正常');
  await p.keyboard.press('Escape'); await wait(100);
  // 拖动把手
  const drag = async (dy) => {
    const g = await p.locator('#dGrip').boundingBox();
    const x = g.x + g.width / 2, y = g.y + g.height / 2;
    await p.mouse.move(x, y); await p.mouse.down();
    for (let i = 1; i <= 10; i++) { await p.mouse.move(x, y + dy * i / 10); await wait(20); }
    await p.mouse.up(); await wait(300);
  };
  let before = (await st()).lift; await drag(-100); s = await st();
  ok(Math.abs(s.lift - (before + 100)) <= 2, `浮动：向上拖 100px，距底 ${before} → ${s.lift}`);
  await drag(-2000); s = await st();
  ok(s.barTop >= s.tabbarBottom - 1, `浮动：拖到最高被限制，不超出终端区域 (输入栏顶 ${s.barTop} ≥ 标签栏底 ${s.tabbarBottom})`);
  await drag(2000); s = await st(); ok(s.lift === 0, '浮动：拖到最低贴底');
  await drag(-250); s = await st(); const liftF = s.lift;
  ok(liftF > 200, `浮动：拖到距底 ${liftF}px`);
  // 刷新后保持
  await p.reload(); await p.waitForSelector('.tab'); await wait(1500); s = await st();
  ok(s.mode === '浮动' && Math.abs(s.lift - liftF) <= 2, `刷新后模式和位置保持 (${s.mode} ${s.lift}px)`);
  // 窗口缩小自动收回
  await p.setViewportSize({ width: 1280, height: 420 }); await wait(500); s = await st();
  ok(s.barTop >= s.tabbarBottom - 1 && s.lift >= 0, `窗口变矮后自动收回：距底 ${s.lift}px，不超出终端区域`);
  await p.setViewportSize({ width: 1280, height: 800 }); await wait(500); s = await st();
  ok(Math.abs(s.lift - liftF) <= 2, `窗口恢复后回到原来位置 (${s.lift})`);
  // × 隐藏再打开
  await p.click('#dHide'); await wait(300);
  ok(await p.isHidden('#deskBar'), '× 隐藏输入栏');
  await p.click('#btnInput'); await wait(300); s = await st();
  ok(s.mode === '浮动' && Math.abs(s.lift - liftF) <= 2, '重新打开后恢复浮动模式和位置');
  // ---- 每个标签各自记住模式和浮动位置
  await p.locator('.host', { hasText: 'L' }).click(); await wait(1200);
  s = await st();
  ok(await tabT() === 'L-2' && s.mode === '浮动', '新开的标签用最近一次选的模式 (浮动)');
  await p.click('#dMode'); await wait(300); s = await st();
  ok(s.mode === '底部' && s.lift === 0, 'L-2 切到底部');
  await p.keyboard.press('Alt+1'); await wait(300); s = await st();
  ok(await tabT() === 'L-1' && s.mode === '浮动' && Math.abs(s.lift - liftF) <= 2, `切回 L-1：还是它自己的浮动模式和位置 (${s.lift}px)`);
  await p.keyboard.press('Alt+2'); await wait(300); s = await st();
  ok(s.mode === '底部' && s.lift === 0, '切到 L-2：还是底部');
  // 浮动位置也各自记住
  await p.click('#dMode'); await wait(300); await drag(2000); const l2 = (await st()).lift;
  await p.keyboard.press('Alt+1'); await wait(300); const l1 = (await st()).lift;
  ok(l2 === 0 && Math.abs(l1 - liftF) <= 2, `L-2 浮动拖到贴底 (${l2}px)，L-1 还在自己的位置 (${l1}px)`);
  // 没拖过的标签：第一次浮动显示时就记下自己的位置，之后在别的标签拖不会带着它动
  // (以前没拖过的标签一直跟着最近一次拖到的位置走，在一个标签里拖一下，别的标签全挪到同一个地方)
  await p.locator('.host', { hasText: 'L' }).click(); await wait(1200);
  const n3 = await st();
  ok(await tabT() === 'L-3' && n3.mode === '浮动' && n3.lift === 0, `新开的 L-3 用最近一次拖到的位置 (${n3.lift}px)`);
  await p.keyboard.press('Alt+2'); await wait(300); await drag(-150); const l2b = (await st()).lift;
  await p.keyboard.press('Alt+3'); await wait(300); const l3 = (await st()).lift;
  await p.keyboard.press('Alt+1'); await wait(300); const l1b = (await st()).lift;
  ok(l2b > 100 && l3 === 0 && Math.abs(l1b - liftF) <= 2, `在 L-2 拖到 ${l2b}px：没拖过的 L-3 还在自己的位置 (${l3}px)，L-1 也不动 (${l1b}px)`);
  await p.keyboard.press('Alt+3'); await wait(300); await p.locator('.tab.active .x').click(); await wait(500);
  await p.keyboard.press('Alt+2'); await wait(300); await p.click('#dMode'); await wait(300); // L-2 回到底部
  await p.reload(); await p.waitForSelector('.tab'); await wait(1500);
  await p.keyboard.press('Alt+1'); await wait(300); const r1 = await st();
  await p.keyboard.press('Alt+2'); await wait(300); const r2 = await st();
  ok(r1.mode === '浮动' && Math.abs(r1.lift - liftF) <= 2 && r2.mode === '底部', `刷新后每个标签的模式 / 位置都还在 (L-1 ${r1.mode} ${r1.lift}px，L-2 ${r2.mode})`);
  // 高度所有标签共用一个 (模式可以不同：L-1 浮动、L-2 底部)
  const dragH = async (dy) => {
    const g = await p.locator('#dResize').boundingBox();
    const x = g.x + 300, y = g.y + g.height / 2;
    await p.mouse.move(x, y); await p.mouse.down();
    for (let i = 1; i <= 10; i++) { await p.mouse.move(x, y + dy * i / 10); await wait(20); }
    await p.mouse.up(); await wait(300);
  };
  const hOf = () => p.evaluate(() => document.getElementById('dInput').offsetHeight);
  // 老版本每个标签各记的高度 (sshweb.deskHs) 不再用
  const ids = await p.evaluate(() => JSON.parse(localStorage.getItem('sshweb.deskModes') || '{}'));
  await p.evaluate((ids) => { const o = {}; for (const k of Object.keys(ids)) o[k] = 150; localStorage.setItem('sshweb.deskHs', JSON.stringify(o)); localStorage.setItem('sshweb.deskH', '40'); }, ids);
  await p.reload(); await p.waitForSelector('.tab'); await wait(1500);
  await p.keyboard.press('Alt+1'); await wait(300); const o1 = await hOf();
  await p.keyboard.press('Alt+2'); await wait(300); const o2 = await hOf();
  ok(Object.keys(ids).length >= 1 && o1 === 40 && o2 === 40, `老版本每个标签各记的高度不再用，都是共用的 40px (L-1 ${o1}px，L-2 ${o2}px)`);
  await p.keyboard.press('Alt+1'); await wait(300); await dragH(-80); const h1 = await hOf();
  const m1 = (await st()).mode;
  await p.keyboard.press('Alt+2'); await wait(300);
  const m2 = (await st()).mode, h1b = await hOf();
  ok(h1 > 100 && m1 === '浮动' && m2 === '底部' && h1b === h1, `L-1 (${m1}) 拖到 ${h1}px，切到 L-2 (${m2}) 也是 ${h1b}px`);
  await dragH(30); const h2 = await hOf();
  await p.keyboard.press('Alt+1'); await wait(300); const b1 = await hOf();
  ok(h2 < h1 && b1 === h2, `L-2 拖到 ${h2}px，切回 L-1 也是 ${b1}px`);
  await p.reload(); await p.waitForSelector('.tab'); await wait(1500);
  await p.keyboard.press('Alt+1'); await wait(300); const rh1 = await hOf(), rm1 = (await st()).mode;
  await p.keyboard.press('Alt+2'); await wait(300); const rh2 = await hOf(), rm2 = (await st()).mode;
  ok(rh1 === h2 && rh2 === h2 && rm1 === '浮动' && rm2 === '底部', `刷新后高度还是共用的 ${h2}px，模式还是各自的 (L-1 ${rm1}，L-2 ${rm2})`);
  ok(await p.evaluate(() => localStorage.getItem('sshweb.deskHs')) === null, '以前每个标签各记的高度删掉了');
  await p.keyboard.press('Alt+1'); await wait(300);
  await p.dblclick('#dResize', { position: { x: 300, y: 4 } }); await wait(300);
  const d1 = await hOf(); await p.keyboard.press('Alt+2'); await wait(300); const d2 = await hOf();
  ok(d1 === 40 && d2 === 40, `双击恢复默认，所有标签一起 (L-1 ${d1}px，L-2 ${d2}px)`);
  // 新开的标签也用这个高度
  await dragH(-60); const h3 = await hOf();
  await p.locator('.host', { hasText: 'L' }).click(); await wait(1200);
  ok(await tabT() === 'L-3' && await hOf() === h3, `新开的标签 L-3 也是 ${h3}px`);
  await p.locator('.tab.active .x').click(); await wait(500);
  await p.keyboard.press('Alt+2'); await wait(300);
  // 老版本存的「抬高」当作底部
  const idOf = () => p.evaluate(() => localStorage.getItem('sshweb.active'));
  const id2 = await idOf();
  await p.evaluate(() => { localStorage.setItem('sshweb.deskMode', 'lift'); localStorage.setItem('sshweb.deskModes', '{}'); });
  await p.reload(); await p.waitForSelector('.tab'); await wait(1500);
  ok((await st()).mode === '底部', '以前选的「抬高」模式刷新后变成底部');
  // 关掉标签，记的模式 / 位置一起删掉
  await p.click('#dMode'); await wait(300); await drag(-100);
  const saved = (id) => p.evaluate((id) => ['deskModes', 'floatLift'].map((k) => JSON.parse(localStorage.getItem('sshweb.' + k) || '{}')[id]), id);
  const had = await saved(id2);
  await p.locator('.tab.active .x').click(); await wait(500);
  const left = await saved(id2);
  ok(had[0] === 'float' && had[1] != null && left.every((v) => v == null), '关掉标签后，它记的模式和浮动位置也删掉 ' + JSON.stringify(had));
  // 暗色截图
  await p.evaluate(() => document.querySelector('#themeSeg [data-mode=dark]').click()); await wait(300);
  await p.screenshot({ path: shot('lift-dark.png') });
  // 手机
  const m = await (await browser.newContext({ ...devices['Pixel 7'] })).newPage(); m.on('pageerror', (e) => errors.push(e.message));
  await m.goto(BASE + '/'); await m.waitForSelector('.tab'); await wait(1200);
  ok(await m.isHidden('#deskBar') && await m.isVisible('#mobileBar'), '手机上没有电脑输入框，手机输入栏不变');
  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await browser.close(); process.exit();
})().catch((e) => { console.error(e); process.exit(1); });
