'use strict';
// 换网络 (项目负责人 iPhone Safari 上「换 Wi-Fi 后一直在重连、连不上，后台划掉再打开就好了」)：
// 网页经过一个中转连服务端，中转模拟换网络：旧的连接断开 (reset) 或者悄悄死掉 (blackhole：两头都不再转，也不断开)，
// 网络没好之前新连接连不上 (refuse：马上断开) 或者卡在半路 (hang：接上了但什么都不转)，过一会儿网络好了。
// 量从网络好了到每个标签都换上新连接 (新连接上收到了东西) 要多久。三个标签，WebKit (iPhone) 和 Chromium (安卓) 各跑一遍。
// A. 换 Wi-Fi，旧连接马上断开：网络一通就连上 (前台时重连第一次马上、之后 0.5、1、1、2… 秒)
// B. 旧连接悄悄死了、页面在前台、什么都不做：闲了 3 秒查一下，4 秒没回话算断了；一个标签断了别的标签马上也查。
//    v1.85.15 要 27 秒 (25 秒一次的心跳 + 5 秒)
// C. 去「设置」里换 Wi-Fi 再回来：回到页面查一下 (2 秒没回话算断了)
// 真 iPhone 上 Safari 换网络后会坏掉 (新连接全都马上失败，退出 Safari 或关开一次 Wi-Fi 才好，WebKit 的问题)，这里模拟不了
const net = require('net');
const { BASE, ok, wait, devices, hostKey, addHost, waitFor } = require('./helpers');
const { chromium, webkit } = require('playwright-core');
const { Server } = require('ssh2');
const say = (m) => console.log('  · ' + m); // 量出来的数 (✔ 的行跑测试时不显示)

// ---- 中转：mode 是新连接怎么样 (ok / refuse / hang)
let mode = 'ok';
const target = new URL(BASE);
const conns = new Set();
const proxy = net.createServer((c) => {
  if (mode === 'refuse') { c.destroy(); return; }
  const k = { c, dead: mode === 'hang' };
  const up = net.connect(+target.port, target.hostname);
  k.up = up;
  conns.add(k);
  c.on('data', (d) => { if (!k.dead) up.write(d); });
  up.on('data', (d) => { if (!k.dead) c.write(d); });
  const end = () => { conns.delete(k); c.destroy(); up.destroy(); };
  c.on('close', end); up.on('close', end); c.on('error', end); up.on('error', end);
});
// 换网络：旧连接 reset (马上断开，iPhone 上网络接口变了常见) 或 blackhole (悄悄死掉)；之后 gap 毫秒新连接按 during 处理，然后正常
const switchNet = (old, during, gap) => {
  for (const k of [...conns]) {
    if (old === 'reset') { conns.delete(k); k.c.resetAndDestroy?.() ?? k.c.destroy(); k.up.destroy(); } else k.dead = true;
  }
  mode = during;
  return new Promise((r) => setTimeout(() => { mode = 'ok'; r(Date.now()); }, gap));
};

let shell = 0;
new Server({ hostKeys: [hostKey()] }, (cl) => {
  cl.on('authentication', (ctx) => ctx.accept());
  cl.on('ready', () => cl.on('session', (acc) => {
    const s = acc();
    s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
    s.on('shell', (a) => { const st = a(); shell++; st.write('READY $ '); st.on('data', (d) => st.write(String(d).replace(/\r/g, '\r\n'))); });
  }));
}).listen(2374, '127.0.0.1');

