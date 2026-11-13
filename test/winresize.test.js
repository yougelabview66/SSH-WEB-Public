'use strict';
// 拖输入框改高度 (终端行数变了) 以后，终端还停在最底下，滚轮往下滚也不会被拉回上面几行、一直显示「回到实时画面」
// (项目负责人 Windows 主机上「调整输入框大小的时候，回到实时画面的按钮出现了，但是又是在实时画面的」「按钮一直都在」)。
// xterm 6 在终端里滚过一次后，行数变化引起的同步不再改滚动条的位置：终端变矮、光标在最后一行时缓冲区往下挪了几行，
// 滚动条还停在原处，下一次滚轮就按它把画面拉上去，还当成「在往上翻」，新输出不跟到底 (见 10-session.js 的 fixViewportSync)。
// 模拟的主机：最下面是输入框 + 状态行，光标停在最后一行 (Claude Code 画完停在最后)，改大小时整屏重画 (同 ConPTY)；
// Windows 主机 (终端开 windowsPty) 和 Linux 主机各一个
const { Server } = require('ssh2');
const { BASE, ok, wait, run, launch, hostKey, addHost } = require('./helpers');

const HIST = [];
for (let i = 0; i < 300; i++) HIST.push(`history line ${i}`);
const ui = (rows) => HIST.slice(-(rows - 6)).concat(['─'.repeat(40), '> ', '─'.repeat(40), '  xhigh · v2.1', '  C:\\work\\proj', '  25%   245K / 1M']).slice(-rows);
const shells = {};
function makeHost(port, win) {
  new Server({ hostKeys: [hostKey()] }, (c) => {
    c.on('authentication', (ctx) => ctx.accept());
    c.on('ready', () => c.on('session', (acc) => {
      const s = acc();
      let rows = 24, st = null;
      const paint = () => st && st.write('\x1b[?25l\x1b[H' + ui(rows).map((x) => x + '\x1b[K').join('\r\n') + '\x1b[?25h');
      s.on('pty', (a, r, i) => { rows = i.rows; a(); });
      s.on('window-change', (a, r, i) => { rows = i.rows; a && a(); setTimeout(paint, 30); });
      s.on('shell', (a) => {
        st = a();
        shells[port] = { out: (t) => st.write(t) };
        st.write(HIST.join('\r\n') + '\r\n' + ui(rows).join('\r\n'));
      });
      if (win) {
        s.on('exec', (a, r, info) => {
          const ch = a(), cmd = info.command;
          const out = (text, code) => { if (text) ch.write(text); ch.exit(code); ch.end(); };
          if (cmd === 'echo %OS%;$env:OS') return out('Windows_NT;$env:OS\r\n', 0);
          if (cmd === 'sh' || cmd.startsWith('sh ')) { ch.stderr.write("'sh' is not recognized as an internal or external command,\r\n"); return out('', 1); }
          out('', 1);
        });
      }
    }));
  }).listen(port, '127.0.0.1');
}
makeHost(2381, true);
makeHost(2382, false);

