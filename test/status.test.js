'use strict';
// 主机状态由服务端判断 (lib/status.js)：网页关着时也在判断；多台设备看到的一致
// 正在干活的标签：标题后面 (铃铛的位置) 画在跑的 Agent 的标志 (17-tabs.js 的 paintTabAgent)；别的状态、普通命令在输出不画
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
  // 第 i 个标签标题后面的 Agent 标志：是谁、放在哪 (紧跟标题、在 × 前面)、在不在一明一暗、标签有多宽
  const ic = (p, i = 0) => p.evaluate((i) => {
    const t = document.querySelectorAll('.tab')[i], a = t.querySelector('.tab-agent'), svg = a?.querySelector('svg'), r = svg?.getBoundingClientRect();
    return { who: svg?.getAttribute('aria-label') || '', afterTitle: !a || (a.previousElementSibling?.classList.contains('title') && a.nextElementSibling?.classList.contains('x')),
      anim: svg ? getComputedStyle(svg).animationName : '', size: r ? `${Math.round(r.width)}x${Math.round(r.height)}` : '', dot: t.querySelector('.dot').className, tw: Math.round(t.getBoundingClientRect().width),
      dy: r ? +((r.top + r.bottom) / 2 - (t.querySelector('.title').getBoundingClientRect().top + t.querySelector('.title').getBoundingClientRect().bottom) / 2).toFixed(2) : null };
  }, i);
  // 标签上画 Agent 标志的功能 v1.85.51 起关掉了 (public/app/17-tabs.js 的 TAB_AGENT_ICON)：关着时这几处查的是「不画」，恢复时两边一起改回 true
  const TAB_AGENT_ICON = false;
  const iconOk = (x) => (TAB_AGENT_ICON ? isClaude(x) : x.who === '');
  const isClaude = (x) => x.who === 'Claude Code' && x.afterTitle && x.anim === 'tab-agent' && x.size === '12x12' && x.dot === 'dot ok' && Math.abs(x.dy) < 0.01; // 和标题一样居中

  let p = await open();
  await p.locator('.host', { hasText: 'ST' }).click(); await wait(1500);
  // 机器慢时点开 1.5 秒胶囊可能还没画出来、还没连上：先等它连上
  await waitFor(p, () => { const t = document.querySelector('#hostFloat .dp-tab .stt')?.textContent || ''; return !!t && !/未连接|连接中/.test(t); }, null, 8000).catch(() => {});
  const c0 = await chip(p);
  ok(c0 === '空闲', '刚连上：空闲: ' + JSON.stringify(c0));
  const i0 = await ic(p);
  ok(i0.who === '', '空闲：标签上没有 Agent 的标志: ' + JSON.stringify(i0));
  streams[0].write(claudeScreen('✻ Frosting… (3s · ↓ 1k tokens)')); await wait(1500);
  ok(await chip(p) === '运行中', 'Claude 转圈 → 运行中 (服务端判断后推过来)');
  const i1 = await ic(p);
  ok(iconOk(i1), (TAB_AGENT_ICON ? '' : '(功能关着，应该不画) ') + 'Claude 运行中：标题后面画 Claude Code 的标志 (✳，12px，一明一暗)，左边的连接圆点不变: ' + JSON.stringify(i1));

  // 关掉网页，期间 Claude 做完
  await p.close(); await wait(500);
  streams[0].write(claudeScreen('✻ Worked for 12s')); await wait(2000);
  p = await open(); await wait(1500);
  ok(await chip(p) === '完成', '网页关着的时候 Claude 做完了，重新打开马上显示完成 (' + await chip(p) + ')');
  ok((await ic(p)).who === '', '完成：标志去掉');
  await p.screenshot({ path: shot('status.png') });

  // 两个网页同时开着：在一个里发送内容，另一个也变回空闲
  const q = await open(); await wait(1500);
  ok(await chip(q) === '完成', '第二个网页也显示完成');
  await p.click('#dInput'); await p.keyboard.type('好的'); await p.keyboard.press('Enter'); await wait(1800); // p 先开的 (在用)，q 锁着只看
  ok(await chip(p) === '空闲' && await chip(q) === '空闲', '在一个网页里发送内容 → 两个网页都变回空闲 (' + await chip(p) + ' / ' + await chip(q) + ')');
  // 普通命令一直在输出 (按输出节奏算运行中)：认不出是哪个 Agent，不画
  for (let i = 0; i < 8; i++) { streams[0].write(claudeScreen('● 正在输出 ' + i)); await wait(150); }
  ok(await chip(q) === '运行中' && (await ic(q)).who === '' && (await ic(p)).who === '', '普通命令在输出 (运行中，但不是哪个 Agent)：不画标志 (' + await chip(q) + ')');
  await wait(3500);

  // 选择框：待选择
  streams[0].write(claudeScreen('').replace('❯ \r\n', ' Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\r\n')); await wait(1500);
  ok(await chip(q) === '待选择', '选择框 → 待选择 (' + await chip(q) + ')');
  ok((await ic(q)).who === '' && (await ic(p)).who === '', '待选择：不画标志 (只有正在干活的才画)');

  // 程序询问终端 (设备属性、光标位置、背景色)：网页自动回答，不算用户输入
  streams[0].write(claudeScreen('✻ Frosting… (2s)')); await wait(1500);
  streams[0].write(claudeScreen('✻ Worked for 2s')); await wait(1500);
  ok(await chip(p) === '完成', '又做完了一次');
  got = '';
  streams[0].write('\x1b[c\x1b[6n\x1b]11;?\x07'); await wait(1500);
  ok(await chip(p) === '完成' && await chip(q) === '完成', '程序询问终端后，网页的自动回答不算输入，状态还是完成 (' + await chip(p) + ')');
  ok((got.match(/\x1b\[\?1;2c/g) || []).length === 1, '两个网页都开着：同一个询问只转发一个回答给程序 (收到 ' + (got.match(/\x1b\[\?1;2c/g) || []).length + ' 个)');

  // 又开一个标签 (变成当前标签)：没在看的那个标签 Claude 在跑，照样画；两个网页一样；手机上也一样
  await p.locator('.host', { hasText: 'ST' }).click(); await p.waitForSelector('.tab.active .dot.ok'); await wait(800);
  const tw0 = (await ic(p, 0)).tw;
  streams[0].write(claudeScreen('✻ Frosting… (4s)')); await wait(1500);
  const is = [await ic(p, 0), await ic(p, 1), await ic(q, 0)];
  ok(iconOk(is[0]) && is[1].who === '' && iconOk(is[2]) && await p.evaluate(() => !document.querySelectorAll('.tab')[0].classList.contains('active')),
    '没在看的标签 Claude 在跑：照样画标志，另一个空闲的标签没有，第二个网页也一样: ' + JSON.stringify(is));
  ok(is[0].tw - tw0 <= 20, `画了标志的标签只宽了一个图标 (${tw0} → ${is[0].tw})`);
  for (const scheme of ['dark', 'light']) {
    await p.emulateMedia({ colorScheme: scheme }); await wait(300);
    await p.screenshot({ path: shot(`tab-agent-${scheme}.png`), clip: { x: 0, y: 0, width: 640, height: 44 } });
  }
  await p.emulateMedia({ colorScheme: null });
  const m = await (await browser.newContext({ ...devices['Pixel 7'] })).newPage();
  await m.goto(BASE + '/'); await m.waitForSelector('#app:not(.hidden)'); await wait(2000);
  const im = await ic(m, 0);
  ok(iconOk(im), (TAB_AGENT_ICON ? '' : '(功能关着，应该不画) ') + '手机：标签上也画 Claude Code 的标志: ' + JSON.stringify(im));
  await m.screenshot({ path: shot('tab-agent-mobile.png'), clip: { x: 0, y: 0, width: 412, height: 60 } });
  streams[0].write(claudeScreen('✻ Worked for 4s')); await wait(1500);
  ok((await ic(p, 0)).who === '' && (await ic(m, 0)).who === '', '做完了：电脑、手机上的标志都去掉');
  await browser.close();
});
