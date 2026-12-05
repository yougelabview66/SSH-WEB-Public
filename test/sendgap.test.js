'use strict';
// 输入栏回车发送：程序一次读到「文字 + 回车」会当成粘贴、不提交，所以回车要和文字分开写进终端。
// 服务端等程序把文字显示出来 (说明已经读走了) 马上写回车：空闲时几毫秒；正忙时等到显示出来 (以前最多等 50ms 就写，
// 程序正忙没读走文字时回车和文字一起被读到，变成换行、消息发不出去)；一直不显示的 (输密码) 最多等 0.4 秒起。发送后输入栏变矮引起的终端尺寸变化排在回车之后
// (以前夹在文字和回车之间，Claude Code 要先整屏重画完才处理回车，发一条要等好久)
const { BASE, ok, wait, launch, hostKey } = require('./helpers');
const { Server } = require('ssh2');
let log = [];
let mode = 'echo'; // 模拟的程序：echo 马上显示 / busy 先输出别的 300ms 后才显示 / slowread 正忙 300ms 不读输入 (这期间来的一起读) / silent 不显示 / pasted 多行显示成占位 / ask 先问光标位置、收到回答才显示
// swapped 被换到交换区：1 秒内一点输出都没有、不读输入，之后一次读走攒下的 (之后照常马上显示) / collapsed 马上显示成认不出的样子 (同 Codex 把长文字折叠)
let shell = null, tailCh = null;
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => {
    const s = acc();
    s.on('pty', (a) => a());
    s.on('window-change', (a) => { log.push({ t: Date.now(), resize: true }); a && a(); });
    s.on('shell', (a) => {
      const st = a(); shell = st;
      st.write('\x1b[?2004h$ '); // 同 Claude Code：开着括号粘贴
      let asked = '', held = null;
      st.on('data', (buf) => {
        // slowread：正忙，300ms 内不读输入，之后一次读走攒下的所有内容 (文字和回车挤在一起就是被当成粘贴了)
        const holdMs = { slowread: 300, swapped: 1000 }[mode];
        if (holdMs && held === null) { const m0 = mode; held = String(buf); setTimeout(() => { const all = held; held = null; mode = 'echo'; st.emit('data', Buffer.from(all)); mode = m0 === 'swapped' ? 'echo' : m0; }, holdMs); return; }
        if (holdMs) { held += String(buf); return; }
        const d = String(buf);
        log.push({ t: Date.now(), d });
        if (d === '\r') return st.write('\r\n$ ');
        if (/^\x1b\[\d+;\d+R$/.test(d)) { if (asked) { st.write(asked); asked = ''; } return; } // 收到光标位置的回答才显示
        const text = d.replace(/\x1b\[20[01]~/g, '');
        if (mode === 'echo') st.write(text);
        else if (mode === 'busy') {
          st.write('\x1b7\x1b[10;1Hworking.\x1b8');
          const t = setInterval(() => st.write('\x1b7\x1b[10;1Hworking..\x1b8'), 60);
          setTimeout(() => { clearInterval(t); st.write(text); }, 300);
        } else if (mode === 'pasted') st.write('[Pasted text #1 +2 lines]');
        else if (mode === 'ask') { asked = text; st.write('\x1b[6n'); }
        else if (mode === 'collapsed') st.write(`[Pasted Content ${text.length} chars]`);
        // silent：不显示 (输密码)
      });
    });
    s.on('exec', (a, r, info) => { // 钩子事件：一直开着读 (见 Agent 标签那几项)
      const ch = a();
      if (info.command.includes('tail -n 0 -F')) { tailCh = ch; ch.write('SSHWEB_HOOKS=1\n'); return; }
      ch.exit(0); ch.end();
    });
  }));
}).listen(2246, '127.0.0.1');

