'use strict';
// Windows 主机上 Claude Code 跑着时不画终端光标 (见 public/app/09-agents.js 的 syncOwnCursor)：
// Claude Code 自己在输入框里画光标、把终端光标藏着；Windows 主机隔着 ConPTY，缩放后 ConPTY 整屏重画时把终端光标又显示出来，
// 网页里多出一个跟着它画到哪就跳到哪的绿框 (项目负责人 2026-11-19「调整窗体大小的时候，win 主机的标签里面就老是出现这个绿框」)。
// 按屏幕上光标那一格有没有画出光标色 (绿) 判断：开着下方输入框 (空心框)、关了输入框在终端里打字 (实心块，会闪，多看几次)。
// Claude Code 退出后照程序最后的设置画；Linux 主机不管 (照常画)
const zlib = require('zlib');
const { Server } = require('ssh2');
const { BASE, ok, wait, run, launch, hostKey, addHost } = require('./helpers');

// ---- 截图 (PNG) 解码成 RGBA：只认 Chromium 截图用的 8 位 RGB / RGBA、不隔行
function decodePng(buf) {
  let i = 8, w = 0, h = 0, ct = 0;
  const idat = [];
  while (i < buf.length) {
    const len = buf.readUInt32BE(i), type = buf.toString('latin1', i + 4, i + 8), data = buf.subarray(i + 8, i + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    i += 12 + len;
  }
  const bpp = ct === 6 ? 4 : 3, raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * bpp, px = Buffer.alloc(w * h * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? line[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      line[x] = (line[x] + (f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? b : c) : 0)) & 255;
    }
    for (let x = 0; x < w; x++) { px[(y * w + x) * 4] = line[x * bpp]; px[(y * w + x) * 4 + 1] = line[x * bpp + 1]; px[(y * w + x) * 4 + 2] = line[x * bpp + 2]; }
    prev = line;
  }
  return { w, h, px };
}

// ---- 模拟主机：win = Windows (SSH 默认 cmd，读事件跑 watch.ps1)；否则 Linux (读事件 tail -F)。都先报装了钩子，事件从 hooks[port] 写
const shells = {}, hooks = {};
function makeHost(port, win) {
  new Server({ hostKeys: [hostKey()] }, (c) => {
    c.on('authentication', (ctx) => ctx.accept());
    c.on('ready', () => c.on('session', (acc) => {
      const s = acc();
      s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
      s.on('shell', (a) => { const st = a(); shells[port] = st; st.write(win ? 'PS C:\\work> ' : '$ '); st.on('data', () => {}); });
      s.on('exec', (a, r, info) => {
        const ch = a(), cmd = info.command;
        const out = (t, code) => { if (t) ch.write(t); ch.exit(code); ch.end(); };
        if (win && cmd === 'echo %OS%;$env:OS') return out('Windows_NT;$env:OS\r\n', 0);
        if (win ? cmd.includes('watch.ps1') : cmd.includes('tail -n 0 -F')) { hooks[port] = ch; ch.write('SSHWEB_HOOKS=1\n'); return; }
        if (win) { ch.stderr.write(`'${cmd.split(' ')[0]}' is not recognized as an internal or external command,\r\n`); return out('', 1); }
        out('', 0);
      });
    }));
  }).listen(port, '127.0.0.1');
}
makeHost(2391, true);
makeHost(2392, false);

