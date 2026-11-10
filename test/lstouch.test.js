'use strict';
// 手机上滑开历史画面的触发 (v1.86.0)：常驻会话里程序没开鼠标 (Claude Code 普通模式，只能看历史视图) 时，
// 手指往下挪一点点 (12px) 就去取历史，不用等挪满 3 行 (约 50px)；
// 历史来了以后，内容回到手指底下 (去取之前挪的 + 等的时候又挪的，都补上)；
// 手指点一下时的抖动、往上滑不去取；打开、关掉连着来几次，每次都打得开；
// 往上推回实时画面后马上再往下滑也打得开 (以前推回去的 0.4 秒静默期把手指新按下的这一下也吞了)。
// 常驻会话用 Playwright 拦 WebSocket 模拟 (同 wakescroll)：给会话信息加上 daemonId，取历史由这里回答
const { BASE, ok, wait, launch, devices, hostKey, addHost, waitFor } = require('./helpers');
const { Server } = require('ssh2');

const ROWS = Array.from({ length: 300 }, (_, i) => `row ${i + 1} 一行输出 abc`);
const HIST = ROWS.join('\n') + '\nLIVE $\n';
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => {
    const s = acc();
    s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
    s.on('shell', (a) => { const st = a(); st.write(ROWS.join('\r\n') + '\r\nLIVE $ '); st.on('data', () => {}); });
  }));
}).listen(2365, '127.0.0.1');

