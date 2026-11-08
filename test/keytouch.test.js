'use strict';
// 手机按键栏：手指抬起就算按了，不等浏览器的 click。
// 另一根手指搭在屏幕上 (拿手机时拇指、手掌碰着) 时浏览器不发 click：按钮亮了一下却没发出去 ——
// 项目负责人 iPhone 上按 Esc 打断 Claude Code「时好时坏、要按好多次」(同「回到实时画面」以前偶尔点了没反应，见 55-local-scroll.js)。
// 也不能多发：抬手发一次以后不能再被 click 发一次；左右滑按键栏翻按钮时一个键都不发
const { BASE, ok, wait, launch, devices, hostKey, addHost, waitFor } = require('./helpers');
const { Server } = require('ssh2');

let got = '';
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => {
    const s = acc();
    s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
    // 像真的终端那样回显打的字 (服务端看到字显示出来了才写回车，见 lib/session/input.js)
    s.on('shell', (a) => { const st = a(); st.write('$ '); st.on('data', (d) => { got += d; st.write(String(d).replace(/\x1b/g, '^[').replace(/\r/g, '\r\n')); }); });
  }));
}).listen(2362, '127.0.0.1');

(async () => {
  await addHost('T', 2362);
  const browser = await launch();
  const ctx = await browser.newContext({ ...devices['Pixel 7'] });
  const p = await ctx.newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
  await p.tap('#btnToggle'); await p.locator('.host', { hasText: 'T' }).tap();
  await waitFor(p, () => !!document.querySelector('.tab.active .dot.ok'), null, 8000);
  const cdp = await ctx.newCDPSession(p);
  const center = async (sel) => { const b = await p.locator(sel).first().boundingBox(); return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) }; };
  const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts });

  // ---- 正常点一下：只发一个 (抬手发了，不会再被 click 发一次)
  got = ''; await p.tap('#mobileBar .mkeys [data-k="esc"]'); await wait(400);
  ok(got === '\x1b', '点一下 Esc：只发一个: ' + JSON.stringify(got));
  got = ''; await p.tap('#mobileBar .mkeys [data-k="tab"]'); await p.tap('#mobileBar .mkeys [data-k="up"]'); await wait(400);
  ok(got === '\t\x1b[A', '点 Tab、↑：各发一次: ' + JSON.stringify(got));

  // ---- 另一根手指搭在屏幕上 (标签栏那里) 时点 Esc：以前没有 click，发不出去
  const rest = await center('#tabs'), esc = await center('#mobileBar .mkeys [data-k="esc"]');
  got = '';
  await touch('touchStart', [{ ...rest, id: 1 }]);
  await touch('touchStart', [{ ...rest, id: 1 }, { ...esc, id: 2 }]);
  await wait(80);
  await touch('touchEnd', [{ ...rest, id: 1 }]); // 点 Esc 的手指抬起，搭着的那根还在
  await wait(300);
  await touch('touchEnd', []);
  await wait(300);
  ok(got === '\x1b', '另一根手指搭在屏幕上时点 Esc：照样发出去，只发一个 (以前按钮亮了却没发): ' + JSON.stringify(got));

  // ---- 左右滑按键栏翻按钮：手指从一个键上开始滑，一个键都不发
  const bar = await p.locator('#mobileBar .mkeys').boundingBox();
  const from = await center('#mobileBar .mkeys [data-k="tab"]');
  got = '';
  await touch('touchStart', [{ ...from, id: 3 }]);
  for (let i = 1; i <= 8; i++) { await touch('touchMove', [{ x: Math.max(bar.x + 5, from.x - i * 25), y: from.y, id: 3 }]); await wait(16); }
  await touch('touchEnd', []);
  await wait(400);
  ok(got === '', '左右滑按键栏：一个键都不发: ' + JSON.stringify(got));

  // ---- 修饰键：Ctrl 点一下亮、再点 → 发 Ctrl+→ (抬手触发也只切换一次)
  got = ''; await p.tap('#mobileBar [data-mod=ctrl]'); await wait(100);
  const on = await p.evaluate(() => document.querySelector('#mobileBar [data-mod=ctrl]').classList.contains('on'));
  await p.tap('#mobileBar [data-k=right]'); await wait(300);
  ok(on && got === '\x1b[1;5C', 'Ctrl 点一下亮起 (不会一下切两次)，再点 → 发 Ctrl+→: ' + JSON.stringify(got));

  // ---- 输入栏的 ↵ 发送：同样手指抬起就算 (正常点一下发一次，不会被 click 再发一遍)
  const typeIn = async (t) => { await p.tap('#mInput'); await p.keyboard.type(t); await wait(150); };
  const inputText = () => p.evaluate(() => document.getElementById('mInput').textContent.replace(/​/g, ''));
  await typeIn('hello');
  got = ''; await p.tap('#mForm button[type=submit]'); await wait(500);
  ok(got === 'hello\r' && await inputText() === '', '点 ↵：发一次，输入框清空: ' + JSON.stringify(got));
  // 另一根手指搭在屏幕上时点 ↵：以前没有 click，表单不提交，字留在输入框里
  await typeIn('world');
  const send = await center('#mForm button[type=submit]');
  got = '';
  await touch('touchStart', [{ ...rest, id: 4 }]);
  await touch('touchStart', [{ ...rest, id: 4 }, { ...send, id: 5 }]);
  await wait(80);
  await touch('touchEnd', [{ ...rest, id: 4 }]);
  await wait(300);
  await touch('touchEnd', []);
  await wait(400);
  ok(got === 'world\r' && await inputText() === '', '另一根手指搭在屏幕上时点 ↵：照样发出去，只发一次 (以前字留在输入框里): ' + JSON.stringify([got, await inputText()]));
  // 手指按在 ↵ 上挪开了 (改主意了)：不发
  await typeIn('keep');
  got = '';
  await touch('touchStart', [{ ...send, id: 6 }]);
  for (let i = 1; i <= 5; i++) { await touch('touchMove', [{ x: send.x - i * 12, y: send.y - i * 12, id: 6 }]); await wait(16); }
  await touch('touchEnd', []);
  await wait(400);
  ok(got === '' && await inputText() === 'keep', '手指按在 ↵ 上又挪开：不发，字还在输入框里: ' + JSON.stringify([got, await inputText()]));

  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await browser.close(); process.exit();
})().catch((e) => { console.error('✘ 测试出错: ' + (e.stack || e)); process.exit(1); });
