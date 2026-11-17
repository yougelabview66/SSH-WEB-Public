'use strict';
// 主机状态由服务端判断 (lib/status.js)：网页关着时也在判断；多台设备看到的一致
// 标签底边的色条也显示状态，颜色同状态卡片 (v1.85.34，17-tabs.js 的 paintTabStates)；左边的连接圆点不变
const { BASE, ok, wait, shot, launch, addHost, run, hostKey, waitFor, devices } = require('./helpers');
const { Server, utils } = require('ssh2');

const streams = []; let got = '';
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => {
    const s = acc(); s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
    s.on('shell', (a) => { const st = a(); streams.push(st); st.write('$ '); st.on('data', (d) => { got += d; }); });
  }));
}).listen(2253, '127.0.0.1');

// 模拟 tmux 里的 Claude Code 底部
const claudeScreen = (statusLine) => '\x1b[?1049h\x1b[H\x1b[2J● 之前的回答\r\n\r\n' +
  (statusLine ? statusLine + '\r\n\r\n' : '') +
  '────────────────────\r\n❯ \r\n────────────────────\r\n  ⏵⏵ auto mode on' + '\x1b[43;1H\x1b[42m[claude] 0:claude*\x1b[K\x1b[0m';

run(async () => {
  await addHost('ST', 2253);
  const browser = await launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const open = async () => {
    const p = await ctx.newPage();
    await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
    return p;
  };
  const chip = (p) => p.evaluate(() => document.querySelector('#hostFloat .dp-tab .stt')?.textContent || '');
  // 第一个标签底边的色条：颜色、高度、在不在闪；对照状态卡片胶囊的颜色 (卡片关着时按同样的类名现画一个量)
  const bar = (p, i = 0) => p.evaluate((i) => {
    const t = document.querySelectorAll('.tab')[i], b = getComputedStyle(t, '::before'), r = t.getBoundingClientRect();
    const cls = { run: 'run', done: 'done', bad: 'bad' }[t.dataset.st];
    let chipBg = '';
    if (cls) { const c = document.createElement('span'); c.className = 'stt ' + cls; const w = document.createElement('div'); w.className = 'dp-tab'; w.style.position = 'fixed'; w.appendChild(c); document.body.appendChild(w); chipBg = getComputedStyle(c).backgroundColor; w.remove(); }
    return { st: t.dataset.st || '', bg: b.content === 'none' ? '' : b.backgroundColor, chipBg, h: b.height, anim: b.animationName,
      atBottom: b.content !== 'none' && Math.abs(parseFloat(b.bottom)) < 0.5, dot: t.querySelector('.dot').className, w: Math.round(r.width), shadow: getComputedStyle(t).boxShadow };
  }, i);
  const barIs = (b, st) => b.st === st && b.bg === b.chipBg && b.h === '3px' && b.atBottom && b.dot === 'dot ok' && (st === 'run') === (b.anim === 'dp-blink');

  let p = await open();
  await p.locator('.host', { hasText: 'ST' }).click(); await wait(1500);
  // 机器慢时点开 1.5 秒胶囊可能还没画出来、还没连上：先等它连上
  await waitFor(p, () => { const t = document.querySelector('#hostFloat .dp-tab .stt')?.textContent || ''; return !!t && !/未连接|连接中/.test(t); }, null, 8000).catch(() => {});
  const c0 = await chip(p);
  ok(c0 === '空闲', '刚连上：空闲: ' + JSON.stringify(c0));
  const b0 = await bar(p);
  ok(b0.st === '' && b0.bg === '' && b0.dot === 'dot ok' && b0.shadow === 'none', '空闲：标签底边没有色条，当前标签也不再画蓝色底线 (淡蓝底认当前标签): ' + JSON.stringify(b0));
  streams[0].write(claudeScreen('✻ Frosting… (3s · ↓ 1k tokens)')); await wait(1500);
  ok(await chip(p) === '运行中', 'Claude 转圈 → 运行中 (服务端判断后推过来)');
  const b1 = await bar(p);
  ok(barIs(b1, 'run') && b1.w === b0.w, '运行中：标签底边黄色色条在闪，颜色同卡片，连接圆点不变，标签不变宽: ' + JSON.stringify(b1));

  // 关掉网页，期间 Claude 做完
  await p.close(); await wait(500);
  streams[0].write(claudeScreen('✻ Worked for 12s')); await wait(2000);
  p = await open(); await wait(1500);
  ok(await chip(p) === '完成', '网页关着的时候 Claude 做完了，重新打开马上显示完成 (' + await chip(p) + ')');
  ok(barIs(await bar(p), 'done'), '完成：标签底边绿色色条，颜色同卡片: ' + JSON.stringify(await bar(p)));
  await p.screenshot({ path: shot('status.png') });

  // 两个网页同时开着：在一个里发送内容，另一个也变回空闲
  const q = await open(); await wait(1500);
  ok(await chip(q) === '完成' && barIs(await bar(q), 'done'), '第二个网页也显示完成，标签上也是绿色色条');
  await p.click('#dInput'); await p.keyboard.type('好的'); await p.keyboard.press('Enter'); await wait(1800); // p 先开的 (在用)，q 锁着只看
  ok(await chip(p) === '空闲' && await chip(q) === '空闲', '在一个网页里发送内容 → 两个网页都变回空闲 (' + await chip(p) + ' / ' + await chip(q) + ')');
  ok((await bar(p)).bg === '' && (await bar(q)).bg === '', '变回空闲：色条去掉');

  // 选择框：待选择
  streams[0].write(claudeScreen('').replace('❯ \r\n', ' Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\r\n')); await wait(1500);
  ok(await chip(q) === '待选择', '选择框 → 待选择 (' + await chip(q) + ')');
  ok(barIs(await bar(q), 'bad') && barIs(await bar(p), 'bad'), '待选择：两个网页的标签底边都是红色色条，颜色同卡片: ' + JSON.stringify(await bar(q)));

  // 程序询问终端 (设备属性、光标位置、背景色)：网页自动回答，不算用户输入
  streams[0].write(claudeScreen('✻ Frosting… (2s)')); await wait(1500);
  streams[0].write(claudeScreen('✻ Worked for 2s')); await wait(1500);
  ok(await chip(p) === '完成', '又做完了一次');
  got = '';
  streams[0].write('\x1b[c\x1b[6n\x1b]11;?\x07'); await wait(1500);
  ok(await chip(p) === '完成' && await chip(q) === '完成', '程序询问终端后，网页的自动回答不算输入，状态还是完成 (' + await chip(p) + ')');
  ok((got.match(/\x1b\[\?1;2c/g) || []).length === 1, '两个网页都开着：同一个询问只转发一个回答给程序 (收到 ' + (got.match(/\x1b\[\?1;2c/g) || []).length + ' 个)');

  // 又开一个标签 (变成当前标签)：没在看的那个运行中的标签底边照样有色条；手机上也一样
  await p.locator('.host', { hasText: 'ST' }).click(); await p.waitForSelector('.tab.active .dot.ok'); await wait(800);
  streams[0].write(claudeScreen('✻ Frosting… (4s)')); await wait(1500);
  const bs = [await bar(p, 0), await bar(p, 1)];
  ok(barIs(bs[0], 'run') && bs[1].bg === '' && await p.evaluate(() => !document.querySelectorAll('.tab')[0].classList.contains('active')), '没在看的标签运行中：底边照样是黄色色条，当前标签空闲没有: ' + JSON.stringify(bs));
  for (const scheme of ['dark', 'light']) {
    await p.emulateMedia({ colorScheme: scheme }); await wait(400);
    await p.screenshot({ path: shot(`tabbar-${scheme}.png`), clip: { x: 0, y: 0, width: 640, height: 44 } });
  }
  await p.emulateMedia({ colorScheme: null });
  const m = await (await browser.newContext({ ...devices['Pixel 7'] })).newPage();
  await m.goto(BASE + '/'); await m.waitForSelector('#app:not(.hidden)'); await wait(2000);
  const bm = await bar(m, 0);
  ok(barIs(bm, 'run'), '手机：标签底边也有黄色色条: ' + JSON.stringify(bm));
  await m.screenshot({ path: shot('tabbar-mobile.png'), clip: { x: 0, y: 0, width: 412, height: 60 } });
  await browser.close();
});