(async () => {
  await fetch(BASE + '/api/hosts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'G', host: '127.0.0.1', port: 2246, username: 'u', password: 'x' }) });
  const browser = await launch();
  const errors = [];
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push(e.message));
  const cliMsgs = []; // 服务器发来的「终端输入框里的内容」
  p.on('websocket', (ws) => ws.on('framereceived', (f) => { try { const m = JSON.parse(f.payload); if (m.type === 'cli') cliMsgs.push(m); } catch {} }));
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
  await p.locator('.host', { hasText: 'G' }).click(); await wait(1500);

  const sendAndLog = async (m, type, settle = 900) => {
    mode = m;
    shell.write('\x1b[H\x1b[2J$ '); // 清屏，免得上一轮的文字还在画面上
    await p.click('#dInput');
    await type();
    await wait(300);
    log = []; cliMsgs.length = 0;
    await p.keyboard.press('Enter');
    await wait(settle);
    const text = log.find((e) => e.d && e.d !== '\r' && !/^\x1b\[\d+;\d+R$/.test(e.d));
    const enter = log.find((e) => e.d === '\r');
    const resize = log.find((e) => e.resize);
    return { text, enter, resize, gap: text && enter ? enter.t - text.t : -1, merged: log.some((e) => e.d && e.d.length > 1 && e.d.endsWith('\r')) };
  };
  const word = (w) => () => p.keyboard.type(w);

  const r1 = await sendAndLog('echo', word('hello world'));
  ok(r1.text?.d === 'hello world' && r1.gap >= 0 && r1.gap < 40 && !r1.merged, `程序空闲、马上显示：回车 ${r1.gap}ms 后就写进去 (以前固定等 50ms)，文字和回车分开`);

  const r2 = await sendAndLog('busy', word('second message'));
  ok(r2.gap >= 280 && r2.gap < 450 && !r2.merged, `程序正忙 (先输出别的，300ms 后才显示文字)：等文字显示出来再写回车 (${r2.gap}ms)`);

  ok(!cliMsgs.some((m) => m.text || m.unknown), '发送时服务器不会告诉网页「终端输入框里有字」(以前回车写进去之前点终端，光标不回下方输入框): ' + JSON.stringify(cliMsgs));

  const r3 = await sendAndLog('silent', word('secret'));
  ok(r3.gap >= 380 && r3.gap < 700 && !r3.merged, `不显示的输入 (密码，没有任何输出)：最多等 0.4 秒起照写回车 (${r3.gap}ms)`);
  const r3b = await sendAndLog('slowread', word('busy reading'), 1500);
  ok(r3b.text?.d === 'busy reading' && r3b.enter && !r3b.merged, '程序正忙 300ms 不读输入：回车等文字被读走、显示出来以后才写，不会和文字一起被读到 (那样会变成换行、消息发不出去): ' + JSON.stringify(r3b.text?.d));

  const r4 = await sendAndLog('pasted', async () => {
    await p.keyboard.type('line1'); await p.keyboard.press('Shift+Enter');
    await p.keyboard.type('line2'); await p.keyboard.press('Shift+Enter'); await p.keyboard.type('line3');
  });
  ok(r4.text?.d === '\x1b[200~line1\rline2\rline3\x1b[201~', '多行按括号粘贴发送: ' + JSON.stringify(r4.text?.d));
  // 上限 v1.87.4 起 60ms (以前 40ms)：测试机1 2026-12 起一直 43~49ms，v1.87.0 的旧代码也一样 (机器变慢了)，全套每次都挂这一组、真出问题时容易被当成老样子
  ok(r4.gap >= 0 && r4.gap < 60, `多行内容显示成「[Pasted text #1 +2 lines]」也算显示出来了：回车 ${r4.gap}ms 后写`);
  ok(r4.resize && r4.resize.t > r4.enter.t, `输入栏变矮引起的终端尺寸变化排在回车之后 (回车后 ${r4.resize ? r4.resize.t - r4.enter.t : '?'}ms)`);

  const r5 = await sendAndLog('ask', word('query first'));
  ok(r5.gap >= 0 && r5.gap < 200, `程序先问光标位置、收到回答才显示：终端的自动回答不排在回车后面，不会卡到最长等待 (${r5.gap}ms)`);

  const r6 = await sendAndLog('echo', word('short'));
  ok(!r6.resize, '单行消息发送不改终端尺寸');

  // 标签里跑着 Agent (钩子报的 Claude Code)：文字写进去以后它一点输出都没有 (还没开始读)，回车最多等 5 秒 ——
  // 项目负责人 2026-11-26「在 sshweb 中点击回车的时候在 cli 中变成了换行，但是没有发出去」：主机内存紧、Claude Code 被换到交换区，
  // 文字到了要先换回来，以前 0.4 秒还没显示回车就照写，和文字一起被读到成了换行
  const sid = (await (await fetch(BASE + '/api/sessions')).json()).find((x) => x.status === 'connected')?.id;
  const hook = async (ev) => { tailCh.write(JSON.stringify({ v: 1, t: 1, tabs: sid, pane: '', ...ev }) + '\n'); await wait(500); };
  ok(!!tailCh && !!sid, '在读钩子事件');
  await hook({ agent: 'claude', hook_event_name: 'SessionStart', session_id: 'c1', source: 'startup' });
  const a1 = await sendAndLog('swapped', word('swapped out message'), 2000);
  ok(a1.text?.d === 'swapped out message' && a1.enter && !a1.merged && a1.gap >= 0 && a1.gap < 100,
    `Agent 被换到交换区 (1 秒没输出、不读输入)：回车等它把文字读走、显示出来才写，不和文字一起被读到 (${JSON.stringify(a1.text?.d)}，之后 ${a1.gap}ms 写回车)`);
  const a2 = await sendAndLog('echo', word('quick reply'));
  ok(a2.gap >= 0 && a2.gap < 40 && !a2.merged, `Agent 马上显示：回车照样马上写 (${a2.gap}ms)`);
  const a3 = await sendAndLog('collapsed', word('long text folded'));
  ok(a3.gap >= 380 && a3.gap < 700 && !a3.merged, `Agent 有输出但认不出文字 (折叠成别的样子)：照原来最多等 0.4 秒起，不等 5 秒 (${a3.gap}ms)`);
  const a4 = await sendAndLog('silent', word('never shown'), 5800);
  ok(a4.gap >= 4900 && a4.gap < 5600 && !a4.merged, `Agent 一直没反应：最多等 5 秒照写回车 (${a4.gap}ms)`);
  await hook({ agent: 'claude', hook_event_name: 'SessionEnd', session_id: 'c1' });
  const a5 = await sendAndLog('silent', word('password'));
  ok(a5.gap >= 380 && a5.gap < 700 && !a5.merged, `Agent 退出了 (普通 shell，输密码这类不显示的)：照旧最多等 0.4 秒起 (${a5.gap}ms)`);

  // 窄窗口：提示文字放不下也不折行撑高输入框 (不然打字 / 发送时输入框高度来回变，终端反复改尺寸)
  await p.setViewportSize({ width: 420, height: 800 }); await wait(600);
  const hEmpty = await p.evaluate(() => document.getElementById('dInput').offsetHeight);
  await p.click('#dInput'); await p.keyboard.type('a'); await wait(200);
  const hTyped = await p.evaluate(() => document.getElementById('dInput').offsetHeight);
  ok(hEmpty === hTyped, `窄窗口里空输入框和打了一个字一样高 (${hEmpty}px / ${hTyped}px)：提示文字截短不折行`);
  await p.fill('#dInput', '');

  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await browser.close(); process.exit();
})().catch((e) => { console.error(e); process.exit(1); });
