'use strict';
// 连接悄悄断了 (锁屏、换网络回来，网页还以为连着) 时按的键不丢、也不重复：
// 以前发到断掉的连接里就没了 —— 手机上按 Esc 想打断 Claude Code，前几下全丢，要等换上新连接再按才行 (项目负责人「按很多次都没反应」)。
// 现在网页给按键编号、记一会儿，换上新连接时把可能没送到的再发一遍；服务端按编号去掉重复的 (旧连接其实送到了的不执行两次)
// 用 Playwright 拦 WebSocket 模拟：dead = 两头都不转 (整条假死)，down = 网页发的照转、服务端回的不转 (按键送到了，回话回不来)
const { BASE, ok, wait, launch, devices, hostKey, addHost, waitFor } = require('./helpers');
const { Server } = require('ssh2');

let got = '';
const gotAt = []; // [时间, 收到的]
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => {
    const s = acc();
    s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
    s.on('shell', (a) => {
      const st = a(); st.write('$ ');
      let spin = null, line = ''; // 收到 spin 回车：像 Claude Code 干活时那样一直刷新画面 (输入栏的文字和回车是分两次来的，拼起来看)
      st.on('data', (d) => {
        got += d; gotAt.push([Date.now(), String(d)]);
        line = (line + String(d)).slice(-20);
        if (line.endsWith('spin\r') && !spin) { let i = 0; spin = setInterval(() => st.write(`\r✻ Working… ${i++}  `), 100); }
        if (line.endsWith('stop\r') && spin) { clearInterval(spin); spin = null; }
        st.write(String(d).replace(/\x1b/g, '^[').replace(/\r/g, '\r\n'));
      });
    });
  }));
}).listen(2361, '127.0.0.1');

