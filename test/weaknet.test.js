'use strict';
// 弱网 (v1.85.15，项目负责人「网络不好时容易卡死、断联，显示正在连接」)：网页经过一个限速的中转连服务端 (同慢网络：
// 服务端发来的按限定的速度转给网页，转不完的在中转里排着，同网络上的缓冲)，主机上的程序像 Claude Code 干活时一样一直刷新画面，
// 输出比网速快得多
// 1. 一直刷新 70 秒：不断线 (不开新连接、不显示「正在连接…」) —— 以前旧画面越积越多，服务端的心跳排在后面，30~60 秒没回音就断开
// 2. 打字的回显不越拖越久 (程序把打的字画在画面最下面，同 Claude Code 的输入框)：服务端跳过中间的画面，只发现在的
// 3. 停下来以后画面是程序最后画的样子 (跳过中间的画面没把画面弄乱)
// 4. 断网期间主机上输出了很多 (补不了缺的，要整份快照)，网络回来但很慢：先显示连上了 (不再「正在连接…」)、
//    输入栏打的字马上发出去，不用等快照下完
const net = require('net');
const { BASE, ok, wait, launch, devices, hostKey, addHost, waitFor } = require('./helpers');
const { Server } = require('ssh2');

// ---- 限速的中转：rate 字节/秒 (所有连接一起分，同一条慢网络)，0 = 不限速；down：新连接一连上就断开 (断网)
let rate = 0, down = false;
const target = new URL(BASE);
const conns = new Set();
const proxy = net.createServer((c) => {
  if (down) { c.destroy(); return; }
  const up = net.connect(+target.port, target.hostname);
  const k = { c, up, q: [], ws: false, upEnd: false };
  conns.add(k);
  c.once('data', (d) => { k.ws = d.toString('latin1').startsWith('GET /ws'); });
  c.on('data', (d) => up.write(d)); // 网页发出去的不限速
  up.on('data', (d) => k.q.push(d));
  const end = () => { conns.delete(k); c.destroy(); up.destroy(); };
  up.on('close', () => { k.upEnd = true; });
  c.on('close', end); c.on('error', end); up.on('error', () => { k.upEnd = true; });
});
setInterval(() => {
  let budget = rate ? Math.round(rate * 0.02) : Infinity;
  for (const k of conns) {
    while (k.q.length && budget > 0) {
      const d = k.q[0];
      if (d.length > budget) { k.c.write(d.subarray(0, budget)); k.q[0] = d.subarray(budget); budget = 0; }
      else { k.c.write(d); k.q.shift(); budget -= d.length; }
    }
    if (k.upEnd && !k.q.length) { conns.delete(k); k.c.end(); }
  }
}, 20);
const backlog = () => [...conns].reduce((n, k) => n + k.q.reduce((a, d) => a + d.length, 0), 0);
// 断网：网页的 WebSocket 连接都断开 (另一头的服务端那条也断)，新连接连不上
const cut = () => { down = true; for (const k of conns) if (k.ws) { conns.delete(k); k.c.destroy(); k.up.destroy(); } };

// ---- 模拟主机：flood = 像 Claude Code 干活时那样每 0.1 秒整屏重画一次 (彩色的字，压缩不了多少)，最下面一行画着打的字；
// stop = 停下来，画最后一屏
const ALPHA = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const bodies = [];
for (let b = 0; b < 40; b++) {
  let out = '';
  for (let r = 0; r < 18; r++) {
    out += `\x1b[${r + 1};1H\x1b[K`;
    for (let c = 0; c < 34; c++) out += `\x1b[38;5;${16 + Math.floor(Math.random() * 216)}m${ALPHA[Math.floor(Math.random() * 62)]}`;
  }
  bodies.push(out + '\x1b[0m');
}
let shell = null, got = '', line = '', last = '', flood = null, frames = 0;
const frame = () => {
  frames++;
  shell.write(bodies[frames % bodies.length] + `\x1b[20;1H\x1b[K TICK ${frames} last:${last}\x1b[21;1H\x1b[K> ${line}`);
};
new Server({ hostKeys: [hostKey()] }, (cl) => {
  cl.on('authentication', (ctx) => ctx.accept());
  cl.on('ready', () => cl.on('session', (acc) => {
    const s = acc();
    s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
    s.on('shell', (a) => {
      const st = a(); shell = st;
      st.write('READY $ ');
      st.on('data', (d) => {
        got += d;
        for (const ch of String(d)) {
          if (ch !== '\r') { line += ch; if (!flood) st.write(ch); continue; }
          const cmd = line; line = '';
          if (cmd === 'flood') { st.write('\x1b[2J'); flood = setInterval(frame, 100); }
          else if (cmd === 'stop') { clearInterval(flood); flood = null; st.write(`\x1b[2J\x1b[H FINAL-SCREEN ${frames}\r\n$ `); }
          else { last = cmd; if (!flood) st.write('\r\n$ '); }
        }
      });
    });
  }));
}).listen(2373, '127.0.0.1');