(async () => {
  await addHost('D', 2365);
  const browser = await launch(['--disable-webgl']); // 用 DOM 渲染，好读出终端每行的字
  const ctx = await browser.newContext({ ...devices['Pixel 7'] });
  const errors = [];
  let histReqs = 0, histDelay = 0;
  await ctx.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      if (typeof msg === 'string' && msg.includes('"tmux-history"')) {
        histReqs++;
        setTimeout(() => { try { ws.send(JSON.stringify({ type: 'tmux-history', ok: true, data: HIST })); } catch {} }, histDelay);
        return;
      }
      server.send(msg);
    });
    server.onMessage((msg) => {
      if (typeof msg === 'string' && msg.includes('"attached"')) {
        const o = JSON.parse(msg);
        if (o.session.title === 'D') { o.session.params = { ...o.session.params, daemonId: '1' }; msg = JSON.stringify(o); }
      }
      ws.send(msg);
    });
  });

  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
  await p.tap('#btnToggle'); await p.locator('.host', { hasText: 'D' }).tap();
  await waitFor(p, () => !!document.querySelector('.tab.active .dot.ok'), null, 8000);
  await wait(800);
  // 网页这边记下：每次手指挪到哪 (时间, y)，第一条取历史的消息什么时候发出去
  await p.evaluate(() => {
    window.__moves = []; window.__histAt = 0;
    document.addEventListener('touchmove', (e) => window.__moves.push([performance.now(), e.touches[0].clientY]), { capture: true, passive: true });
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d) { if (!window.__histAt && typeof d === 'string' && d.includes('"tmux-history"')) window.__histAt = performance.now(); return send.call(this, d); };
  });
  const cdp = await ctx.newCDPSession(p);
  const box = await p.locator('.term.active .term-box').boundingBox();
  const x = box.x + box.width / 2, y0 = box.y + 120;
  // 手指从 y0 往下挪 dist (px)，每 16ms 挪 step；lift：最后松不松手
  const drag = async (dist, step = 2, lift = true) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
    for (let d = step; Math.abs(d) <= Math.abs(dist); d += step) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 + d }] }); await wait(16); }
    if (lift) await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  const view = () => p.evaluate(() => !!document.querySelector('.term.active .lscroll'));
  const reset = () => p.evaluate(() => { window.__moves = []; window.__histAt = 0; });
  // 取历史发出去时手指挪了多远
  const movedAtReq = () => p.evaluate((y) => {
    const m = window.__moves.filter(([t]) => t <= window.__histAt).pop();
    return window.__histAt && m ? m[1] - y : -1;
  }, y0);

  // ---- 1. 点一下时的抖动 (挪了 6px)、往上滑：不去取历史
  await drag(6, 2); await wait(600);
  ok(histReqs === 0 && !(await view()), `手指点一下时抖了 6px：不去取历史 (取了 ${histReqs} 次)`);
  await drag(-80, -4); await wait(600);
  ok(histReqs === 0 && !(await view()), `手指往上滑：不去取历史 (取了 ${histReqs} 次)`);

  // ---- 2. 慢慢往下滑一点点：挪到 12px 左右就去取 (以前要挪满 3 行，约 50px)
  // 手指底下那一行 (实时画面里) 是哪一行、在哪个高度
  const under = await p.evaluate((y) => {
    const rows = [...document.querySelectorAll('.term.active .xterm-rows > div')];
    const r = rows.find((d) => { const b = d.getBoundingClientRect(); return b.top <= y && b.bottom > y; });
    return r && { text: r.textContent.trim(), top: r.getBoundingClientRect().top };
  }, y0);
  histDelay = 300; // 历史晚 0.3 秒来 (远的主机)：这期间手指接着往下挪
  await reset();
  await drag(40, 2, false);
  const at = await movedAtReq();
  ok(histReqs === 1 && at >= 12 && at <= 20, `慢慢往下滑：手指挪到 ${at}px 就去取历史 (12px 起，以前要约 50px)`);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await waitFor(p, () => !!document.querySelector('.term.active .lscroll'), null, 3000).catch(() => {});
  await wait(800); // 往回补的动画 (150ms) 做完、输入栏收完
  // 历史视图里同一行现在在哪个高度：应该跟着手指往下挪了 40px (去取之前挪的 + 等的时候挪的)
  const after = await p.evaluate((t) => {
    const pre = document.querySelector('.term.active .ls-body');
    if (!pre) return null;
    const w = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const i = n.data.indexOf(t + ' 一行');
      if (i < 0 || /\d/.test(n.data[i + t.length] || '')) continue;
      const rg = document.createRange(); rg.setStart(n, i); rg.setEnd(n, i + t.length);
      return rg.getBoundingClientRect().top;
    }
    return null;
  }, under.text.replace(/ 一行.*$/, ''));
  const lh = await p.evaluate(() => parseFloat(document.querySelector('.term.active .ls-body').style.lineHeight));
  ok(under && after != null && Math.abs(after - (under.top + 40)) <= lh * 0.6,
    `打开后内容回到手指底下：「${under?.text}」从 ${under?.top?.toFixed(1)} 跟着手指挪到 ${after?.toFixed(1)} (手指挪了 40px，一行 ${lh}px)`);

  // ---- 3. 打开、关掉连着来几次：每次手指往下挪 20px 都打得开
  histDelay = 0;
  let opened = 0;
  const N = 5;
  for (let i = 0; i < N; i++) {
    await p.locator('.term.active .ls-close').tap();
    await waitFor(p, () => !document.querySelector('.term.active .lscroll'), null, 2000);
    await wait(300);
    await drag(20, 4);
    if (await waitFor(p, () => !!document.querySelector('.term.active .lscroll'), null, 2000).then(() => true, () => false)) opened++;
    await wait(400);
  }
  ok(opened === N, `打开、关掉连着 ${N} 次，每次手指往下挪 20px 都打开了 (${opened} 次)`);

  // ---- 4. 在最底下往上推回实时画面，马上 (0.1 秒后) 再往下滑：照样打开
  // 以前推回去留 0.4 秒静默期 (挡电脑滚轮那一下末尾的抖动)，手指新按下的这一下也被吞掉，每挪一点还往后延，这一下整个没反应
  let reopened = 0;
  for (let i = 0; i < 3; i++) {
    await waitFor(p, () => !!document.querySelector('.term.active .lscroll'), null, 2000).catch(() => {});
    await p.evaluate(() => { const pre = document.querySelector('.term.active .ls-body'); pre.scrollTop = pre.scrollHeight; });
    await wait(100);
    const pb = await p.locator('.term.active .ls-body').boundingBox();
    const px = pb.x + pb.width / 2, py = pb.y + pb.height / 2;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: px, y: py }] });
    for (let d = 10; d <= 80; d += 10) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: px, y: py - d }] }); await wait(16); }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await waitFor(p, () => !document.querySelector('.term.active .lscroll'), null, 2000).catch(() => {});
    if (await view()) continue;
    await wait(100);
    await drag(20, 4);
    if (await waitFor(p, () => !!document.querySelector('.term.active .lscroll'), null, 2000).then(() => true, () => false)) reopened++;
    await wait(400);
  }
  ok(reopened === 3, `在最底下往上推回实时画面，0.1 秒后马上再往下滑 20px：3 次都打开了 (${reopened} 次)`);

  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await browser.close(); process.exit();
})().catch((e) => { console.error('✘ 测试出错: ' + (e.stack || e)); process.exit(1); });
