'use strict';
// 对话模式 (v1.86.0，public/app/67-chat.js + lib/session/chat.js)：主机参数勾了「对话模式」，标签里 Claude Code 在跑时显示成聊天界面。
// 模拟主机：shell 画一个像 Claude Code 的屏幕 (输入框、模式行，可以切成在干活、确认框)，打的字照样显示；SFTP 在 home 下 (服务端读会话文件)；
// 钩子事件从读 hook.log 的通道发。会话文件 1MB 多 (前面 2600 轮)，打开时只读最后 1MB，往上翻再读前面的。
// 查：对话的样子 (你说的话、回复、工具、改动、代码块复制)、实时追加、输入框发消息 (照样打进终端)、停止、模式、确认框做成按钮、
// 对话模式下改窗口大小终端不改行数、看终端 / 回到对话、「⋯ 更多 → 对话模式」开关 (没有「会话历史」了)、往上翻、搜索、Agent 退出后显示终端、
// 主机设置里的勾选框；手机 (Pixel 7)：输入栏藏起来、对话的输入框发消息、窗口变矮 (键盘弹出) 终端不改行数；iPhone (WebKit)：画得出来、发得出去
const fs = require('fs');
const os = require('os');
const path = require('path');
const { webkit } = require('playwright-core');
const { Server, utils: { sftp: { STATUS_CODE } } } = require('ssh2');
const { BASE, ok, wait, run, launch, hostKey, addHost, devices, waitFor } = require('./helpers');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-chat-')));
const PROJ = '/srv/proj', SID = 'aaaaaaaa-1111-2222-3333-444444444444';
const FILE = path.join(home, '.claude/projects/-srv-proj', `${SID}.jsonl`);
fs.mkdirSync(path.dirname(FILE), { recursive: true });
const J = (o) => JSON.stringify(o);
const base = { isSidechain: false, cwd: PROJ, sessionId: SID, version: '2.1.319' };
let uid = 0;
const U = (t) => J({ ...base, type: 'user', uuid: 'u' + (++uid), message: { role: 'user', content: t }, origin: { kind: 'human' } });
const A = (blocks) => J({ ...base, type: 'assistant', uuid: 'a' + (++uid), message: { id: 'm' + uid, role: 'assistant', content: blocks } });
const R = (id, content, r, err) => J({ ...base, type: 'user', uuid: 'r' + (++uid), message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content, is_error: !!err }] }, toolUseResult: r });
const D = (ms) => J({ ...base, type: 'system', subtype: 'turn_duration', durationMs: ms, uuid: 'd' + (++uid) });
const add = (...l) => fs.appendFileSync(FILE, l.join('\n') + '\n');
// 前面 2600 轮 (1MB 多)
const old = [];
for (let i = 1; i <= 2600; i++) old.push(U(`第 ${i} 轮的问题`), A([{ type: 'text', text: `第 ${i} 轮的回答 ` + 'x'.repeat(320) }]));
fs.writeFileSync(FILE, old.join('\n') + '\n');
add(U('看一下目录然后写个文件'),
  A([{ type: 'text', text: '我先看一下目录里有什么。' }]),
  A([{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo hi && ls -la', description: '列出目录里的文件' } }]),
  R('toolu_1', 'hi\ntotal 8', { stdout: 'hi\ntotal 8', stderr: '', interrupted: false }),
  A([{ type: 'tool_use', id: 'toolu_2', name: 'Edit', input: { file_path: PROJ + '/a.txt', old_string: '第二行', new_string: '改过的第二行' } }]),
  R('toolu_2', 'updated', { filePath: PROJ + '/a.txt', structuredPatch: [{ oldStart: 4, oldLines: 3, newStart: 4, newLines: 3, lines: [' 第一行', '-第二行', '+改过的第二行', ' 第三行'] }] }),
  A([{ type: 'text', text: '完成了：\n\n| 文件 | 行数 |\n|---|---|\n| a.txt | 3 |\n\n```bash\ncat a.txt | grep 第\n```' }]),
  D(1496), J({ type: 'ai-title', aiTitle: '整理目录' }));

// ---- 模拟主机
let got = '', wc = 0, tailCh = null, busy = false, prompt = false, up = false; // up：Claude Code 起来了 (之前只画 shell 提示符)
const shells = new Set();
function draw(st) {
  const { rows, cols } = st.size;
  if (!up) return st.write('\x1b[2J\x1b[H$ ');
  const bottom = [];
  if (busy) bottom.push('✽ Spinning… (3s · esc to interrupt)', '');
  if (prompt) {
    // 第 2 项太长，像 Claude Code 那样按终端宽度在空格处折开，续行缩进到选项文字那里
    const full = '   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab) ' + 'and more words '.repeat(Math.max(0, Math.ceil((cols - 100) / 15)));
    const cut = full.lastIndexOf(' ', cols - 1);
    bottom.push(' Create file', ' a.txt', ' Do you want to create a.txt?', ' ❯ 1. Yes', full.slice(0, cut), '      ' + full.slice(cut + 1).trim(), '   3. No', '', ' Esc to cancel · Tab to amend');
  }
  else bottom.push('─'.repeat(cols), '❯ ', '─'.repeat(cols), '  ⏵⏵ auto mode on (shift+tab to cycle)');
  let out = '\x1b[2J\x1b[H● 这是 Claude 画在终端里的回答';
  const top = rows - bottom.length + 1;
  bottom.forEach((l, i) => { out += `\x1b[${top + i};1H${l}`; });
  if (!prompt) out += `\x1b[${top + (busy ? 3 : 1)};3H`;
  st.write(out);
}
const redraw = () => { for (const st of shells) draw(st); };
new Server({ hostKeys: [hostKey()] }, (conn) => {
  conn.on('authentication', (ctx) => ctx.accept());
  conn.on('ready', () => conn.on('session', (acc) => {
    const s = acc();
    const size = { rows: 24, cols: 80 };
    s.on('pty', (a, r, info) => { size.rows = info.rows; size.cols = info.cols; a(); });
    s.on('window-change', (a, r, info) => { wc++; size.rows = info.rows; size.cols = info.cols; a && a(); for (const st of shells) if (st.size === size) draw(st); });
    s.on('shell', (a) => {
      const st = a(); st.size = size; shells.add(st); draw(st);
      // 打的字像 Claude Code 那样显示出来 (控制序列不显示)，服务端看到显示了才写回车
      st.on('data', (d) => { got += d; const t = String(d).replace(/\x1b\[[<\d;]*[A-Za-z~]|\x1b./g, '').replace(/[\x00-\x1f]/g, ''); if (t) st.write(t); });
      st.on('close', () => shells.delete(st));
    });
    s.on('exec', (a, r, info) => {
      const ch = a();
      if (info.command.includes('tail -n 0 -F')) { tailCh = ch; ch.write('SSHWEB_HOOKS=1\n'); return; }
      ch.exit(1); ch.end();
    });
    s.on('sftp', (accept) => {
      const sf = accept();
      const hs = new Map(); let next = 1;
      const abs = (p) => path.resolve(home, p);
      const handle = (v) => { const h = Buffer.alloc(4); h.writeUInt32BE(next); hs.set(next++, v); return h; };
      const get = (h) => hs.get(h.readUInt32BE());
      const err = (id, e) => sf.status(id, e && e.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE);
      const attrs = (st) => ({ mode: st.mode, uid: 0, gid: 0, size: st.size, atime: st.atimeMs / 1000 | 0, mtime: st.mtimeMs / 1000 | 0 });
      sf.on('REALPATH', (id, p) => { const x = abs(p); sf.name(id, [{ filename: x, longname: x, attrs: {} }]); });
      sf.on('STAT', (id, p) => { try { sf.attrs(id, attrs(fs.statSync(abs(p)))); } catch (e) { err(id, e); } });
      sf.on('LSTAT', (id, p) => { try { sf.attrs(id, attrs(fs.lstatSync(abs(p)))); } catch (e) { err(id, e); } });
      sf.on('OPENDIR', (id, p) => { try { sf.handle(id, handle({ dir: abs(p), list: fs.readdirSync(abs(p)), done: false })); } catch (e) { err(id, e); } });
      sf.on('READDIR', (id, h) => {
        const d = get(h);
        if (!d || d.done) return sf.status(id, STATUS_CODE.EOF);
        d.done = true;
        sf.name(id, d.list.map((n) => ({ filename: n, longname: n, attrs: attrs(fs.statSync(path.join(d.dir, n))) })));
      });
      sf.on('OPEN', (id, p) => { try { sf.handle(id, handle({ fd: fs.openSync(abs(p), 'r') })); } catch (e) { err(id, e); } });
      sf.on('READ', (id, h, off, len) => { const buf = Buffer.alloc(len); const n = fs.readSync(get(h).fd, buf, 0, len, off); if (!n) return sf.status(id, STATUS_CODE.EOF); sf.data(id, buf.subarray(0, n)); });
      sf.on('CLOSE', (id, h) => { const f = get(h); if (f && f.fd != null) fs.closeSync(f.fd); hs.delete(h.readUInt32BE()); sf.status(id, STATUS_CODE.OK); });
    });
  }));
}).listen(2402, '127.0.0.1');

const SPY = () => {
  const w = async (t) => { window.__copied = t; };
  try { if (navigator.clipboard) navigator.clipboard.writeText = w; else Object.defineProperty(navigator, 'clipboard', { value: { writeText: w } }); } catch {}
  const g = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (t, ...a) { return /webgl/.test(t) ? null : g.call(this, t, ...a); };
};
const sessionsNow = async () => (await (await fetch(BASE + '/api/sessions')).json());

run(async () => {
  const hostId = (await addHost('CHAT', 2402, { chatMode: true })).id;
  const browser = await launch();
  const wk = await webkit.launch();
  const errors = [];
  // 开一个标签 (每台设备自己的)，钩子报这个标签里 Claude Code 开了这个对话
  const open = async (who, b, dev) => {
    const ctx = await b.newContext(dev);
    await ctx.addInitScript(SPY);
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(`${who}: ${e.message}`));
    const before = new Set((await sessionsNow()).map((x) => x.id));
    await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
    await wait(1200);
    const n0 = await p.locator('.tab').count();
    await p.evaluate(() => [...document.querySelectorAll('.host')].find((h) => h.textContent.includes('CHAT'))?.click());
    await waitFor(p, (n) => document.querySelectorAll('.tab').length > n && !!document.querySelector('.tab.active .dot.ok'), n0, 10000);
    for (let i = 0; i < 40 && !tailCh; i++) await wait(250);
    let sid = '';
    for (let i = 0; i < 20 && !sid; i++) { sid = (await sessionsNow()).find((x) => !before.has(x.id) && x.status === 'connected')?.id || ''; if (!sid) await wait(250); }
    const emit = (ev) => tailCh.write(J({ v: 1, t: 1, tabs: sid, pane: '', session_id: SID, proj: PROJ, cwd: PROJ, ...ev }) + '\n');
    return { ctx, p, sid, emit };
  };
  const shown = (p, sel) => p.evaluate((s) => { const e = document.querySelector(s); return !!e && !!e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden'; }, sel);
  const texts = (p, sel) => p.$$eval(sel, (xs) => xs.map((x) => x.textContent.trim()));

  // ================= 电脑
  {
    const who = '电脑';
    const { ctx, p, emit } = await open(who, browser, { viewport: { width: 1280, height: 800 } });
    ok(await shown(p, '.term.active .term-box') && !(await shown(p, '.term.active .chat')), `${who}：还没有 Agent 时显示终端`);
    ok(/Agent 启动后显示对话/.test(await p.locator('.term.active .chat-chip').textContent().catch(() => '')), `${who}：终端左上角写着对话模式在等 Agent`);
    up = true; redraw();
    emit({ hook_event_name: 'SessionStart', source: 'startup' });
    await p.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 10000 }).catch(() => {});
    ok(await shown(p, '.term.active .chat') && !(await shown(p, '.term.active .term-box')) && !(await shown(p, '#deskBar')), `${who}：Claude Code 起来了：换成对话，终端和下方输入框藏起来`);
    const users = await texts(p, '.term.active .ch-user .ch-bubble');
    ok(users.at(-1) === '看一下目录然后写个文件', `${who}：你说的话在右边的气泡里: ${users.at(-1)}`);
    ok((await texts(p, '.term.active .ch-tool .ch-name')).slice(-2).join() === '执行命令,改文件', `${who}：工具一行一个 (中文名)`);
    ok(/整理目录/.test(await p.locator('.term.active .ch-title').textContent()) && /Claude Code/.test(await p.locator('.term.active .ch-agent').textContent()), `${who}：顶上写 Agent 和对话的标题`);
    ok(await p.locator('.term.active .ch-text table').count() > 0 && /用时 1.5 秒/.test((await texts(p, '.term.active .ch-done')).at(-1) || ''), `${who}：回复按 Markdown 排 (表格)，一轮做完写用时`);
    ok(await shown(p, '.term.active .ch-more'), `${who}：会话文件 1MB 多，只先读了后面的，最上面写着「加载更早的」`);
    // 改文件：点开看改动 (真行号)
    await p.locator('.term.active .ch-tool .ch-row', { hasText: '改文件' }).last().click();
    const dl = await p.$$eval('.term.active .ch-tool.open .ch-diff .dl', (xs) => xs.map((x) => x.className.replace('dl ', '') + ':' + x.querySelector('.ln').textContent + ':' + x.querySelector('.tx').textContent));
    ok(JSON.stringify(dl) === JSON.stringify(['ctx:4:第一行', 'del:5:第二行', 'add:5:改过的第二行', 'ctx:6:第三行']), `${who}：改文件点开是改动，行号对: ${JSON.stringify(dl)}`);
    await p.locator('.term.active .ch-tool .ch-row', { hasText: '执行命令' }).last().click();
    ok(/echo hi && ls -la/.test(await p.locator('.term.active .ch-tool.open .ch-cmd').last().textContent()) && /total 8/.test(await p.locator('.term.active .ch-tool.open .ch-out').last().textContent()),
      `${who}：命令点开是命令和输出`);
    // 代码块复制原文
    await p.locator('.term.active .ch-text pre .ch-copy').last().click(); await wait(200);
    ok(await p.evaluate(() => window.__copied) === 'cat a.txt | grep 第', `${who}：代码块「复制」复制的是原文: ${JSON.stringify(await p.evaluate(() => window.__copied))}`);

    // 实时追加
    add(A([{ type: 'text', text: '新的回复 NEWTEXT' }]), A([{ type: 'tool_use', id: 'toolu_9', name: 'Bash', input: { command: 'npm test' } }]));
    await waitFor(p, () => /NEWTEXT/.test(document.querySelector('.term.active .ch-items').textContent), null, 5000).catch(() => {});
    ok(/NEWTEXT/.test(await p.locator('.term.active .ch-items').textContent()) && await p.locator('.term.active .ch-tool.st-run').count() === 1, `${who}：会话文件里新写的几秒内出来，工具没结果时在转圈`);
    add(R('toolu_9', 'all passed', { stdout: 'all passed', stderr: '' }));
    await waitFor(p, () => !document.querySelector('.term.active .ch-tool.st-run'), null, 5000).catch(() => {});
    ok(!(await p.locator('.term.active .ch-tool.st-run').count()), `${who}：有了结果变成 ✓`);

    // 输入框发消息：照样打进终端 (回车等显示出来再写)，进了对话记录前先显示「已发送」
    got = '';
    await p.locator('.term.active .ch-input').click();
    await p.keyboard.type('hello chat'); await p.keyboard.press('Enter'); await wait(800);
    ok(got.startsWith('hello chat') && got.endsWith('\r'), `${who}：输入框回车：字和回车打进了终端: ${JSON.stringify(got)}`);
    ok(await p.locator('.term.active .ch-user.pending').count() === 1 && await p.locator('.term.active .ch-input').inputValue() === '', `${who}：发出去后输入框清空、先显示一条还没进对话记录的`);
    add(U('hello chat'));
    await waitFor(p, () => !document.querySelector('.term.active .ch-user.pending'), null, 5000).catch(() => {});
    ok(!(await p.locator('.term.active .ch-user.pending').count()) && (await texts(p, '.term.active .ch-items .ch-user .ch-bubble')).at(-1) === 'hello chat', `${who}：进了对话记录以后换成正常的一条`);

    // 在干活：状态、正在干什么 (终端里的状态行)、停止按钮 = Esc
    busy = true; redraw();
    emit({ hook_event_name: 'UserPromptSubmit', prompt: 'hello chat' }); await wait(1200);
    ok(/运行中/.test(await p.locator('.term.active .ch-state').textContent()) && /Spinning/.test(await p.locator('.term.active .ch-busy').textContent().catch(() => '')), `${who}：在干活：顶上写运行中，最下面写终端状态行里的`);
    ok((await p.locator('.term.active .ch-send').textContent()) === '■', `${who}：输入框空着时发送按钮变成停止`);
    got = ''; await p.locator('.term.active .ch-send').click(); await wait(300);
    ok(got === '\x1b', `${who}：点停止 = 按 Esc: ${JSON.stringify(got)}`);
    // 模式：读终端最下面的模式行，点了按 Shift+Tab
    ok((await p.locator('.term.active [data-a=mode]').textContent()) === '自动', `${who}：输入框下面显示模式「自动」`);
    got = ''; await p.locator('.term.active [data-a=mode]').click(); await wait(300);
    ok(got === '\x1b[Z', `${who}：点模式 = Shift+Tab: ${JSON.stringify(got)}`);
    // 确认框：读出问题和选项做成按钮，点第 3 个 = ↓↓ 回车
    busy = false; prompt = true; redraw();
    emit({ hook_event_name: 'PermissionRequest', tool_name: 'Write', tool_input: { file_path: PROJ + '/a.txt' } });
    await p.waitForSelector('.term.active .ch-wait .ch-opts button', { timeout: 5000 }).catch(() => {});
    const opts = await texts(p, '.term.active .ch-wait .ch-opts button');
    const opt2 = await p.$$eval('.term.active .ch-wait .ch-opts button', (xs) => [xs[1]?.firstChild?.textContent, xs[1]?.querySelector('small')?.textContent || '']);
    ok(/Do you want to create a\.txt\?/.test(await p.locator('.term.active .ch-wait-q').textContent().catch(() => '')) && opts.length === 3 && opts[0] === '1. Yes' && /^3\. No/.test(opts[2])
      && /edits and common file commands\) for this session/.test(opt2[0]) && !opt2[1],
      `${who}：确认框做成按钮 (问题、3 个选项，第 2 个折过来的那行接回同一项): ${JSON.stringify(opts)} ${JSON.stringify(opt2)}`);
    got = ''; await p.locator('.term.active .ch-wait .ch-opts button').nth(2).click(); await wait(400);
    ok(got === '\x1b[B\x1b[B\r', `${who}：点第 3 个：往下两次再回车: ${JSON.stringify(got)}`);
    prompt = false; redraw(); emit({ hook_event_name: 'PostToolUse', tool_name: 'Write' }); await wait(800);
    ok(!(await p.locator('.term.active .ch-wait').count()), `${who}：确认框没了，按钮也没了`);

    // 对话模式下改窗口大小：终端不改行数 (主机上没收到改大小)
    const wc0 = wc;
    await p.setViewportSize({ width: 1000, height: 640 }); await wait(1200);
    ok(wc === wc0, `${who}：显示对话时改窗口大小，终端不改行数 (主机收到改大小 ${wc - wc0} 次)`);
    // 看终端：终端出来、按现在的大小排；左上角「回到对话」
    await p.locator('.term.active .ch-tools [data-a=term]').click(); await wait(800);
    ok(await shown(p, '.term.active .term-box') && !(await shown(p, '.term.active .chat')) && wc > wc0, `${who}：点「终端」：看原样的终端，按现在的大小排了 (改大小 ${wc - wc0} 次)`);
    ok(/回到对话/.test(await p.locator('.term.active .chat-chip').textContent()), `${who}：终端左上角「回到对话」`);
    await p.locator('.term.active .chat-chip').click(); await wait(400);
    ok(await shown(p, '.term.active .chat'), `${who}：点了回到对话`);

    // 「⋯ 更多」：没有「会话历史」了，最后是「对话模式」(打勾)
    await p.click('#btnMore');
    const items = await texts(p, '#morePop .mitem');
    ok(!(await p.locator('#btnSessions').count()) && /对话模式/.test(items.at(-1)) && /✓/.test(items.at(-1)), `${who}：更多菜单里没有会话历史，最后一个是对话模式 (开着打勾): ${JSON.stringify(items)}`);
    await p.click('#btnChat'); await wait(600);
    ok(await shown(p, '.term.active .term-box') && !(await p.locator('.term.active .chat').count()) && !(await p.locator('.term.active .chat-chip').count()), `${who}：关掉对话模式：回到终端，没有小条`);
    await p.click('#btnMore'); await p.click('#btnChat');
    await p.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 6000 }).catch(() => {});
    ok(await shown(p, '.term.active .chat'), `${who}：再打开，对话又出来了`);
    await p.reload(); await p.waitForSelector('#app:not(.hidden)');
    await p.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 10000 }).catch(() => {});
    ok(await shown(p, '.term.active .chat'), `${who}：刷新页面后还是对话模式`);

    // 往上翻：读更早的，一直翻到第 1 轮
    for (let i = 0; i < 40 && !(await p.evaluate(() => /第 1 轮的问题/.test(document.querySelector('.term.active .ch-items').textContent))); i++) {
      await p.evaluate(() => { document.querySelector('.term.active .ch-scroll').scrollTop = 0; });
      await wait(400);
    }
    const firstU = (await texts(p, '.term.active .ch-items .ch-user .ch-bubble'))[0];
    ok(firstU === '第 1 轮的问题', `${who}：往上翻读到了文件最前面: ${firstU}`);
    // 搜索：Ctrl+Shift+F 在对话里找
    await p.locator('.term.active .ch-input').click();
    await p.keyboard.press('Control+Shift+F');
    ok(await shown(p, '.term.active .ch-find'), `${who}：Ctrl+Shift+F 打开对话里的搜索`);
    await p.keyboard.type('第 7 轮的问题'); await p.keyboard.press('Enter'); await wait(300);
    ok((await texts(p, '.term.active .ch-hit')).join() === '第 7 轮的问题', `${who}：找到并跳过去: ${await texts(p, '.term.active .ch-hit')}`);
    await p.keyboard.press('Escape');

    // Agent 退出：显示终端，左上角「看刚才的对话」
    up = false; redraw(); // 退出了：回到 shell 提示符
    emit({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' });
    await waitFor(p, () => getComputedStyle(document.querySelector('.term.active .term-box')).display !== 'none', null, 8000).catch(() => {});
    ok(await shown(p, '.term.active .term-box') && /看刚才的对话/.test(await p.locator('.term.active .chat-chip').textContent().catch(() => '')), `${who}：Agent 退出了：显示终端，左上角能看刚才的对话`);
    await p.locator('.term.active .chat-chip').click(); await wait(300);
    ok(await shown(p, '.term.active .chat') && /已退出/.test(await p.locator('.term.active .ch-state').textContent()), `${who}：点了看到刚才的对话，写着已退出`);
    // 主机设置里勾着「对话模式」
    await p.evaluate((id) => [...document.querySelectorAll('.host')].find((h) => h.textContent.includes('CHAT'))?.querySelector('[data-op=edit], .ops button')?.click(), hostId);
    await wait(400);
    ok(await p.evaluate(() => document.querySelector('#hostForm [name=chatMode]')?.checked === true), `${who}：主机设置里「对话模式」勾着`);
    await p.keyboard.press('Escape');
    await ctx.close();
  }

  // ================= 安卓手机
  {
    const who = '安卓手机';
    const { ctx, p, emit } = await open(who, browser, devices['Pixel 7']);
    up = true; redraw();
    emit({ hook_event_name: 'SessionStart', source: 'resume' });
    await p.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 10000 }).catch(() => {});
    ok(await shown(p, '.term.active .chat') && !(await shown(p, '#mobileBar')) && await shown(p, '.term.active .ch-input'), `${who}：显示对话，手机输入栏藏起来，用对话的输入框`);
    got = '';
    await p.tap('.term.active .ch-input'); await p.keyboard.type('from phone'); await p.tap('.term.active .ch-send'); await wait(800);
    ok(got.startsWith('from phone') && got.endsWith('\r'), `${who}：点发送：打进了终端: ${JSON.stringify(got)}`);
    // 键盘弹出 (窗口变矮)：终端不改行数，输入框还在屏幕里
    const wc0 = wc;
    await p.tap('.term.active .ch-input');
    await p.setViewportSize({ width: 412, height: 480 }); await wait(1000);
    const box = await p.locator('.term.active .ch-compose').boundingBox();
    ok(wc === wc0 && box && box.y + box.height <= 481, `${who}：窗口变矮 (键盘弹出)：主机上没改大小 (${wc - wc0} 次)，输入框在屏幕里 (${box && Math.round(box.y + box.height)})`);
    await p.setViewportSize({ width: 412, height: 839 }); await wait(800);
    ok(wc === wc0, `${who}：窗口变回去：主机上还是没改大小 (${wc - wc0} 次)`);
    await ctx.close();
  }

  // ================= iPhone (WebKit)
  {
    const who = 'iPhone';
    const { ctx, p, emit } = await open(who, wk, devices['iPhone 13']);
    emit({ hook_event_name: 'SessionStart', source: 'resume' });
    await p.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 10000 }).catch(() => {});
    ok(await shown(p, '.term.active .chat') && (await texts(p, '.term.active .ch-user .ch-bubble')).includes('hello chat'), `${who}：对话画出来了`);
    got = '';
    await p.tap('.term.active .ch-input'); await p.keyboard.type('from iphone'); await p.tap('.term.active .ch-send'); await wait(800);
    ok(got.startsWith('from iphone') && got.endsWith('\r'), `${who}：点发送：打进了终端: ${JSON.stringify(got)}`);
    await ctx.close();
  }

  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await wk.close();
  await browser.close();
});