run(async () => {
  await addHost('WOC', 2391);
  await addHost('LOC', 2392);
  const browser = await launch();
  const p = await (await browser.newContext({ viewport: { width: 1100, height: 700 } })).newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  await p.addInitScript(() => {
    window.__terms = [];
    let T;
    Object.defineProperty(window, 'Terminal', { configurable: true, get: () => T, set: (v) => { T = class extends v { constructor(...a) { super(...a); window.__terms.push(this); } }; } });
  });
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');

  // 光标那一格 (多留 1px) 的位置
  const cursorCell = () => p.evaluate(() => {
    const el = document.querySelector('.term.active');
    const t = window.__terms.find((x) => x.element && el.contains(x.element));
    const r = el.querySelector('.xterm-screen').getBoundingClientRect(), b = t.buffer.active;
    const cw = r.width / t.cols, chh = r.height / t.rows;
    return { x: Math.max(0, Math.floor(r.left + b.cursorX * cw) - 1), y: Math.max(0, Math.floor(r.top + b.cursorY * chh) - 1), width: Math.ceil(cw) + 2, height: Math.ceil(chh) + 2 };
  });
  // 光标那一格里光标色 (绿) 的点数；闪烁的实心块要多看几次，取最多的一次
  const green = async (times = 1) => {
    let most = 0;
    for (let k = 0; k < times; k++) {
      if (k) await wait(250);
      const { w, h, px } = decodePng(await p.screenshot({ clip: await cursorCell() }));
      let n = 0;
      for (let q = 0; q < w * h; q++) {
        const [r, g, b] = [px[q * 4], px[q * 4 + 1], px[q * 4 + 2]];
        if (Math.abs(r - 34) < 45 && Math.abs(g - 197) < 50 && Math.abs(b - 94) < 50 && g > r + 80) n++;
      }
      most = Math.max(most, n);
    }
    return most;
  };
  const SHOWN = 6; // 至少这么多个绿点算画了光标
  const sidOf = async (name) => (await (await fetch(BASE + '/api/sessions')).json()).find((x) => x.title.startsWith(name) && x.status === 'connected')?.id;

  // ================= Windows 主机
  await p.locator('.host', { hasText: 'WOC' }).first().click(); await p.waitForSelector('.tab.active .dot.ok');
  for (let k = 0; k < 50 && !(await p.evaluate(() => document.querySelector('.term.active')?.dataset.winpty === '1')); k++) await wait(100);
  for (let k = 0; k < 50 && !hooks[2391]; k++) await wait(100);
  ok(!!hooks[2391], 'Windows 主机：认出是 Windows、开始读钩子事件');
  const W = shells[2391];
  const emitW = (ev) => hooks[2391].write(JSON.stringify({ v: 1, t: 1, tabs: '', daemon: '', ...ev }) + '\r\n');
  // 点一下终端 (xterm 被点过 / 打过字才开始画光标)，焦点回到下方输入框
  const box = await p.locator('.term.active .term-box').boundingBox();
  await p.mouse.click(box.x + box.width / 2, box.y + box.height / 2); await wait(400);
  let g = await green();
  ok(g >= SHOWN && await p.evaluate(() => document.activeElement?.id === 'dInput'), `Windows 主机、没有 Agent：照常画光标 (焦点在下方输入框，空心框，绿点 ${g})`);

  // Claude Code 开起来：藏起终端光标，自己画界面
  W.write('\x1b[?25l\x1b[2J\x1b[H* Blanching... (47s)\r\n  Tip: Use /btw to ask a quick side question\r\n\r\n> \u2588');
  emitW({ hook_event_name: 'SessionStart', agent: 'claude', session_id: 'c1', source: 'startup' }); await wait(1000);
  g = await green();
  ok(g < SHOWN, `Claude Code 藏起终端光标：不画 (绿点 ${g})`);
  // 缩放后 ConPTY 整屏重画：终端光标又显示出来，停在状态行末尾
  W.write('\x1b[?25l\x1b[H* Blanching... (48s \u00b7 thinking with xhigh effort)\x1b[K\x1b[?25h'); await wait(500);
  g = await green();
  ok(g < SHOWN, `ConPTY 重画后又显示终端光标：Claude Code 跑着时还是不画 (下方输入框模式，绿点 ${g})`);
  // 发消息时它到处画 (光标跟着跳)：照样不画
  W.write('\x1b[3;1H> \u2588\x1b[K\x1b[1;30H'); await wait(400);
  g = await green();
  ok(g < SHOWN, `它接着重画、光标跳到别处：也不画 (绿点 ${g})`);

  // 关掉下方输入框，在终端里打字 (实心块、会闪)
  await p.click('#btnInput'); await wait(300);
  await p.mouse.click(box.x + box.width / 2, box.y + box.height / 2); await wait(300);
  const inTerm = await p.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
  g = await green(6);
  ok(inTerm && g < SHOWN, `关了下方输入框、焦点在终端里：Claude Code 跑着时也不画 (焦点在终端 ${inTerm}，绿点最多 ${g})`);

  // Claude Code 退出 (它退出时显示光标)：照程序的设置画
  W.write('\x1b[?25h\r\nPS C:\\work> ');
  emitW({ hook_event_name: 'SessionEnd', agent: 'claude', session_id: 'c1', reason: 'prompt_input_exit' }); await wait(1000);
  g = await green(6);
  ok(g >= SHOWN, `Claude Code 退出后：照常画光标 (焦点在终端，实心块，绿点最多 ${g})`);
  await p.click('#btnInput'); await wait(300);
  g = await green();
  ok(g >= SHOWN && await p.evaluate(() => document.activeElement?.id === 'dInput'), `打开下方输入框：照常画空心框 (绿点 ${g})`);

  // 程序退出时光标还藏着：退出后照样藏着 (不替程序显示)
  emitW({ hook_event_name: 'SessionStart', agent: 'claude', session_id: 'c2', source: 'startup' }); await wait(800);
  W.write('\x1b[?25h\x1b[?25l\r\nPS C:\\work> ');
  emitW({ hook_event_name: 'SessionEnd', agent: 'claude', session_id: 'c2', reason: 'other' }); await wait(1000);
  g = await green();
  ok(g < SHOWN, `退出时终端光标是藏着的：退出后也不画 (绿点 ${g})`);
  W.write('\x1b[?25h'); await wait(400);
  g = await green();
  ok(g >= SHOWN, `之后程序显示光标：照常画 (绿点 ${g})`);

  // ================= Linux 主机：不管 (Claude Code 自己藏得好好的；它要显示就照常画)
  await p.locator('.host', { hasText: 'LOC' }).first().click(); await p.waitForSelector('.tab.active .dot.ok');
  for (let k = 0; k < 50 && !hooks[2392]; k++) await wait(100);
  const sid = await sidOf('LOC');
  ok(!!hooks[2392] && !!sid, 'Linux 主机：开始读钩子事件');
  const box2 = await p.locator('.term.active .term-box').boundingBox();
  await p.mouse.click(box2.x + box2.width / 2, box2.y + box2.height / 2); await wait(400);
  const L = shells[2392];
  L.write('\x1b[?25l\x1b[2J\x1b[H* Blanching... (3s)\r\n\r\n> \u2588');
  hooks[2392].write(JSON.stringify({ v: 2, t: 1, agent: 'claude', tabs: sid, daemon: '', pane: '', hook_event_name: 'SessionStart', session_id: 'l1' }) + '\n'); await wait(1000);
  g = await green();
  ok(g < SHOWN, `Linux 主机、Claude Code 藏起终端光标：不画 (绿点 ${g})`);
  L.write('\x1b[1;20H\x1b[?25h'); await wait(400);
  g = await green();
  ok(g >= SHOWN, `Linux 主机、程序显示终端光标：照常画 (只管 Windows 主机，绿点 ${g})`);

  ok(!errors.length, '页面没有报错' + (errors.length ? '：' + errors.join(' | ') : ''));
  await browser.close();
});