async function run(engine, device) {
  const browser = await engine.launch(engine === chromium ? { args: ['--no-sandbox'] } : {});
  const ctx = await browser.newContext({ ...devices[device] });
  // 记下每条 WebSocket：什么时候开的、第一次收到东西、关掉
  await ctx.addInitScript(() => {
    const W = window.WebSocket;
    window.__wsl = [];
    window.WebSocket = class extends W {
      constructor(u, p) {
        super(u, p);
        const e = { t: Date.now(), rx: 0, close: 0 };
        window.__wsl.push(e);
        this.addEventListener('message', () => { e.rx ||= Date.now(); });
        this.addEventListener('close', () => { e.close = Date.now(); });
      }
    };
  });
  const errors = [];
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  const PROXY = `http://127.0.0.1:${proxy.address().port}`;
  await p.goto(PROXY + '/'); await p.waitForSelector('#app:not(.hidden)');
  // 上一个浏览器开的标签服务端还留着，这边打开时会同步过来：凑够三个
  await wait(1500);
  for (let i = await p.evaluate(() => document.querySelectorAll('.tab').length); i < 3; i++) {
    await p.tap('#btnToggle'); await p.locator('.host', { hasText: 'N' }).tap();
    await waitFor(p, (n) => document.querySelectorAll('.tab .dot.ok').length === n, i + 1, 15000);
    await wait(500);
  }
  await waitFor(p, () => document.querySelectorAll('.tab .dot.ok').length === 3, null, 15000);
  await wait(1000);
  const setHidden = (hidden) => p.evaluate((h) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  // 网络好了以后：三个标签都换上了新连接 (在 from 之后开的、收到了东西)，也没有「正在连接…」
  const allBack = async (from, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const st = await p.evaluate((f) => ({
        fresh: window.__wsl.filter((e) => e.t >= f && e.rx && !e.close).length,
        ok: document.querySelectorAll('.tab .dot.ok').length,
        hint: !!document.querySelector('.conn-hint'),
        btn: !!document.querySelector('.reconnect'),
      }), from);
      if (st.fresh >= 3 && st.ok === 3 && !st.hint && !st.btn) return Date.now();
      await wait(100);
    }
    return 0;
  };
  const attempts = (from) => p.evaluate((f) => window.__wsl.filter((e) => e.t >= f).length, from);
  const res = {};

  // A. 换 Wi-Fi：旧连接马上断开，新网络 3 秒后才通 (这期间连接马上失败)，页面一直在前台，没有网络事件 (iPhone Safari 没有 navigator.connection)
  {
    const t0 = Date.now();
    const ready = await switchNet('reset', 'refuse', 3000);
    const back = await allBack(t0, 40000);
    res.A = back ? back - ready : -1;
    ok(back > 0 && res.A < 1500, `[${device}] A 换 Wi-Fi (旧连接断开、3 秒后网络才通)：网络通了 ${res.A} ms 后三个标签都连上 (开了 ${await attempts(t0)} 条连接)`);
    say(`[${device}] A 换 Wi-Fi (旧连接断开、3 秒后网络才通)：网络通了 ${res.A} ms 后三个标签都连上 (开了 ${await attempts(t0)} 条连接)`);
  }
  await wait(3000);
  // B. 旧连接悄悄死了 (走出 Wi-Fi 范围、换网络没收到断开)：新连接 3 秒内卡在半路，之后正常；页面在前台，不打字
  {
    const t0 = Date.now();
    const ready = await switchNet('blackhole', 'hang', 3000);
    const back = await allBack(t0, 60000);
    res.B = back ? back - t0 : -1;
    ok(back > 0 && res.B < 12000, `[${device}] B 旧连接悄悄死了 (没打字)：${res.B} ms 后三个标签都换上新连接 (从断开算，以前 27 秒；网络 ${ready - t0} ms 后就好了；开了 ${await attempts(t0)} 条连接)`);
    say(`[${device}] B 旧连接悄悄死了 (没打字)：${res.B} ms 后三个标签都换上新连接 (从断开算；网络 ${ready - t0} ms 后就好了；开了 ${await attempts(t0)} 条连接)`);
  }
  await wait(3000);
  // C. 去「设置」里换 Wi-Fi：页面进后台，旧连接悄悄死了，新网络 3 秒后通；4 秒后回到页面
  {
    const t0 = Date.now();
    await setHidden(true);
    const sw = switchNet('blackhole', 'refuse', 3000);
    await wait(4000); await sw;
    const vis = Date.now();
    await setHidden(false);
    const back = await allBack(t0, 40000);
    res.C = back ? back - vis : -1;
    ok(back > 0 && res.C < 3000, `[${device}] C 去设置里换 Wi-Fi 再回来：回到页面 ${res.C} ms 后三个标签都连上 (开了 ${await attempts(t0)} 条连接)`);
    say(`[${device}] C 去设置里换 Wi-Fi 再回来：回到页面 ${res.C} ms 后三个标签都连上 (开了 ${await attempts(t0)} 条连接)`);
  }
  ok(errors.length === 0, `[${device}] 无页面错误 ` + errors.join('; '));
  await browser.close();
  return res;
}

(async () => {
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  await addHost('N', 2374);
  const r1 = await run(webkit, 'iPhone 13');
  const r2 = await run(chromium, 'Pixel 7');
  say('iPhone ' + JSON.stringify(r1) + '  安卓 ' + JSON.stringify(r2));
  process.exit();
})().catch((e) => { console.error('✘ 测试出错: ' + (e.stack || e)); process.exit(1); });