(async () => {
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const PROXY = `http://127.0.0.1:${proxy.address().port}`;
  await addHost('W', 2373);
  const browser = await launch(['--disable-webgl']); // 用 DOM 渲染，好读出终端每行的字
  const ctx = await browser.newContext({ ...devices['Pixel 7'] });
  // 记下网页开过几条 WebSocket (断了重连、一起试都会开新的)
  await ctx.addInitScript(() => {
    const W = window.WebSocket;
    window.__ws = 0;
    window.WebSocket = class extends W { constructor(u, p) { super(u, p); window.__ws++; } };
  });
  const errors = [];
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(PROXY + '/'); await p.waitForSelector('#app:not(.hidden)');
  await p.tap('#btnToggle'); await p.locator('.host', { hasText: 'W' }).tap();
  await waitFor(p, () => !!document.querySelector('.tab.active .dot.ok'), null, 10000);
  await wait(800);
  const screen = () => p.evaluate(() => [...document.querySelectorAll('.term.active .xterm-rows > div')].map((d) => d.textContent).join('\n'));
  const hint = () => p.evaluate(() => !!document.querySelector('.term.active .conn-hint, .term.active .reconnect')); // 「正在连接… 点击重连」(v1.85.17 起只在右下角的按钮上)
  const wsCount = () => p.evaluate(() => window.__ws);
  const submit = async (text) => {
    await p.tap('#mInput');
    await p.keyboard.type(text);
    await p.tap('#mForm button[type=submit]');
  };
  ok(/READY \$/.test(await screen()), '连上了');

  // ---- 1~2. 一直刷新、网速只有 10KB/s
  await submit('flood');
  await waitFor(p, () => /TICK \d+/.test(document.querySelector('.term.active .xterm-rows')?.textContent || ''), null, 5000);
  rate = 10000;
  const ws0 = await wsCount();
  const t0 = Date.now();
  let hinted = 0, maxBacklog = 0;
  const lats = [];
  const watch = setInterval(async () => {
    maxBacklog = Math.max(maxBacklog, backlog());
    try { if (!hinted && await hint()) hinted = Date.now() - t0; } catch {}
  }, 200);
  for (let i = 1; Date.now() - t0 < 70000; i++) {
    await wait(i === 1 ? 4000 : 9000);
    const mark = 'mk' + i;
    const ts = Date.now();
    got = '';
    await submit(mark);
    let lat = -1;
    while (Date.now() - ts < 20000) { if ((await screen()).includes('last:' + mark)) { lat = Date.now() - ts; break; } await wait(100); }
    lats.push(lat);
  }
  clearInterval(watch);
  const ws1 = await wsCount();
  const secs = ((Date.now() - t0) / 1000).toFixed(0);
  ok(ws1 === ws0, `网速 10KB/s、画面一直在刷新 ${secs} 秒：没断开重连 (开了 ${ws1 - ws0} 条新连接)`);
  ok(!hinted, `一直没显示「正在连接…」${hinted ? `(${hinted} ms 时显示了)` : ''}`);
  ok(lats.every((l) => l >= 0 && l < 6000), `打的字一直在 6 秒内画出来，不越拖越久: ${lats.join(' / ')} ms`);
  ok(maxBacklog < 200 * 1024, `路上积压的一直不多 (最多 ${(maxBacklog / 1024).toFixed(0)}KB)；主机上画了 ${frames} 屏`);

  // ---- 3. 停下来 (网速恢复)：画面是程序最后画的样子
  rate = 0;
  await submit('stop');
  await waitFor(p, () => /FINAL-SCREEN \d+/.test(document.querySelector('.term.active .xterm-rows')?.textContent || ''), null, 10000).catch(() => {});
  const fin = await screen();
  ok(/FINAL-SCREEN \d+/.test(fin) && !/TICK/.test(fin), '停下来以后画面是程序最后画的样子');

  // ---- 4. 断网期间主机上输出了很多，网络回来但很慢 (20KB/s)：先显示连上了，打的字马上发出去，不用等整份快照下完
  cut();
  await wait(300);
  got = '';
  // 断网期间：主机输出 1.5MB 多 (服务端只留最近 1MB 能补，补不了，要整份快照：最多 5000 行)
  { let o = ''; for (let i = 0; i < 30000; i++) o += `line ${i} ${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}\r\n`; shell.write(o + 'END-OF-LINES\r\n$ '); }
  await wait(3000);
  rate = 20000;
  down = false;
  const tr = Date.now();
  // 网页按退避重连 (最多等几秒)
  await waitFor(p, () => !!document.querySelector('.tab.active .dot.ok') && !document.querySelector('.term.active .conn-hint, .term.active .reconnect'), null, 30000);
  const tOk = Date.now() - tr;
  await submit('quick');
  const tq0 = Date.now();
  while (Date.now() - tq0 < 20000 && !got.includes('quick')) await wait(100);
  const tQuick = got.includes('quick') ? Date.now() - tr : -1;
  let tEnd = -1;
  while (Date.now() - tr < 60000) { if ((await screen()).includes('END-OF-LINES')) { tEnd = Date.now() - tr; break; } await wait(200); }
  ok(tEnd > 0, `整份快照下完了 (网络回来后 ${tEnd} ms)`);
  ok(tOk >= 0 && tEnd > 0 && tOk < tEnd - 2000, `先显示连上了 (${tOk} ms)，不用等快照下完 (${tEnd} ms)`);
  ok(tQuick > 0 && tQuick < tEnd, `输入栏打的字马上发出去了 (${tQuick} ms，快照 ${tEnd} ms 才下完)`);
  ok(!(await hint()), '最后没有「正在连接…」');

  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await browser.close(); process.exit();
})().catch((e) => { console.error('✘ 测试出错: ' + (e.stack || e)); process.exit(1); });