run(async () => {
  await addHost('WRS', 2381);
  await addHost('LRS', 2382);
  const browser = await launch();
  const p = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  // 拿到页面里的 xterm (只用公开的接口读位置)
  await p.addInitScript(() => {
    window.__terms = [];
    let T;
    Object.defineProperty(window, 'Terminal', { configurable: true, get: () => T, set: (v) => { T = class extends v { constructor(...a) { super(...a); window.__terms.push(this); } }; } });
    // 浏览器告诉 xterm 终端显示出来 / 藏起来了 (IntersectionObserver) 的通知，测试里可以推迟 __ioDelay 毫秒
    const IO = window.IntersectionObserver;
    window.IntersectionObserver = class extends IO {
      constructor(cb, opt) { super((e, o) => { const d = window.__ioDelay || 0; if (d) setTimeout(() => cb(e, o), d); else cb(e, o); }, opt); }
    };
  });
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
  const st = () => p.evaluate(() => {
    const el = document.querySelector('.term.active');
    const t = window.__terms.find((x) => x.element && el.contains(x.element));
    const b = t.buffer.active, btn = el.querySelector('.tmux-exit');
    return { btn: !!btn && !btn.classList.contains('hidden'), mode: btn?.dataset.mode, rows: t.rows, vY: b.viewportY, bY: b.baseY, win: el.dataset.winpty === '1' };
  });
  const dragH = async (dy, steps) => {
    const g = await p.locator('#dResize').boundingBox();
    const x = g.x + 300, y = g.y + g.height / 2;
    await p.mouse.move(x, y); await p.mouse.down();
    for (let i = 1; i <= steps; i++) { await p.mouse.move(x, y + dy * i / steps); await wait(16); }
    await p.mouse.up();
  };
  for (const [name, port] of [['WRS', 2381], ['LRS', 2382]]) {
    await p.locator('.host', { hasText: name }).first().click(); await p.waitForSelector('.tab.active .dot.ok'); await wait(1500);
    const box = await p.locator('.term.active .term-box').boundingBox();
    const wheel = async (dy, n) => { await p.mouse.move(box.x + box.width / 2, box.y + box.height / 3); for (let i = 0; i < n; i++) { await p.mouse.wheel(0, dy); await wait(60); } await wait(450); };
    let s = await st();
    ok(s.win === (name === 'WRS'), `${name}：${s.win ? 'Windows 主机，终端按 ConPTY 的方式处理缩放' : 'Linux 主机'}`);
    // 先在终端里滚一次 (xterm 记下滚过的位置，之后才会出问题)：往上翻显示按钮，滚回来按钮收起
    await wheel(-100, 3); s = await st();
    ok(s.vY < s.bY && s.btn && s.mode === 'term', `${name}：滚轮往上翻终端滚动区，显示「回到实时画面」(${s.vY}/${s.bY})`);
    await wheel(100, 6); s = await st();
    ok(s.vY === s.bY && !s.btn, `${name}：滚回最底下，按钮收起`);
    // 拖输入框改高度 (终端变矮 / 变高)，每次之后往下滚一下：还在最底下，没有按钮，新输出跟到底
    const bad = [];
    for (const [dy, steps] of [[-80, 10], [80, 10], [-200, 30], [200, 30], [-30, 1], [-60, 5], [90, 3]]) {
      await dragH(dy, steps); await wait(600);
      const a = await st();
      await wheel(100, 1);
      const b = await st();
      if (a.vY !== a.bY || a.btn || b.vY !== b.bY || b.btn) bad.push(`${dy}px → ${a.rows} 行: 拖完 ${a.vY}/${a.bY}${a.btn ? ' 有按钮' : ''}，往下滚一下 ${b.vY}/${b.bY}${b.btn ? ' 有按钮' : ''}`);
    }
    ok(!bad.length, `${name}：拖输入框改了 7 次高度，每次之后终端都在最底下、往下滚一下也不被拉上去、没有「回到实时画面」 ${bad.join('；')}`);
    shells[port].out('\r\nnew output A\r\nnew output B'); await wait(500); s = await st();
    ok(s.vY === s.bY && !s.btn, `${name}：之后的新输出跟到最底下 (${s.vY}/${s.bY})`);
    // 滚动照常：往上翻着时来了新输出画面不动，点按钮回到最底下
    await wheel(-100, 2); const up = await st();
    shells[port].out('\r\nnew output C'); await wait(500); s = await st();
    ok(up.btn && s.vY === up.vY && s.vY < s.bY && s.btn, `${name}：往上翻着时来了新输出，画面停在原处 (${up.vY} → ${s.vY}/${s.bY})`);
    await p.locator('.term.active .tmux-exit').click(); await wait(500); s = await st();
    ok(s.vY === s.bY && !s.btn, `${name}：点「回到实时画面」回到最底下、按钮收起`);
    // 往上翻着时拖输入框：还停在翻到的地方 (不被拉到底)，滚回去照常
    await wheel(-100, 2); const up2 = await st();
    await dragH(-60, 6); await wait(600); s = await st();
    ok(s.vY < s.bY && s.btn, `${name}：往上翻着时改高度，还停在上面 (${up2.vY}/${up2.bY} → ${s.vY}/${s.bY})`);
    await wheel(100, 8); s = await st();
    ok(s.vY === s.bY && !s.btn, `${name}：再滚回最底下，按钮收起`);
    await dragH(60, 6); await wait(400);
  }
  // 在别的标签改输入框高度 (所有标签共用一个高度)，再切回 Windows 主机的标签 (项目负责人「在其他的主机标签调整输入框的高度，
  // 然后再 win 主机标签就出现回到实时画面按钮，但是点击按钮还一直在」)：标签藏着时 xterm 停了渲染，切回来先排版 (行数变了)、
  // 后恢复渲染时就会这样。浏览器告诉 xterm「显示出来了」的时机不一定，慢的时候正好排在后面：自然切 + 把这个通知推迟一点 (__ioDelay) 各试一遍
  const tab = (name) => p.locator('.tab', { hasText: name }).first().click();
  const wbox = await p.locator('.term.active .term-box').boundingBox();
  const wwheel = async (dy, n) => { await p.mouse.move(wbox.x + wbox.width / 2, wbox.y + wbox.height / 3); for (let i = 0; i < n; i++) { await p.mouse.wheel(0, dy); await wait(60); } await wait(450); };
  await tab('WRS'); await wait(500);
  await wwheel(-100, 2); await wwheel(100, 6); // 在终端里滚过 (同上，xterm 记下滚过的位置)
  for (const delay of [0, 150]) {
    await p.evaluate((d) => { window.__ioDelay = d; }, delay);
    const bad = [];
    for (const [dy, steps] of [[-80, 10], [80, 10], [-120, 12], [-40, 4], [160, 10], [-100, 10]]) {
      await tab('LRS'); await wait(400);
      await dragH(dy, steps); await wait(500);
      await tab('WRS'); await wait(900);
      const a = await st();
      await wwheel(100, 1);
      const b = await st();
      if (a.vY !== a.bY || a.btn || b.vY !== b.bY || b.btn) bad.push(`${dy}px → ${a.rows} 行: 切回来 ${a.vY}/${a.bY}${a.btn ? ' 有按钮' : ''}，往下滚一下 ${b.vY}/${b.bY}${b.btn ? ' 有按钮' : ''}`);
    }
    const how = delay ? '「显示出来了」的通知晚到' : '自然切';
    ok(!bad.length, `在别的标签改了 6 次输入框高度，每次切回 Windows 主机的标签都在最底下、往下滚一下也不被拉上去、没有「回到实时画面」(${how}) ${bad.join('；')}`);
    shells[2381].out('\r\nnew output D' + delay); await wait(500); let s = await st();
    ok(s.vY === s.bY && !s.btn, `之后的新输出跟到最底下 (${how}，${s.vY}/${s.bY})`);
    // 往上翻着切走、在别的标签改高度、切回来：还停在上面，点「回到实时画面」回到最底下、按钮收起
    await wwheel(-100, 2); const up = await st();
    await tab('LRS'); await wait(400); await dragH(-70, 7); await wait(500);
    await tab('WRS'); await wait(900); s = await st();
    ok(up.btn && s.vY < s.bY && s.btn, `往上翻着切走、在别的标签改高度再切回来，还停在上面 (${how}，${up.vY}/${up.bY} → ${s.vY}/${s.bY})`);
    await p.locator('.term.active .tmux-exit').click(); await wait(500); s = await st();
    ok(s.vY === s.bY && !s.btn, `点「回到实时画面」回到最底下、按钮收起 (${how}，${s.vY}/${s.bY})`);
    await tab('LRS'); await wait(400); await dragH(70, 7); await wait(500); await tab('WRS'); await wait(900);
  }
  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await browser.close();
});
