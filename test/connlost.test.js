'use strict';
// 断开检测 (v1.85.16，项目负责人「去掉双连接的功能，检测到断联就出现重连按钮，点击就重新连接」「增强断联的检测」)：
// 一个标签只有一条连接 (以前 v1.85.4~1.85.15 新旧连接一起试)。网页自己查连接还活着没有：发心跳，等一会儿没回话就算断了 ——
// 关掉、马上显示「重新连接」按钮 (点了立刻重连)、同时自动重连 (前台时第一次马上、之后 1、2、3 秒)
// 1. 后台待了 5 秒回来，连接好好的：心跳一个来回就接着用，不开新连接；不会被锁住，别的设备照样锁着
// 2. 连接死了 (两头的消息都不转)，后台期间主机还在输出：回来查出断了，马上重连，断的时候的输出一次不落、不重复；服务端按编号马上断开死连接
// 2b. 新连接也慢：显示「重新连接」按钮 (不另外显示「正在连接…」)，点了马上再连一次，连上按钮消失
// 3. 页面在前台、连接死了，打了字：几秒查出断了，换上新连接
// 3b. 页面在前台、连接死了，什么都不做：闲了 3 秒就查，几秒内查出断了 (以前要等 25 秒一次的心跳，再等 5 秒)
// 4. 网络变了 (Wi-Fi → 流量)：直接换新连接 (不查，旧连接多半死了)；慢的时候显示「正在连接…」，在终端正中，和其他提示一个位置
// 8. 重连卡在半路 (连接请求一直没回音)：网络恢复 (online) 时马上重来
// 9. 卡在半路、也没有网络事件：6 秒什么都没收到就放弃这次，照常重连
// 6. 网络慢、连接活着 (来回 2.2 秒)：打字查连接时等得够久，不当成断了
// 7. 网络更慢 (测到的来回 4 秒)：按测到的来回时间多等，不当成断了
const { BASE, ok, wait, launch, devices, hostKey, addHost, waitFor } = require('./helpers');
const { Server } = require('ssh2');

let shell = null, got = '';
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => {
    const s = acc();
    s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
    s.on('shell', (a) => {
      const st = a(); shell = st;
      st.write('READY $ ');
      st.on('data', (d) => { got += d; st.write(String(d).replace(/\r/g, '\r\n')); }); // 回显
    });
  }));
}).listen(2362, '127.0.0.1');