(async () => {
  await addHost('R', 2361);
  const browser = await launch();
  const ctx = await browser.newContext({ ...devices['Pixel 7'] });
  const errors = [];
  const routes = [];
  let blockNew = false; // 新连接连不上 (服务端那头断了，正在重连)
  await ctx.routeWebSocket(/\/ws$/, (ws) => {
    const r = { dead: false, down: false, page: ws };
    routes.push(r);
    if (blockNew) { ws.close(); return; }
    const server = ws.connectToServer();
    ws.onMessage((msg) => { if (!r.dead) server.send(msg); });
    server.onMessage((msg) => { if (!r.dead && !r.down) ws.send(msg); });
  });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
  await p.tap('#btnToggle'); await p.locator('.host', { hasText: 'R' }).tap();
  await waitFor(p, () => !!document.querySelector('.tab.active .dot.ok'), null, 8000);
  const esc = () => p.tap('#mobileBar .mkeys [data-k="esc"]');
  const count = (re) => (got.match(re) || []).length;
  const settle = async (n0) => { // 等换上新连接、连着
    for (const end = Date.now() + 8000; Date.now() < end && routes.length === n0;) await wait(100);
    await waitFor(p, () => !!document.querySelector('.tab.active .dot.ok'), null, 5000).catch(() => {});
    await wait(800);
  };

  got = ''; await esc(); await wait(500);
  ok(got === '\x1b', '连着时点 Esc：主机收到一个 Esc: ' + JSON.stringify(got));

  // ---- 整条连接假死：点的 Esc 发到断掉的连接里。换上新连接后补发，主机正好收到一个
  let n0 = routes.length;
  routes[n0 - 1].dead = true;
  got = ''; await esc();
  await settle(n0);
  ok(routes.length > n0, `连接假死：点了没回话，换了新连接 (${routes.length - n0} 条)`);
  ok(got === '\x1b', '连接假死时点的 Esc：换上新连接后补发，主机正好收到一个 (以前丢了): ' + JSON.stringify(got));

  // ---- 按键其实送到了、只是回话回不来：补发的那个服务端认得是重复的，主机还是只收到一个
  n0 = routes.length;
  routes[n0 - 1].down = true;
  got = ''; await esc();
  await settle(n0);
  ok(routes.length > n0 && got === '\x1b', '回话回不来 (Esc 其实送到了)：换连接补发的不重复执行，主机只收到一个: ' + JSON.stringify(got));

  // ---- 假死时发一句话 (文字 + 回车)：补发后正好一次，顺序不乱
  n0 = routes.length;
  routes[n0 - 1].dead = true;
  got = '';
  await p.tap('#mInput'); await p.keyboard.type('hello'); await p.tap('#mForm button[type=submit]');
  await settle(n0);
  ok(got === 'hello\r', '连接假死时发的一句话：换上新连接后正好发一次: ' + JSON.stringify(got));

  // ---- 新连接好好的：再按照常，没有多出补发的
  got = ''; await esc(); await wait(500); await p.keyboard.type('x'); await p.keyboard.press('Enter'); await wait(800);
  ok(got === '\x1bx\r' && count(/\x1b/g) === 1, '之后照常：Esc 和打的字各一次: ' + JSON.stringify(got));

  // ---- 画面一直在刷新 (Claude Code 干活) 时连接假死、点 Esc：1.5 秒没回话就算断了、重连补发，不等 3 秒 (打字是 3 秒)
  await p.tap('#mInput'); await p.keyboard.type('spin'); await p.tap('#mForm button[type=submit]'); await wait(1500);
  n0 = routes.length;
  routes[n0 - 1].dead = true;
  got = ''; gotAt.length = 0;
  const t0 = Date.now();
  await p.evaluate(() => document.activeElement?.blur());
  await p.tap('#mobileBar .mkeys [data-k="esc"]');
  for (const end = Date.now() + 6000; Date.now() < end && !got.includes('\x1b');) await wait(50);
  const dt = (gotAt.find(([, d]) => d.includes('\x1b'))?.[0] || Date.now()) - t0;
  ok(got === '\x1b' && dt < 2300, `画面一直在刷新时连接假死、点 Esc：${dt} ms 就换上新连接补发到了 (一条连接，先要查出断了)`);
  await settle(n0);
  await p.tap('#mInput'); await p.keyboard.type('stop'); await p.tap('#mForm button[type=submit]'); await wait(500);

  // ---- 连接断了、正在重连时在输入栏打了字，点 ↵、点按键栏的键：字留在输入框里，显示着「重新连接」按钮 (断开了就有，v1.85.16)；连上再点 ↵ 照常发
  // (以前输入框先清空，没连上又发不出去，打的字就没了)
  await p.tap('#mInput'); await p.keyboard.type('keep me'); await wait(200);
  blockNew = true;
  routes[routes.length - 1].page.close();
  await waitFor(p, () => !document.querySelector('.tab.active .dot.ok'), null, 3000).catch(() => {});
  await wait(100);
  got = '';
  await p.tap('#mForm button[type=submit]'); await wait(300);
  await p.tap('#mobileBar .mkeys [data-k="tab"]'); await wait(300);
  const kept = await p.evaluate(() => ({ text: document.getElementById('mInput').textContent.replace(/\u200b/g, ''), hint: /正在连接/.test(document.querySelector('.term.active .reconnect')?.textContent || '') }));
  ok(got === '' && kept.text === 'keep me' && kept.hint, '正在重连时点 ↵、按键栏的 Tab：字留在输入框里，右下角显示着「正在连接… 点击重连」(以前字没了): ' + JSON.stringify([got, kept]));
  blockNew = false;
  await waitFor(p, () => !!document.querySelector('.tab.active .dot.ok'), null, 12000).catch(() => {});
  await wait(500);
  await p.tap('#mForm button[type=submit]'); await wait(800);
  ok(got === 'keep me\r', '连上以后再点 ↵：照常发出去: ' + JSON.stringify(got));

  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await browser.close(); process.exit();
})().catch((e) => { console.error('✘ 测试出错: ' + (e.stack || e)); process.exit(1); });
