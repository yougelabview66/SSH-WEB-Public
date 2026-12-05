'use strict';
// 对话模式 (v1.86.0，public/app/67-chat.js + lib/session/chat.js)：主机参数勾了「对话模式」，标签里 Claude Code 在跑时显示成聊天界面。
// 模拟主机：shell 画一个像 Claude Code 的屏幕 (输入框、模式行，可以切成在干活、确认框)，打的字照样显示；SFTP 在 home 下 (服务端读会话文件)；
// 钩子事件从读 hook.log 的通道发。会话文件 1MB 多 (前面 2600 轮)，打开时只读最后 1MB，往上翻再读前面的。
// 查：「⋯ 更多 → 对话模式」开关 (每台设备自己记、所有标签一起、没有「会话历史」了、只打一个勾)、对话的样子 (没有顶上那条；你说的话、回复、工具、
// 改动、代码块复制)、实时追加、下方输入框发消息 (同 CLI 模式，照样打进终端)、Esc、命令模式的终端画面、确认框做成按钮、对话模式下改窗口大小终端不改行数、
// Alt+Z 换成 CLI 模式 / 换回 (连按两下 Alt 在对话里没有动作)、往上翻 = 历史画面 (下方输入框藏起来、「回到实时画面」、Esc / 打字 / 滑到底再滑一下回去)、搜索、Agent 退出后显示终端、
// 主机设置里没有对话模式；手机 (Pixel 7)：按键栏和输入框照旧、发消息、按键栏 Esc、往上翻藏起按键栏和输入框、窗口变矮 (键盘弹出) 终端不改行数且对话还在最下面、
// 「⇄ CLI」切到终端 / 切回、复制面板；iPhone (WebKit)：画得出来、发得出去
// (v1.86.1 起输入用下方输入栏「输入框到上方的按钮这些都参考 Cli 模式」；v1.86.2「顶部栏去掉」「去掉主机配置中的对话模式勾选」
// 「进入历史画面的时候也像 cli 模式一样隐藏输入框跟快捷按钮」「对话模式的启用由设备端自己记忆」)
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
const A = (blocks, usage) => J({ ...base, type: 'assistant', uuid: 'a' + (++uid), message: { id: 'm' + uid, role: 'assistant', content: blocks, ...(usage && { usage }) } });
const USE = (out, ctx) => ({ input_tokens: 3, cache_creation_input_tokens: 500, cache_read_input_tokens: ctx - 503, output_tokens: out }); // 这一轮的用量 (v1.86.46)
const R = (id, content, r, err) => J({ ...base, type: 'user', uuid: 'r' + (++uid), message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content, is_error: !!err }] }, toolUseResult: r });
const D = (ms) => J({ ...base, type: 'system', subtype: 'turn_duration', durationMs: ms, uuid: 'd' + (++uid) });
const add = (...l) => fs.appendFileSync(FILE, l.join('\n') + '\n');
// 前面 2600 轮 (1MB 多)
const old = [];
for (let i = 1; i <= 2600; i++) old.push(U(`第 ${i} 轮的问题`), A([{ type: 'text', text: `第 ${i} 轮的回答 ` + 'x'.repeat(320) }]));
fs.writeFileSync(FILE, old.join('\n') + '\n');
add(U('看一下目录然后写个文件'),
  A([{ type: 'text', text: '我先看一下目录里有什么。' }]),
  A([{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo hi && ls -la', description: '列出目录里的文件' } }], USE(50, 20000)),
  R('toolu_1', 'hi\ntotal 8', { stdout: 'hi\ntotal 8', stderr: '', interrupted: false }),
  A([{ type: 'tool_use', id: 'toolu_2', name: 'Edit', input: { file_path: PROJ + '/a.txt', old_string: '第二行', new_string: '改过的第二行' } }], USE(70, 20800)),
  R('toolu_2', 'updated', { filePath: PROJ + '/a.txt', structuredPatch: [{ oldStart: 4, oldLines: 3, newStart: 4, newLines: 3, lines: [' 第一行', '-第二行', '+改过的第二行', ' 第三行'] }] }),
  A([{ type: 'text', text: '完成了：\n\n改了 `a.txt`，**都写好了**。\n\n| 文件 | 行数 |\n|---|---|\n| a.txt | 3 |\n\n```bash\ncat a.txt | grep 第\n```' }], USE(80, 21503)),
  D(1496), J({ type: 'ai-title', aiTitle: '整理目录' }));

// ---- 模拟主机
let got = '', wc = 0, tailCh = null, busy = false, prompt = false, up = false, spin = '3s', panelOn = false;
let slashT = null, slashCur = 0, slashLong = false; // slashLong：命令列表像真的 Claude Code 那样有 20 多行
// slashPage：命令多、一页只画 10 个 (同 Claude Code 2.1.332：指着的停在一页中间，底下「↑ n more  ↓ m more」)；slashRan：回车执行了哪个
let slashPage = false, slashRan = '';
// slashScroll：同 Claude Code 2.1.319 (项目负责人 NAS 上的)：一屏只画 9 个、底下不写还有几个，指着的过了中间就跟着往下滚，最后一个再按 ↓ 回到第一个
let slashScroll = false;
const PAGE_CMDS = Array.from({ length: 40 }, (_, i) => [`/cmd-${String(i).padStart(2, '0')}`, `第 ${i} 个命令`]);
// askOn：Claude Code 问你问题的多选题 (2.1.332 实测的样子：上面「← ☒ 数据库 ☐ 功能 ✔ Submit →」，选项下面不带编号的 Submit、横线下面「5. Chat about this」)
let modelOn = false, modelCur = 0, modelSel = -1; // agy 的 /model (项目负责人 2026-11-30 截图：「Switch Model」、Search、「> 」指着的、下面一条思考等级滑块、「Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back」)
const AGY_MODELS = ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Argon', 'Gemini 4 Hydrogen', 'Orchestrator', 'Gemini 3.8 Flash', 'Claude Opus 5.5', 'Claude Sonnet 5.5', 'GPT-OSS 120B (Medium)'];
let effOn = false, effCur = 2, effSel = -1; // agy 的 /effort (项目负责人 2026-11-30 截图：「Set Effort」、线上 ●───◉───○、下面 low medium high xhigh、「Keyboard: ←/→ Effort  enter Select  esc Go Back」)
let askOn = false, askCur = 0, askEnter = -1, askChk = []; // askChk：多选题勾上的 (回车勾上 / 去掉，像真的那样先清屏、隔一下再画) // 输入框里打的 / 命令 (像 Claude Code 那样下面弹出命令列表)
// 它输入框里的字、刚发出去的一句、排着队的；escRestore：照真的 Claude Code 处理 Esc (刚发的放回输入框)、↑ (排队的拿回输入框)、Ctrl+U (清掉)
let fin = '', lastSent = '', fq = '', escRestore = false;
let streamT = '';
let sugg = ''; // Claude Code 猜的下一句 (输入框空着时淡色显示)
// ptr：输入框前面的字 (Windows 上 Claude Code 画「>」)；intr：回答到一半被 Esc 打断；exitT：打了 /exit 还没退干净；
// modeL：模式那一行；padBelow：输入框、状态栏下面还空着几行 (对话短时画在屏幕中间)
let compacting = false; // 斜杠命令 /compact 在压缩上下文 (屏幕上转圈，不报钩子)
let onlyStatus = null; // 屏幕上只剩这几行 (没有输入框，也不是界面)
let ptr = '❯', intr = false, exitT = false, modeL = '  ⏵⏵ auto mode on (shift+tab to cycle)', padBelow = 0;
let bare = 0; // 重画到一半：1 = 输入框下面什么都还没画，2 = 只画了第一行
let statusL = [], helpOn = false; // 状态栏 (settings.json 的 statusLine 配的命令打出来的几行，画在输入框下面)；按了 ? 的快捷键说明
// mouseOn：终端里的程序开了鼠标 (像 tmux)，手指在终端上滑 = 去主机抓 tmux 的历史 (CLI 历史画面)；histDelay：抓历史晚多久回；histReqs：抓了几次
let mouseOn = false, histDelay = 0, histReqs = 0;
let tails = 0, stats = 0; // 开过几次 tail -F、SFTP 的 STAT 问了几次 // 正在写的回复 (像 Claude Code 那样画在输入框上面：「● 」开头，下面的行缩进两格)
const SLASH = [['/config', 'Open settings'], ['/context', 'Visualize current context usage as a', 'colored grid'], ['/compact', 'Free up context by summarizing']]; // up：Claude Code 起来了 (之前只画 shell 提示符)；spin：状态行里的用时
const shells = new Set();
function draw(st) {
  const { rows, cols } = st.size;
  const ms = mouseOn ? '\x1b[?1000h\x1b[?1006h' : '';
  if (!up) { st.lines = ['$ ']; return st.write(ms + '\x1b[2J\x1b[H$ '); }
  const bottom = [];
  if (streamT) { // 像 Claude Code 那样自己按宽度折行 (中文占两格)
    const wrap = (l) => { const out = []; let cur = '', w = 0; for (const ch of l) { const cw = /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1; if (w + cw > cols - 2) { out.push(cur); cur = ''; w = 0; } cur += ch; w += cw; } out.push(cur); return out; };
    streamT.split('\n').forEach((l, i) => (l ? wrap(l) : ['']).forEach((part, k) => bottom.push(!part ? '' : i === 0 && k === 0 ? '● ' + part : '  ' + part)));
  }
  if (busy) bottom.push(`✽ Spinning… (${spin} · ↓ 1.2k tokens · esc to interrupt)`, '');
  if (compacting) bottom.push('❯ /compact', '✶ Compacting conversation… (3s)', '  ⎿  Tip: Start small, ask Claude for a plan', ''); // 打了 /compact 在压缩 (2.1.332 实测，不报钩子)
  if (intr) bottom.push('  ⎿  Interrupted · What should Claude do instead?', '');
  if (prompt) {
    // 第 2 项太长，像 Claude Code 那样按终端宽度在空格处折开，续行缩进到选项文字那里
    const full = '   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab) ' + 'and more words '.repeat(Math.max(0, Math.ceil((cols - 100) / 15)));
    const cut = full.lastIndexOf(' ', cols - 1);
    bottom.push(' Create file', ' a.txt', ' Do you want to create a.txt?', ' ❯ 1. Yes', full.slice(0, cut), '      ' + full.slice(cut + 1).trim(), '   3. No', '', ' Esc to cancel · Tab to amend');
  }
  else if (slashT != null) { // 打了 /：输入框下面弹出命令列表 (说明太长折到下一行)
    bottom.push('─'.repeat(cols), ptr + ' ' + slashT, '─'.repeat(cols));
    if (slashScroll) {
      const st = Math.max(0, Math.min(PAGE_CMDS.length - 9, slashCur - 4));
      PAGE_CMDS.slice(st, st + 9).forEach(([c, d], j) => bottom.push(`${st + j === slashCur ? '  ❯ ' : '    '}${c.padEnd(28)}${d}`));
    } else if (slashPage) {
      const st = Math.max(0, Math.min(PAGE_CMDS.length - 10, slashCur - 5));
      PAGE_CMDS.slice(st, st + 10).forEach(([c, d], j) => bottom.push(`${st + j === slashCur ? '  ❯ ' : '    '}${c.padEnd(28)}${d}`));
      const dn = PAGE_CMDS.length - st - 10;
      bottom.push('        ' + [st && `↑ ${st} more`, dn && `↓ ${dn} more`].filter(Boolean).join('  '));
    } else SLASH.forEach(([c, d, more], i) => { bottom.push(`${i === slashCur ? '  ❯ ' : '    '}${c.padEnd(28)}${d}`); if (more) bottom.push(' '.repeat(32) + more); });
    if (slashLong) for (let i = 0; i < 22; i++) bottom.push(`    ${('/filler-' + i).padEnd(28)}Filler command ${i}`);
  } else if (modelOn) {
    bottom.push('Switch Model', '', '  Search: █', '          ──────────', '', ...AGY_MODELS.map((m, i) => (i === modelCur ? '> ' : '  ') + m + (i === 0 ? '        (current)' : '')), '',
      '  Effort  ◂   ●──────●──────◉──────○   ▸', '              low   medium   high   xhigh', '     Deeper reasoning for complex problems – slower but stronger', '', 'Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back');
  } else if (effOn) {
    const names = ['low', 'medium', 'high', 'xhigh'], starts = [4, 12, 23, 32], lv = Array(40).fill(' '), tr = Array(42).fill(' ');
    names.forEach((n, i) => { for (let k = 0; k < n.length; k++) lv[starts[i] + k] = n[k]; });
    const ctr = names.map((n, i) => starts[i] + Math.floor(n.length / 2));
    for (let x = ctr[0]; x <= ctr.at(-1); x++) tr[x] = '─';
    ctr.forEach((x, i) => { tr[x] = i < effCur ? '●' : i === effCur ? '◉' : '○'; });
    tr[0] = '◂'; tr[41] = '▸';
    bottom.push('> 之前说的一句话 (上面的对话里「> 」开头的行，不能当成列表)', '', 'Set Effort', '', tr.join(''), lv.join('').trimEnd(), '  Deeper reasoning for complex problems – slower but stronger  (current)', '', 'Keyboard: ←/→ Effort  enter Select  esc Go Back');
  } else if (askOn) {
    const o = (i, t) => `${askCur === i ? '❯' : ' '} ${t}`;
    bottom.push('─'.repeat(cols), '←  ☒ 数据库  ☐ 功能  ✔ Submit  →', '', '要哪些功能？', '', o(0, `1. [${askChk[0] ? '✔' : ' '}] 登录`), '         账号密码', o(1, `2. [${askChk[1] ? '✔' : ' '}] 导出`), '         CSV', o(2, `3. [${askChk[2] ? '✔' : ' '}] 通知`), '         推送',
      o(3, '4. [ ] Type something'), askCur === 4 ? '❯    Submit' : '     Submit', '─'.repeat(cols), o(5, '5. Chat about this'), '', 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel');
  } else if (exitT) bottom.push(ptr + ' /exit', '  ⎿  Goodbye!', '');
  else if (panelOn) bottom.push('  Settings  Status   Config   Usage', '  ⌕ Search settings…', '  Auto-compact          true', '  Show tips             true', '', '  ↓ to navigate · ↑ to switch tabs · Esc to go back'); // 最下面的提示照 2.1.332 实测的 /config
  else if (onlyStatus) bottom.push(...onlyStatus); // 只剩状态栏那几行 (Windows 上退出 / 重画到一半，项目负责人 2026-11-29 截图)
  else bottom.push('─'.repeat(cols), (sugg && !fin && !fq ? ptr + '\u00a0' + sugg[0] + '\x1b[2m' + sugg.slice(1) + '\x1b[22m' : ptr + ' ' + (fin || (fq ? 'Press up to edit queued messages' : ''))), '─'.repeat(cols), ...(helpOn ? ['  ! for shell mode  double tap esc to clear    ctrl + shift + _ to', '  / for commands    input                      undo', '  @ for file paths  shift + tab to auto-accept ctrl + z to suspend']
    : bare === 1 ? [] : bare === 2 ? statusL.slice(0, 1) : [...statusL, modeL]), ...Array(padBelow).fill(''));
  st.lines = ['● 这是 Claude 画在终端里的回答', ...bottom]; // 屏幕上的字 (抓 tmux 历史时最后一屏就是它)
  let out = ms + '\x1b[2J\x1b[H● 这是 Claude 画在终端里的回答';
  const top = rows - bottom.length + 1;
  bottom.forEach((l, i) => { out += `\x1b[${top + i};1H${l}`; });
  if (slashT != null) out += `\x1b[${rows};1H`; // 光标不在输入框那一行 (Claude Code 在干活时常这样)
  else if (!prompt) out += `\x1b[${top + (busy ? 3 : 1)};3H`;
  st.write(out);
}
const redraw = () => { for (const st of shells) draw(st); };
const raw = (t) => { for (const st of shells) st.write(t); }; // 直接往终端里写 (像程序那样报 OSC 7501)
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
      st.on('data', (d) => {
        got += d;
        let str = String(d);
        // Ctrl+U (退格)：清掉它输入框里的字 (同真的 Claude Code)，后面跟着的照常处理
        const ku = !escRestore && slashT == null && /^([\x15\x7f]+)([\s\S]*)$/.exec(str);
        if (up && ku && /\x15/.test(ku[1])) { fin = ''; str = ku[2]; if (!str) return redraw(); }
        if (up && slashT != null) { // 命令列表开着：↑ ↓ 挪、回车 / Esc 收起
          const dn = (str.match(/\x1b\[B/g) || []).length, upn = (str.match(/\x1b\[A/g) || []).length;
          if (dn || upn) {
            const n = slashPage || slashScroll ? PAGE_CMDS.length : SLASH.length;
            if (slashPage) slashCur = Math.max(0, Math.min(n - 1, slashCur + dn - upn));
            else slashCur = ((slashCur + dn - upn) % n + n) % n; // 到头了绕回去 (同 Claude Code 2.1.319：最后一个再按 ↓ 回到第一个)
            if (!str.includes('\r')) return redraw(); // 挪了再回车 (同一段里)：接着回车
          }
          if (str.includes('\r') && (slashPage || slashScroll)) slashRan = PAGE_CMDS[slashCur][0];
          if (str.includes('\r') || str === '\x1b') { slashT = null; slashCur = 0; return redraw(); }
          if (/^[\w-]+$/.test(str)) { slashT += str; slashCur = 0; return redraw(); } // 打字：按新打的过滤，指着第一个 (同真的 Claude Code)
          if (str === '\x7f') { slashT = slashT.slice(0, -1) || null; slashCur = 0; return redraw(); } // 退格：删光了命令列表收起
        }
        if (up && modelOn) { // agy 的 /model：↑ ↓ 挪、回车选
          const d = (str.match(/\x1b[[O]B/g) || []).length, u = (str.match(/\x1b[[O]A/g) || []).length;
          if (d || u) { modelCur = Math.max(0, Math.min(AGY_MODELS.length - 1, modelCur + d - u)); if (!str.includes('\r')) return redraw(); }
          if (str.includes('\r')) { modelSel = modelCur; modelOn = false; return redraw(); }
          if (str === '\x1b') { modelOn = false; return redraw(); }
        }
        if (up && effOn) { // agy 的 /effort：← → 挪、回车选
          const l = (str.match(/\x1b[[O]D/g) || []).length, r = (str.match(/\x1b[[O]C/g) || []).length;
          if (l || r) { effCur = Math.max(0, Math.min(3, effCur + r - l)); if (!str.includes('\r')) return redraw(); }
          if (str.includes('\r')) { effSel = effCur; effOn = false; return redraw(); }
          if (str === '\x1b') { effOn = false; return redraw(); }
        }
        if (up && askOn) {
          const dn = (str.match(/\x1b\[B/g) || []).length, upn = (str.match(/\x1b\[A/g) || []).length;
          if (dn || upn) { askCur = Math.max(0, Math.min(5, askCur + dn - upn)); return redraw(); }
          if (str === '\r') { askEnter = askCur; if (askCur < 3) { askChk[askCur] = !askChk[askCur]; for (const x of shells) x.write('\x1b[2J'); return void setTimeout(redraw, 90); } return redraw(); }
        }
        if (up && !prompt && !panelOn && str === '/' && !fin) { slashT = '/'; return redraw(); } // 输入框里有字时打的 / 只是接在后面 (不弹命令列表)
        if (up && escRestore) {
          if (str === '\x1b[A' && fq) { fin = fq; fq = ''; return redraw(); }
          if (str === '\x1b') { busy = false; if (!fin && lastSent) fin = lastSent; return redraw(); }
          if (/^[\x15\x7f]+$/.test(str)) { fin = ''; return redraw(); }
        }
        if (up && str === '\r') { lastSent = fin.trim(); fin = ''; }
        else if (up && !/[\x00-\x1f]/.test(str)) fin += str;
        const t = str.replace(/\x1b\[[<\d;]*[A-Za-z~]|\x1b./g, '').replace(/[\x00-\x1f]/g, ''); if (t) st.write(t);
      });
      st.on('close', () => shells.delete(st));
    });
    s.on('exec', (a, r, info) => {
      const ch = a();
      if (info.command.includes('tail -n 0 -F')) { tailCh = ch; ch.write('SSHWEB_HOOKS=1\n'); return; }
      // 对话模式跟着读会话文件 (tail -c +位置 -F，见 lib/session/chat.js 的 chatTail)：从那个位置起送过去，之后有新加的接着送
      const tm = /tail -c \+(\d+) -F -- '([^']+)'/.exec(info.command);
      if (tm) {
        tails++;
        let pos = +tm[1] - 1;
        const pump = () => { try { const sz = fs.statSync(tm[2]).size; if (sz > pos) { const fd = fs.openSync(tm[2], 'r'), buf = Buffer.alloc(sz - pos); fs.readSync(fd, buf, 0, buf.length, pos); fs.closeSync(fd); pos = sz; ch.write(buf); } } catch {} };
        pump();
        const iv = setInterval(pump, 50);
        ch.on('close', () => clearInterval(iv));
        return;
      }
      // 抓 tmux 的历史 (见 lib/session/remote.js 的 captureTmux；常驻的 sh 通道这里不给开，用临时通道)：前面一些旧输出 + 现在这一屏
      if (mouseOn && /tmux capture-pane/.test(info.command)) {
        histReqs++;
        const scr = ([...shells][0]?.lines || []).map((l) => l.replace(/\x1b\[[\d;]*m/g, ''));
        setTimeout(() => { ch.write('SSHWEB_TMUXV tmux 3.3a\n' + [...Array.from({ length: 60 }, (_, i) => `更早的终端输出 ${i}`), ...scr].join('\n') + '\n'); ch.exit(0); ch.end(); }, histDelay);
        return;
      }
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
      sf.on('STAT', (id, p) => { stats++; try { sf.attrs(id, attrs(fs.statSync(abs(p)))); } catch (e) { err(id, e); } });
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
  // 记下页面开的 WebSocket (测试里关掉它们 = 断线，见「断线重连」)
  const W = window.WebSocket; window.__socks = [];
  window.WebSocket = class extends W { constructor(...a) { super(...a); window.__socks.push(this); } };
  const w = async (t) => { window.__copied = t; };
  try { if (navigator.clipboard) navigator.clipboard.writeText = w; else Object.defineProperty(navigator, 'clipboard', { value: { writeText: w } }); } catch {}
  const g = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (t, ...a) { return /webgl/.test(t) ? null : g.call(this, t, ...a); };
};
const sessionsNow = async () => (await (await fetch(BASE + '/api/sessions')).json());

run(async () => {
  await addHost('CHAT', 2402);
  const browser = await launch();
  const wk = await webkit.launch();
  const errors = [];
  // 开一个标签 (每台设备自己的)，钩子报这个标签里 Claude Code 开了这个对话
  const open = async (who, b, dev, on = true) => {
    const ctx = await b.newContext(dev);
    await ctx.addInitScript(SPY);
    if (on) await ctx.addInitScript(() => { try { localStorage.setItem('sshweb.chatMode', '1'); } catch {} }); // 这台设备开着对话模式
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
  // 自己往上翻 (先报一下滚轮，算自己滑的；不报的是浏览器自己挪的滚动位置，不进历史画面，见 67-chat.js 的 chatOnScroll)
  const uscroll = (p, d) => p.evaluate((d) => { const sc = document.querySelector('.term.active .ch-scroll'); sc.dispatchEvent(new WheelEvent('wheel', { deltaY: d === 'top' || d < 0 ? -100 : 100 })); sc.scrollTop = d === 'top' ? 0 : sc.scrollTop + d; }, d);
  // 手机上的触摸 (WebKit 不让 new Touch：普通 Event 挂上手指列表，页面里只用 target / clientX / clientY / identifier)
  const TOUCH = `void (window.__touch = (tg, type, x, y, id) => { const t = { identifier: id, target: tg, clientX: x, clientY: y }, ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(ev, { touches: { value: type === 'touchend' ? [] : [t] }, targetTouches: { value: type === 'touchend' ? [] : [t] }, changedTouches: { value: [t] } }); tg.dispatchEvent(ev); return ev; })`; // void：结果不是函数，Playwright 不会去调它
  // 手指按在对话最后一条上往下拖 dy (往前翻)，滚动区跟着往上 scrollBy；松开前按着的那条被重画换掉了 (Agent 干活时「执行过程」那一行、
  // 最下面在干活的那块一直在换)：浏览器照样把松开发给原来那个 (已经不在页面上，传不到对话区)。返回松开时它还在不在页面上
  // (页面的 CSP 不让 eval：小工具由 Playwright 直接放进页面)
  const swapTouch = async (p, dy, scrollBy) => { await p.evaluate(TOUCH); return p.evaluate(async ([dy, scrollBy]) => {
    const sc = document.querySelector('.term.active .ch-scroll'), r = sc.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    const tg = [...document.querySelectorAll('.term.active .ch-items > .ch-item')].at(-1);
    window.__touch(tg, 'touchstart', x, y, 11); window.__touch(tg, 'touchmove', x, y + dy / 2, 11); window.__touch(tg, 'touchmove', x, y + dy, 11);
    if (scrollBy) sc.scrollTop -= scrollBy;
    await new Promise((r) => setTimeout(r, 120));
    tg.replaceWith(tg.cloneNode(true));
    window.__touch(tg, 'touchend', x, y + dy, 11);
    return tg.isConnected;
  }, [dy, scrollBy]); };
  // 惯性：接着往上滚一阵 (滚动区关着时不动，同真的惯性)
  const fling = (p, n = 28) => p.evaluate((n) => { const sc = document.querySelector('.term.active .ch-scroll'); let i = 0; const t = setInterval(() => { if (getComputedStyle(sc).overflowY !== 'hidden') sc.scrollTop -= 30; if (++i >= n) clearInterval(t); }, 16); }, n);
  const chatGap = (p) => p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); return Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight); });
  // 按住被换掉 → 进历史画面 → 惯性还在滚时点「回到实时画面」→ 回去了、不被惯性带回历史画面；在实时画面里按住的那条被换掉，之后新消息照样跟到底；
  // 按着「回到实时画面」时它挪了一点，照样回去 (项目负责人 2026-12-05 iPhone 上「有时候点回到实时画面又出现没响应的 bug，按钮有框选中，
  // 但是就是没有触发回到实时画面」，v1.87.10)。tap：手指点按钮 (安卓用 Playwright 的 tap；iPhone 一样)
  async function swapChecks(who, p) {
    const live = async () => await shown(p, '#mobileBar') && !(await shown(p, '.term.active .ch-bottom'));
    const still = await swapTouch(p, 120, 1500); await wait(300);
    ok(!still && !(await shown(p, '#mobileBar')) && await shown(p, '.term.active .ch-bottom'), `${who}：手指按在一条上往下拖，进了历史画面 (松开前按着的那条被重画换掉了)`);
    await fling(p); await wait(120);
    await p.tap('.term.active .ch-bottom'); await wait(800);
    const g1 = await chatGap(p);
    ok(await live() && g1 < 60, `${who}：接着惯性还在往上滚时点「回到实时画面」：回去了，没被惯性带回历史画面 (离底 ${g1}px)`);
    await swapTouch(p, 0, 0); await wait(300);
    add(A([{ type: 'text', text: '按着的那条换掉以后来的 SWAPTEXT ' + 'w'.repeat(300) }]));
    await waitFor(p, () => /SWAPTEXT/.test(document.querySelector('.term.active .ch-items').textContent), null, 5000).catch(() => {});
    await wait(500);
    const g2 = await chatGap(p);
    ok(await live() && g2 < 2, `${who}：实时画面里按着的那条松开前被换掉：之后新消息照样跟到底 (离底 ${g2}px)`);
    await uscroll(p, -1500); await wait(400);
    await p.evaluate(TOUCH);
    await p.evaluate(async () => {
      const b = document.querySelector('.term.active .ch-bottom'), r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      window.__touch(b, 'touchstart', x, y, 12);
      b.style.marginRight = '6px'; // 按着的时候按钮挪了 6px (页面在变)
      await new Promise((r) => setTimeout(r, 80));
      window.__touch(b, 'touchend', x, y, 12);
      b.style.marginRight = '';
    });
    await wait(400);
    ok(await live(), `${who}：按着「回到实时画面」时它挪了一点：手指抬起照样回去 (同 CLI 模式的)`);
    // 「回到实时画面」样子、手感同 CLI 模式的：按着外框变亮、抬起就回去 (项目负责人 2026-12-05「回到实时画面的效果要跟CLI一样」，v1.87.12)；
    // 按下时对话还在惯性滚才兜底：抬起时挪没挪都算、被取消也算、0.4 秒等不到抬起也回去 (「对话模式快速点击回到实时画面按钮没回到，但是按钮外框是选中又闪没的状态」
    // 「我要那种百分百响应，只要点击了就能回到实时画面的」，v1.87.11；v1.87.13 起只在惯性里)。iPhone 上惯性中按下去，这一下先拿去停住滚动，常常等不到抬起。
    // steps：[[事件, 手指往右挪多少]]；on：事件发给谁 ('btn' 按钮 / 'scroll' 底下的滚动区，惯性中这一下可能给了它)
    const press = (steps, on = 'btn') => p.evaluate(async ([steps, on]) => {
      const b = document.querySelector('.term.active .ch-bottom'), r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      const tg = on === 'btn' ? b : document.querySelector('.term.active .ch-scroll');
      for (const [type, dx] of steps) { window.__touch(tg, type, x + dx, y, 13); await new Promise((r) => setTimeout(r, 40)); }
    }, [steps, on]);
    // 按钮的颜色、按着的外框：同 CLI 模式的 (页面的 --border / --muted / --panel2，不是对话里调过的)
    const look = () => p.evaluate(() => {
      const b = document.querySelector('.term.active .ch-bottom'), cs = getComputedStyle(b);
      const col = (v, prop) => { const d = document.createElement('div'); d.style[prop] = `var(${v})`; document.body.appendChild(d); const c = getComputedStyle(d)[prop]; d.remove(); return c; };
      return { shown: !!b.getClientRects().length && !b.classList.contains('hidden'), press: b.classList.contains('press'), hover: b.matches(':hover'), border: cs.borderTopColor, bg: cs.backgroundColor,
        cliBorder: col('--border', 'color'), cliMuted: col('--muted', 'color'), cliBg: col('--panel2', 'backgroundColor') };
    });
    await uscroll(p, -1500); await wait(400);
    await p.mouse.move(2, 2);
    const k0 = await look();
    ok(k0.shown && !k0.press && k0.border === k0.cliBorder && k0.bg === k0.cliBg, `${who}：「回到实时画面」平时的边框、底色同 CLI 模式的: ${JSON.stringify(k0)}`);
    const bb2 = await p.locator('.term.active .ch-bottom').boundingBox();
    await p.mouse.move(bb2.x + bb2.width / 2, bb2.y + bb2.height / 2); await wait(100);
    const k1 = await look();
    ok(k1.hover && k1.border === k1.cliBorder, `${who}：粘着的 :hover 落在按钮上 (上次点过它)：不亮框 (下次进历史画面一出来不带着框): ${JSON.stringify(k1)}`);
    await p.mouse.move(2, 2);
    await press([['touchstart', 0]]); await wait(60);
    const k2 = await look();
    await press([['touchend', 0]]); await wait(400);
    ok(k2.shown && k2.press && k2.border === k2.cliMuted && await live(), `${who}：手指按着时按钮还在、外框变亮 (同 CLI)，抬起就回去: ${JSON.stringify(k2)}`);
    await uscroll(p, -1500); await wait(400);
    await fling(p); await wait(80);
    await press([['touchstart', 0]]); await wait(150);
    const k3 = await look();
    await wait(450); // 之后没有抬起
    const g3 = await chatGap(p);
    ok(k3.shown && k3.press && await live() && g3 < 60, `${who}：对话还在惯性滚时按下「回到实时画面」、等不到抬起：先亮框，0.4 秒后照样回去 (离底 ${g3}px)`);
    // 不在滚时同 CLI 的 (v1.87.13，项目负责人「现在对话模式是不松手也会回到实时画面是吧？跟CLI模式是不一样的是吧？」我提议只在惯性里兜底，项目负责人「要」)：
    // 按着不放不回去，松手才回去；被取消不算；挪开 10px 以上再抬起不算
    const hist = async () => !(await shown(p, '#mobileBar')) && await shown(p, '.term.active .ch-bottom');
    await uscroll(p, -1500); await wait(600);
    await press([['touchstart', 0]]); await wait(700);
    const h1 = await look();
    await press([['touchend', 0]]); await wait(300);
    ok(h1.shown && h1.press && await live(), `${who}：不在滚时按住「回到实时画面」不放：0.7 秒后还在历史画面、外框亮着 (同 CLI)，松手才回去: ${JSON.stringify(h1)}`);
    await uscroll(p, -1500); await wait(600);
    await press([['touchstart', 0], ['touchcancel', 0]]); await wait(300);
    const h2 = await look();
    ok(await hist() && !h2.press, `${who}：不在滚时按下、浏览器取消了这一下 (touchcancel)：不算 (同 CLI)，还在历史画面，外框灭了`);
    await uscroll(p, -1500); await wait(600);
    await press([['touchstart', 0], ['touchmove', 30], ['touchend', 30]]); await wait(300);
    ok(await hist(), `${who}：不在滚时按下后挪了 30px 再抬起：不算 (同 CLI)，还在历史画面`);
    // 按下时对话还在惯性滚：兜底 —— 被取消、挪了都算
    await uscroll(p, -1500); await wait(400);
    await fling(p); await wait(80);
    await press([['touchstart', 0], ['touchcancel', 0]]); await wait(300);
    ok(await live(), `${who}：惯性中按下、浏览器取消了这一下 (touchcancel)：也回去了`);
    await uscroll(p, -1500); await wait(400);
    await fling(p); await wait(80);
    await press([['touchstart', 0], ['touchmove', 30], ['touchend', 30]]); await wait(300);
    ok(await live(), `${who}：惯性中按下后挪了 30px 再抬起：也回去了`);
    // 惯性中这一下给了底下的滚动区 (事件没落到按钮身上)，落点在按钮上：照样回去；这根手指往下拖、滚动区跟着往上滚：不算在翻，不被带回历史画面
    await uscroll(p, -1500); await wait(400);
    await fling(p); await wait(80);
    await p.evaluate(TOUCH);
    await p.evaluate(async () => {
      const b = document.querySelector('.term.active .ch-bottom'), sc = document.querySelector('.term.active .ch-scroll'), r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      window.__touch(sc, 'touchstart', x, y, 14);
      for (let i = 1; i <= 6; i++) { await new Promise((r) => setTimeout(r, 30)); window.__touch(sc, 'touchmove', x, y + i * 25, 14); sc.scrollTop -= 120; }
      window.__touch(sc, 'touchend', x, y + 150, 14);
    });
    await wait(500);
    const g4 = await chatGap(p);
    ok(await live() && g4 < 60, `${who}：惯性中这一下给了底下的滚动区、落点在按钮上：回去了；接着往下拖也没被带回历史画面 (离底 ${g4}px)`);
    // 只有 pointer 事件 (没有 touch 事件)：不在滚时同 CLI 等抬起 (pointerup)；惯性中 0.4 秒等不到抬起也回去
    const ptr = (type) => p.evaluate((type) => {
      const b = document.querySelector('.term.active .ch-bottom'), r = b.getBoundingClientRect();
      b.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'touch', pointerId: 21, isPrimary: true, clientX: r.left + 10, clientY: r.top + 10 }));
    }, type);
    await uscroll(p, -1500); await wait(600);
    await ptr('pointerdown'); await wait(700);
    const h3 = await hist();
    await ptr('pointerup'); await wait(300);
    ok(h3 && await live(), `${who}：只有 pointer 事件、不在滚：按着 0.7 秒还在历史画面，pointerup 才回去`);
    await uscroll(p, -1500); await wait(400);
    await fling(p); await wait(80);
    await ptr('pointerdown'); await wait(700);
    ok(await live(), `${who}：只有 pointer 事件、惯性中按下、没有抬起：0.4 秒后也回去了`);
    // 按钮外面 (多算的 6px 以外) 按下不算
    await uscroll(p, -1500); await wait(600);
    await p.evaluate(TOUCH);
    await p.evaluate(() => {
      const b = document.querySelector('.term.active .ch-bottom'), sc = document.querySelector('.term.active .ch-scroll'), r = b.getBoundingClientRect();
      window.__touch(sc, 'touchstart', r.left - 30, r.top + r.height / 2, 15); window.__touch(sc, 'touchend', r.left - 30, r.top + r.height / 2, 15);
    });
    await wait(400);
    ok(!(await live()) && await shown(p, '.term.active .ch-bottom'), `${who}：按在按钮左边 30px：不算，还在历史画面`);
    await p.tap('.term.active .ch-bottom'); await wait(400);
    ok(await live(), `${who}：再手指点一下「回到实时画面」：回去了`);
  }

  // ================= 电脑
  {
    const who = '电脑';
    const { ctx, p, emit } = await open(who, browser, { viewport: { width: 1280, height: 800 } }, false);
    ok(await shown(p, '.term.active .term-box') && !(await p.locator('.term.active .chat-chip').count()), `${who}：这台设备没开过对话模式：显示终端，没有小条`);
    await p.click('#btnMore'); await p.click('#btnChat'); await wait(400);
    const srvMode = await p.evaluate(async () => ({ srv: (await (await fetch('/api/settings')).json()).chatMode, local: localStorage.getItem('sshweb.chatMode') }));
    ok(srvMode.local === '1' && srvMode.srv === true, `${who}：「⋯ 更多 → 对话模式」打开，记在这台设备上 (服务端记一份给没选过的设备当默认): ${JSON.stringify(srvMode)}`);
    ok(await shown(p, '.term.active .term-box') && !(await shown(p, '.term.active .chat')), `${who}：还没有 Agent 时显示终端`);
    const chipAt = await p.evaluate(() => { const c = document.querySelector('.term.active .chat-chip').getBoundingClientRect(), b = document.querySelector('.term.active .term-box').getBoundingClientRect(); return { left: Math.round(c.left - b.left), bottom: Math.round(b.bottom - c.bottom), top: Math.round(c.top - b.top) }; });
    ok(/Agent 启动后显示对话/.test(await p.locator('.term.active .chat-chip').textContent().catch(() => '')) && chipAt.left < 20 && chipAt.bottom >= 0 && chipAt.bottom < 20 && chipAt.top > 200,
      `${who}：终端左下角写着对话模式在等 Agent (以前在左上角，盖住 shell 提示符): ${JSON.stringify(chipAt)}`);
    up = true; redraw();
    emit({ hook_event_name: 'SessionStart', source: 'startup' });
    await p.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 10000 }).catch(() => {});
    ok(await shown(p, '.term.active .chat') && !(await shown(p, '.term.active .term-box')) && await shown(p, '#deskBar') && !(await p.locator('.term.active .ch-input').count()), `${who}：Claude Code 起来了：换成对话，终端藏起来，下方输入框照旧 (对话里没有自己的输入框)`);
    const users = await texts(p, '.term.active .ch-user .ch-bubble');
    ok(users.at(-1) === '看一下目录然后写个文件', `${who}：你说的话在右边的气泡里: ${users.at(-1)}`);
    const rad = await p.evaluate(() => { const b = getComputedStyle(document.querySelector('.term.active .ch-user .ch-bubble')); return [b.borderTopLeftRadius, b.borderTopRightRadius, b.borderBottomRightRadius, b.borderBottomLeftRadius].join(); });
    ok(rad === '14px,14px,14px,14px', `${who}：气泡四个角都是圆角: ${rad}`);
    // 项目负责人「发送消息的气泡颜色换一下，现在的颜色看文字不明显」(v1.86.15 白字)、「还是改回最开始的淡颜色的版本吧，文字颜色就现在这个」、
    // 「发送的消息框颜色再深一点，现在看文字有点看不清」：绿底 (主题色 30% 混面板色，一圈绿边)、白字
    const bubOf = () => p.evaluate(() => { const b = getComputedStyle(document.querySelector('.term.active .ch-items .ch-user .ch-bubble')); return { bg: b.backgroundColor, fg: b.color, border: b.borderTopStyle }; });
    await p.emulateMedia({ colorScheme: 'dark' }); await wait(200);
    const bubD = await bubOf();
    await p.emulateMedia({ colorScheme: 'light' }); await wait(200);
    const bub = await bubOf();
    // 「气泡的颜色跟文字的颜色能不能再优化」：v1.86.94 深色你说的话按设备分：手机 / 平板 (pointer: coarse) 深青绿 #005c4b、电脑 (pointer: fine) 中性灰 #252525
    // (项目负责人「电脑使用的时候，气泡颜色使用之前使用过的灰色，手机平板气泡颜色就保持现在的颜色」)，浅色主题浅绿底 + 深色字 (没动)
    // v1.86.97 Orca 的淡边框只电脑加 (前景色 6%，项目负责人「只是电脑加就行」；v1.86.96 手机也加了收回去了)
    // 测试浏览器的模拟：电脑上下文默认 pointer: fine，手机模拟 emulateMedia 或触摸后是 coarse，这里这台按跑到的设备核对
    ok([['rgb(0, 92, 75)', 'rgb(233, 237, 239)'], ['rgb(37, 37, 37)', 'rgb(236, 236, 236)']].some(([bg, fg]) => bubD.bg === bg && bubD.fg === fg)
      && (bubD.border === 'solid') === (await p.evaluate(() => matchMedia('(pointer: fine)').matches)),
      `${who}：你说的话 (深色主题)：手机深青绿 #005c4b / 电脑中性灰 #252525，边框只电脑有: ${JSON.stringify(bubD)}`);
    // (v1.86.36、37 换成过 Claude 桌面版的 #f0eee6，项目负责人「发送的气泡颜色改成之前你的浅绿色，回复的气泡颜色保持现状」改回浅绿)
    ok(bub.bg === 'rgb(217, 253, 211)' && bub.fg === 'rgb(17, 27, 33)' && bub.border !== 'none', `${who}：你说的话 (浅色主题)：浅绿底 #d9fdd3、深色字，电脑带淡边框: ${JSON.stringify(bub)}`);
    // 分割线在用时条目 (.ch-done) 下面，空白跟着线走 (v1.86.76，项目负责人「用时跟 token 消耗量挪到分割线上方，分割线在最后」；
    // 一开始线在你说的气泡下面，后来挪到回复气泡下面，现在轮的收尾——回复、用时——都在线上面)
    const sep = await p.evaluate(() => { const u = document.querySelector('.term.active .ch-items .ch-user'), d = document.querySelector('.term.active .ch-items .ch-done'), s = document.querySelector('.term.active .ch-items .ch-text:not(.in-proc)');
      return { d: !!d, pad: d && getComputedStyle(d).paddingBottom, line: d && getComputedStyle(d, '::after').height, dBottom: d && d.getBoundingClientRect().bottom, txtPad: s && getComputedStyle(s).paddingBottom, userPad: getComputedStyle(u).paddingBottom }; });
    ok(sep.d && parseFloat(sep.pad) > 3 && parseFloat(sep.pad) < 8 && sep.line === '1px' && !(parseFloat(sep.txtPad) > 5) && !(parseFloat(sep.userPad) > 5),
      `${who}：用时在分割线上方 (线下留 28px 空白；回复、你说的气泡下面没有线): ${JSON.stringify(sep)}`);
    // 复制按钮在气泡左边 (v1.86.83，项目负责人「发送消息气泡的复制按钮还是放在左边」)，点了复制这句原话 (不带「已发送」「🖼 图片」这些小字)，变成 ✓
    const uc = await p.evaluate(() => { const it = [...document.querySelectorAll('.term.active .ch-items .ch-user')].at(-1), b = it?.querySelector('.ch-ucopy'), bb = it?.querySelector('.ch-bubble');
      return b && bb && { left: b.getBoundingClientRect().right <= bb.getBoundingClientRect().left + 1, text: bb.textContent }; });
    await p.evaluate(() => { window.__copied = undefined; });
    await p.locator('.term.active .ch-items .ch-user .ch-ucopy').last().click(); await wait(300);
    const ucd = { copied: await p.evaluate(() => window.__copied), done: await p.evaluate(() => [...document.querySelectorAll('.term.active .ch-items .ch-user .ch-ucopy')].at(-1)?.classList.contains('done')) };
    ok(uc?.left && ucd.copied === uc.text && ucd.done, `${who}：气泡左边的复制按钮：复制这句原话，变成 ✓: ${JSON.stringify({ ...uc, ...ucd })}`);
    // 在对话里用鼠标选中文字，松开就自动复制 (同 CLI 模式；项目负责人「鼠标选择文字自动复制功能在对话模式失效了」)；按钮上的字不进来；之后点折叠不再复制一遍
    await p.evaluate(() => { window.__copied = undefined; });
    await p.locator('.term.active .ch-items .ch-text:not(.in-proc) .ch-abubble p', { hasText: '完成了' }).last().click({ clickCount: 3 }); await wait(300); // 最后那条回复 (在眼前，不滚到上面去)
    const sc1 = { copied: await p.evaluate(() => window.__copied), toast: await p.locator('.term.active .font-toast').textContent().catch(() => '') };
    await p.evaluate(() => { window.__copied = undefined; });
    // 选着字再单纯点一下 (做完的一轮执行过程整行消失了，没有折叠可点 (v1.86.69)：点用时那一行)：不再复制一遍。
    // (v1.86.69 ~ 97 这里点的是回复下面的复制按钮，它自己就会复制，这项一直挂着)
    await p.locator('.term.active .ch-items .ch-done').last().click(); await wait(300);
    const sc2 = await p.evaluate(() => window.__copied);
    // 再三击同一段：照样复制 (只认选字的动作，不看是不是刚才那段；v1.86.58)
    await p.evaluate(() => { window.__copied = undefined; });
    await p.locator('.term.active .ch-items .ch-text:not(.in-proc) .ch-abubble p', { hasText: '完成了' }).last().click({ clickCount: 3 }); await wait(300);
    const sc3 = await p.evaluate(() => window.__copied);
    const codeSel = await p.evaluate(() => { const pre = [...document.querySelectorAll('.term.active .ch-abubble pre')].at(-1); const r = document.createRange(); r.selectNodeContents(pre); const sl = getSelection(); sl.removeAllRanges(); sl.addRange(r); const t = sl.toString(); sl.removeAllRanges(); return t; });
    ok(/完成了/.test(sc1.copied || '') && /已复制 \d+ 个字符/.test(sc1.toast) && sc2 === undefined && /完成了/.test(sc3 || '') && !/复制/.test(codeSel),
      `${who}：对话里选中文字松开就复制、提示已复制；之后点折叠不再复制；再选同一段照样复制；代码块右上角「复制」两个字选不进来: ${JSON.stringify({ sc1, sc2, sc3, codeSel })}`);
    await p.evaluate(() => getSelection().removeAllRanges());
    // 电脑上复制按钮平时看不见，鼠标移到那条消息上才出来 (项目负责人 2026-11-30「快速复制按键，修改成当鼠标移动到气泡上面的时候再显示」)；位置一直留着
    await p.evaluate(() => document.querySelectorAll('.term.active .ch-ucopy.done').forEach((b) => b.classList.remove('done'))); // 刚点过的 ✓ 不等它自己变回去 (不多耽误时间，后面的按时间算)
    await p.mouse.move(5, 5); await wait(150);
    const opOf = () => p.evaluate(() => { const u = [...document.querySelectorAll('.term.active .ch-items .ch-user .ch-ucopy')].at(-1), a = [...document.querySelectorAll('.term.active .ch-items .ch-text:not(.in-proc) .ch-tact .ch-ucopy')].at(-1);
      return { u: getComputedStyle(u).opacity, a: a ? getComputedStyle(a).opacity : null, uw: Math.round(u.getBoundingClientRect().width) }; });
    const opAway = await opOf();
    await p.locator('.term.active .ch-items .ch-user .ch-bubble').last().hover(); await wait(150);
    const opU = await opOf();
    await p.locator('.term.active .ch-items .ch-text:not(.in-proc) .ch-abubble').last().hover(); await wait(150);
    const opA = await opOf();
    ok(opAway.u === '0' && opAway.a === '0' && opAway.uw > 0 && +opU.u > 0.5 && opU.a === '0' && +opA.a > 0.5 && opA.u === '0',
      `${who}：复制按钮鼠标不在时看不见 (位置留着)，移到你说的话 / 回复的气泡上才出来: ${JSON.stringify({ opAway, opU, opA })}`);
    ok((await texts(p, '.term.active .ch-tool .ch-name')).slice(-2).join() === '执行命令,改文件', `${who}：工具一行一个 (中文名)`);
    // 字色：浅色和终端一样 (v1.86.13)；深色 Orca 的中性灰 #d6d6d6 (v1.86.85 回纯黑后恢复 v1.86.68 的值)。底色浅色参考 Claude 桌面版 #faf9f5，深色纯黑 #000000，状态栏一样
    const colOf = () => p.evaluate(() => {
      const c = getComputedStyle(document.querySelector('.term.active .chat')), probe = document.createElement('span');
      probe.style.cssText = 'color: var(--term-fg)'; document.body.appendChild(probe);
      const r = { bg: c.backgroundColor, fg: getComputedStyle(document.querySelector('.term.active .ch-text')).color, tfg: getComputedStyle(probe).color, st: getComputedStyle(document.querySelector('.term.active .ch-status')).backgroundColor };
      probe.remove(); return r;
    });
    const col = await colOf();
    await p.emulateMedia({ colorScheme: 'dark' }); await wait(200);
    const colD = await colOf();
    await p.emulateMedia({ colorScheme: 'light' }); await wait(200);
    ok(col.bg === 'rgb(250, 249, 245)' && col.st === col.bg && col.fg === col.tfg && colD.bg === 'rgb(0, 0, 0)' && colD.st === colD.bg && colD.fg === 'rgb(214, 214, 214)',
      `${who}：对话的底色 (浅色 Claude 桌面版的 #faf9f5、深色纯黑 #000000，状态栏一样)，字色浅色同终端、深色 Orca 的中性灰 #d6d6d6: ${JSON.stringify({ col, colD })}`);
    const top = await p.evaluate(() => { const c = document.querySelector('.term.active .chat'); return c.firstElementChild.classList.contains('ch-find') && !c.querySelector('.ch-head'); });
    ok(top, `${who}：没有顶上那条 (终端、模式按钮)`);
    ok(await p.locator('.term.active .ch-text table').count() > 0 && /用时 1.5 秒/.test((await texts(p, '.term.active .ch-done')).at(-1) || ''), `${who}：回复按 Markdown 排 (表格)，一轮做完写用时`);
    // 一轮做完写上用量 (项目负责人 2026-11-30 挑的，借鉴 OpenMausBot)：输出 = 这一轮每次回答的加起来 (50 + 70 + 80)，上下文 = 最后一次回答送进去的
    const dn = (await texts(p, '.term.active .ch-done')).at(-1) || '';
    ok(/用时 1\.5 秒 · ↓ 200 tokens · 上下文 21\.5k/.test(dn), `${who}：一轮做完写用时、输出多少 token、上下文多大: ${JSON.stringify(dn)}`);
    // 回复放在左边的气泡里 (项目负责人 2026-11-29「agent 回复的消息也加上气泡」)：底色和对话底色不一样、圆角、靠左、字色还是终端的；执行过程里的说明不画成气泡
    const abOf = () => p.evaluate(() => {
      const list = [...document.querySelectorAll('.term.active .ch-items > .ch-text')], fin = list.filter((x) => !x.classList.contains('in-proc')).at(-1), inp = list.find((x) => x.classList.contains('in-proc'));
      const b = fin?.querySelector('.ch-abubble'), cs = b && getComputedStyle(b), chat = document.querySelector('.term.active .chat'), ib = inp?.querySelector('.ch-abubble');
      return b && { bg: cs.backgroundColor, chatBg: getComputedStyle(chat).backgroundColor, rad: cs.borderTopLeftRadius, left: Math.round(b.getBoundingClientRect().left - fin.getBoundingClientRect().left),
        fg: cs.color, textFg: getComputedStyle(fin).color, inProc: ib ? getComputedStyle(ib).backgroundColor : 'none', sh: cs.boxShadow,
        pre: b.querySelector('pre') ? getComputedStyle(b.querySelector('pre')).backgroundColor : null,
        p2: getComputedStyle(chat).getPropertyValue('--panel2').trim(), bd: getComputedStyle(chat).getPropertyValue('--border').trim(),
        body: getComputedStyle(document.body).backgroundColor, panel: getComputedStyle(document.documentElement).getPropertyValue('--panel').trim(),
        term: getComputedStyle(document.querySelector('.term.active .xterm-viewport') || document.body).backgroundColor, meta: document.querySelector('meta[name=theme-color]').content,
        ic: b.querySelector(':not(pre) > code') ? getComputedStyle(b.querySelector(':not(pre) > code')).color : null, pc: b.querySelector('pre code') ? getComputedStyle(b.querySelector('pre code')).color : null,
        bold: b.querySelector('strong') ? getComputedStyle(b.querySelector('strong')).color : null };
    });
    const ab = await abOf();
    await p.emulateMedia({ colorScheme: 'dark' }); await wait(200);
    const abD = await abOf();
    await p.emulateMedia({ colorScheme: 'light' }); await wait(200);
    const noBg = (c) => c === 'none' || c === 'rgba(0, 0, 0, 0)';
    // 颜色 (v1.86.95 深色按设备分：回复气泡手机蓝灰 #1e293b / 电脑 Orca 中性灰 #252525，浅色没动)：浅色还是 Claude 桌面版的 #f0eee6 / #e8e6dc，不带阴影；
    // 浅色时对话里的灰底块、边框是暖色 (#f0eee6、#d9d8d5)，深色是 (#17202e 或 #1d1d1d、#252525)
    ok(ab && ab.bg !== ab.chatBg && abD.bg !== abD.chatBg && ab.rad === '14px' && ab.left === 0 && ab.fg === ab.textFg && noBg(ab.inProc)
      && ab.bg === 'rgb(240, 238, 230)' && ['rgb(30, 41, 59)', 'rgb(37, 37, 37)'].includes(abD.bg) && ab.sh === 'none' && abD.sh === 'none'
      && ['rgb(23, 32, 46)', 'rgb(29, 29, 29)'].includes(abD.pre) && ab.pre === 'rgb(232, 230, 220)'
      && ['#17202e', '#1d1d1d'].includes(abD.p2) && ab.p2 === '#f0eee6' && ab.bd === '#d9d8d5' && abD.bd === '#252525',
      `${who}：回复在左边的气泡里 (深色手机蓝灰 #1e293b / 电脑中性灰 #252525，代码块对应 #17202e / #1d1d1d；浅色 Claude 桌面版的 #f0eee6，字色同正文)，执行过程里的说明不是气泡: ${JSON.stringify({ ab, abD })}`);
    // 浅色主题整个用 Claude 桌面版的颜色 (项目负责人 2026-11-30「浅色模式所有白色都换成 claude 的米白」)：面板、终端底是米白 #faf9f5，页面底 #f0eee6；深色不变
    ok(ab.panel === '#faf9f5' && ab.term === 'rgb(250, 249, 245)' && ab.body === 'rgb(240, 238, 230)' && ab.meta === '#faf9f5'
      && abD.panel === '#111827' && abD.term === 'rgb(0, 0, 0)' && abD.body === 'rgb(15, 23, 42)' && abD.meta === '#111827',
      `${who}：浅色主题的白都换成 Claude 的米白 (面板、终端底 #faf9f5、页面底 #f0eee6)，深色不变: ${JSON.stringify({ l: [ab.panel, ab.term, ab.body, ab.meta], d: [abD.panel, abD.term, abD.body, abD.meta] })}`);
    // 回复里的行内代码：浅色红色 (同 Claude 桌面版 #8a2424，没动)，深色照 Orca 的代码字 #cfcfcf (v1.86.68 起，v1.86.85 回纯黑后恢复；以前是 Claude 色板的蓝 #74abe2)，代码块里的不是这个色，粗体和正文同色
    ok(ab.ic === 'rgb(138, 36, 36)' && abD.ic === 'rgb(207, 207, 207)' && ab.pc && ab.pc !== ab.ic && abD.pc !== abD.ic && ab.bold === ab.fg && abD.bold === abD.fg,
      `${who}：回复里的行内代码浅色红色 #8a2424、深色 Orca 的 #cfcfcf，代码块不是，粗体同正文: ${JSON.stringify({ l: [ab.ic, ab.pc, ab.bold, ab.fg], d: [abD.ic, abD.pc, abD.bold, abD.fg] })}`);
    ok(await shown(p, '.term.active .ch-more'), `${who}：会话文件 1MB 多，只先读了后面的，最上面写着「加载更早的」`);
    // 往上翻到顶附近、还在滑 (手指 / 惯性：每 20 毫秒滚一点，0.6 秒滑到顶) 时读到了更早的：先不接上，停下来再一次接上，看着的那条一直不动
    // (项目负责人 2026-11-29「历史画面滑到最顶，显示加载更早聊天记录，加载出来的时候画面出现闪烁」：以前一到就接上、改滚动位置，和还在动的滚动抢)
    const pre = await p.evaluate(async () => {
      const sc = document.querySelector('.term.active .ch-scroll'), box = sc.querySelector('.ch-items');
      sc.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 })); sc.scrollTop = 3000; // 先进历史画面 (离顶上还远，还不读)，等它排好
      await new Promise((r) => setTimeout(r, 800));
      const n0 = box.children.length, T0 = performance.now(), log = [], during = [];
      sc.addEventListener('scroll', () => log.push('s' + Math.round(performance.now() - T0) + ':' + Math.round(sc.scrollTop)), { passive: true });
      new MutationObserver(() => log.push('M' + Math.round(performance.now() - T0) + ':' + box.children.length)).observe(box, { childList: true });
      // 再往顶上滑，每 20 毫秒挪一点 (每一下都真的挪了：同一个位置不发滚动事件)，离顶上不到一屏时开始读
      for (let y = 1200; y >= 0; y -= 40) { await new Promise((r) => setTimeout(r, 20)); log.push('t' + Math.round(performance.now() - T0) + ':' + y); sc.scrollTop = y; during.push(box.children.length); }
      const st = sc.getBoundingClientRect().top, id = [...box.children].find((x) => x.dataset.id && x.getBoundingClientRect().bottom > st + 20)?.dataset.id;
      const pos = () => Math.round(box.querySelector(`[data-id="${CSS.escape(id)}"]`).getBoundingClientRect().top - st);
      const p0 = pos(), seen = [], t0 = performance.now();
      while (performance.now() - t0 < 2500) { await new Promise((r) => requestAnimationFrame(r)); seen.push(pos()); }
      return { log: log.slice(0, 40).join(' '), n0, during: Math.max(...during), n1: box.children.length, p0, moved: seen.filter((v) => Math.abs(v - p0) > 2), more: !document.querySelector('.term.active .ch-more').classList.contains('hidden') };
    });
    await p.evaluate(() => document.querySelector('.term.active .ch-bottom:not(.hidden)')?.click()); await wait(400); // 回到实时画面
    ok(pre.during === pre.n0 && pre.n1 > pre.n0 && !pre.moved.length, `${who}：往上翻到顶、还在滑时读到了更早的：停下来才接上 (${pre.n0} → 滑的时候 ${pre.during} → ${pre.n1} 条)，看着的那条没动: ${pre.log} ${JSON.stringify({ p0: pre.p0, moved: pre.moved.slice(0, 5), more: pre.more })}`);
    // 执行过程：干活中折成一行「执行过程 · …」；这一轮已经做完了 (有用时)，整行消失，只留最后的回复「完成了」和用时
    // (项目负责人 2026-12-02「你最终回复给我的消息就不要显示那个框，执行过程中显示就好了」，选了「做完后整行消失」)
    const pv = await p.evaluate(() => {
      const procs = document.querySelectorAll('.term.active .ch-proc').length
        , fin = [...document.querySelectorAll('.term.active .ch-text')].at(-1)
        , done = [...document.querySelectorAll('.term.active .ch-done')].at(-1);
      return { procs, fin: fin?.textContent.slice(0, 4), finShown: fin && getComputedStyle(fin).display !== 'none', done: done?.textContent };
    });
    ok(pv.procs === 0 && pv.fin === '完成了：' && pv.finShown && /用时/.test(pv.done || ''),
      `${who}：做完的一轮：执行过程整行消失，只留最后的回复和用时: ${JSON.stringify(pv)}`);
    // 干活中才有得看：让模拟主机干活一轮，执行过程折条出来、点开看到里面的工具
    busy = true; redraw(); emit({ hook_event_name: 'UserPromptSubmit', prompt: '干活一轮' }); await wait(400);
    add(A([{ type: 'text', text: '看一下再干活。' }]), A([{ type: 'tool_use', id: 'toolu_pv', name: 'Edit', input: { file_path: PROJ + '/a.txt', old_string: 'x', new_string: 'y' } }]));
    await waitFor(p, () => !!document.querySelector('.term.active .ch-proc.live'), null, 5000).catch(() => {});
    const pvLive = await p.evaluate(() => { const h = [...document.querySelectorAll('.term.active .ch-proc.live')].at(-1); return h && { t: h.textContent.slice(0, 30), hidden: [...document.querySelectorAll(`.term.active [data-pid="${h.dataset.pid}"].in-proc`)].map((x) => getComputedStyle(x).display === 'none') }; });
    ok(pvLive && /执行过程/.test(pvLive.t) && pvLive.hidden.length >= 1 && pvLive.hidden.every(Boolean), `${who}：干活中：执行过程折着，里面收着工具和说明: ${JSON.stringify(pvLive)}`);
    add(R('toolu_pv', 'updated', { filePath: PROJ + '/a.txt', structuredPatch: [{ oldStart: 4, oldLines: 3, newStart: 4, newLines: 3, lines: [' 第一行', '-第二行', '+改过的第二行', ' 第三行'] }] }), D(300));
    await waitFor(p, () => !document.querySelector('.term.active .ch-proc.live') && !document.querySelector('.term.active .ch-proc'), null, 5000).catch(() => {});
    ok(!(await p.locator('.term.active .ch-proc').count()), `${who}：这一轮做完 (用时)：执行过程整行消失`);
    // 工具的改动、命令输出这些点开看的功能：干活中那轮还收着的时候点开正常 (改动行号)
    busy = true; redraw(); emit({ hook_event_name: 'UserPromptSubmit', prompt: '再看一轮' }); await wait(400);
    add(A([{ type: 'tool_use', id: 'toolu_pv2', name: 'Edit', input: { file_path: PROJ + '/a.txt', old_string: 'x', new_string: 'y' } }]));
    await waitFor(p, () => !!document.querySelector('.term.active .ch-proc.live'), null, 5000).catch(() => {});
    add(R('toolu_pv2', 'updated', { filePath: PROJ + '/a.txt', structuredPatch: [{ oldStart: 4, oldLines: 3, newStart: 4, newLines: 3, lines: [' 第一行', '-第二行', '+改过的第二行', ' 第三行'] }] }));
    await waitFor(p, () => !!document.querySelector('.term.active .ch-proc.live .ch-tool.st-ok'), null, 5000).catch(() => {});
    await p.locator('.term.active .ch-proc.live').click(); await wait(300);
    await p.locator('.term.active .ch-tool .ch-row', { hasText: '改文件' }).last().click(); await wait(300);
    const dl = await p.$$eval('.term.active .ch-tool.open .ch-diff .dl', (xs) => xs.map((x) => x.className.replace('dl ', '') + ':' + x.querySelector('.ln').textContent + ':' + x.querySelector('.tx').textContent));
    ok(JSON.stringify(dl) === JSON.stringify(['ctx:4:第一行', 'del:5:第二行', 'add:5:改过的第二行', 'ctx:6:第三行']), `${who}：干活中点开执行过程、工具看改动，行号对: ${JSON.stringify(dl)}`);
    await p.locator('.term.active .ch-tool .ch-row', { hasText: '改文件' }).last().click(); await wait(200);
    add(D(300)); await waitFor(p, () => !document.querySelector('.term.active .ch-proc'), null, 5000).catch(() => {});
    busy = false; redraw(); await wait(300);
    // 代码块复制原文
    await p.locator('.term.active .ch-text pre .ch-copy').last().click(); await wait(200);
    ok(await p.evaluate(() => window.__copied) === 'cat a.txt | grep 第', `${who}：代码块「复制」复制的是原文: ${JSON.stringify(await p.evaluate(() => window.__copied))}`);

    // 主机推过来 (tail -F)：开起来以后新写的马上到，不再每 0.7 秒去问 (STAT 少了)
    for (let i = 0; i < 80 && !tails; i++) await wait(100);
    await wait(500);
    const st0 = stats, t0 = Date.now();
    add(A([{ type: 'text', text: '推过来的 PUSHED' }]));
    await waitFor(p, () => /PUSHED/.test(document.querySelector('.term.active .ch-items').textContent), null, 5000).catch(() => {});
    const pushMs = Date.now() - t0;
    await wait(3000);
    ok(tails >= 1 && pushMs < 700 && stats - st0 <= 2, `${who}：主机上 tail -F 跟着读：新写的 ${pushMs}ms 到，3 秒多里只问了 ${stats - st0} 次 STAT (以前在干活时 0.7 秒一次)`);
    // 实时追加
    add(A([{ type: 'text', text: '新的回复 NEWTEXT' }]), A([{ type: 'tool_use', id: 'toolu_9', name: 'Bash', input: { command: 'npm test' } }]));
    await waitFor(p, () => /NEWTEXT/.test(document.querySelector('.term.active .ch-items').textContent), null, 5000).catch(() => {});
    ok(/NEWTEXT/.test(await p.locator('.term.active .ch-items').textContent()) && await p.locator('.term.active .ch-tool.st-run').count() === 1, `${who}：会话文件里新写的几秒内出来，工具没结果时在转圈`);
    add(R('toolu_9', 'all passed', { stdout: 'all passed', stderr: '' }));
    await waitFor(p, () => !document.querySelector('.term.active .ch-tool.st-run'), null, 5000).catch(() => {});
    ok(!(await p.locator('.term.active .ch-tool.st-run').count()), `${who}：有了结果变成 ✓`);
    // 代码块按语言上色，超过 24 行的先折起来、点「展开全部」
    add(A([{ type: 'text', text: 'CODE30\n```js\n' + Array.from({ length: 30 }, (_, i) => `const x${i} = "s${i}"; // c${i}`).join('\n') + '\n```' }]));
    await waitFor(p, () => /CODE30/.test(document.querySelector('.term.active .ch-items').textContent), null, 5000).catch(() => {});
    const cb = await p.evaluate(() => {
      const pre = [...document.querySelectorAll('.term.active .ch-text pre')].at(-1), more = pre?.nextElementSibling;
      return pre && { k: pre.querySelectorAll('.hl-k').length, s: pre.querySelectorAll('.hl-s').length, c: pre.querySelectorAll('.hl-c').length, long: pre.classList.contains('ch-long'), h: pre.offsetHeight, more: more?.textContent };
    });
    ok(cb && cb.k === 30 && cb.s === 30 && cb.c === 30 && cb.long && cb.h < 340 && cb.more === '展开全部 (30 行)', `${who}：代码块上色 (关键字、字符串、注释)、30 行的先折起来: ${JSON.stringify(cb)}`);
    await p.locator('.term.active .ch-codemore').last().click();
    const h2 = await p.evaluate(() => [...document.querySelectorAll('.term.active .ch-text pre')].at(-1).offsetHeight);
    ok(h2 > cb.h + 100 && (await p.locator('.term.active .ch-codemore').last().textContent()) === '收起', `${who}：点展开全部：整段出来 (${cb.h} → ${h2}px)`);
    const finOk = await p.evaluate(() => { const t = [...document.querySelectorAll('.term.active .ch-text')].find((x) => x.textContent.startsWith('完成了')); return t && !t.classList.contains('in-proc'); });
    ok(finOk, `${who}：一轮做完 (用时) 以后又来的算下一轮，上一轮最后的回复不被折进去`);
    // 子 Agent：Agent 工具在后台跑 (在跑)，点开看它自己的会话文件里做了什么；做完的通知来了标成 ✓、写一行
    add(U('派子 Agent 列文件'), A([{ type: 'tool_use', id: 'toolu_ag', name: 'Agent', input: { description: '列出文件', prompt: '子任务请列出文件', subagent_type: 'general-purpose' } }]),
      R('toolu_ag', [{ type: 'text', text: 'Async agent launched successfully.' }], { isAsync: true, status: 'async_launched', agentId: 'a123', description: '列出文件' }));
    const SUB = path.join(path.dirname(FILE), SID, 'subagents', 'agent-a123.jsonl');
    fs.mkdirSync(path.dirname(SUB), { recursive: true });
    fs.writeFileSync(SUB, [J({ type: 'user', isSidechain: true, agentId: 'a123', uuid: 's1', message: { role: 'user', content: '子任务请列出文件' } }),
      J({ type: 'assistant', isSidechain: true, agentId: 'a123', uuid: 's2', message: { id: 'sm2', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_s1', name: 'Bash', input: { command: 'echo sub-hi', description: '子任务的命令' } }] } }),
      J({ type: 'user', isSidechain: true, agentId: 'a123', uuid: 's3', message: { role: 'user', content: [{ tool_use_id: 'toolu_s1', type: 'tool_result', content: 'sub-hi' }] }, toolUseResult: { stdout: 'sub-hi', stderr: '' } }),
      J({ type: 'assistant', isSidechain: true, agentId: 'a123', uuid: 's4', message: { id: 'sm4', role: 'assistant', content: [{ type: 'text', text: '子任务做完了' }] } })].join('\n') + '\n');
    await waitFor(p, () => /在后台运行/.test(document.querySelector('.term.active .ch-items').textContent), null, 5000).catch(() => {});
    const agRow = p.locator('.term.active .ch-tool .ch-row', { hasText: '子任务' }).last();
    ok(/子任务 · 在后台运行/.test(await agRow.textContent().catch(() => '')) && await p.locator('.term.active .ch-tool.st-run', { hasText: '子任务' }).count() === 1, `${who}：子 Agent 在后台跑：写着在后台运行、在转圈`);
    await agRow.click();
    await waitFor(p, () => /子任务做完了/.test(document.querySelector('.term.active .ch-sub')?.textContent || ''), null, 5000).catch(() => {});
    const subTxt = await p.locator('.term.active .ch-sub').last().textContent().catch(() => '');
    ok(/执行命令\s*子任务的命令/.test(subTxt) && /子任务做完了/.test(subTxt), `${who}：点开子 Agent：看到它执行的命令和它的回复: ${JSON.stringify(subTxt)}`);
    add(J({ ...base, type: 'user', uuid: 'tn1', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>\n<task-id>a123</task-id>\n<tool-use-id>toolu_ag</tool-use-id>\n<status>completed</status>\n<summary>Agent "列出文件" finished</summary>\n</task-notification>' } }));
    await waitFor(p, () => /子 Agent「列出文件」做完了/.test(document.querySelector('.term.active .ch-items').textContent), null, 5000).catch(() => {});
    ok(await p.locator('.term.active .ch-tool.st-ok', { hasText: '子任务' }).count() === 1 && !(await texts(p, '.term.active .ch-user .ch-bubble')).some((t) => /task-notification/.test(t)),
      `${who}：子 Agent 做完了：标成 ✓、写一行「子 Agent「列出文件」做完了」，通知不当成你说的话`);

    // 下方输入框发消息：照样打进终端 (回车等显示出来再写)，进了对话记录前先显示「已发送」
    got = '';
    await p.locator('#dInput').click();
    await p.keyboard.type('hello chat'); await p.keyboard.press('Enter'); await wait(800);
    ok(got.startsWith('hello chat') && got.endsWith('\r'), `${who}：下方输入框回车：字和回车打进了终端: ${JSON.stringify(got)}`);
    ok(await p.locator('.term.active .ch-user.pending').count() === 1 && await p.locator('#dInput').inputValue() === '', `${who}：发出去后输入框清空、对话里先显示一条还没进对话记录的`);
    const pb = await p.evaluate(() => { const b = document.querySelector('.term.active .ch-user.pending .ch-bubble'), c = getComputedStyle(b);
      return { op: c.opacity, fg: c.color, bg: c.backgroundColor, h: Math.round(b.getBoundingClientRect().height), text: b.textContent, st: document.querySelector('.term.active .ch-user.pending .ch-ustate')?.textContent }; });
    ok(pb.op === '1' && pb.fg === bub.fg && pb.bg !== bub.bg, `${who}：还没进对话记录的：字不调淡 (以前整个调淡看不清)，只是底色深一点: ${JSON.stringify(pb)}`);
    add(U('hello chat'));
    await waitFor(p, () => !document.querySelector('.term.active .ch-user.pending'), null, 5000).catch(() => {});
    ok(!(await p.locator('.term.active .ch-user.pending').count()) && (await texts(p, '.term.active .ch-items .ch-user .ch-bubble')).at(-1) === 'hello chat', `${who}：进了对话记录以后换成正常的一条`);
    // 「已发送」写在气泡左边、不在气泡里：进了对话记录以后气泡一样高 (项目负责人 2026-11-30「刚开始发的时候显示发送的文字跟已发送，然后高度变低成显示发送的文字，这可能也造成界面闪烁」)
    const fbH = await p.evaluate(() => Math.round([...document.querySelectorAll('.term.active .ch-items .ch-user .ch-bubble')].at(-1).getBoundingClientRect().height));
    ok(pb.st === '已发送' && pb.text === 'hello chat' && pb.h === fbH, `${who}：「已发送」写在气泡外面，进了对话记录以后气泡高度不变: ${JSON.stringify({ pb, fbH })}`);

    // 发的话被 Agent 改了写法 (图片路径换成 [Image #1])：照样对上，「已发送」那条去掉，不重复显示
    await p.locator('#dInput').click(); await p.keyboard.type('看看 /tmp/shot.png 这张图'); await p.keyboard.press('Enter'); await wait(600);
    add(J({ ...base, type: 'user', uuid: 'img1', message: { role: 'user', content: [{ type: 'text', text: '看看 [Image #1] 这张图' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] } }));
    await waitFor(p, () => !document.querySelector('.term.active .ch-user.pending'), null, 5000).catch(() => {});
    ok(!(await p.locator('.term.active .ch-user.pending').count()) && /\[Image #1\]/.test((await texts(p, '.term.active .ch-items .ch-user .ch-bubble')).at(-1)),
      `${who}：发的话里的图片路径被换成 [Image #1]：照样对上，「已发送」那条去掉`);
    // 点「🖼 1 张图片 · 点开看」：从主机读那一行里的图片，显示在气泡里
    await p.locator('.term.active .ch-imgbtn').last().click();
    await waitFor(p, () => !!document.querySelector('.term.active .ch-imgs img'), null, 5000).catch(() => {});
    const im = await p.evaluate(() => [...document.querySelectorAll('.term.active .ch-imgs img')].map((x) => x.getAttribute('src')));
    ok(im.length === 1 && im[0] === 'data:image/png;base64,AA==', `${who}：点开看图片：读出来显示在气泡里: ${JSON.stringify(im)}`);
    // 在干活：状态、正在干什么 (终端里的状态行)、停止按钮 = Esc
    // 干活中那一行：Agent 开着就一直有，闲着和干活时高度、间距一样 (项目负责人 2026-11-30「这两个执行状态显示条，高度没有固定，刚发送消息执行之后，高度有变化」)
    const bzBox = () => p.evaluate(() => { const b = document.querySelector('.term.active .ch-busy'); if (!b) return null; const c = getComputedStyle(b);
      return { h: b.getBoundingClientRect().height.toFixed(1), m: c.marginTop + '/' + c.marginBottom, spin: !!b.querySelector('.ch-spin') }; });
    const bzIdle = await bzBox();
    busy = true; redraw();
    emit({ hook_event_name: 'UserPromptSubmit', prompt: 'hello chat' }); await wait(1200);
    const bzRun = await bzBox();
    ok(bzIdle && bzRun && !bzIdle.spin && bzRun.spin && bzIdle.h === bzRun.h && bzIdle.m === bzRun.m, `${who}：干活中那一行闲着时也在，开始干活高度、间距不变: ${JSON.stringify({ bzIdle, bzRun })}`);
    ok(/运行中 · 3 秒/.test(await p.locator('.term.active .ch-busy').textContent().catch(() => '')), `${who}：在干活：最下面写终端状态行里的 (中文)`);
    // 那一行每秒在变：只换字，不整块重画 (以前每次都重画、拉到底，回弹时掉帧)
    await p.evaluate(() => { document.querySelector('.term.active .ch-busy').dataset.mark = '1'; });
    spin = '4s'; redraw(); await wait(600);
    const bz = await p.evaluate(() => { const b = document.querySelector('.term.active .ch-busy'); return { mark: b?.dataset.mark, t: b?.textContent }; });
    ok(bz.mark === '1' && /4 秒/.test(bz.t), `${who}：正在干活那一行的字变了只换字 (同一个元素): ${JSON.stringify(bz)}`);
    ok(/^运行中 · 4 秒 · ↓ 1\.2k tokens/.test(bz.t) && !/模式/.test(bz.t), `${who}：那一行写成中文 (运行中 · 用时 · token)；模式在下面的状态栏里，这里不再写: ${JSON.stringify(bz.t)}`);
    // 正在写的回复 (还没记进会话文件)：写在干活中那一轮折叠那一行 (一行，最新写的那几个字)，记进来了换成真的折叠那一行，高度不变
    // (项目负责人「执行过程过程显示下方会突然出文字，之后又消失，造成界面文字一会上移一会下移」：以前整段显示在下面)
    add(U('写一段长的'));
    await waitFor(p, () => [...document.querySelectorAll('.term.active .ch-items .ch-user .ch-bubble')].at(-1)?.textContent === '写一段长的', null, 5000).catch(() => {});
    streamT = 'STREAMING 第一段的' + '内容'.repeat(60) + '\n\n第二段'; redraw();
    await waitFor(p, () => /第二段/.test((document.querySelector('.term.active .ch-streamrow .ch-proc-now') || [...document.querySelectorAll('.term.active .ch-items > .ch-proc.live .ch-proc-now')].at(-1))?.textContent || ''), null, 4000).catch(() => {});
    const sv = await p.evaluate(() => {
      const el = document.querySelector('.term.active .ch-streamrow .ch-proc-now') || [...document.querySelectorAll('.term.active .ch-items > .ch-proc.live .ch-proc-now')].at(-1);
      return el && { t: el.textContent, one: el.offsetHeight < 30, block: !!document.querySelector('.term.active .ch-stream') };
    });
    ok(sv && /^正在写：…?.*内容 第二段$/.test(sv.t) && sv.one && !sv.block, `${who}：正在写的回复写在折叠那一行 (一行，最新写的那几个字): ${JSON.stringify(sv)}`);
    const ys = [];
    const mark = () => p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); return sc.scrollHeight; });
    ys.push(await mark());
    add(A([{ type: 'text', text: 'STREAMING 第一段的' + '内容'.repeat(60) + '\n\n第二段' }]));
    await waitFor(p, () => !document.querySelector('.term.active .ch-streamrow') && /STREAMING/.test([...document.querySelectorAll('.term.active .ch-text')].at(-1)?.textContent || ''), null, 5000).catch(() => {});
    streamT = ''; redraw(); await wait(400);
    ys.push(await mark());
    const sw = await p.evaluate(() => { const t = [...document.querySelectorAll('.term.active .ch-text')].at(-1), h = [...document.querySelectorAll('.term.active .ch-items > .ch-proc.live')].at(-1); return { hidden: getComputedStyle(t).display === 'none', inProc: t.classList.contains('in-proc'), head: h?.textContent || '' }; });
    ok(!(await p.locator('.term.active .ch-streamrow').count()) && sw.hidden && sw.inProc && /执行过程 · 1 段说明/.test(sw.head) && /说明：STREAMING/.test(sw.head),
      `${who}：记进会话文件了：还在干活，这段说明收在执行过程里 (那一行写着说明的开头): ${JSON.stringify(sw)}`);
    // 接着用工具、又说明、工具有结果：都收在执行过程里，折叠下面不会先出来字又消失 (对话的高度不变)
    const seen = [];
    await p.evaluate(() => {
      window.__flash = [];
      const box = document.querySelector('.term.active .ch-items');
      window.__mo = new MutationObserver(() => { for (const x of box.querySelectorAll(':scope > .ch-item:not(.ch-proc):not(.ch-user)')) if (getComputedStyle(x).display !== 'none' && x.textContent.includes('LIVE')) window.__flash.push(x.textContent.slice(0, 20)); });
      window.__mo.observe(box, { childList: true, subtree: true, attributes: true });
    });
    add(A([{ type: 'tool_use', id: 'toolu_live1', name: 'Bash', input: { command: 'echo LIVE1' } }])); await wait(500); ys.push(await mark());
    add(A([{ type: 'text', text: 'LIVE 说明二' }])); await wait(500); ys.push(await mark());
    add(R('toolu_live1', 'LIVE1', { stdout: 'LIVE1', stderr: '' })); await wait(500); ys.push(await mark());
    add(A([{ type: 'tool_use', id: 'toolu_live2', name: 'Read', input: { file_path: PROJ + '/LIVE.txt' } }])); await wait(500); ys.push(await mark());
    const lv = await p.evaluate(() => { window.__mo.disconnect(); const h = [...document.querySelectorAll('.term.active .ch-items > .ch-proc.live')].at(-1); return { flash: window.__flash, head: h?.textContent || '', now: h?.querySelector('.ch-proc-now')?.textContent || '' }; });
    seen.push(...lv.flash);
    ok(!seen.length && new Set(ys).size === 1 && /2 个工具/.test(lv.head) && /2 段说明/.test(lv.head) && /^正在：读文件/.test(lv.now),
      `${who}：干活中：工具、说明都收在执行过程里，那一行写现在在干什么，对话高度一直不变: ${JSON.stringify({ ys, flash: seen, head: lv.head, now: lv.now })}`);
    // 干活中途你又说了一句 (Claude Code 2.1.332：enqueue → remove (absorbed_mid_turn) → attachment queued_command，不记 type=user)：
    // 显示成你说的话 (项目负责人「为何我在聊天记录中看不见对应的消息」：以前排队那条去掉以后就没了)
    add(J({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-28T00:00:00.500Z', sessionId: SID, content: '中途插一句' }));
    await waitFor(p, () => !!document.querySelector('.term.active .ch-user.queued'), null, 5000).catch(() => {});
    add(J({ type: 'queue-operation', operation: 'remove', timestamp: '2026-11-28T00:00:00.700Z', sessionId: SID, content: '中途插一句', reason: 'absorbed_mid_turn' }),
      J({ ...base, type: 'attachment', uuid: 'att1', attachment: { type: 'queued_command', prompt: '中途插一句', commandMode: 'prompt', origin: { kind: 'human' }, humanTurn: true } }),
      J({ ...base, type: 'attachment', uuid: 'att2', attachment: { type: 'queued_command', prompt: '<agent-message from="x">交回来的</agent-message>', commandMode: 'prompt', origin: { kind: 'peer' } } }));
    await waitFor(p, () => [...document.querySelectorAll('.term.active .ch-items .ch-user .ch-bubble')].at(-1)?.textContent === '中途插一句', null, 5000).catch(() => {});
    const mid = await p.evaluate(() => ({ last: [...document.querySelectorAll('.term.active .ch-items .ch-user .ch-bubble')].at(-1)?.textContent, queued: document.querySelectorAll('.term.active .ch-user.queued').length, peer: /交回来的/.test(document.querySelector('.term.active .ch-items').textContent),
      // 前面那段不再转圈：插话前面没有还在转的执行过程
      prevLive: (() => { const u = [...document.querySelectorAll('.term.active .ch-items > .ch-user')].at(-1); return [...document.querySelectorAll('.term.active .ch-items > .ch-proc.live')].some((h) => u && (h.compareDocumentPosition(u) & Node.DOCUMENT_POSITION_FOLLOWING)); })() }));
    ok(mid.last === '中途插一句' && !mid.queued && !mid.peer && mid.prevLive === false, `${who}：干活中途插进去的话显示成你说的话 (排队那条去掉；子 Agent 交回来的不显示；前面那段不再转圈): ${JSON.stringify(mid)}`);
    // 插话前面那段的执行过程：这一轮还在干活时照样折成一行 ✓ 留着 (v1.86.99；v1.86.69 ~ 98 一插话就整行不显示了)，整轮做完再跟着不显示
    const segRow = () => p.evaluate(() => {
      const u = [...document.querySelectorAll('.term.active .ch-items > .ch-user')].at(-1);
      for (let x = u?.previousElementSibling; x && !x.classList.contains('ch-user'); x = x.previousElementSibling)
        if (x.classList.contains('ch-proc')) return { st: x.querySelector('.ch-st')?.textContent, live: x.classList.contains('live'), shown: !!x.getClientRects().length, t: x.textContent.slice(0, 24) };
      return null;
    });
    const sr1 = await segRow();
    ok(sr1 && sr1.st === '✓' && !sr1.live && sr1.shown && /执行过程/.test(sr1.t), `${who}：这一轮还在干活：插话前面那段折成一行 ✓ 留着 (不转圈): ${JSON.stringify(sr1)}`);
    // 这一轮做完了：最后的回复放出来
    add(A([{ type: 'text', text: 'LIVEFINAL 最后的回复' }]), D(800));
    await waitFor(p, () => { const t = [...document.querySelectorAll('.term.active .ch-text')].at(-1); return /LIVEFINAL/.test(t?.textContent || '') && getComputedStyle(t).display !== 'none'; }, null, 5000).catch(() => {});
    ok(await p.evaluate(() => { const t = [...document.querySelectorAll('.term.active .ch-text')].at(-1); return /LIVEFINAL/.test(t.textContent) && getComputedStyle(t).display !== 'none' && !t.classList.contains('in-proc'); }), `${who}：这一轮做完了 (用时)：最后的回复照常显示`);
    const sr2 = await segRow();
    ok(!sr2, `${who}：整轮做完了：插话前面那段的执行过程也不显示了: ${JSON.stringify(sr2)}`);
    // 回复下面的复制按钮：复制这段回复的原文
    await p.evaluate(() => { window.__copied = undefined; });
    await p.locator('.term.active .ch-text .ch-tcopy').last().click(); await wait(300);
    ok(await p.evaluate(() => window.__copied) === 'LIVEFINAL 最后的回复', `${who}：回复下面的复制：复制这段回复的原文: ${JSON.stringify(await p.evaluate(() => window.__copied))}`);
    got = ''; await p.locator('#dInput').press('Escape'); await wait(300);
    ok(got === '\x1b', `${who}：下方输入框里按 Esc = 打断 (同 CLI 模式): ${JSON.stringify(got)}`);
    got = ''; await p.locator('#dInput').press('Shift+Tab'); await wait(300);
    ok(got === '\x1b[Z', `${who}：下方输入框里 Shift+Tab 切模式 (同 CLI 模式): ${JSON.stringify(got)}`);
    // 命令模式：空输入框打 / 字直接进终端 (同 CLI 模式)，Agent 在干活也照样：它弹出的命令列表在对话最下面做成按钮
    // (项目负责人「执行过程中 / 的选择框没有弹出来，cli 是可以同时使用的」：在干活时光标不在输入框那一行，以前按光标截终端画面截错了地方)
    // 列表贴着屏幕最下面、底下没写还有几个 (可能截掉了，同 2.1.319)：先挪到最后一个再按一下 ↓ 试，回到第一个 = 就这 3 个
    got = ''; await p.keyboard.type('/co');
    await waitFor(p, () => /共 3 个/.test(document.querySelector('.term.active .ch-cmdview .ch-wait-q')?.textContent || ''), null, 5000).catch(() => {}); await wait(300);
    const sm = await texts(p, '.term.active .ch-cmdview .ch-slash-opts button');
    ok(got.startsWith('/co') && slashCur === 0 && sm.length === 3 && /^\/config\s*Open settings/.test(sm[0]) && /current context usage as a colored grid/.test(sm[1]) && /^\/compact/.test(sm[2])
      && await p.locator('.term.active .ch-cmdview .ch-slash-opts button.cur').count() === 1, `${who}：在干活时打 / ：命令列表做成按钮 (说明折行接回): ${JSON.stringify(got)} ${JSON.stringify(sm)}`);
    got = ''; await p.locator('.term.active .ch-cmdview .ch-slash-opts button').nth(2).click(); await wait(500);
    ok(got === '\x1b[B\x1b[B\r' && !(await p.locator('.term.active .ch-cmdview').count()), `${who}：点 /compact：往下两次再回车 (同 CLI 里选)，命令模式结束: ${JSON.stringify(got)}`);
    await p.locator('#dInput').click(); await p.keyboard.type('/'); await wait(600);
    ok(await p.locator('.term.active .ch-cmdview .ch-slash-opts button').count() === 3, `${who}：再打 / 又弹出来`);
    await p.keyboard.press('Escape'); await wait(500);
    ok(!(await p.locator('.term.active .ch-cmdview').count()), `${who}：Esc 退出命令模式，列表收起`);
    // 真的 Claude Code 打 / 弹出的命令列表有 20 多行，把输入框挤到屏幕上半截：不当成开着界面 (以前只在最下面 16 行找输入框，出「终端里打开了一个界面」的黄框)；
    // 删掉 / 命令列表那块收起 (项目负责人「我触发 / 命令之后，删除掉 /，那个黄色框应该自动去掉才对」)
    { const b0 = busy; busy = false; slashLong = true; redraw(); await wait(400);
      await p.locator('#dInput').click(); await p.keyboard.type('/'); await wait(1000);
      const sl = await p.evaluate(() => ({ cmd: !!document.querySelector('.term.active .ch-cmdview'), panel: document.querySelectorAll('.term.active .ch-wait:not(.ch-cmdview)').length }));
      await p.keyboard.press('Backspace'); await wait(1000);
      const after = await p.locator('.term.active .ch-wait').count();
      ok(sl.cmd && !sl.panel && !after, `${who}：打 / 弹出很长的命令列表：不当成开着界面；删掉 / 那块收起: ${JSON.stringify({ ...sl, after })}`);
      // 它输入框里的 / 在别处删掉了 (这台设备没数到退格)：看到没有 / 了也退出命令模式、那块收起
      await p.keyboard.type('/'); await wait(1000);
      const on = await p.locator('.term.active .ch-cmdview').count();
      slashT = null; redraw(); await wait(1000);
      const left = { wait: await p.locator('.term.active .ch-wait').count(), cmd: await p.evaluate(() => document.getElementById('deskBar').classList.contains('cmd')) };
      ok(on === 1 && !left.wait && !left.cmd, `${who}：它输入框里的 / 没了 (别处删的)：退出命令模式、那块收起: ${JSON.stringify({ on, ...left })}`);
      slashLong = false; busy = b0; redraw(); await wait(400); }
    // 同 Claude Code 2.1.319：一屏只画 9 个、底下不写还有几个 (项目负责人 NAS 上的，以前「共 9 个」—— 一直说的「/ 命令不全」)：
    // 一屏屏往下挪着读全 40 个 (按名字接上)，到底了 (最后一个再按 ↓ 回到第一个) 停，指着的回到第一个；点第 34 个执行的就是它
    { const b0 = busy; busy = false; slashScroll = true; slashCur = 0; redraw(); await wait(300);
      await p.locator('#dInput').click(); await p.keyboard.type('/');
      await waitFor(p, () => /共 40 个/.test(document.querySelector('.term.active .ch-cmdview .ch-wait-q')?.textContent || ''), null, 10000).catch(() => {});
      await wait(400);
      const sc = await p.evaluate(() => ({ q: document.querySelector('.term.active .ch-cmdview .ch-wait-q')?.textContent, names: [...document.querySelectorAll('.term.active .ch-slash-opts button b')].map((b) => b.textContent),
        cur: [...document.querySelectorAll('.term.active .ch-slash-opts button')].findIndex((b) => b.classList.contains('cur')),
        vis: (() => { const c = document.querySelector('.term.active .ch-slash-opts button.cur'), b = c?.parentElement; if (!c) return false; const r = c.getBoundingClientRect(), br = b.getBoundingClientRect(); return r.top >= br.top - 1 && r.bottom <= br.bottom + 1; })() }));
      ok(sc.names.length === 40 && new Set(sc.names).size === 40 && sc.names[0] === '/cmd-00' && sc.names[39] === '/cmd-39' && sc.cur === 0 && sc.vis && slashCur === 0,
        `${who}：底下不写还有几个的列表 (2.1.319)：一屏屏挪着读全了 40 个、不重复、指着的回到第一个: ${JSON.stringify({ q: sc.q, n: sc.names.length, first: sc.names[0], last: sc.names.at(-1), cur: sc.cur, host: slashCur })}`);
      // 读不出列表 (藏着的终端画面乱了，项目负责人截图那样)：过一会儿向服务端要一整屏现在的画面，列表又出来
      const seen = await p.evaluate(async () => {
        const ws = [...window.__socks].reverse().find((w) => w.readyState === 1);
        const junk = '\x1b[2J\x1b[H' + Array.from({ length: 20 }, (_, i) => `   /cd  te-config ${i}   Move this session toka new`).join('\r\n');
        const buf = new TextEncoder().encode(junk).buffer;
        ws.dispatchEvent(new MessageEvent('message', { data: buf }));
        ws.rx -= buf.byteLength; // 网页按收到的字数回报 (见 10-session.js 的 ackRx)：这段不是服务端发的，不扣回来服务端以为它收多了、之后的回报都不认，当成跟不上不再发输出

        const q = () => document.querySelector('.term.active .ch-cmdview .ch-wait-q')?.textContent || '';
        let bad = false; const t0 = performance.now();
        while (performance.now() - t0 < 4000) { await new Promise((r) => setTimeout(r, 50)); if (/终端画面/.test(q())) bad = true; if (bad && /共 40 个/.test(q())) return { bad, back: true, ms: Math.round(performance.now() - t0) }; }
        return { bad, back: false, q: q() };
      });
      ok(seen.bad && seen.back, `${who}：藏着的终端画面乱了、读不出命令列表：向服务端要一整屏画面，列表又出来了: ${JSON.stringify(seen)}`);
      slashRan = ''; await p.locator('.term.active .ch-slash-opts button').nth(33).click(); await wait(700);
      ok(slashRan === '/cmd-33', `${who}：底下不写还有几个的列表：点第 34 个执行的就是它: ${JSON.stringify(slashRan)}`);
      // 后台还在挪着读的时候按回车：先挪回它原来指着的 (亮着的第一个) 再回车 —— 以前在哪就执行哪个 (测试里打「/config」回车成了 /update-config)
      slashCur = 0; redraw(); await wait(300);
      await p.locator('#dInput').click(); await p.keyboard.type('/');
      for (let i = 0; i < 60 && slashCur < 5; i++) await wait(50); // 等它在后台真的挪开了 (手停 0.4 秒以后才开始挪)
      const midCur = slashCur;
      slashRan = ''; await p.keyboard.press('Enter'); await wait(800);
      ok(midCur > 0 && slashRan === '/cmd-00', `${who}：后台还在挪着读的时候按回车 (它指着第 ${midCur + 1} 个)：先挪回第一个再回车，执行的是亮着的那个: ${JSON.stringify(slashRan)}`);
      // 打了 / 马上接着打字、回车 (手没停，不在后台挪)：执行的就是它默认指着的
      slashCur = 0; slashT = null; redraw(); await wait(300); got = '';
      await p.locator('#dInput').click(); await p.keyboard.type('/cmd'); await p.keyboard.press('Enter'); await wait(800);
      ok(slashRan === '/cmd-00' && !/\x1b\[B/.test(got), `${who}：打了 / 接着打字马上回车：不在后台挪，执行的是它默认指着的: ${JSON.stringify({ slashRan, got })}`);
      slashScroll = false; slashT = null; busy = b0; redraw(); await wait(400); }
    // 命令多 (同真的 Claude Code：一页只画一部分，底下「↑ n more ↓ m more」；项目负责人「/ 触发出来的命令不全」)：
    // 在后台一页页挪着读全，读全了挪回第一个；点后面的照样执行它
    { const b0 = busy; busy = false; slashPage = true; slashCur = 0; redraw(); await wait(300);
      await p.locator('#dInput').click(); await p.keyboard.type('/');
      await waitFor(p, () => /共 40 个/.test(document.querySelector('.term.active .ch-cmdview .ch-wait-q')?.textContent || ''), null, 8000).catch(() => {});
      await wait(400);
      const pg = await p.evaluate(() => ({ q: document.querySelector('.term.active .ch-cmdview .ch-wait-q')?.textContent, names: [...document.querySelectorAll('.term.active .ch-slash-opts button b')].map((b) => b.textContent),
        cur: [...document.querySelectorAll('.term.active .ch-slash-opts button')].findIndex((b) => b.classList.contains('cur')),
        vis: (() => { const c = document.querySelector('.term.active .ch-slash-opts button.cur'), b = c?.parentElement; if (!c) return false; const r = c.getBoundingClientRect(), br = b.getBoundingClientRect(); return r.top >= br.top - 1 && r.bottom <= br.bottom + 1; })(),
        h: Math.round(document.querySelector('.term.active .ch-slash-opts button')?.getBoundingClientRect().height || 0),
        step: (() => { const bs = document.querySelectorAll('.term.active .ch-slash-opts button'); return bs.length > 1 ? Math.round(bs[1].getBoundingClientRect().top - bs[0].getBoundingClientRect().top) : 0; })() }));
      // 一行矮一点 (项目负责人 2026-11-29「/ 命令有点偏大，要小一点」；以前一行 37px、隔 43px)
      ok(pg.h > 0 && pg.h <= 28 && pg.step <= 30, `${who}：命令列表一行矮一点: 高 ${pg.h}px，隔 ${pg.step}px`);
      ok(pg.names.length === 40 && pg.names[39] === '/cmd-39' && pg.cur === 0 && pg.vis && slashCur === 0, `${who}：命令一页只画 10 个：在后台读全了 40 个、挪回了第一个，列表里看得到它: ${JSON.stringify({ vis: pg.vis, q: pg.q, n: pg.names.length, cur: pg.cur, host: slashCur })}`);
      slashRan = ''; await p.locator('.term.active .ch-slash-opts button').nth(33).click(); await wait(700);
      ok(slashRan === '/cmd-33' && !(await p.locator('.term.active .ch-cmdview').count()), `${who}：点第 34 个：挪过去回车，执行的就是它，命令模式结束: ${JSON.stringify(slashRan)}`);
      slashPage = false; slashT = null; busy = b0; redraw(); await wait(400); }
    // Claude Code 问你问题的多选题 (项目负责人要的 bug 修复)：「Submit」做成按钮 (以前当成上一项的说明，勾完交不出去)、横线下面的「Chat about this」也在、上面写着第几题
    { const b0 = busy; busy = false; askOn = true; askCur = 0; askEnter = -1; redraw();
      await p.waitForSelector('.term.active .ch-wait .ch-opts button', { timeout: 5000 }).catch(() => {});
      const aq = await p.evaluate(() => ({ opts: [...document.querySelectorAll('.term.active .ch-wait .ch-opts button')].map((b) => b.textContent.trim()), tabs: document.querySelector('.term.active .ch-wait-tabs')?.textContent || '', q: document.querySelector('.term.active .ch-wait-q')?.textContent }));
      ok(aq.opts.length === 6 && /提交这一题/.test(aq.opts[4]) && /Chat about this/.test(aq.opts[5]) && /☒ 数据库 · ☐ 功能/.test(aq.tabs) && aq.q === '要哪些功能？', `${who}：多选题：6 个按钮 (含提交这一题、Chat about this)，写着第几题: ${JSON.stringify(aq)}`);
      // 点「导出」(多选题勾上)：选项那块一直在 (以前先收起、它重画完又出来，看着一闪；项目负责人「点击你封装好的选择项的时候，画面闪烁再出来已经勾选」)，
      // 马上就显示勾上了，它那边先清屏再画也不闪
      await p.evaluate(() => { window.__waitGone = 0; window.__checkedAt = 0; window.__clickT = 0; document.addEventListener('click', () => { window.__clickT ||= performance.now(); }, { capture: true, once: true });
        const t0 = performance.now(); const tick = () => { const w = document.querySelector('.term.active .ch-wait .ch-opts');
        if (!w) window.__waitGone++; else if (window.__clickT && !window.__checkedAt && /\[✔\] 导出/.test(w.textContent)) window.__checkedAt = performance.now() - window.__clickT; if (performance.now() - t0 < 2500) requestAnimationFrame(tick); }; requestAnimationFrame(tick); });
      await p.locator('.term.active .ch-wait .ch-opts button', { hasText: '导出' }).click(); await wait(1700);
      const pk = await p.evaluate(() => ({ gone: window.__waitGone, at: Math.round(window.__checkedAt), cur: document.querySelector('.term.active .ch-wait .ch-opts button.cur')?.textContent.trim().slice(0, 10), dis: document.querySelectorAll('.term.active .ch-wait .ch-opts button:disabled').length }));
      ok(askChk[1] === true && pk.gone === 0 && pk.at > 0 && pk.at < 100 && /\[✔\] 导出/.test(pk.cur || '') && pk.dis === 0, `${who}：点多选题的「导出」：选项那块一直在、马上显示勾上，它清屏重画也不闪，画完按钮又能点: ${JSON.stringify(pk)}`);
      got = ''; await p.locator('.term.active .ch-wait .ch-opts button.submit').click(); await wait(500);
      ok(askEnter === 4 && got === '\x1b[B'.repeat(3) + '\r', `${who}：点「提交这一题」：从指着的「导出」挪到 Submit 回车: ${JSON.stringify({ askEnter, got })}`);
      askOn = false; askChk = []; busy = b0; redraw(); await wait(600); }
    // agy 的 /effort (项目负责人 2026-11-30 截图「agy 调整思考等级没有出现选项」)：提示「Keyboard: ←/→ Effort  enter Select  esc Go Back」、◉ 是现在的：
    // 做成按钮 (标题 Set Effort、指着 high)，点 medium：← 挪一下回车
    { const b0 = busy; busy = false; effOn = true; effCur = 2; effSel = -1; redraw();
      await p.waitForSelector('.term.active .ch-wait .ch-opts button', { timeout: 5000 }).catch(() => {});
      const eq = await p.evaluate(() => ({ q: document.querySelector('.term.active .ch-wait .ch-wait-q')?.textContent, opts: [...document.querySelectorAll('.term.active .ch-wait .ch-opts button')].map((b) => b.textContent.trim()),
        cur: document.querySelector('.term.active .ch-wait .ch-opts button.cur')?.textContent.trim() }));
      got = ''; await p.locator('.term.active .ch-wait .ch-opts button', { hasText: /^medium$/ }).click(); await wait(800);
      ok(eq.q === 'Set Effort' && eq.opts.join() === 'low,medium,high,xhigh' && eq.cur === 'high' && effSel === 1 && /\x1b[[O]D/.test(got) && got.endsWith('\r'),
        `${who}：agy 的 /effort (◉ 指着现在的、Keyboard: ←/→)：做成按钮，点 medium 用 ← 挪过去回车: ${JSON.stringify({ eq, effSel, got })}`);
      effOn = false; busy = b0; redraw(); await wait(600); }
    // agy 的 /model (项目负责人截图「agy 选择模型」)：「> 」指着的、九个模型做成按钮 (下面那条思考等级滑块不算、标题不是 Search 那行)，点 Claude Opus 5.5：↓ 6 下回车
    { const b0 = busy; busy = false; modelOn = true; modelCur = 0; modelSel = -1; redraw();
      await p.waitForSelector('.term.active .ch-wait .ch-opts button', { timeout: 5000 }).catch(() => {});
      const mq = await p.evaluate(() => ({ q: document.querySelector('.term.active .ch-wait .ch-wait-q')?.textContent, opts: [...document.querySelectorAll('.term.active .ch-wait .ch-opts button')].map((b) => b.textContent.replace(/\s+/g, ' ').trim()),
        cur: document.querySelector('.term.active .ch-wait .ch-opts button.cur')?.textContent.replace(/\s+/g, ' ').trim() }));
      got = ''; await p.locator('.term.active .ch-wait .ch-opts button', { hasText: 'Claude Opus 5.5' }).click(); await wait(1200);
      ok(mq.q === 'Switch Model' && mq.opts.length === 9 && mq.opts[0] === 'Gemini 4 Neon (current)' && mq.opts[6] === 'Claude Opus 5.5' && !mq.opts.some((t) => /Effort|low/.test(t)) && mq.cur === 'Gemini 4 Neon (current)'
        && modelSel === 6 && (got.match(/\x1b[[O]B/g) || []).length === 6 && got.endsWith('\r'),
        `${who}：agy 的 /model：九个模型做成按钮 (滑块不算、标题 Switch Model)，点 Claude Opus 5.5 往下挪 6 个回车: ${JSON.stringify({ mq, modelSel, got })}`);
      modelOn = false; busy = b0; redraw(); await wait(600); }
    // bash 模式 (输入框里「!」开头，你自己执行的命令；项目负责人要的 bug 修复)：显示成「你执行的命令」一行 + 输出，不是两个带标签的气泡。
    // 跑着的时候 (它跑完才记进会话文件) 马上就有一行在转圈的「你执行的命令」，最下面写「正在执行你的命令」，记进来了换成正式的 (项目负责人 2026-11-29 要改：以前只有「已发送」的气泡)
    { const b0 = busy; busy = false; redraw(); await wait(300);
      await p.locator('#dInput').click(); await p.keyboard.type('! echo hi-bash'); await p.keyboard.press('Enter'); await wait(1300);
      const run1 = await p.evaluate(async () => { const q = () => document.querySelector('.term.active .ch-live .ch-tool.pending'); const r = q(); const secs = [];
        for (let i = 0; i < 4; i++) { secs.push(q()?.querySelector('.ch-bt')?.textContent || ''); await new Promise((ok) => setTimeout(ok, 600)); }
        return { name: r?.querySelector('.ch-name')?.textContent, cmd: r?.querySelector('.ch-sum')?.textContent, secs, at: Date.now() - +(r?.querySelector('.ch-bt')?.dataset.at || 0), spin: !!r?.querySelector('.ch-spin'), busy: document.querySelector('.term.active .ch-busy-t')?.textContent || '', bubble: [...document.querySelectorAll('.term.active .ch-user.pending')].some((b) => /echo hi-bash/.test(b.textContent)) }; });
      ok(run1.name === '你执行的命令' && run1.cmd === 'echo hi-bash' && /^\d+ 秒$/.test(run1.secs[0]) && parseInt(run1.secs[3]) > parseInt(run1.secs[0]) && run1.spin && run1.busy === '正在执行你的命令' && !run1.bubble,
        `${who}：「!」命令跑着：马上一行在转圈的「你执行的命令」、跑了几秒 (一直在走)，最下面写正在执行，没有「已发送」的气泡: ${JSON.stringify(run1)}`);
      busy = b0; redraw(); }
    add(J({ ...base, type: 'user', uuid: 'bash1', message: { role: 'user', content: '<bash-input>echo hi-bash</bash-input>' }, origin: { kind: 'human' } }),
      J({ ...base, type: 'user', uuid: 'bash2', message: { role: 'user', content: '<bash-stdout>hi-bash</bash-stdout><bash-stderr></bash-stderr>' }, origin: { kind: 'human' } }));
    await waitFor(p, () => [...document.querySelectorAll('.term.active .ch-items .ch-tool .ch-name')].some((x) => /你执行的命令/.test(x.textContent)), null, 5000).catch(() => {});
    const bs = await p.evaluate(() => { const t = [...document.querySelectorAll('.term.active .ch-items .ch-tool')].find((x) => /你执行的命令/.test(x.textContent));
      return { row: t?.textContent.replace(/\s+/g, ' ').trim().slice(0, 80), ok: t?.classList.contains('st-ok'), tags: [...document.querySelectorAll('.term.active .ch-user .ch-bubble')].some((b) => /bash-/.test(b.textContent)) }; });
    ok(bs.row && /echo hi-bash/.test(bs.row) && bs.ok && !bs.tags, `${who}：bash 模式：显示成「你执行的命令 echo hi-bash」✓，没有带标签的气泡: ${JSON.stringify(bs)}`);
    ok(!(await p.locator('.term.active .ch-live .ch-tool.pending').count()) && !/正在执行你的命令/.test(await p.locator('.term.active .ch-busy-t').textContent().catch(() => '')), `${who}：「!」命令记进会话文件了：跑着的那行换成正式的 (「! echo」和记下来的「echo」也对得上)`);
    // 排队的话：在干活时又发了一句 → 先写「排队中」；Claude Code 记了排队 (queue-operation enqueue) → 换成排队那条，带「立即发送」(= Ctrl+X Ctrl+S)；
    // 轮到它 (dequeue + 你说的话) → 排队那条去掉，换成正常的一条
    // 先确定它在干活 (以前靠前面 UserPromptSubmit 之后还没过几秒，前面多等一会儿服务端就当它做完了)
    emit({ hook_event_name: 'UserPromptSubmit', prompt: 'hello chat' });
    await waitFor(p, () => !!document.querySelector('.term.active .ch-busy .ch-spin'), null, 4000).catch(() => {});
    await p.locator('#dInput').click(); await p.keyboard.type('排队的话'); await p.keyboard.press('Enter'); await wait(600);
    const qp = await p.evaluate(() => [...document.querySelectorAll('.term.active .ch-user.pending')].map((x) => x.textContent));
    ok(qp.some((t) => /排队中/.test(t)), `${who}：在干活时发的：对话里先写排队中: ${JSON.stringify(qp)}`);
    add(J({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-28T00:00:01.000Z', sessionId: SID, content: '排队的话' }));
    await waitFor(p, () => !!document.querySelector('.term.active .ch-user.queued [data-a=sendnow]'), null, 5000).catch(() => {});
    const qv = await p.evaluate(() => {
      const q = document.querySelector('.term.active .ch-user.queued'), b = q?.querySelector('.ch-bubble'), i = q?.querySelector('.ch-sendnow');
      const sent = document.querySelector('.term.active .ch-items .ch-user .ch-bubble');
      return q && { n: document.querySelectorAll('.term.active .ch-user.queued').length, text: b.textContent, same: getComputedStyle(b).borderStyle === getComputedStyle(sent).borderStyle && getComputedStyle(b).borderRadius === getComputedStyle(sent).borderRadius,
        right: i && i.getBoundingClientRect().left >= b.getBoundingClientRect().right - 1, w: i && Math.round(i.getBoundingClientRect().width), st: q.querySelector('.ch-ustate')?.textContent };
    });
    ok(qv && qv.n === 1 && qv.text === '排队的话' && qv.st === '排队中' && qv.same && qv.right && qv.w <= 30 && await p.locator('.term.active .ch-user.pending').count() === 1,
      `${who}：Claude Code 记了排队：同发的话一样的气泡、左边写着排队中，气泡右边一个立即发送的小图标 (不是大按钮): ${JSON.stringify(qv)}`);
    got = ''; await p.locator('.term.active .ch-user.queued [data-a=sendnow]').click(); await wait(300);
    ok(got === '\x18\x13' && /正在发送/.test(await p.locator('.term.active .ch-user.queued').textContent()), `${who}：点立即发送 = Ctrl+X Ctrl+S: ${JSON.stringify(got)}`);
    add(J({ type: 'queue-operation', operation: 'dequeue', timestamp: '2026-11-28T00:00:02.000Z', sessionId: SID }), U('排队的话'));
    await waitFor(p, () => !document.querySelector('.term.active .ch-user.queued'), null, 5000).catch(() => {});
    ok(!(await p.locator('.term.active .ch-user.queued').count()) && (await texts(p, '.term.active .ch-items .ch-user .ch-bubble')).at(-1) === '排队的话', `${who}：发出去了：排队那条去掉，换成正常的一条`);
    // ↑ / ↓：下方输入框空着时翻以前说过的话 (不发给终端)；翻出来的接着按照样翻；回到最新是空的
    await p.locator('#dInput').click();
    got = ''; const rec = [];
    for (const k of ['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown']) { await p.keyboard.press(k); rec.push(await p.locator('#dInput').inputValue()); }
    await wait(200);
    ok(JSON.stringify(rec) === JSON.stringify(['排队的话', '中途插一句', '排队的话', '']) && got === '', `${who}：↑ / ↓ 翻以前说过的话放进下方输入框: ${JSON.stringify(rec)}，没发给终端: ${JSON.stringify(got)}`);
    // Esc 打断 (照真的 Claude Code，项目负责人「按 esc 停止不了已发送的消息」)：
    // 刚发出去就按 Esc：它停了、把这句放回它自己的输入框 → 拿到下方输入框里、它的输入框清掉 (不然下一句会接在后面)，这句气泡上写已打断
    escRestore = true; busy = true; fin = ''; redraw();
    await p.locator('#dInput').click(); await p.keyboard.type('stop me now'); await p.keyboard.press('Enter'); await wait(600);
    emit({ hook_event_name: 'UserPromptSubmit', prompt: 'stop me now' }); add(U('stop me now'));
    await waitFor(p, () => !document.querySelector('.term.active .ch-user.pending'), null, 5000).catch(() => {});
    got = ''; await p.keyboard.press('Escape'); await wait(1200);
    const ea = { inp: await p.locator('#dInput').inputValue(), got, note: (await texts(p, '.term.active .ch-items .ch-user .ch-bubble')).at(-1), fin };
    ok(ea.got.startsWith('\x1b') && ea.got.includes('\x15') && ea.inp === 'stop me now' && /已打断 · 放回了输入框/.test(ea.note) && ea.fin === '',
      `${who}：刚发就按 Esc：停了，放回它输入框的那句拿到下方输入框、它的输入框清掉，气泡上写已打断: ${JSON.stringify(ea)}`);
    // 它被 Esc 打断时一个钩子事件都不报 (2.1.319 实测)：以前一直当它在跑 (钩子说在跑的 10 分钟后才不信)，对话最下面一直转圈
    // (项目负责人「发送消息出去之后，我点击 esc 执行根本不会停止」)。现在输入框里的被拿走了、上面没有转圈、也没有这句 → 已中断
    await waitFor(p, () => !document.querySelector('.term.active .ch-busy .ch-spin'), null, 5000).catch(() => {});
    ok(!(await p.locator('.term.active .ch-busy .ch-spin').count()), `${who}：刚发就按 Esc：几秒内对话最下面不再转圈 (不再一直当它在跑)`);
    await p.locator('#dInput').fill('');
    // 有排队的话时按 Esc：先按 ↑ 把排队的拿回来再 Esc (不然它停了这一轮马上把排队的发出去)，拿回来的放进下方输入框
    busy = true; fq = '排队乙'; redraw();
    add(J({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-28T00:00:05.000Z', sessionId: SID, content: '排队乙' }));
    await waitFor(p, () => !!document.querySelector('.term.active .ch-user.queued'), null, 5000).catch(() => {});
    got = ''; await p.locator('#dInput').press('Escape'); await wait(500);
    add(J({ type: 'queue-operation', operation: 'popAll', timestamp: '2026-11-28T00:00:06.000Z', sessionId: SID, content: '排队乙' }),
      J({ ...base, type: 'user', uuid: 'intr1', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }));
    await wait(1200);
    const eb = { got, inp: await p.locator('#dInput').inputValue(), queued: await p.locator('.term.active .ch-user.queued').count(), fin, stop: (await texts(p, '.term.active .ch-sys')).at(-1) };
    ok(eb.got.startsWith('\x1b[A\x1b') && eb.got.includes('\x15') && eb.inp === '排队乙' && !eb.queued && eb.fin === '' && /已打断/.test(eb.stop),
      `${who}：有排队的时按 Esc：先 ↑ 拿回来再 Esc，排队的放进下方输入框、它的输入框清掉: ${JSON.stringify(eb)}`);
    await p.locator('#dInput').fill(''); escRestore = false; busy = true; redraw();
    // 按了 Esc 马上又发一句：这句的字先显示在它输入框里 (回车还没到)，不能当成放回来的拿走
    got = ''; await p.locator('#dInput').press('Escape'); await wait(200);
    await p.keyboard.type('after esc'); await p.keyboard.press('Enter'); await wait(1500);
    ok(got.startsWith('\x1bafter esc') && got.endsWith('\r') && !got.includes('\x15') && await p.locator('#dInput').inputValue() === '', `${who}：按了 Esc 马上又发一句：照常发出去，没被拿走: ${JSON.stringify(got)}`);
    add(U('after esc'));
    // 回答到一半按 Esc：它在输入框上面写「⎿  Interrupted · What should Claude do instead?」、不报事件 → 不再转圈 (在跑的时候一直转圈)
    busy = true; redraw(); emit({ hook_event_name: 'UserPromptSubmit', prompt: 'after esc' });
    await waitFor(p, () => !!document.querySelector('.term.active .ch-busy .ch-spin'), null, 4000).catch(() => {});
    const i0 = await p.locator('.term.active .ch-busy .ch-spin').count();
    await wait(2000);
    const i1 = await p.locator('.term.active .ch-busy .ch-spin').count();
    add(A([{ type: 'tool_use', id: 'toolu_intr', name: 'Bash', input: { command: 'sleep 100' } }])); await wait(600); // 正在跑的命令 (被打断时会话文件里没写结果)
    busy = false; intr = true; redraw();
    await waitFor(p, () => !document.querySelector('.term.active .ch-busy .ch-spin'), null, 5000).catch(() => {});
    ok(i0 === 1 && i1 === 1 && !(await p.locator('.term.active .ch-busy .ch-spin').count()), `${who}：回答到一半按 Esc (它写了 Interrupted、不报事件)：不再转圈；在跑的时候 (屏幕上在转圈) 一直转圈: ${JSON.stringify({ i0, i1 })}`);
    const spins = await p.evaluate(() => ({ stopped: document.querySelectorAll('.term.active .ch-items .ch-tool.stopped').length,
      spin: [...document.querySelectorAll('.term.active .chat .ch-spin')].filter((e) => e.getClientRects().length && getComputedStyle(e).display !== 'none').length }));
    ok(spins.stopped >= 1 && !spins.spin, `${who}：被打断的那条命令 (没有结果) 画成停了 (■)，对话里哪儿都不再转圈: ${JSON.stringify(spins)}`);
    // 打断了、没有最后回复的这一轮：执行过程不藏，折成一行 ■ 留着，点开看得到停在哪条命令 (v1.86.99；v1.86.69 ~ 98 整轮不显示)
    const ir = await p.evaluate(() => {
      const h = [...document.querySelectorAll('.term.active .ch-items > .ch-proc')].at(-1), u = [...document.querySelectorAll('.term.active .ch-items > .ch-user')].at(-1);
      return h && { st: h.querySelector('.ch-st')?.textContent, stopped: h.classList.contains('stopped'), shown: !!h.getClientRects().length,
        afterUser: !!u && !!(u.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING), tool: !!document.querySelector(`.term.active [data-pid="${h.dataset.pid}"] .ch-cmd, .term.active .ch-tool[data-pid="${h.dataset.pid}"]`) };
    });
    ok(ir && ir.st === '■' && ir.stopped && ir.shown && ir.afterUser && ir.tool, `${who}：打断了、没有最后回复的一轮：执行过程折成一行 ■ 留着，里面是停下的那条命令: ${JSON.stringify(ir)}`);
    intr = false; redraw();
    // Claude Code 自己报的状态 (OSC 7501，2.1.332 起；项目负责人「靠认字会不会不准？使用钩子识别可以吗？」——按 Esc 停了没有钩子事件)：
    // 它问终端支不支持，服务端替网页回答；按 Esc 停了它报 idle → 马上不转圈，屏幕上还画着转圈也一样 (不靠认屏幕上的字)
    got = ''; raw('\x1b]7501;?\x1b\\'); await wait(600);
    ok(got.includes('\x1b]7501;?'), `${who}：Claude Code 问终端支不支持 OSC 7501：服务端回答了: ${JSON.stringify(got)}`);
    busy = true; redraw(); emit({ hook_event_name: 'UserPromptSubmit', prompt: 'osc 7501' });
    raw('\x1b]7501;state=working:app=claude-code\x1b\\');
    await waitFor(p, () => !!document.querySelector('.term.active .ch-busy .ch-spin'), null, 4000).catch(() => {});
    const o0 = await p.locator('.term.active .ch-busy .ch-spin').count();
    await wait(300);
    const ot = Date.now(); raw('\x1b]7501;state=idle:app=claude-code\x1b\\');
    await waitFor(p, () => !document.querySelector('.term.active .ch-busy .ch-spin'), null, 4000).catch(() => {});
    const odt = Date.now() - ot;
    ok(o0 === 1 && !(await p.locator('.term.active .ch-busy .ch-spin').count()) && odt < 1200, `${who}：它报 idle (按 Esc 停了)：${odt}ms 就不再转圈，屏幕上还画着转圈也一样 (不靠看屏幕)`);
    busy = false; redraw();
    // 待办：干活时一直显示在对话最下面 (CLI 里在转圈下面；以前只能点开执行过程里那个工具看)，做完了收起
    busy = true; redraw(); emit({ hook_event_name: 'UserPromptSubmit', prompt: '列个待办' });
    add(U('列个待办'), A([{ type: 'tool_use', id: 'toolu_todo1', name: 'TodoWrite', input: { todos: [{ content: '第一步', status: 'completed' }, { content: '第二步', status: 'in_progress' }, { content: '第三步', status: 'pending' }] } }]));
    await waitFor(p, () => !!document.querySelector('.term.active .ch-todolive'), null, 5000).catch(() => {});
    const tl = await p.evaluate(() => ({ h: document.querySelector('.term.active .ch-todolive-h')?.textContent, rows: [...document.querySelectorAll('.term.active .ch-todolive .td')].map((x) => x.className.replace('td ', '') + ':' + x.textContent) }));
    ok(tl.h === '待办 1 / 3' && tl.rows.length === 3 && tl.rows[1] === 'in_progress:◐第二步', `${who}：干活时待办一直显示在最下面: ${JSON.stringify(tl)}`);
    emit({ hook_event_name: 'Stop' }); add(D(500)); busy = false; redraw();
    await waitFor(p, () => !document.querySelector('.term.active .ch-todolive'), null, 5000).catch(() => {});
    ok(!(await p.locator('.term.active .ch-todolive').count()), `${who}：做完了：待办收起`);
    // 它输入框里有字、对话里看不到 (Ctrl+R 搜到的、在终端里直接打的)：对话最下面写出来；「拿过来改」= 清掉它的、放进下方输入框
    fin = '搜到的那句'; redraw();
    await waitFor(p, () => /搜到的那句/.test(document.querySelector('.term.active .ch-agentinp')?.textContent || ''), null, 4000).catch(() => {});
    const ain = await p.locator('.term.active .ch-agentinp').count();
    got = ''; await p.locator('.term.active .ch-agentinp [data-k=take]').click(); await wait(400);
    const ainv = await p.locator('#dInput').inputValue();
    fin = ''; redraw(); await wait(1000);
    ok(ain === 1 && got.includes('\x15') && ainv === '搜到的那句' && !(await p.locator('.term.active .ch-agentinp').count()),
      `${who}：它输入框里有字：对话最下面写出来，拿过来改 = 清掉它的、放进下方输入框: ${JSON.stringify({ ain, got, ainv })}`);
    await p.locator('#dInput').fill('');
    // 它输入框里剩着字 (按 Esc 打断时它放回去的那句)、下方输入框打 /：先清掉它的再打 / —— 以前接在后面成了「慢慢说/」，不弹命令列表
    fin = '慢慢说'; redraw(); await wait(1200);
    got = ''; await p.locator('#dInput').click(); await p.keyboard.type('/');
    await waitFor(p, () => document.querySelectorAll('.term.active .ch-cmdview .ch-slash-opts button').length === 3, null, 5000).catch(() => {});
    ok(got.startsWith('\x15/') && !fin && (await p.locator('.term.active .ch-cmdview .ch-slash-opts button').count()) === 3,
      `${who}：它输入框里剩着「慢慢说」时打 /：先清掉 (Ctrl+U) 再打 /，命令列表照样弹出来: ${JSON.stringify({ got: got.slice(0, 12), fin })}`);
    await p.keyboard.press('Escape'); await wait(400); slashT = null; slashCur = 0; redraw(); await wait(300);
    // 确认框：读出问题和选项做成按钮，点第 3 个 = ↓↓ 回车
    busy = false; prompt = true; redraw();
    emit({ hook_event_name: 'PermissionRequest', tool_name: 'Write', tool_input: { file_path: PROJ + '/a.txt' } });
    await p.waitForSelector('.term.active .ch-wait .ch-opts button', { timeout: 5000 }).catch(() => {});
    const opts = await texts(p, '.term.active .ch-wait .ch-opts button');
    const opt2 = await p.$$eval('.term.active .ch-wait .ch-opts button', (xs) => [xs[1]?.firstChild?.textContent, xs[1]?.querySelector('small')?.textContent || '']);
    ok(/Do you want to create a\.txt\?/.test(await p.locator('.term.active .ch-wait-q').textContent().catch(() => '')) && opts.length === 3 && opts[0] === '1. Yes' && /^3\. No/.test(opts[2])
      && /edits and common file commands\) for this session/.test(opt2[0]) && !opt2[1],
      `${who}：确认框做成按钮 (问题、3 个选项，第 2 个折过来的那行接回同一项): ${JSON.stringify(opts)} ${JSON.stringify(opt2)}`);
    got = ''; await p.locator('#dInput').press('ArrowUp'); await wait(300);
    ok(got === '\x1b[A' && !(await p.locator('#dInput').inputValue()), `${who}：要你选的时候 ↑ 照常发给终端 (挪选项): ${JSON.stringify(got)}`);
    got = ''; await p.locator('.term.active .ch-wait .ch-opts button').nth(2).click(); await wait(400);
    ok(got === '\x1b[B\x1b[B\r', `${who}：点第 3 个：往下两次再回车: ${JSON.stringify(got)}`);
    prompt = false; redraw(); emit({ hook_event_name: 'PostToolUse', tool_name: 'Write' }); await wait(800);
    ok(!(await p.locator('.term.active .ch-wait').count()), `${who}：确认框没了，按钮也没了`);
    // 斜杠命令打开的界面 (/config 这类，屏幕上没有输入框了)：对话最下面显示终端画面和 ↑ ↓ 回车 Esc (以前什么都不显示，接着发的话打进了那个界面)
    panelOn = true; redraw();
    await p.waitForSelector('.term.active .ch-wait .ch-snap', { timeout: 4000 }).catch(() => {});
    const pn = await p.evaluate(() => ({ q: document.querySelector('.term.active .ch-wait-q')?.textContent || '', snap: document.querySelector('.term.active .ch-wait .ch-snap')?.textContent || '' }));
    ok(/终端里打开了一个界面/.test(pn.q) && /Settings/.test(pn.snap), `${who}：终端里开着 /config 这类界面：对话里显示终端画面: ${JSON.stringify(pn)}`);
    got = ''; await p.locator('.term.active .ch-wait [data-k=left]').click(); await p.locator('.term.active .ch-wait [data-k=right]').click(); await wait(300);
    ok(got === '\x1b[D\x1b[C', `${who}：界面框里有 ← →（/status 这类上面一排页签，最下面写着「←/→ to switch」），点了发给终端: ${JSON.stringify(got)}`);
    got = ''; await p.locator('.term.active .ch-wait [data-k=esc]').click(); await wait(300);
    ok(got === '\x1b', `${who}：点 Esc 发给终端: ${JSON.stringify(got)}`);
    panelOn = false; redraw(); await wait(800);
    ok(!(await p.locator('.term.active .ch-wait').count()), `${who}：界面关了 (输入框回来了)：那块收起`);
    // 消息预测 (项目负责人「对话模式的输入框增加消息预测功能，cli 输入框是有显示的」)：Claude Code 输入框里淡色的那句 → 下方输入框的提示字，
    // 空着时 Tab 填进来 (不发给终端)；它没了提示字换回来
    await p.locator('#dInput').fill('');
    sugg = '跑一下测试'; redraw();
    await waitFor(p, () => /^跑一下测试/.test(document.getElementById('dInput').placeholder), null, 4000).catch(() => {});
    const ph = await p.locator('#dInput').getAttribute('placeholder');
    ok(/^跑一下测试 · Tab 填入$/.test(ph), `${who}：Claude Code 猜的下一句显示成下方输入框的提示字: ${JSON.stringify(ph)}`);
    await p.locator('#dInput').click();
    got = ''; await p.keyboard.press('Tab'); await wait(300);
    ok(await p.locator('#dInput').inputValue() === '跑一下测试' && got === '' && await p.evaluate(() => document.activeElement?.id) === 'dInput', `${who}：空着按 Tab：填进下方输入框，没发给终端: ${JSON.stringify(got)}`);
    await p.locator('#dInput').fill('');
    fin = 'x'; redraw(); await wait(600); fin = '';
    const ph2 = await p.locator('#dInput').getAttribute('placeholder');
    ok(!/跑一下测试/.test(ph2), `${who}：它输入框里是打的字 (不是淡色)：不算预测，提示字换回来: ${JSON.stringify(ph2)}`);
    sugg = ''; redraw(); await wait(500);
    // 焦点 (项目负责人「cli 有出现文字，输入框没有自动出文字」：Claude Code 2.1.332 开着焦点上报，终端报了失去焦点就不猜下一句；
    // 对话模式下藏着的终端没焦点，以前 xterm 报了失去焦点)：程序开了焦点上报 (?1004h)，显示着对话、看着这个标签 → 报获得焦点；
    // 页面失去焦点 (切到别的程序) → 失去焦点，回来 → 获得焦点；藏着的终端自己的焦点进出不发
    got = ''; raw('\x1b[?1004h'); redraw(); await wait(700);
    const f1 = got;
    got = ''; await p.evaluate(() => window.dispatchEvent(new Event('blur'))); await wait(600); // 测试机忙时 0.3 秒有时还没到 (到了算进下一段)
    const f2 = got;
    got = ''; await p.evaluate(() => window.dispatchEvent(new Event('focus'))); await wait(600);
    const f3 = got;
    got = ''; await p.evaluate(() => { const ta = document.querySelector('.term.active .xterm-helper-textarea'); ta?.focus(); ta?.blur(); document.getElementById('dInput').focus(); }); await wait(300);
    const f4 = got;
    ok(f1 === '\x1b[I' && f2 === '\x1b[O' && f3 === '\x1b[I' && f4 === '', `${who}：程序开了焦点上报：显示着对话报获得焦点，页面失去 / 回到焦点跟着报，藏着的终端自己的不发: ${JSON.stringify({ f1, f2, f3, f4 })}`);
    raw('\x1b[?1004l'); redraw(); await wait(300);
    // 状态栏 (项目负责人「参考 claude code 状态栏，在现在的对话模式快捷键上方显示一个状态栏」)：终端里输入框下面那几行照终端的颜色画在对话最下面
    const stx = () => p.evaluate(() => { const e = document.querySelector('.term.active .ch-status'); return e && !e.classList.contains('hidden') ? [...e.children].map((d) => d.textContent) : null; });
    const sb0 = await stx();
    ok(JSON.stringify(sb0) === JSON.stringify(["⏵⏵ auto mode on (shift+tab to cycle)"]), `${who}：状态栏：它输入框下面那一行 (缩进去掉): ${JSON.stringify(sb0)}`);
    statusL = ['  \x1b[38;5;214m◆ Opus 5.5\x1b[0m (200K) · \x1b[1mhigh\x1b[22m', '  📁  /data/项目', '  Context \x1b[32m▬▬▬▬\x1b[90m▭▭▭▭\x1b[0m  35%']; redraw();
    await waitFor(p, () => document.querySelector('.term.active .ch-status')?.children.length === 4, null, 4000).catch(() => {});
    const stv = () => p.evaluate(() => {
      const e = document.querySelector('.term.active .ch-status'), r = e.getBoundingClientRect(), d = document.getElementById('deskBar').getBoundingClientRect(), sc = document.querySelector('.term.active .ch-scroll').getBoundingClientRect();
      const span = (t) => [...e.querySelectorAll('span')].find((x) => x.textContent.includes(t));
      return { rows: [...e.children].filter((x) => x.offsetHeight).map((x) => x.textContent), h: Math.round(r.height), above: r.bottom <= d.top + 1 && d.top - r.bottom < 12 && sc.bottom <= r.top + 1,
        c214: span('Opus') && getComputedStyle(span('Opus')).color, bold: span('high') && getComputedStyle(span('high')).fontWeight,
        fs: parseFloat(getComputedStyle(e).fontSize), term: +document.getElementById('fontLabel').textContent, mode: document.querySelector('.term.active .ch-mode')?.textContent || '' };
    });
    const sbv = await stv();
    ok(sbv.rows.join('|') === '◆ Opus 5.5 (200K) · high|📁  /data/项目|Context ▬▬▬▬▭▭▭▭  35%|⏵⏵ auto mode on (shift+tab to cycle)' && sbv.above,
      `${who}：状态栏：它配的几行都在，在对话最下面、下方输入框上面: ${JSON.stringify(sbv)}`);
    ok(sbv.c214 === 'rgb(255, 175, 0)' && sbv.bold === '700' && sbv.fs === sbv.term, `${who}：状态栏：颜色、粗体照终端的，字和终端一样大: ${JSON.stringify(sbv)}`);
    ok(sbv.mode === '' && !(await p.locator('.term.active .ch-mode').count()), `${who}：对话最下面右边没有模式的小块了 (状态栏里有；项目负责人「去掉对话模式右下角的自动模式的按钮，状态栏有显示就行了」): ${JSON.stringify(sbv.mode)}`);
    // 下方输入栏、状态栏左右占满 (v1.86.45 在电脑上收成和对话同宽过，项目负责人「输入框状态栏还是修改回之前占满的方式」，v1.86.47 改回)
    const fw = await p.evaluate(() => { const dk = document.getElementById('deskBar'), st = document.querySelector('.term.active .ch-status'), ch = document.querySelector('.term.active .chat');
      const d = dk.getBoundingClientRect(), r = st.getBoundingClientRect(), c = ch.getBoundingClientRect(), lw = document.querySelector('.term.active .ch-list').getBoundingClientRect().width;
      return { dkPad: getComputedStyle(dk).paddingLeft, stPad: getComputedStyle(st).paddingLeft, stFull: Math.round(r.width) === Math.round(c.width), wider: c.width > lw + 40, dkW: Math.round(d.width), chW: Math.round(c.width) }; });
    ok(fw.wider && fw.dkPad === '6px' && fw.stPad === '12px' && fw.stFull && fw.dkW >= fw.chW - 2, `${who}：窗口比对话那一栏宽时，下方输入栏、状态栏照旧左右占满: ${JSON.stringify(fw)}`);
    await p.locator('#dInput').click();
    // 状态栏：点一下只留第一行、再点全部显示 (每台设备记住)；点模式 / 模型 / 思考等级那几个字也只是收起展开，不切模式、不发 /model /effort
    // (项目负责人 2026-11-30「去除在状态栏点击模型或者思考等级的功能，去掉在状态栏所有的点击的功能」，接着「点一下收起 / 再点展开这个保留」)
    await p.locator('#dInput').click();
    await p.click('.term.active .ch-status'); await wait(300);
    const sbf = await stv();
    ok(sbf.rows.length === 1 && /^◆ Opus 5\.5/.test(sbf.rows[0]) && sbf.h < sbv.h / 2 && await p.evaluate(() => localStorage.getItem('sshweb.chatStatusFold') === '1' && document.activeElement?.id === 'dInput'),
      `${who}：点一下状态栏：只留第一行，这台设备记下了，下方输入框没丢焦点: ${JSON.stringify(sbf)}`);
    await p.click('.term.active .ch-status'); await wait(300);
    ok((await stv()).rows.length === 4, `${who}：再点一下：全部显示`);
    got = '';
    const stTap = [];
    for (const re of [/auto mode on/, /Opus 5\.5/]) {
      await p.locator('.term.active .ch-status > *', { hasText: re }).click({ position: { x: 12, y: 6 } }); await wait(300);
      stTap.push((await stv()).rows.length);
      await p.click('.term.active .ch-status'); await wait(300); // 展开回来
    }
    ok(got === '' && stTap.join() === '1,1' && (await stv()).rows.length === 4, `${who}：点模式、模型那几个字：只是收起 (不切模式、不发 /model /effort): ${JSON.stringify({ got, stTap })}`);
    // 它正在重画、输入框下面还没画 / 只画了一行 (statusLine 命令还没打出来)：状态栏不藏、不少行，每一帧都是 4 行
    // (项目负责人「nas 中跟 win 主机的状态栏有时候会消失不见……不能自动消失」：以前读到空的就藏起来，读到一半就少几行)
    await p.evaluate(() => { window.__stMin = 99; window.__stStop = false; const tick = () => { const e = document.querySelector('.term.active .ch-status'); window.__stMin = Math.min(window.__stMin, e && !e.classList.contains('hidden') ? e.children.length : 0); if (!window.__stStop) requestAnimationFrame(tick); }; requestAnimationFrame(tick); });
    bare = 1; redraw(); await wait(150); bare = 2; redraw(); await wait(150); bare = 0; redraw(); await wait(900);
    const stMin = await p.evaluate(() => { window.__stStop = true; return window.__stMin; });
    ok(stMin === 4, `${who}：它重画到一半 (下面那几行还没画完)：状态栏不藏、不少行 (每一帧最少 ${stMin} 行)`);
    helpOn = true; redraw(); await wait(600); helpOn = false;
    const sbq = await stx();
    ok(sbq?.length === 4 && /Opus/.test(sbq[0]), `${who}：按了 ? (输入框下面是快捷键说明)：状态栏留着上一次的: ${JSON.stringify(sbq)}`);
    slashT = '/co'; redraw(); await wait(600);
    const sbs = await stx();
    ok(sbs?.length === 4 && /Opus/.test(sbs[0]), `${who}：输入框里打了 / (下面是命令列表)：状态栏留着上一次的，不把命令列表当成状态栏: ${JSON.stringify(sbs)}`);
    slashT = null; statusL = []; redraw(); await wait(500);
    // Windows 主机上 Claude Code 的输入框前面是「>」(它在 Windows 上用 > 代替 ❯；项目负责人 2026-11-28「连接主机老是出现这个东西，我没有触发 / 命令」
    // 「连接的 win 主机没有显示状态栏」：以前认不出输入框，一直当成开着 /config 那种界面、出黄框，状态栏也读不到)
    // 顺带：模式画成「►► bypass permissions on」(agy 的样子)、输入框和状态栏在屏幕中间 (下面还空着几行)
    ptr = '>'; modeL = '  ►► bypass permissions on (shift+tab to cycle)'; padBelow = 6; statusL = ['  \x1b[38;5;214m◆ Opus 5.5\x1b[0m (200K)']; redraw(); await wait(1200);
    const wv = { wait: await p.locator('.term.active .ch-wait').count(), st: await stx() };
    ok(!wv.wait && JSON.stringify(wv.st) === JSON.stringify(['◆ Opus 5.5 (200K)', '►► bypass permissions on (shift+tab to cycle)']), `${who}：输入框前面是「>」(Windows)、画在屏幕中间：不当成开着界面，状态栏照样有: ${JSON.stringify(wv)}`);
    modeL = '  ⏵⏵ auto mode on (shift+tab to cycle)'; padBelow = 0;
    // 打了 /exit、它回了「⎿ Goodbye!」还没退干净 (Windows 上退出慢)：不当成开着界面
    exitT = true; redraw(); await wait(1200);
    ok(!(await p.locator('.term.active .ch-wait').count()), `${who}：打了 /exit、屏幕停在「⎿ Goodbye!」：不当成开着界面`);
    exitT = false; ptr = '❯'; statusL = []; redraw(); await wait(500);
    // 斜杠命令在跑 (/compact 压缩上下文：屏幕上转着「Compacting conversation…」，不报钩子，服务端不知道在跑)：对话最下面照样转圈、写在干什么
    // (项目负责人 2026-11-29「在执行 / 命令的时候，界面没显示，cli 有显示」)
    // 先确定它闲着 (前面「在干活时发的先写排队中」报了 UserPromptSubmit 没报 Stop，服务端有时还当它在跑，做完了也一直写「运行中」，偶发)
    emit({ hook_event_name: 'Stop' });
    await waitFor(p, () => !document.querySelector('.term.active .ch-busy .ch-spin'), null, 6000).catch(() => {});
    compacting = true; redraw();
    await waitFor(p, () => !!document.querySelector('.term.active .ch-busy .ch-spin'), null, 4000).catch(() => {});
    const cbz = await p.evaluate(() => ({ spin: !!document.querySelector('.term.active .ch-busy .ch-spin'), t: document.querySelector('.term.active .ch-busy-t')?.textContent || '' }));
    compacting = false; redraw();
    await waitFor(p, () => !document.querySelector('.term.active .ch-busy .ch-spin'), null, 4000).catch(() => {});
    ok(cbz.spin && cbz.t === '正在压缩上下文 · 3 秒' && !(await p.locator('.term.active .ch-busy .ch-spin').count()), `${who}：/compact 在压缩 (不报钩子)：对话最下面转圈、写「正在压缩上下文」，做完了不转: ${JSON.stringify(cbz)}`);
    // 斜杠命令很快做完 (/context、/agents：Claude Code 自己转 0.2 秒左右，CLI 里一闪「esc to interrupt」，服务端照实报运行中)：
    // 对话里前 0.8 秒不转圈，不闪「运行中」；跑得久的到时候照常转 (v1.87.4，chatreal 4 次里约 1 次 /context 后闪一下)
    const slashSpin = async (on) => {
      await p.locator('#dInput').click(); await p.keyboard.type('/co'); await wait(500);
      await p.keyboard.press('Enter'); const t0 = Date.now();
      busy = true; redraw(); setTimeout(() => { busy = false; redraw(); }, on);
      const seen = [];
      while (Date.now() - t0 < on + 1500) { if (await p.evaluate(() => !!document.querySelector('.term.active .ch-busy .ch-spin'))) seen.push(Date.now() - t0); await wait(25); }
      await waitFor(p, () => !document.querySelector('.term.active .ch-busy .ch-spin'), null, 3000).catch(() => {});
      return seen;
    };
    const sqA = await slashSpin(350), sqB = await slashSpin(2500);
    ok(!sqA.length && sqB.length && sqB[0] >= 750 && sqB[0] < 1500 && sqB.at(-1) >= 2400,
      `${who}：斜杠命令很快做完 (转 0.35 秒)：对话里不闪「运行中」；跑 2.5 秒的 0.8 秒后照常转圈: ${JSON.stringify({ quick: sqA.slice(0, 3), long: [sqB[0], sqB.at(-1)] })}`);
    // 屏幕上只剩状态栏那几行 (没有输入框、也没有界面最下面的「Esc to …」)：不冒黄框 (项目负责人 2026-11-29「没有触发什么命令」就冒出「终端里打开了一个界面」)
    onlyStatus = ['  ◆ auto[1m] (1M) · xhigh · v2.1.277 → github 最新代码', '  📁  D:\\proj\\AutoMaterialHouse', '  Context ▬▭▭▭▭▭▭▭▭▭▭▭      4%    45K / 1M', '  ►► auto mode on (shift+tab to cycle) · ← 2 agents', ''];
    redraw(); await wait(1500);
    ok(!(await p.locator('.term.active .ch-wait').count()), `${who}：屏幕上只剩状态栏 (没有输入框，也不是界面)：不冒「终端里打开了一个界面」的黄框`);
    onlyStatus = null; redraw(); await wait(500);

    // 手机后台 / 点推送回来 (页面冻住过，冻住前连接都关了)：这期间写进会话文件的新消息，回来以后多久显示出来
    // (项目负责人「点击推送的消息进页面的时候，对话模式的界面要很久才能刷新新的消息」)
    await p.evaluate(() => document.dispatchEvent(new Event('freeze')));
    await wait(800);
    add(U('后台时说的'), A([{ type: 'text', text: 'BGNEW 后台时的回复' }]));
    await wait(2500);
    await p.evaluate(() => { window.__bgT = {}; const t0 = performance.now(); const tick = () => { if (/BGNEW/.test(document.querySelector('.term.active .ch-items')?.textContent || '')) window.__bgT.shown = performance.now() - t0; else requestAnimationFrame(tick); }; requestAnimationFrame(tick); document.dispatchEvent(new Event('resume')); });
    await waitFor(p, () => window.__bgT?.shown != null, null, 15000).catch(() => {});
    const bgT = await p.evaluate(() => window.__bgT);
    ok(bgT?.shown != null && bgT.shown < 1500, `${who}：页面冻住过 (连接关了) 回来：这期间的新消息 1.5 秒内显示出来: ${JSON.stringify(bgT)}`);
    // 对话模式下改窗口大小：终端不改行数 (主机上没收到改大小)
    const wc0 = wc;
    await p.setViewportSize({ width: 1000, height: 640 }); await wait(1200);
    ok(wc === wc0, `${who}：显示对话时改窗口大小，终端不改行数 (主机收到改大小 ${wc - wc0} 次)`);
    // 显示着对话时连按两下 Alt：没有动作 (v1.86.48，项目负责人「在对话模式下双击 alt 要没有动作」；以前换成终端、光标切过去)
    await p.locator('#dInput').click();
    await p.keyboard.press('Alt'); await p.keyboard.press('Alt'); await wait(800);
    ok(await shown(p, '.term.active .chat') && !(await shown(p, '.term.active .term-box')) && await p.evaluate(() => document.activeElement?.id === 'dInput') && wc === wc0,
      `${who}：显示着对话时连按两下 Alt：没有动作 (还是对话、光标还在下方输入框)`);
    ok(/Alt\+Z/.test(await p.locator('#dInput').getAttribute('placeholder')), `${who}：显示着对话时输入框的提示写 Alt+Z (不写连按两下 Alt)`);
    // Alt+Z：在 CLI 模式和对话模式之间切换 (同「⋯ 更多 → 对话模式」，记在这台设备上；项目负责人「增加快捷键 alt+z 是直接在 cli 跟对话模式切换」)
    // 切了以后 2.5 秒里每 30ms 记一下显示的是对话 (c) 还是终端 (t)，先记 60ms 再按 (不然有时按键先到、只记到切过去以后的)：不能切过去又跳回来 (项目负责人「alt+z 切换 cli 跟对话模式的，好像有时候会切换失败又跳回之前的模式了」)
    // 换上来的那边淡入 (Alt+Z 换模式的动画，项目负责人「alt+z 切换的时候能加上动画效果吗？」)：记下看到过 ch-swapin 的那边 (大写)
    let anims = '';
    const flips = () => p.evaluate(() => new Promise((res) => { const seen = []; let an = ''; const t0 = performance.now(); const tick = () => {
      const ch = document.querySelector('.term.active .chat'), tb = document.querySelector('.term.active .term-box');
      const v = ch && !ch.classList.contains('hidden') && getComputedStyle(ch).display !== 'none' ? 'c' : tb && getComputedStyle(tb).display !== 'none' ? 't' : '-';
      if (seen.at(-1) !== v) seen.push(v);
      if ((v === 'c' ? ch : tb)?.classList.contains('ch-swapin') && !an.includes(v.toUpperCase())) an += v.toUpperCase();
      const tt = document.querySelector('.term.active .font-toast:not(.hidden)')?.textContent; if (tt && !window.__azToast) window.__azToast = tt;
      if (performance.now() - t0 < 2500) setTimeout(tick, 15); else res([seen.join(''), an]); }; tick(); })).then(([q, a]) => { anims += a + '|'; return q; });
    await p.evaluate(() => { window.__azToast = ''; });
    got = ''; const fl1 = flips(); await wait(60); await p.keyboard.press('Alt+z'); const seq1 = await fl1; await wait(100);
    const az1 = { term: await shown(p, '.term.active .term-box'), chat: await shown(p, '.term.active .chat'), local: await p.evaluate(() => localStorage.getItem('sshweb.chatMode')),
      menu: await p.evaluate(() => document.getElementById('btnChat')?.classList.contains('on')), toast: await p.evaluate(() => window.__azToast || ''), sent: got, resized: wc > wc0 };
    const fl2 = flips(); await wait(60); await p.keyboard.press('Alt+z'); const seq2 = await fl2;
    await p.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 6000 }).catch(() => {});
    // 连着快按两下 (输入法可能把一次当两次)：只算一次，还是在对话 (v1.86.49)
    const fl3 = flips(); await wait(60); await p.keyboard.press('Alt+z'); await p.keyboard.press('Alt+z'); const seq3 = await fl3;
    const az3 = { chat: await shown(p, '.term.active .chat'), local: await p.evaluate(() => localStorage.getItem('sshweb.chatMode')) };
    ok(seq1 === 'ct' && seq2 === 'tc' && seq3 === 'ct' && !az3.chat && az3.local === '0',
      `${who}：Alt+Z 切过去以后不跳回来 (2.5 秒里只变一次)；0.4 秒内又按一下 (输入法可能一次当两次) 只算一次: ${JSON.stringify({ seq1, seq2, seq3, az3 })}`);
    ok(anims === 'T|C|T|', `${who}：Alt+Z 换模式：换上来的那边 (终端 / 对话) 淡入一下: ${anims}`);
    if (az3.local === '0') { await wait(500); await p.keyboard.press('Alt+z'); await wait(1000); } // 换回对话，后面接着测
    await p.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 6000 }).catch(() => {});
    const az2 = { term: await shown(p, '.term.active .term-box'), chat: await shown(p, '.term.active .chat'), local: await p.evaluate(() => localStorage.getItem('sshweb.chatMode')),
      menu: await p.evaluate(() => document.getElementById('btnChat')?.classList.contains('on')) };
    ok(az1.term && !az1.chat && az1.local === '0' && !az1.menu && /CLI 模式/.test(az1.toast) && az1.sent === '' && az1.resized && !az2.term && az2.chat && az2.local === '1' && az2.menu,
      `${who}：Alt+Z：换成 CLI 模式 (终端按现在的大小排，菜单的对话模式不打勾、记下来)，再按 Alt+Z 换回对话模式；不发给终端: ${JSON.stringify({ az1, az2 })}`);

    // 「⋯ 更多」：没有「会话历史」了，最后是「对话模式」(开着打一个勾：同别的开关，只有 ::after 画的那个)
    await p.click('#btnMore');
    const items = await texts(p, '#morePop .mitem');
    const ticks = await p.evaluate(() => { const b = document.getElementById('btnChat'); return (b.textContent.match(/✓/g) || []).length + (getComputedStyle(b, '::after').content.match(/✓/g) || []).length; });
    ok(!(await p.locator('#btnSessions').count()) && /对话模式/.test(items.at(-1)) && ticks === 1, `${who}：更多菜单里没有会话历史，最后一个是对话模式 (开着打 ${ticks} 个勾): ${JSON.stringify(items)}`);
    await p.click('#btnChat'); await wait(600);
    ok(await shown(p, '.term.active .term-box') && !(await p.locator('.term.active .chat').count()) && !(await p.locator('.term.active .chat-chip').count()), `${who}：关掉对话模式：回到终端，没有小条`);
    await p.click('#btnMore'); await p.click('#btnChat');
    await p.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 6000 }).catch(() => {});
    ok(await shown(p, '.term.active .chat'), `${who}：再打开，对话又出来了`);
    // Agent 闲着 (终端里没有新的输出)：再打开时状态栏马上就有 (项目负责人「刚开始显示状态栏，过段时间不显示状态栏」：以前要等它下次往终端里写东西)
    const sbo = await p.evaluate(() => { const e = document.querySelector('.term.active .ch-status'); return e && !e.classList.contains('hidden') ? [...e.children].map((d) => d.textContent) : null; });
    ok(sbo?.length >= 1 && /auto mode on/.test(sbo.at(-1)), `${who}：Agent 闲着时关了再开对话模式：状态栏马上就有: ${JSON.stringify(sbo)}`);
    await p.reload(); await p.waitForSelector('#app:not(.hidden)');
    await p.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 10000 }).catch(() => {});
    ok(await shown(p, '.term.active .chat'), `${who}：刷新页面后还是对话模式 (记在服务端)`);
    // 在对话里找：读进来的里面没有 (第 3 轮在最前面那段，刚打开只读了最后 1MB)，自动往前读接着找；找到的只高亮那几个字
    await p.keyboard.press('Control+Shift+F'); await p.keyboard.type('第 3 轮的问题'); await p.keyboard.press('Enter');
    await waitFor(p, () => /^\d+\/\d+/.test(document.querySelector('.term.active .ch-find-n')?.textContent || ''), null, 20000).catch(() => {});
    const fd = await p.evaluate(() => ({ n: document.querySelector('.term.active .ch-find-n').textContent, hl: CSS.highlights.get('chfind') ? [...CSS.highlights.get('chfind')].map((r) => r.toString()) : [], box: !!document.querySelector('.term.active .ch-hit') }));
    ok(/^1\/1/.test(fd.n) && JSON.stringify(fd.hl) === JSON.stringify(['第 3 轮的问题']) && !fd.box, `${who}：没读进来的也找得到 (自动往前读)，只高亮那几个字: ${JSON.stringify(fd)}`);
    await p.keyboard.press('Escape');
    // 字体大小 (侧边栏 A- A+) 对话里的字跟着一起变 (同 CLI 模式)；量的是回复气泡里的字和你说的话的气泡 (两边一样大，项目负责人「怎么感觉发送的消息的文字比收到的消息的文字大」：
    // v1.86.32 起回复气泡里的 .fp-md 写死 14px，以前量的是外面那层、没量出来)
    const fsOf = () => p.evaluate(() => [...document.querySelectorAll('.term.active .ch-text:not(.in-proc) .ch-abubble, .term.active .ch-user .ch-bubble')].reduce((m, e) => {
      m[e.classList.contains('ch-bubble') ? 'u' : 'a'] = parseFloat(getComputedStyle(e).fontSize); return m; }, {}));
    const fs0 = await fsOf();
    await p.click('#fontInc'); await p.click('#fontInc'); await wait(200);
    const fs1 = await fsOf();
    await p.click('#fontDec'); await p.click('#fontDec'); await wait(200);
    const fs2 = await fsOf();
    // 电脑上和终端一样大 (v1.86.40，项目负责人「win 端，对话模式文字大小修改成跟 cli 的一样，只有平板跟手机模式的是比 cli 模式的大一号」；手机大一号见安卓手机那段)
    ok([fs0, fs2].every((f) => Math.abs(f.a - 14) < 0.1 && Math.abs(f.u - 14) < 0.1) && Math.abs(fs1.a - 16) < 0.1 && Math.abs(fs1.u - 16) < 0.1,
      `${who}：终端 14 号时对话 (回复、你说的话) 也是 14 (电脑上和终端一样大)，A+ 两下都变成 16，A- 两下回到 14: ${JSON.stringify({ fs0, fs1, fs2 })}`);

    // 往上翻：读更早的，一直翻到第 1 轮
    for (let i = 0; i < 40 && !(await p.evaluate(() => /第 1 轮的问题/.test(document.querySelector('.term.active .ch-items').textContent))); i++) {
      await uscroll(p, 'top');
      await wait(400);
    }
    const firstU = (await texts(p, '.term.active .ch-items .ch-user .ch-bubble'))[0];
    ok(firstU === '第 1 轮的问题', `${who}：往上翻读到了文件最前面: ${firstU}`);
    // 断线重连 (手机切后台回来常见)：只补缺的，不整个重画、不跳回最底下，往上翻读进来的还在
    const before = await p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'), box = document.querySelector('.term.active .ch-items'); box.firstElementChild.dataset.mark = '1'; return { n: box.querySelectorAll(':scope > [data-id]').length, top: sc.scrollTop }; });
    await p.evaluate(() => window.__socks.forEach((w) => w.close()));
    add(A([{ type: 'text', text: '断线时写的 RECONNECTED' }]));
    await wait(800);
    await waitFor(p, () => /RECONNECTED/.test(document.querySelector('.term.active .ch-items').textContent), null, 10000).catch(() => {});
    const after = await p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'), box = document.querySelector('.term.active .ch-items'); return { n: box.querySelectorAll(':scope > [data-id]').length, top: sc.scrollTop, mark: box.firstElementChild.dataset.mark, rec: /RECONNECTED/.test(box.textContent) }; });
    ok(after.mark === '1' && after.n === before.n + 1 && Math.abs(after.top - before.top) < 5 && after.rec && !(await shown(p, '#deskBar')),
      `${who}：断线重连：没有整个重画 (还是原来那些、只多了断线时写的一条)，还停在看的地方、还在历史画面: ${JSON.stringify(before)} → ${JSON.stringify(after)}`);
    ok(await shown(p, '.term.active .ch-bottom') && /回到实时画面/.test(await p.locator('.term.active .ch-bottom').textContent()) && !(await shown(p, '#deskBar')),
      `${who}：往上翻着 (历史画面)：下方输入框藏起来，右下角「回到实时画面」(同 CLI 模式)`);
    // 搜索：Ctrl+Shift+F 在对话里找
    await p.keyboard.press('Control+Shift+F');
    const fb = await p.evaluate(() => {
      const f = document.querySelector('.term.active .ch-find').getBoundingClientRect(), c = document.querySelector('.term.active .chat').getBoundingClientRect(), hf = document.getElementById('hostFloat'), h = hf.getClientRects().length ? hf.getBoundingClientRect() : { left: 0, right: 0, top: 0, bottom: 0, width: 0 };
      return { dx: Math.round((f.left + f.right) / 2 - (c.left + c.right) / 2), dy: Math.round(f.top - c.top), w: Math.round(f.width), over: f.right > h.left && f.left < h.right && f.bottom > h.top && f.top < h.bottom && h.width > 0, left: Math.round(f.left - c.left) };
    });
    ok(await shown(p, '.term.active .ch-find') && fb.dy === 8 && fb.w < 500 && !fb.over && (Math.abs(fb.dx) <= 1 || fb.left === 8),
      `${who}：Ctrl+Shift+F 打开对话里的搜索：同 CLI 的搜索框浮在上面 (正中间；和状态卡片叠在一起时放左边)，不被状态卡片挡住: ${JSON.stringify(fb)}`);
    await p.keyboard.type('第 7 轮的问题'); await p.keyboard.press('Enter'); await wait(300);
    const f7 = await p.evaluate(() => (CSS.highlights.get('chfind') ? [...CSS.highlights.get('chfind')].map((r) => r.toString()) : []));
    ok(JSON.stringify(f7) === JSON.stringify(['第 7 轮的问题']), `${who}：找到并跳过去，高亮那几个字: ${JSON.stringify(f7)}`);
    // 搜到做完那一轮执行过程里的命令 (执行过程整行不显示，v1.86.69)：跳过去，那一条单独露出来、点开着 (v1.86.69 ~ 97 跳不过去：
    // 过程条目从页面上删了，按页面元素找不到)；点它收起来还在 (重新折一次不会又藏起来)
    await p.locator('.term.active .ch-find input').fill('echo hi && ls'); await p.keyboard.press('Enter'); await wait(400);
    const fTool = (id) => p.evaluate((id) => {
      const t = id ? document.querySelector(`.term.active .ch-items [data-id="${id}"]`) : [...document.querySelectorAll('.term.active .ch-items .ch-tool')].find((x) => /echo hi && ls/.test(x.textContent));
      const r = t?.getBoundingClientRect(), sc = document.querySelector('.term.active .ch-scroll').getBoundingClientRect();
      return t && { id: t.dataset.id, shown: getComputedStyle(t).display !== 'none', open: t.classList.contains('open'), inView: r.top >= sc.top && r.bottom <= sc.bottom,
        hl: CSS.highlights.get('chfind') ? [...CSS.highlights.get('chfind')].map((x) => x.toString()) : [] };
    }, id);
    const ft = await fTool();
    ok(ft?.shown && ft.open && ft.inView && ft.hl.includes('echo hi && ls'), `${who}：搜到做完那一轮执行过程里的命令：跳过去，那一条单独露出来、点开着: ${JSON.stringify(ft)}`);
    if (ft) await p.locator(`.term.active .ch-items [data-id="${ft.id}"] .ch-row`).click(); await wait(300);
    const ft2 = ft && await fTool(ft.id);
    ok(ft2?.shown && !ft2.open, `${who}：点它收起来：还在 (不会又藏起来): ${JSON.stringify(ft2)}`);
    await p.locator('.term.active .ch-find input').focus(); await p.keyboard.press('Escape'); // 焦点回搜索框再 Esc：关搜索 (同上面)
    // 回到实时画面：滚到最下面，按钮收起，下方输入框出来，光标在里面
    const atEnd = () => p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 60; });
    await p.locator('.term.active .ch-bottom').click(); await wait(300);
    ok(await atEnd() && !(await shown(p, '.term.active .ch-bottom')) && await shown(p, '#deskBar') && await p.evaluate(() => document.activeElement?.id === 'dInput'),
      `${who}：点「回到实时画面」：到了最下面、按钮收起、下方输入框出来、光标在里面`);
    // 历史画面里直接打字：回到实时画面，字打进下方输入框 (同 CLI 模式)；Esc 也回去；往下滑到底先停着，在最底下再滚一下 / 按 PageDown 才回去
    // 用滚轮往上翻 (刚回到实时画面 0.6 秒内，不是手指 / 滚轮滚的当成惯性剩下的，见 67-chat.js 的 chatGoLive)
    const up1 = async () => {
      const b = await p.locator('.term.active .ch-scroll').boundingBox();
      await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await p.mouse.wheel(0, -2000); await wait(400);
    };
    await up1(); await p.evaluate(() => document.activeElement?.blur());
    await p.keyboard.press('k'); await wait(300);
    ok(await atEnd() && await shown(p, '#deskBar') && await p.locator('#dInput').inputValue() === 'k', `${who}：历史画面里直接打字：回到实时画面，字打进下方输入框 (${JSON.stringify(await p.locator('#dInput').inputValue())})`);
    await p.locator('#dInput').press('Backspace');
    await up1(); await p.evaluate(() => document.activeElement?.blur());
    await p.keyboard.press('Escape'); await wait(300);
    ok(await atEnd() && await shown(p, '#deskBar'), `${who}：历史画面里 Esc：回到实时画面`);
    // 鼠标点对话里的东西 (选项按钮、折叠行) 不算自己滑的：点完 1.5 秒内来一大段、浏览器挪了滚动位置，不进历史画面
    // (v1.86.36：以前点了 /release-notes 的版本，打出一长段说明，误进历史画面、下方输入框藏起来)
    await wait(700);
    // 点的是看得见的折叠行 (做完那几轮的工具都藏着，v1.86.69)；一个都没有就点用时那一行 (也是对话里的东西，不是滚动区本身)
    const clickTgt = (await p.locator('.term.active .ch-items .ch-row:visible').count()) ? p.locator('.term.active .ch-items .ch-row:visible').last() : p.locator('.term.active .ch-items .ch-done').last();
    await clickTgt.click();
    await p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'), d = document.createElement('div'); d.id = 'tallOut'; d.style.height = '2500px';
      sc.querySelector('.ch-items').appendChild(d); sc.scrollTop -= 1; });
    await wait(300);
    ok(await shown(p, '#deskBar') && !(await shown(p, '.term.active .ch-bottom')) && await atEnd(), `${who}：鼠标点了对话里的东西、紧接着来一大段：不进历史画面，还在最底下`);
    await p.evaluate(() => document.getElementById('tallOut')?.remove()); await wait(200);
    await clickTgt.click(); await wait(200); // 点开的收回去
    await up1();
    ok(!(await shown(p, '#deskBar')), `${who}：又往上翻：下方输入框藏起来`);
    // 滑到最底下先停在历史画面，在最底下再往下滚一下才回到实时画面 (同 CLI 模式的历史画面；v1.87.0，以前一到底就回去，
    // 项目负责人「cli 从历史画面一直往上滑，滑到底再滑一下才是实时画面……对话模式直接滑到底部就直接到实时画面了」)
    const gapNow = () => p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); return Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight); });
    await p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); sc.scrollTop = sc.scrollHeight; }); await wait(300);
    const gB = await gapNow();
    ok(gB < 4 && !(await shown(p, '#deskBar')) && await shown(p, '.term.active .ch-bottom'), `${who}：往下滑到最底：还在历史画面 (离底 ${gB}px)`);
    await p.mouse.wheel(0, 200); await wait(400);
    ok(await atEnd() && await shown(p, '#deskBar') && !(await shown(p, '.term.active .ch-bottom')), `${who}：在最底下再往下滚一下：回到实时画面`);
    // 用滚轮一路往下滚到底：到底那一下停着；再按 PageDown (已经在最底下) 回去 (同 CLI)
    await wait(700); await up1();
    await p.mouse.wheel(0, 8000); await wait(600);
    const gW = await gapNow();
    ok(gW < 4 && !(await shown(p, '#deskBar')) && await shown(p, '.term.active .ch-bottom'), `${who}：用滚轮一路滚到底：停在最底下，还在历史画面 (离底 ${gW}px)`);
    await p.evaluate(() => document.activeElement?.blur());
    await p.keyboard.press('PageDown'); await wait(400);
    ok(await atEnd() && await shown(p, '#deskBar') && !(await shown(p, '.term.active .ch-bottom')), `${who}：在最底下按 PageDown：回到实时画面`);
    // 在状态栏上滚滚轮：和在对话上滚一样，往上滚进历史画面 (项目负责人「在状态栏滚动鼠标滚轮，也要能像在会话模式上面滑动滚轮一样能够进入历史画面」)
    { const stK = statusL; statusL = ['  ◆ Opus 5.5 (200K) · high', '  📁  /data/项目']; redraw(); await wait(900);
      await wait(700); // 回到实时画面 0.6 秒内的滚动当成惯性剩下的 (见 67-chat.js 的 chatGoLive)
      const sb = await p.locator('.term.active .ch-status').boundingBox();
      const top0 = await p.evaluate(() => document.querySelector('.term.active .ch-scroll').scrollTop);
      if (sb) { await p.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2); await p.mouse.wheel(0, -1500); await wait(500); }
      const sw = { box: !!sb, top0, top1: await p.evaluate(() => document.querySelector('.term.active .ch-scroll').scrollTop), desk: await shown(p, '#deskBar'), back: await shown(p, '.term.active .ch-bottom') };
      ok(sw.box && sw.top1 < sw.top0 - 100 && !sw.desk && sw.back, `${who}：在状态栏上往上滚滚轮：对话往上翻、进了历史画面 (同在对话上滚): ${JSON.stringify(sw)}`);
      await p.keyboard.press('Escape'); await wait(400);
      statusL = stK; redraw(); await wait(600); }

    // 工具结果里的图片 (读图片文件、浏览器截图)：工具那一行下面「🖼 1 张图片 · 点开看」，点了从主机读出来显示 (v1.86.46，项目负责人挑的，借鉴 OpenMausBot 截图折进对话)
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    add(A([{ type: 'tool_use', id: 'toolu_img', name: 'Read', input: { file_path: PROJ + '/shot.png' } }]),
      R('toolu_img', [{ type: 'image', source: { type: 'base64', data: PNG, media_type: 'image/png' } }], { type: 'image', file: { base64: PNG, type: 'image/png', originalSize: 70, dimensions: { originalWidth: 1170, originalHeight: 1992 } } }));
    await waitFor(p, () => !!document.querySelector('.term.active .ch-timg .ch-imgbtn'), null, 5000).catch(() => {});
    const tb = await p.evaluate(() => { const b = [...document.querySelectorAll('.term.active .ch-timg .ch-imgbtn')].at(-1), it = b?.closest('.ch-item');
      return b && { t: b.textContent, name: it.querySelector('.ch-name')?.textContent }; });
    await p.evaluate(() => [...document.querySelectorAll('.term.active .ch-timg .ch-imgbtn')].at(-1)?.click());
    await waitFor(p, () => !!document.querySelector('.term.active .ch-timg img'), null, 5000).catch(() => {});
    const timg = await p.evaluate(() => (document.querySelector('.term.active .ch-timg img')?.getAttribute('src') || '').slice(0, 22));
    ok(tb && /🖼 1 张图片 · 点开看/.test(tb.t) && tb.name === '读文件' && timg === 'data:image/png;base64,', `${who}：工具结果里的图片：工具那一行下面写几张图片，点开从主机读出来显示: ${JSON.stringify({ tb, timg })}`);

    // 用量的数在临界处写得对 (v1.86.58：以前 99,999 写成「100.0k」、999,999 写成「1000k」)
    add(U('数大一点的一轮'), A([{ type: 'text', text: '好了' }], USE(99999, 999999)), D(2000));
    await waitFor(p, () => /上下文 1\.0M/.test([...document.querySelectorAll('.term.active .ch-done')].at(-1)?.textContent || ''), null, 5000).catch(() => {});
    const bigDone = (await texts(p, '.term.active .ch-done')).at(-1) || '';
    ok(/↓ 100k tokens · 上下文 1\.0M/.test(bigDone), `${who}：用量 99,999 写成 100k、999,999 写成 1.0M: ${JSON.stringify(bigDone)}`);

    // Agent 退出：显示终端，左下角「看刚才的对话」
    up = false; redraw(); // 退出了：回到 shell 提示符
    emit({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' });
    await waitFor(p, () => getComputedStyle(document.querySelector('.term.active .term-box')).display !== 'none', null, 8000).catch(() => {});
    ok(await shown(p, '.term.active .term-box') && /看刚才的对话/.test(await p.locator('.term.active .chat-chip').textContent().catch(() => '')), `${who}：Agent 退出了：显示终端，左下角能看刚才的对话`);
    await p.locator('.term.active .chat-chip').click(); await wait(300);
    ok(await shown(p, '.term.active .chat') && /已退出/.test(await p.locator('.term.active .ch-live').textContent()), `${who}：点了看到刚才的对话，最下面写着已退出`);
    // 主机设置里没有「对话模式」了 (每台设备自己记)；服务端也不给这个字段
    await p.evaluate(() => [...document.querySelectorAll('.host')].find((h) => h.textContent.includes('CHAT'))?.querySelector('[data-op=edit], .ops button')?.click());
    await wait(400);
    const hs = await (await fetch(BASE + '/api/hosts')).json().catch(() => []);
    ok(await shown(p, '#hostForm') && !(await p.locator('#hostForm [name=chatMode]').count()) && Array.isArray(hs) && !hs.some((h) => 'chatMode' in h), `${who}：主机设置里没有对话模式，服务端的主机信息里也没有`);
    await p.keyboard.press('Escape');
    // 新开一个标签：照样是对话模式 (这台设备上所有标签一起)
    const n0 = await p.locator('.tab').count();
    await p.evaluate(() => [...document.querySelectorAll('.host')].find((h) => h.textContent.includes('CHAT'))?.click());
    await waitFor(p, (n) => document.querySelectorAll('.tab').length > n && !!document.querySelector('.tab.active .dot.ok'), n0, 10000).catch(() => {});
    await wait(600);
    ok(await p.locator('.term.active .chat-chip').count() === 1, `${who}：新开的标签也是对话模式 (左下角有对话模式的小条)`);
    await ctx.close();
  }

  // ================= 电脑：滚动条占宽度时回到实时画面气泡不左右闪 (项目负责人 2026-11-30「桌面端在历史画面退出进入实时画面的时候，对话模式的气泡会有一个很快速度的向右移动又回来」)
  // 回到实时画面时滚动区关两帧 (overflow: hidden，停住惯性)；无头浏览器默认藏滚动条 (不占宽度) 测不出来，这里另开一个显示滚动条的，用真的样式表排一段对话
  {
    const who = '电脑 (显示滚动条)';
    const { chromium } = require('playwright-core');
    const b2 = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'], ignoreDefaultArgs: ['--hide-scrollbars'] });
    const p = await (await b2.newContext({ viewport: { width: 1000, height: 500 } })).newPage();
    await p.goto(BASE + '/'); await wait(300);
    const rows = Array.from({ length: 30 }, (_, i) => `<div class="ch-item ch-user"><div class="ch-bubble">第 ${i} 句</div></div><div class="ch-item ch-text"><div class="ch-abubble fp-md"><p>回复 ${i}</p></div></div>`).join('');
    const pos = await p.evaluate(async (rows) => {
      document.body.innerHTML = `<div class="chat" style="position:fixed;inset:0"><div class="ch-main"><div class="ch-scroll"><div class="ch-list"><div class="ch-items">${rows}</div></div></div></div></div>`;
      const sc = document.querySelector('.ch-scroll'), u = [...document.querySelectorAll('.ch-bubble')].at(-1), a = [...document.querySelectorAll('.ch-abubble')].at(-1);
      sc.scrollTop = sc.scrollHeight;
      const at = () => [Math.round(u.getBoundingClientRect().right), Math.round(a.getBoundingClientRect().left)].join();
      const before = at(), bar = sc.offsetWidth - sc.clientWidth;
      sc.style.overflowY = 'hidden'; const during = at(); sc.style.overflowY = '';
      return { before, during, bar };
    }, rows);
    ok(pos.bar > 0 && pos.before === pos.during, `${who}：滚动条占宽度 (${pos.bar}px) 时滚动区关两帧 (回到实时画面停惯性)，气泡不左右挪: ${JSON.stringify(pos)}`);
    await b2.close();
  }

  // ================= 安卓手机
  {
    const who = '安卓手机';
    const { ctx, p, emit } = await open(who, browser, devices['Pixel 7']);
    up = true; redraw();
    emit({ hook_event_name: 'SessionStart', source: 'resume' });
    await p.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 10000 }).catch(() => {});
    const mf = await p.evaluate(() => ({ chat: parseFloat(getComputedStyle(document.querySelector('.term.active .ch-text')).fontSize),
      reply: parseFloat(getComputedStyle([...document.querySelectorAll('.term.active .ch-text:not(.in-proc) .ch-abubble')].at(-1) || document.body).fontSize), term: +document.getElementById('fontLabel').textContent }));
    ok(Math.abs(mf.chat - (mf.term + 1)) < 0.01 && Math.abs(mf.reply - (mf.term + 1)) < 0.01, `${who}：对话的字 (回复气泡里的也是) 比终端大一号 (终端 12 对话 13): ${JSON.stringify(mf)}`);
    // 手机没有鼠标悬停：复制按钮一直显示 (电脑上才是移上去才出来)，手指点它复制这句原话 (v1.86.82 ~ 98 还有长按弹小「复制」，
    // v1.86.99 去掉了：项目负责人「手机气泡的复制按钮是常显的，不用再做长按出现复制的功能」)
    const mop = await p.evaluate(() => [...document.querySelectorAll('.term.active .ch-items .ch-user .ch-ucopy')].slice(-1).map((b) => getComputedStyle(b).opacity));
    ok(mop.length === 1 && +mop[0] > 0.5, `${who}：手机上复制按钮一直显示 (气泡左边): ${JSON.stringify(mop)}`);
    const ubText = await p.evaluate(() => [...[...document.querySelectorAll('.term.active .ch-items .ch-user .ch-bubble')].at(-1).childNodes].filter((x) => x.nodeType === 3).map((x) => x.textContent).join(''));
    await p.evaluate(() => { window.__copied = undefined; });
    await p.locator('.term.active .ch-items .ch-user .ch-ucopy').last().tap(); await wait(400);
    const mc = await p.evaluate(() => window.__copied);
    ok(mc && mc === ubText && await p.evaluate(() => document.getElementById('copyPanel')?.classList.contains('hidden') !== false),
      `${who}：手指点气泡旁边的复制：复制了这句原话，不开 CLI 的复制面板: ${JSON.stringify({ mc, ubText })}`);
    ok(await shown(p, '.term.active .chat') && await shown(p, '#mobileBar') && await shown(p, '#mobileBar .mkeys') && !(await p.locator('.term.active .ch-input').count()),
      `${who}：显示对话，按键栏和输入框照旧 (同 CLI 模式)`);
    got = '';
    await p.tap('#mInput'); await p.keyboard.type('from phone'); await p.tap('#mForm button[type=submit]'); await wait(800);
    ok(got.startsWith('from phone') && got.endsWith('\r') && await p.locator('.term.active .ch-user.pending').count() === 1, `${who}：点 ↵：打进了终端，对话里先显示一条已发送: ${JSON.stringify(got)}`);
    got = ''; await p.tap('#mobileBar .mkeys button[data-k=esc]'); await wait(300);
    ok(got === '\x1b', `${who}：按键栏 Esc 照样发给终端: ${JSON.stringify(got)}`);
    // 按键栏 ↑ / ↓：翻以前说过的话放进输入框
    const mtext = () => p.evaluate(() => document.getElementById('mInput').textContent.replace(/\u200b/g, ''));
    got = ''; await p.tap('#mobileBar .mkeys button[data-k=up]'); const m1 = await mtext(); await p.tap('#mobileBar .mkeys button[data-k=down]'); const m2 = await mtext(); await wait(200);
    ok(m1 === 'from phone' && m2 === '' && got === '', `${who}：按键栏 ↑ 翻出上一句「${m1}」，↓ 回到空的，没发给终端: ${JSON.stringify(got)}`);
    // 消息预测：输入框的提示字是 Claude Code 猜的下一句，按键栏 Tab 填进来
    sugg = '提交推送'; redraw();
    await waitFor(p, () => /^提交推送/.test(document.getElementById('mInput').dataset.placeholder), null, 4000).catch(() => {});
    const mph = await p.evaluate(() => document.getElementById('mInput').dataset.placeholder);
    got = ''; await p.tap('#mobileBar .mkeys button[data-k=tab]'); await wait(300);
    const mt = await mtext();
    ok(mph === '提交推送 · Tab 填入' && mt === '提交推送' && got === '', `${who}：提示字是猜的下一句，按键栏 Tab 填进输入框 (没发给终端): ${JSON.stringify({ mph, mt, got })}`);
    await p.evaluate(() => { const m = document.getElementById('mInput'); m.textContent = ''; m.dispatchEvent(new Event('input', { bubbles: true })); });
    sugg = ''; redraw(); await wait(600);
    ok(!/提交推送/.test(await p.evaluate(() => document.getElementById('mInput').dataset.placeholder)), `${who}：没有预测了：提示字换回原来的`);
    // 状态栏在按键栏上面
    const ms = await p.evaluate(() => {
      const e = document.querySelector('.term.active .ch-status'), r = e?.getBoundingClientRect(), k = document.querySelector('#mobileBar .mkeys').getBoundingClientRect();
      return e && { rows: [...e.children].map((x) => x.textContent), above: r.height > 0 && r.bottom <= k.top + 1 && k.top - r.bottom < 6, fs: parseFloat(getComputedStyle(e).fontSize), term: +document.getElementById('fontLabel').textContent, w: r.right - r.left <= innerWidth };
    });
    ok(ms && ms.rows.join('|') === '⏵⏵ auto mode on (shift+tab to cycle)' && ms.above && ms.fs === ms.term && ms.w, `${who}：状态栏在按键栏上面，字和终端一样大: ${JSON.stringify(ms)}`);
    // 搜索 (⋯ 更多 → 搜索历史)：手机上搜索框开着时状态卡片藏起来 (同 CLI 模式)
    await p.evaluate(() => document.getElementById('btnSearch')?.click()); await wait(300);
    ok(await shown(p, '.term.active .ch-find') && !(await shown(p, '#hostFloat')), `${who}：搜索框打开，状态卡片藏起来`);
    await p.evaluate(() => document.querySelector('.term.active .ch-find [data-a=fclose]')?.click()); await wait(300);
    // 往上翻 = 历史画面：按键栏和输入框藏起来 (同 CLI 模式)，点「回到实时画面」出来
    await uscroll(p, -2000); await wait(400);
    ok(!(await shown(p, '#mobileBar')) && await shown(p, '.term.active .ch-bottom'), `${who}：往上翻：按键栏和输入框藏起来，右下角「回到实时画面」`);
    await p.tap('.term.active .ch-bottom'); await wait(400);
    ok(await shown(p, '#mobileBar') && !(await shown(p, '.term.active .ch-bottom')), `${who}：点「回到实时画面」：按键栏和输入框出来`);
    // 回到实时画面以后浏览器补的那个 click (惯性中 touchend 取消不了时会有) 落到刚出来的输入栏上：不算 (项目负责人「回到实时界面之后会误触输入框右边的按钮」)
    await uscroll(p, -2000); await wait(400);
    const bb = await p.locator('.term.active .ch-bottom').boundingBox();
    const cx = bb.x + bb.width / 2, cy = bb.y + bb.height / 2;
    let chooser = false; p.once('filechooser', () => { chooser = true; });
    got = ''; await p.tap('.term.active .ch-bottom'); await p.mouse.click(cx, cy); await wait(600);
    const under = await p.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return e?.closest('#mobileBar') ? (e.closest('button')?.id || e.closest('button')?.textContent || 'bar') : ''; }, [cx, cy]);
    ok(under && !got && !chooser && await shown(p, '#mobileBar'), `${who}：按钮那里现在是输入栏的「${under}」，紧跟着补的 click 没发回车 (${JSON.stringify(got)})、没打开选文件 (${chooser})`);
    // 手指往上滑 (往新的看)：就算滚动位置往上跳了 (浏览器的回弹之类) 也不进历史画面；手指往下拖才进
    // (项目负责人「有时候往上滑也会触发进入历史会话模式，正常往下滑才对」)
    const drag = (dy) => p.evaluate(async (dy) => {
      const sc = document.querySelector('.term.active .ch-scroll'), r = sc.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      const ev = (type, yy) => sc.dispatchEvent(new TouchEvent(type, { bubbles: true, touches: type === 'touchend' ? [] : [new Touch({ identifier: 7, target: sc, clientX: x, clientY: yy })],
        changedTouches: [new Touch({ identifier: 7, target: sc, clientX: x, clientY: yy })] }));
      ev('touchstart', y); ev('touchmove', y + dy / 2); ev('touchmove', y + dy);
      sc.scrollTop -= 400; // 滚动位置往上跳了一截
      await new Promise((r) => setTimeout(r, 200));
      ev('touchend', y + dy);
    }, dy);
    await wait(800); await drag(-120); await wait(300);
    ok(await shown(p, '#mobileBar') && !(await shown(p, '.term.active .ch-bottom')), `${who}：手指往上滑时滚动位置往上跳了：不进历史画面`);
    await drag(120); await wait(300);
    ok(!(await shown(p, '#mobileBar')) && await shown(p, '.term.active .ch-bottom'), `${who}：手指往下拖：进历史画面`);
    await p.tap('.term.active .ch-bottom'); await wait(400);
    // 手指按着的时候来了新消息：先不拉到底 (不跟手指 / 回弹抢)，松开后再贴到底
    await p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); sc.dispatchEvent(new TouchEvent('touchstart', { touches: [new Touch({ identifier: 9, target: sc, clientY: 300 })] })); });
    add(A([{ type: 'text', text: '按着的时候来的 HOLDTEXT ' + 'y'.repeat(200) }]));
    await waitFor(p, () => /HOLDTEXT/.test(document.querySelector('.term.active .ch-items').textContent), null, 5000).catch(() => {});
    await wait(300);
    const held = await p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); return Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight); });
    await p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); sc.dispatchEvent(new TouchEvent('touchend', { changedTouches: [new Touch({ identifier: 9, target: sc, clientY: 300 })] })); });
    await wait(500);
    const rel = await p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); return Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight); });
    ok(held > 20 && rel < 2 && await shown(p, '#mobileBar'), `${who}：手指按着时来了新消息先不拉 (离底 ${held}px)，松开后贴到底 (离底 ${rel}px)`);
    // 不是自己滑的 (弹 / 收输入法时浏览器自己挪了滚动位置)：不进历史画面，还在最底下 (项目负责人「正常在界面展开收好输入法，有可能会误触发进入历史画面」)
    await wait(1700); // 点「回到实时画面」、手指松开以后过了一会儿 (不是惯性那一下)
    await p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); sc.scrollTop -= 400; }); await wait(400);
    const gap0 = await p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); return Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight); });
    ok(await shown(p, '#mobileBar') && !(await shown(p, '.term.active .ch-bottom')) && gap0 < 5, `${who}：不是自己滑的滚动：不进历史画面，拉回最底下 (离底 ${gap0}px)`);
    // 惯性还在滚时点「回到实时画面」(项目负责人「历史画面还没停止时候，点击没反应」)：按钮不在滚动区里，手指按它停不住惯性 —— 模拟成点了以后还接着往上滚 0.3 秒，
    // 不能又被拉回历史画面
    await uscroll(p, -3000); await wait(400);
    await p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); let n = 0; const t = setInterval(() => { sc.scrollTop -= 30; if (++n >= 28) clearInterval(t); }, 16); });
    await wait(120);
    await p.tap('.term.active .ch-bottom'); await wait(800);
    const gap = await p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); return Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight); });
    ok(await shown(p, '#mobileBar') && !(await shown(p, '.term.active .ch-bottom')) && gap < 60, `${who}：惯性中点「回到实时画面」：回到最底下 (离底 ${gap}px)，按键栏和输入框出来`);
    await uscroll(p, -1500); await wait(300);
    ok(!(await shown(p, '#mobileBar')), `${who}：之后自己再往上翻照样进历史画面`);
    await p.tap('.term.active .ch-bottom'); await wait(400);
    await swapChecks(who, p);
    await uscroll(p, -1500); await wait(300); // 回到历史画面，下面接着测
    // 历史画面滑到最底下先停着，已经在最底下再往上推一下才回到实时画面 (同 CLI 模式的历史画面；v1.87.0，以前一到底就回去)
    const push = (dy) => p.evaluate(async (dy) => { // 手指推一下 (不带滚动)
      const sc = document.querySelector('.term.active .ch-scroll'), r = sc.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      const ev = (type, yy) => sc.dispatchEvent(new TouchEvent(type, { bubbles: true, touches: type === 'touchend' ? [] : [new Touch({ identifier: 8, target: sc, clientX: x, clientY: yy })],
        changedTouches: [new Touch({ identifier: 8, target: sc, clientX: x, clientY: yy })] }));
      ev('touchstart', y); ev('touchmove', y + dy / 2); ev('touchmove', y + dy);
      await new Promise((r) => setTimeout(r, 60));
      ev('touchend', y + dy);
    }, dy);
    const gapNow = () => p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); return Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight); });
    await push(-120); await wait(300);
    ok(!(await shown(p, '#mobileBar')) && await shown(p, '.term.active .ch-bottom'), `${who}：历史画面里还没到最底下时往上推：还在历史画面 (离底 ${await gapNow()}px)`);
    await uscroll(p, 1e7); await wait(300);
    const gH = await gapNow();
    ok(!(await shown(p, '#mobileBar')) && await shown(p, '.term.active .ch-bottom') && gH < 4, `${who}：往上滑到最底：还在历史画面 (离底 ${gH}px)`);
    // 在最底下再往上推一下：回到实时画面；紧跟着惯性 / 回弹又往上挪了一点 (不是又碰的)：不再变回历史画面
    // (项目负责人「快速从历史画面往上滑退出历史会话界面，他会变回历史画面」)
    await push(-120); await wait(30);
    await p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); let n = 0; const t = setInterval(() => { sc.scrollTop -= 40; if (++n >= 8) clearInterval(t); }, 16); });
    await wait(700);
    const gap2 = await gapNow();
    ok(await shown(p, '#mobileBar') && !(await shown(p, '.term.active .ch-bottom')) && gap2 < 5, `${who}：在最底下再往上推一下：回到实时画面；之后惯性 / 回弹往上挪：不变回历史画面 (离底 ${gap2}px)`);
    // 键盘弹出 (窗口变矮)：终端不改行数，输入栏还在屏幕里，对话还在最下面
    const wc0 = wc;
    await p.tap('#mInput');
    await p.setViewportSize({ width: 412, height: 480 }); await wait(1000);
    const box = await p.locator('#mobileBar').boundingBox();
    const bottom = () => p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 60; });
    ok(wc === wc0 && box && box.y + box.height <= 481 && await bottom() && !(await shown(p, '.term.active .ch-bottom')),
      `${who}：窗口变矮 (键盘弹出)：主机上没改大小 (${wc - wc0} 次)，输入栏在屏幕里 (${box && Math.round(box.y + box.height)})，对话还在最下面、没进历史画面`);
    await p.setViewportSize({ width: 412, height: 839 }); await wait(800);
    ok(wc === wc0 && await bottom() && await shown(p, '#mobileBar') && !(await shown(p, '.term.active .ch-bottom')), `${who}：窗口变回去 (键盘收起)：主机上还是没改大小 (${wc - wc0} 次)，没进历史画面`);
    // 别的设备 (电脑，也开着对话模式) 打开这个标签：这个标签是手机在用，电脑上显示对话时不提示占用、不锁，能直接发；不接管、不改终端大小
    {
      const ctx2 = await browser.newContext({ viewport: { width: 1200, height: 760 } });
      // 这台电脑的浏览器里没选过对话模式：照服务端记的 (最近哪台设备选的：开着)，照样是对话模式
      // 每一帧记下占用提示 (「正在…上使用 · 在本机继续」) 有没有露出来过、终端有没有显示过 (刷新以后查)
      await ctx2.addInitScript(() => {
        const tick = () => {
          const n = document.querySelector('.term.active .owner-notice'), b = document.querySelector('.term.active .term-box');
          if (n && n.getClientRects().length) window.__ownerSeen = (window.__ownerSeen || 0) + 1;
          if (b && b.getClientRects().length && document.querySelector('.term.active .chat')) window.__termSeen = (window.__termSeen || 0) + 1;
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      const q = await ctx2.newPage();
      q.on('pageerror', (e) => errors.push(`电脑 2: ${e.message}`));
      await q.goto(BASE + '/'); await q.waitForSelector('#app:not(.hidden)'); await wait(1200);
      await q.locator('.tab').last().click();
      await q.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 10000 }).catch(() => {});
      const wc1 = wc;
      const noticeQ = await q.evaluate(() => { const n = document.querySelector('.term.active .owner-notice'); return !!n && !!n.getClientRects().length; });
      got = ''; await q.locator('#dInput').click(); await q.keyboard.type('from desk'); await q.keyboard.press('Enter'); await wait(800);
      ok(await shown(q, '.term.active .chat') && !noticeQ && got.startsWith('from desk') && got.endsWith('\r') && !(await q.locator('#dInput').inputValue()),
        `${who} 在用、电脑显示着对话：没有占用提示，下方输入框直接发出去了: ${JSON.stringify(got)}`);
      ok(wc === wc1 && !(await p.locator('.term.active .owner-notice').count()), `${who}：电脑发了消息，手机还是使用者 (没被锁)，终端没改大小 (${wc - wc1} 次)`);
      // 手机换成终端看、窗口变高 (终端是手机的大小，行数变多了)：电脑上显示着对话、藏着的终端跟着它的行列 (以前一直是原来的行列，
      // 按手机的行列画的在这里画乱：状态栏多出一截横线、显示不全，认不出输入框当成开着界面；项目负责人 2026-11-28 截图)
      await p.tap('#mobileBar .mkeys button[data-k=cli]'); await wait(500);
      await p.setViewportSize({ width: 412, height: 1200 }); await wait(1200);
      redraw(); await wait(1500);
      const pr = await p.evaluate(() => document.querySelectorAll('.term.active .xterm-rows > div').length);
      const qs = await q.evaluate(() => ({ wait: !!document.querySelector('.term.active .ch-wait'),
        st: [...(document.querySelector('.term.active .ch-status')?.children || [])].map((d) => d.textContent) }));
      ok(wc > wc1 && !qs.wait && qs.st.join('|') === '⏵⏵ auto mode on (shift+tab to cycle)',
        `手机 (在用) 的终端变高了 (${pr} 行)：电脑上藏着的终端跟着它的行列，状态栏完整、不当成开着界面: ${JSON.stringify(qs)}`);
      await p.setViewportSize({ width: 412, height: 839 }); await wait(600); await p.tap('#mInput'); await wait(800);
      // 刷新电脑上的页面 (断线重连、手机后台回来重新打开一样)：手里还没有对话时，服务端连上就说 Agent 在跑，马上显示对话，
      // 不先显示终端、不闪占用提示 (项目负责人「断联之后重连，还是会先跳 cli 出现主机占用的弹窗以后又迅速变回对话模式」)
      await q.reload(); await q.waitForSelector('#app:not(.hidden)');
      await q.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 10000 }).catch(() => {});
      await wait(800);
      const rl = await q.evaluate(() => ({ owner: window.__ownerSeen || 0, term: window.__termSeen || 0, chat: !!document.querySelector('.term.active .chat:not(.hidden) .ch-item') }));
      ok(rl.chat && !rl.owner && !rl.term, `电脑刷新页面：直接显示对话，没先显示终端、没闪占用提示: ${JSON.stringify(rl)}`);
      // 开关记在各台设备上 (项目负责人 2026-11-29「对话模式记忆还是保存在设备端，这样我可以不同设备使用不同的模式」)：
      // 电脑上关掉，电脑显示终端，手机上 (开着的页面) 照旧是对话；电脑刷新以后还是终端 (记在这台电脑上)；再打开电脑也是对话
      await q.click('#btnMore'); await q.click('#btnChat'); await wait(900);
      const offP = { qTerm: await shown(q, '.term.active .term-box'), qChat: await shown(q, '.term.active .chat'), pChat: await shown(p, '.term.active .chat'), pTerm: await shown(p, '.term.active .term-box') };
      await q.reload(); await q.waitForSelector('#app:not(.hidden)'); await wait(1500);
      offP.reload = { term: await shown(q, '.term.active .term-box'), chat: await shown(q, '.term.active .chat'), local: await q.evaluate(() => localStorage.getItem('sshweb.chatMode')) };
      await q.click('#btnMore'); await q.click('#btnChat');
      await q.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 6000 }).catch(() => {});
      ok(offP.qTerm && !offP.qChat && offP.pChat && !offP.pTerm && offP.reload.term && !offP.reload.chat && offP.reload.local === '0' && await shown(q, '.term.active .chat') && await shown(p, '.term.active .chat'),
        `电脑上关掉对话模式：电脑显示终端、手机照旧是对话，电脑刷新以后还是终端 (记在这台设备上)，再打开电脑也是对话: ${JSON.stringify(offP)}`);
      await q.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 6000 }).catch(() => {});
      await q.keyboard.press('Alt+z'); await wait(600); // 换成 CLI 模式 (v1.86.48 起是 Alt+Z；连按两下 Alt 在对话里没有动作了)
      ok(await shown(q, '.term.active .owner-notice'), '电脑换成终端看：照旧显示「正在…上使用 · 在本机继续」(同 CLI 模式)');
      await ctx2.close();
    }
    // 复制面板 (按键栏「复制」，同 CLI 模式)：里面是终端的字
    await p.tap('#mobileBar .mkeys button[data-k=copy]'); await wait(400);
    const cpt = await p.locator('#copyText').textContent();
    ok(await shown(p, '#copyPanel') && /看一下目录然后写个文件/.test(cpt) && !/这是 Claude 画在终端里的回答/.test(cpt) && /对话/.test(await p.locator('#copyInfo').textContent()),
      `${who}：显示着对话时按键栏「复制」：复制面板里是对话里的字 (以前是藏着的终端的)`);
    await p.tap('#copyClose'); await wait(300);
    // ⇄ CLI：光标切到终端 (对话显示着就先换成终端)；点下方输入框切回、换回对话
    await p.tap('#mobileBar .mkeys button[data-k=cli]'); await wait(600);
    ok(await shown(p, '.term.active .term-box') && !(await shown(p, '.term.active .chat')) && /回到对话/.test(await p.locator('.term.active .chat-chip').textContent().catch(() => '')), `${who}：点「⇄ CLI」：换成终端`);
    await p.tap('#mInput'); await wait(600);
    ok(await shown(p, '.term.active .chat'), `${who}：点下方输入框：切回、换回对话`);
    // CLI 的历史画面 (终端里开着 tmux 这类开了鼠标的，手指在终端上往下滑去主机抓历史) 和对话：历史视图不能留在藏起来的终端里 ——
    // 以前留着，看不到，下方输入栏 (按键栏、输入框) 却跟着它一直藏着 (项目负责人 2026-11-29「进入历史画面再返回，出现输入框都不见的 bug」)
    {
      mouseOn = true; redraw(); await wait(300);
      const cdp = await ctx.newCDPSession(p);
      const swipe = async () => {
        const b = await p.locator('.term.active .term-box').boundingBox();
        const x = b.x + b.width / 2, y0 = b.y + 100;
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
        for (let i = 1; i <= 15; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 + i * 20 }] }); await wait(30); }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      // 1) 在终端上滑了、历史还没回来时换回了对话 (点了下方输入框；重连后对话回来、Agent 起来了也一样)
      histDelay = 1500; histReqs = 0;
      await p.tap('#mobileBar .mkeys button[data-k=cli]'); await wait(600);
      await swipe(); await wait(400);
      const asked = histReqs;
      await p.tap('#mInput'); await wait(2500);
      ok(asked === 1 && await shown(p, '.term.active .chat') && await shown(p, '#mobileBar') && !(await p.locator('.term.active .lscroll').count()),
        `${who}：在终端上滑了、历史还没回来就换回对话：回来的历史不打开，按键栏和输入框照常显示 (抓了 ${asked} 次)`);
      // 2) 开着 CLI 的历史画面时 Agent 起来了 (换成对话)
      histDelay = 0;
      up = false; redraw();
      emit({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' });
      await waitFor(p, () => getComputedStyle(document.querySelector('.term.active .term-box')).display !== 'none', null, 8000).catch(() => {});
      await p.evaluate(() => document.activeElement?.blur()); await wait(300);
      await swipe(); await waitFor(p, () => !!document.querySelector('.term.active .lscroll'), null, 5000).catch(() => {}); await wait(300);
      const opened = await p.locator('.term.active .lscroll').count() === 1 && !(await shown(p, '#mobileBar'));
      up = true; redraw();
      emit({ hook_event_name: 'SessionStart', source: 'resume' });
      await waitFor(p, () => !!document.querySelector('.term.active .chat:not(.hidden)'), null, 8000).catch(() => {}); await wait(500);
      ok(opened && await shown(p, '.term.active .chat') && await shown(p, '#mobileBar') && !(await p.locator('.term.active .lscroll').count()) && !(await p.evaluate(() => document.getElementById('app').classList.contains('ls-open'))),
        `${who}：开着 CLI 的历史画面时 Agent 起来了：换成对话，历史视图关掉，按键栏和输入框照常显示 (历史视图打开过 ${opened})`);
      mouseOn = false; raw('\x1b[?1000l\x1b[?1006l'); redraw();
    }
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
    await p.tap('#mInput'); await p.keyboard.type('from iphone'); await p.tap('#mForm button[type=submit]'); await wait(800);
    ok(got.startsWith('from iphone') && got.endsWith('\r'), `${who}：点发送：打进了终端: ${JSON.stringify(got)}`);
    await wait(500);
    await uscroll(p, -2000); await wait(400);
    ok(!(await shown(p, '#mobileBar')) && await shown(p, '.term.active .ch-bottom'), `${who}：往上翻：进历史画面，右下角「回到实时画面」`);
    await p.tap('.term.active .ch-bottom'); await wait(500);
    ok(await shown(p, '#mobileBar') && !(await shown(p, '.term.active .ch-bottom')), `${who}：手指点「回到实时画面」：回去了`);
    await swapChecks(who, p);
    await ctx.close();
  }

  // ================= 电脑 (一直开着、对话很长)：放在最后 (往会话文件里加了几十 MB 的图片、几百轮，前面几段读的是文件后面那段，加在前面会挤掉它们要看的)
  {
    const who = '电脑 (对话很长)';
    const { ctx, p, emit } = await open(who, browser, { viewport: { width: 1280, height: 800 } });
    emit({ hook_event_name: 'SessionStart', source: 'resume' });
    await p.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 10000 }).catch(() => {});
    await wait(2500); // 打开时后台接着往前读的那段先读完
    // 往上翻要更早的 (chat-more) 时连接断了、回话丢了：连回来以后接着读 (v1.87.1；以前「正在读」一直记着，往上翻再也不读，要刷新页面)。
    // 发出去的那条 chat-more 吞掉一次 = 回话丢了
    const nIn = () => p.evaluate(() => document.querySelectorAll('.term.active .ch-items > [data-id]').length);
    await p.evaluate(() => { const o = WebSocket.prototype.send; WebSocket.prototype.send = function (d) { if (typeof d === 'string' && d.includes('"chat-more"') && !window.__dropMore) { window.__dropMore = 1; return; } return o.call(this, d); }; });
    const moreShown = await shown(p, '.term.active .ch-more');
    for (let i = 0; i < 5; i++) { await uscroll(p, 'top'); await wait(300); } // 内存里有没画的先画完，接着要的那条被吞掉
    await wait(1200);
    const lo0 = await nIn();
    for (let i = 0; i < 3; i++) { await uscroll(p, 'top'); await wait(300); }
    await wait(800);
    const lo1 = await nIn(), dropped = await p.evaluate(() => window.__dropMore === 1);
    await p.evaluate(() => window.__socks.forEach((w) => w.close()));
    await waitFor(p, (n) => document.querySelectorAll('.term.active .ch-items > [data-id]').length > n, lo1, 10000).catch(() => {});
    const lo2 = await nIn();
    ok(moreShown && dropped && lo1 === lo0 && lo2 > lo1, `${who}：往上翻要更早的时回话丢了 (再翻也不动)，连回来以后接着读进来了: ${JSON.stringify({ moreShown, dropped, lo0, lo1, lo2 })}`);
    await p.evaluate(() => document.querySelector('.term.active .ch-bottom:not(.hidden)')?.click()); await wait(700);

    // 点开看过的图片一共超过 24MB：最早点开的收回去 (变回「点开看」)，刚点开的留着；关掉对话模式再打开也不留
    // (v1.87.1：以前一直留着、换了对话也留着，手机上主屏幕 App 不刷新时越占越多)。4 张各 7MB
    const BIG = 'A'.repeat(7 << 20);
    const nt0 = await p.evaluate(() => document.querySelectorAll('.term.active .ch-timg').length);
    for (let k = 1; k <= 4; k++) add(A([{ type: 'tool_use', id: 'toolu_big' + k, name: 'Read', input: { file_path: PROJ + `/big${k}.png` } }]), R('toolu_big' + k, [{ type: 'image', source: { type: 'base64', data: BIG, media_type: 'image/png' } }]));
    await waitFor(p, (n) => document.querySelectorAll('.term.active .ch-timg').length >= n + 4, nt0, 15000).catch(() => {});
    const bigSt = () => p.evaluate(() => [...document.querySelectorAll('.term.active .ch-timg')].slice(-4).map((x) => (x.querySelector('img') ? 'img' : x.querySelector('.ch-imgbtn') ? 'btn' : '?')).join(','));
    const bigSt0 = await bigSt();
    for (let k = 0; k < 4; k++) {
      await p.evaluate((k) => [...document.querySelectorAll('.term.active .ch-timg')].slice(-4)[k]?.querySelector('.ch-imgbtn')?.click(), k);
      await waitFor(p, (k) => !![...document.querySelectorAll('.term.active .ch-timg')].slice(-4)[k]?.querySelector('img'), k, 15000).catch(() => {});
    }
    const bigSt1 = await bigSt();
    await wait(500); await p.keyboard.press('Alt+z'); await wait(1000); await p.keyboard.press('Alt+z'); await wait(1000); // 关掉对话模式再打开
    await p.waitForSelector('.term.active .chat:not(.hidden) .ch-item', { timeout: 6000 }).catch(() => {});
    const bigSt2 = await bigSt(), smallBtn = await p.evaluate(() => !document.querySelector('.term.active .ch-timg img'));
    ok(bigSt0 === 'btn,btn,btn,btn' && bigSt1 === 'btn,img,img,img' && bigSt2 === 'btn,btn,btn,btn' && smallBtn,
      `${who}：点开看过的图片超过 24MB 时最早点开的收回去，关掉对话模式再打开都不留: ${JSON.stringify({ bigSt0, bigSt1, bigSt2, smallBtn })}`);

    // 开着不关、Agent 一直在干活：页面上超过 600 个就从最前面整轮整轮地拆掉 (还在内存里，往上翻再画)，以前一直往下加，连着干一整天越来越卡 (v1.87.1)
    await p.evaluate(() => document.querySelector('.term.active .ch-bottom:not(.hidden)')?.click()); await wait(700);
    const longRounds = [];
    for (let k = 1; k <= 250; k++) longRounds.push(U(`长对话第 ${k} 句`), A([{ type: 'text', text: `长对话第 ${k} 个回答` }]), D(1000));
    add(...longRounds);
    await waitFor(p, () => /长对话第 250 个回答/.test(document.querySelector('.term.active .ch-items').textContent), null, 15000).catch(() => {});
    await wait(500);
    const tr = await p.evaluate(() => { const box = document.querySelector('.term.active .ch-items'), f = box.firstElementChild;
      return { n: box.childElementCount, first: f?.classList.contains('ch-user'), more: !document.querySelector('.term.active .ch-more').classList.contains('hidden'), hist: !!document.querySelector('.term.active .ch-bottom:not(.hidden)'),
        last: /长对话第 250 个回答/.test(box.textContent), gap: Math.round(box.closest('.ch-scroll').scrollHeight - box.closest('.ch-scroll').scrollTop - box.closest('.ch-scroll').clientHeight) }; });
    for (let i = 0; i < 3; i++) { await uscroll(p, 'top'); await wait(400); }
    const trUp = await p.evaluate(() => document.querySelector('.term.active .ch-items').childElementCount);
    await p.evaluate(() => document.querySelector('.term.active .ch-bottom:not(.hidden)')?.click()); await wait(700);
    ok(tr.n <= 600 && tr.first && tr.more && !tr.hist && tr.last && tr.gap < 4 && trUp > tr.n,
      `${who}：对话一直往下加：页面上超过 600 个时从最前面整轮拆掉 (还在最下面、最上面是一句你说的话)，往上翻再画出来: ${JSON.stringify({ ...tr, trUp })}`);

    await ctx.close();
  }

  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await wk.close();
  await browser.close();
});