(async () => {
  await addHost('R', 2362);
  const browser = await launch(['--disable-webgl']); // 用 DOM 渲染，好读出终端每行的字
  const ctx = await browser.newContext({ ...devices['Pixel 7'] });
  // 网络信息：页面里换成可以手动改 type 的假对象 (安卓 Chrome 有 navigator.connection.type)
  await ctx.addInitScript(() => {
    const c = new EventTarget(); c.type = 'wifi';
    Object.defineProperty(navigator, 'connection', { configurable: true, get: () => c });
  });
  const errors = [];
  // ---- 拦 WebSocket：每条连接记下什么时候开的、两头什么时候关的；dead = 两头的消息都不转、页面关了也不告诉服务端 (假死)
  // delayNew：新开的连接上服务端发来的晚这么久转给页面 (同真实网络里建连接要多几个来回)；某条连接的 delay 改了，之后的照新的晚 (网络变慢)。
  // stallNext：接下来这么多条连接卡在半路 (页面那边一直是「正在连」，同信号差时连接请求发出去了没回音)
  const routes = [];
  let delayNew = 0, stallNext = 0;
  await ctx.routeWebSocket(/\/ws$/, (ws) => {
    if (stallNext > 0) { stallNext--; routes.push({ stalled: true, dead: true, at: Date.now(), pageClosed: 0 }); return new Promise(() => {}); }
    const server = ws.connectToServer();
    const r = { dead: false, at: Date.now(), attached: 0, pageClosed: 0, serverClosed: 0, drop: null, delay: routes.length ? delayNew : 0, ws, server };
    routes.push(r);
    ws.onMessage((m) => {
      if (r.dead) return;
      if (typeof m === 'string' && m.includes('"type":"events"')) r.events = true; // 页面的事件连接 (见 15-sync.js)，不是标签的
      if (typeof m === 'string' && m.includes('"type":"attach"')) r.drop = JSON.parse(m).drop || null;
      server.send(m);
    });
    server.onMessage((m) => {
      if (r.dead) return;
      if (!r.attached && typeof m === 'string' && m.includes('"attached"')) r.attached = Date.now();
      if (r.delay) setTimeout(() => { if (!r.dead) ws.send(m); }, r.delay); else ws.send(m);
    });
    ws.onClose(() => { r.pageClosed = Date.now(); if (!r.dead) server.close(); });
    server.onClose(() => { r.serverClosed = Date.now(); ws.close(); });
  });

  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
  await p.evaluate(() => { window.__shift = 0; const real = Date.now; Date.now = () => real() + window.__shift; });
  await p.tap('#btnToggle'); await p.locator('.host', { hasText: 'R' }).tap();
  await waitFor(p, () => !!document.querySelector('.tab.active .dot.ok'), null, 10000);
  await wait(800);
  const screen = () => p.evaluate(() => [...document.querySelectorAll('.term.active .xterm-rows > div')].map((d) => d.textContent.trim()).filter(Boolean).join('\n'));
  const shown = async (re, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { if (re.test(await screen())) return Date.now() - t; await wait(30); } return -1; };
  const locked = () => p.evaluate(() => !!document.querySelector('.term.active .owner-notice') || document.querySelector('.term.active .term-box').classList.contains('mirror'));
  // 打字 (手机输入栏)，返回主机收到没有
  const send = async (text) => {
    await p.tap('#mInput');
    await p.keyboard.type(text);
    await p.tap('#mForm button[type=submit]');
  };
  const type = async (text) => {
    got = '';
    await send(text);
    for (let i = 0; i < 40 && !got.includes(text); i++) await wait(100);
    return got.includes(text);
  };
  const setHidden = (hidden, away = 0) => p.evaluate(([h, a]) => {
    window.__shift += a;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, [hidden, away]);
  // 标签的连接 (不算事件连接)、现在开着的几条、现在用的那条
  const tabs = () => routes.filter((r) => !r.events);
  const live = () => tabs().filter((r) => !r.pageClosed && !r.dead).length;
  const hintText = () => p.evaluate(() => document.querySelector('.term.active .conn-hint')?.textContent || '');
  const btnText = () => p.evaluate(() => document.querySelector('.term.active .reconnect')?.textContent || '');
  const cur = () => tabs().filter((r) => !r.pageClosed && !r.dead).pop();
  // 等 ms 以内出现第 n 条连接 (开始连了)、它接上了会话
  const opened = async (n, ms) => { for (let i = 0; i < ms / 25 && tabs().length <= n; i++) await wait(25); return tabs()[n]; };
  const attached = async (n, ms) => { for (let i = 0; i < ms / 25 && !tabs()[n]?.attached; i++) await wait(25); return tabs()[n]?.attached || 0; };
  ok(/READY \$/.test(await screen()) && live() === 1, '连上了 (一条连接)');

  // 别的设备 (电脑) 也开着这个会话：手机在用，电脑锁着
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const q = await ctx2.newPage();
  q.on('pageerror', (e) => errors.push(e.message));
  await q.goto(BASE + '/'); await q.waitForSelector('#app:not(.hidden)');
  await waitFor(q, () => !!document.querySelector('.tab.active .dot.ok'), null, 10000);
  await wait(800);
  const qNotice = () => q.evaluate(() => document.querySelector('.term.active .owner-notice')?.textContent || '');
  ok(/手机/.test(await qNotice()) && !(await locked()), '电脑上锁着 (正在手机上使用)，手机没锁: ' + await qNotice());

  // ---- 1. 连接好好的：在后台待了 5 秒回来，心跳一个来回就接着用，不开新连接
  const n1 = tabs().length, old1 = cur();
  await setHidden(true);
  await setHidden(false, 5000);
  await wait(2500);
  ok(tabs().length === n1 && !old1.pageClosed && live() === 1, `回到前台：连接好好的，接着用，没开新连接 (${tabs().length - n1} 条)`);
  ok(!(await hintText()) && !(await btnText()), '不显示「正在连接…」，也没有「重新连接」按钮');
  ok(!(await locked()) && /手机/.test(await qNotice()), '手机没被锁住，电脑上照样显示正在手机上使用');
  ok(await type('echo one'), '打字照常发到主机');
  shell.write('\r\nAFTER-1 输出照常\r\n$ ');
  ok(await shown(/AFTER-1/) >= 0, '输出照常显示');

  // ---- 2. 连接死了：后台期间主机还在输出；回来查出断了 (2 秒没回话)，马上重连
  await wait(500);
  const old2 = cur();
  old2.dead = true;
  await setHidden(true);
  shell.write('\r\nDEAD-2 死的时候的输出\r\n$ ');
  await wait(300);
  const n2 = tabs().length;
  const t2 = Date.now();
  await setHidden(false, 5000);
  const r2 = await opened(n2, 4000);
  const s2 = r2 ? r2.at - t2 : -1;
  ok(s2 >= 1800 && s2 < 2800, `回到前台：心跳 2 秒没回话，算断了，马上重连 (${s2} ms)`);
  const ts2 = await shown(/DEAD-2/);
  ok(ts2 >= 0 && Date.now() - t2 < 3500, `重连上了，看到死的时候的输出 (回来后 ${Date.now() - t2} ms)`);
  for (let i = 0; i < 40 && !old2.serverClosed; i++) await wait(50);
  ok(r2?.drop && old2.serverClosed && old2.serverClosed - t2 < 3500, `服务端按编号马上断开死掉的连接 (回来后 ${old2.serverClosed ? old2.serverClosed - t2 : '-'} ms，以前要等心跳 30~60 秒)`);
  ok(live() === 1 && !(await locked()), '只剩新连接，没被锁住');
  ok(/手机/.test(await qNotice()), '电脑上照样显示正在手机上使用');
  const n2b = await p.evaluate(() => ([...document.querySelectorAll('.term.active .xterm-rows > div')].map((d) => d.textContent).join('\n').match(/DEAD-2/g) || []).length);
  ok(n2b === 1, `那段输出只出现一次 (${n2b})`);
  ok(!(await btnText()), '连上了：没有按钮');
  ok(await type('echo two'), '重连以后打字照常');

  // ---- 2b. 连接死了，新连接也慢 (2.5 秒才回话)：查出断了就显示「重新连接」按钮，不另外显示「正在连接…」；
  //      点按钮马上再连一次；连上按钮消失
  delayNew = 2500;
  await wait(500);
  cur().dead = true;
  const nb = tabs().length;
  const tb = Date.now();
  await send('b'); // 打了字：3 秒没回话算断了
  let bt = 0;
  while (Date.now() - tb < 5000) { if (/重连/.test(await btnText())) { bt = Date.now() - tb; break; } await wait(50); }
  ok(bt > 0 && bt < 4000, `打了字 3 秒内没回话：马上显示「重新连接」按钮 (${bt} ms): ${await btnText()}`);
  ok(!(await hintText()), '有按钮就不另外显示「正在连接…」');
  ok(tabs().length === nb + 1, '同时自动重连了 (开了一条新连接)');
  await p.tap('.term.active .reconnect');
  await wait(200);
  ok(tabs().length === nb + 2, `点按钮：马上再连一次 (开了 ${tabs().length - nb} 条)`);
  ok(/重连/.test(await btnText()), '连上之前按钮一直在');
  for (let i = 0; i < 80 && await btnText(); i++) await wait(50);
  ok(!(await btnText()) && live() === 1, '连上了：按钮消失，只剩一条连接');
  delayNew = 0;
  ok(await type('echo two-b'), '打字照常');

  // ---- 3. 页面一直在前台、连接死了：打字 3 秒没回话，算断了，重连
  await wait(500);
  const old3 = cur();
  old3.dead = true;
  const n3 = tabs().length;
  const t3 = Date.now();
  got = '';
  await send('lost3'); // 发在死连接上，换上新连接后补发 (服务端按编号去重，见 inresend 测试)
  const r3 = await opened(n3, 5000);
  const s3 = r3 ? (r3.at - t3) / 1000 : 99;
  ok(s3 > 1 && s3 < 4, `打了字 ${s3.toFixed(1)} 秒没回话：算断了，重连 (3 秒；之前闲着时开始查的那次更早到点就按那次)`);
  for (let i = 0; i < 40 && !got.includes('lost3'); i++) await wait(50);
  ok(got.includes('lost3'), '断的时候打的字换上新连接后补发了');
  await wait(300);
  ok(live() === 1 && old3.serverClosed, '死掉的连接服务端也断开了');

  // ---- 3b. 页面在前台、连接死了、什么都不做：闲了 3 秒查一下，4 秒没回话算断了 (以前要等 25 秒一次的心跳，再等 5 秒)
  await wait(1500);
  const old3b = cur();
  old3b.dead = true;
  const n3b = tabs().length;
  const t3b = Date.now();
  const r3b = await opened(n3b, 12000);
  const s3b = r3b ? (r3b.at - t3b) / 1000 : 99;
  ok(s3b > 3 && s3b < 9, `什么都不做：${s3b.toFixed(1)} 秒查出断了，重连 (以前 25~30 秒)`);
  await attached(n3b, 3000);
  ok(await type('echo three-b'), '重连以后打字照常');

  // ---- 4. 网络变了 (Wi-Fi → 流量)：不查，直接换新连接；新连接慢 (1.5 秒) 时显示「正在连接…」
  delayNew = 1500;
  await wait(2500); // 刚换的连接 2 秒内不再换
  const n4 = tabs().length, old4 = cur();
  await p.evaluate(() => { navigator.connection.type = 'cellular'; navigator.connection.dispatchEvent(new Event('change')); });
  const r4 = await opened(n4, 1500);
  ok(r4 && old4.pageClosed, '网络类型变了：马上换新连接，旧的关掉');
  let th = -1;
  for (let i = 0; i < 40; i++) { if (/正在连接/.test(await hintText())) { th = Date.now() - r4.at; break; } await wait(50); }
  ok(th >= 600 && th < 1400, `新连接 0.8 秒还没好：显示「正在连接…」(${th} ms)，不是「重新连接」按钮 (没断，是换): ${await btnText()}`);
  // 和其他提示 (.font-toast) 同一个位置；手机上是终端正中
  const center = (sel) => p.evaluate((qs) => { const r = document.querySelector(qs)?.getBoundingClientRect(); return r && { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; }, sel);
  const hc = await center('.term.active .conn-hint'), bc = await center('.term.active .term-box');
  ok(hc && Math.abs(hc.x - bc.x) < 4 && Math.abs(hc.y - bc.y) < 4, `手机上在终端正中: ${JSON.stringify(hc)} / ${JSON.stringify(bc)}`);
  // 那个位置正显示着别的提示：先让它，它没了再显示
  const vis = () => p.evaluate(() => { const h = document.querySelector('.term.active .conn-hint'); return !!h && getComputedStyle(h).display !== 'none'; });
  await p.evaluate(() => { const t = document.createElement('div'); t.className = 'font-toast'; t.id = 'fakeToast'; t.textContent = '别的提示'; document.querySelector('.term.active .term-box').appendChild(t); });
  const tc = await center('#fakeToast');
  ok(tc && Math.abs(tc.x - hc.x) < 4 && Math.abs(tc.y - hc.y) < 4, `和其他提示同一个位置: ${JSON.stringify(tc)}`);
  ok(!(await vis()), '同一个位置正显示着别的提示：先不显示，不叠在一起');
  await p.evaluate(() => document.getElementById('fakeToast').remove());
  ok(await vis(), '别的提示没了：接着显示');
  for (let i = 0; i < 80 && await hintText(); i++) await wait(50);
  ok(!(await hintText()) && live() === 1, '新连接连上：提示消失');
  const n4b = tabs().length;
  await p.evaluate(() => navigator.connection.dispatchEvent(new Event('change'))); // 只是网速估计变了 (type 没变)
  await wait(600);
  ok(tabs().length === n4b, '类型没变的 change 不算');
  delayNew = 0;

  // ---- 8. 连接断了、重连卡在半路 (连接请求一直没回音)：网络恢复 (online) 时马上重来，不等浏览器自己放弃
  await wait(2500);
  stallNext = 1;
  const n8 = tabs().length, r8 = cur();
  r8.server.close(); r8.ws.close(); // 断了：页面马上重连，这次卡住
  await opened(n8, 3000);
  ok(tabs()[n8]?.stalled, '断了以后重连：这次卡在半路');
  await wait(2500);
  ok(/重连/.test(await btnText()) && !(await hintText()), `卡着的时候显示「重新连接」按钮: ${await btnText()}`);
  const t8 = Date.now();
  await p.evaluate(() => window.dispatchEvent(new Event('online')));
  const a8 = await attached(n8 + 1, 1500);
  ok(a8 && a8 - t8 < 1500, `网络恢复：马上重来，连上了 (${a8 ? a8 - t8 : '-'} ms)`);
  await waitFor(p, () => !!document.querySelector('.tab.active .dot.ok'), null, 5000);
  for (let i = 0; i < 40 && await btnText(); i++) await wait(50);
  ok(!(await btnText()) && !(await hintText()) && live() === 1, '连上了：按钮消失，只剩一条连接');
  ok(await type('echo eight'), '打字照常');

  // ---- 9. 卡在半路、也没有网络事件：6 秒什么都没收到就放弃这次，照常重连 (以前 10 秒；再以前要等浏览器自己放弃，一两分钟)。
  //      等多久按测到的来回时间放长 (6 倍)：上面 4 的那条连接慢 1.5 秒，先打开延迟详情测几次 (2 秒一次)，让测到的变回正常
  await p.evaluate(() => document.getElementById('lat').click());
  await wait(7000);
  await p.evaluate(() => document.getElementById('lat').click());
  await wait(500);
  stallNext = 1;
  const n9 = tabs().length, r9 = cur();
  r9.server.close(); r9.ws.close();
  await opened(n9, 3000);
  ok(tabs()[n9]?.stalled, '断了以后重连：这次卡在半路');
  await attached(n9 + 1, 12000);
  const s9 = tabs()[n9 + 1]?.attached ? (tabs()[n9 + 1].at - tabs()[n9].at) / 1000 : 99;
  ok(s9 >= 6.5 && s9 < 8.5, `卡了 6 秒放弃这次，1 秒后再连，连上了 (卡着的那条开始后 ${s9.toFixed(1)} 秒)`);
  await waitFor(p, () => !!document.querySelector('.tab.active .dot.ok'), null, 5000);
  ok(live() === 1, '只剩一条连接');
  ok(await type('echo nine'), '打字照常');

  // ---- 6. 网络慢、连接活着 (来回 2.2 秒，刚变慢：之前测到的来回时间还很短)：打了字查连接等 3 秒，回话到了，不当成断了
  await wait(1500);
  const old6 = cur(), n6 = tabs().length;
  old6.delay = 2200;
  got = '';
  const t6 = Date.now();
  await send('slow6');
  let hint6 = 0;
  while (Date.now() - t6 < 6000) { if (!hint6 && (await hintText() || await btnText())) hint6 = Date.now() - t6; await wait(50); }
  ok(tabs().length === n6 && !old6.pageClosed, `来回 2.2 秒：不当成断了，没重连 (开了 ${tabs().length - n6} 条)`);
  ok(!hint6, `不显示「正在连接…」/「重新连接」(${hint6 ? hint6 + ' ms 时显示了' : '没显示'})`);
  ok(got.includes('slow6'), '打的字主机收到了');

  // ---- 7. 网络更慢 (测到的来回 4 秒)：按测到的来回时间多等 (3 倍，最多 6 秒)，不当成断了 (固定等 3 秒的话就断了)
  old6.delay = 4000;
  await p.evaluate(() => document.getElementById('lat').click()); // 打开延迟详情：2 秒测一次
  const t7a = Date.now();
  let rt7 = 0;
  while (Date.now() - t7a < 20000) {
    rt7 = parseInt(await p.evaluate(() => document.querySelector('#latPop .lp-row b')?.textContent || '')) || 0;
    if (rt7 >= 3500) break;
    await wait(200);
  }
  await p.evaluate(() => document.getElementById('lat').click()); // 关掉
  ok(rt7 >= 3500, `测到的来回时间变长了 (${rt7} ms)`);
  ok(tabs().length === n6 && !old6.pageClosed, `测的期间 (每次 4 秒才回话) 也没当成断了 (开了 ${tabs().length - n6} 条)`);
  const n7 = tabs().length;
  got = '';
  await send('slow7');
  await wait(7000);
  ok(tabs().length === n7 && cur() === old6, `来回 4 秒：打了字等回话，7 秒内没重连 (开了 ${tabs().length - n7} 条)`);
  ok(got.includes('slow7'), '打的字主机收到了');
  old6.delay = 0;

  ok(!(await locked()) && /手机/.test(await qNotice()), '最后：手机还在用，电脑还锁着');
  // 电脑上提示也在终端正中；锁住的提示 (也在正中) 显示着时挪到它下面，不叠在一起
  const qpos = await q.evaluate(() => {
    const box = document.querySelector('.term.active .term-box'), n = box.querySelector('.owner-notice');
    const t = document.createElement('div'); t.className = 'font-toast'; t.textContent = '别的提示'; box.appendChild(t);
    const [b, nr, tr] = [box, n, t].map((x) => x.getBoundingClientRect());
    t.remove();
    return { boxX: Math.round(b.left + b.width / 2), toastX: Math.round(tr.left + tr.width / 2), noticeBottom: Math.round(nr.bottom), toastTop: Math.round(tr.top), boxBottom: Math.round(b.bottom), toastBottom: Math.round(tr.bottom) };
  });
  ok(Math.abs(qpos.toastX - qpos.boxX) < 4 && qpos.toastTop > qpos.noticeBottom && qpos.toastBottom < qpos.boxBottom,
    '电脑上锁着时：提示左右居中，在锁住的提示下面 ' + JSON.stringify(qpos));
  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await browser.close(); process.exit();
})().catch((e) => { console.error('✘ 测试出错: ' + (e.stack || e)); process.exit(1); });
