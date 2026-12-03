'use strict';
// 对话模式的状态栏：各 Agent 输入框下面那几行怎么读 (public/app/09-agents.js 的 status / ruledStatus，放进沙箱里跑)。
// 屏幕照测试机上真的程序录下来的样子写 (Claude Code 2.1.319、Codex 0.160、pi 0.73、OpenCode 1.19 的首页)，
// agy 1.5.18 照项目负责人 2026-11-28 的截图 (Windows 主机)。项目负责人「兼容所有的 agent，不同的主机，不能自动消失」
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { ok } = require('./helpers');

const src = fs.readFileSync(path.join(__dirname, '../public/app/09-agents.js'), 'utf8');
const { CHAT_AGENTS, ruledStatus } = vm.runInNewContext(src + '\n;({ CHAT_AGENTS, ruledStatus })', { isTouch: false, send: () => {}, window: {}, document: {} });
// 假终端：lines 是屏幕上的每一行 (从上到下)
const term = (lines) => ({ rows: lines.length, buffer: { active: { baseY: 0, getLine: (y) => ({ translateToString: () => lines[y] ?? '' }) } } });
const read = (agent, lines) => { const A = CHAT_AGENTS[agent] || {}; const t = term(lines); const ys = (A.status || ruledStatus)(t); return ys && ys.map((y) => lines[y].trim()); };
const J = JSON.stringify;
const HR = '─'.repeat(80), pad = (n) => Array(n).fill('');

// ---- Claude Code：横线、「❯ 」输入框、横线，下面 statusLine 的几行和模式那一行
const claude = ['❯ 说一句话', '', '● 好的。', '', HR, '❯ ', HR, '  ◆ Opus 5.5 (200K) · high', '  📁  /data/项目', '  ⏸ manual mode on', ''];
ok(J(read('claude', claude)) === J(['◆ Opus 5.5 (200K) · high', '📁  /data/项目', '⏸ manual mode on']), 'Claude Code：输入框下面的几行: ' + J(read('claude', claude)));
ok(read('claude', [HR, '❯ /', HR, '  ❯ /add-dir     Add a new working directory', ...Array(22).fill('    /x          y')]) === null, 'Claude Code：打了 / 下面是命令列表：读不到 (留着上一次的)');
ok(read('claude', ['● 好的。', '', '  Settings  Status  Config', '  Esc to cancel']) === null, 'Claude Code：开着 /config (没有输入框)：读不到');
ok(J(read('claude', ['● 好的。', HR, '> ', HR, '  ◆ Opus 5.5', '  ⏵⏵ auto mode on', ...pad(6)])) === J(['◆ Opus 5.5', '⏵⏵ auto mode on']), 'Claude Code (Windows 主机，「> 」)、下面还空着几行：照样读');

// ---- 开着界面 (dialog)：没有输入框、最下面是界面的提示「Esc to …」(2.1.332 实测的几种)；只剩状态栏那几行不算 (项目负责人 2026-11-29 截图：没触发命令就冒黄框)
const dlg = (agent, lines) => !!CHAT_AGENTS[agent].dialog(lines);
ok(dlg('claude', ['    Verbose output                              off', '    ↓ 19 more', '', '  ↓ to navigate · ↑ to switch tabs · Esc to go back', '']), 'Claude Code：开着 /config：算界面');
ok(dlg('claude', ['  ◐ Medium effort (default) ←/→ to adjust', '', '  s to use this session only · Enter to save · Esc to cancel']), 'Claude Code：开着 /model：算界面');
ok(dlg('claude', ['  ❯ Add a new rule…', '', '  ↓ to navigate · ←/→ to switch · / to search · Esc to close']), 'Claude Code：开着 /permissions：算界面');
ok(dlg('antigravity', ['  ❯ Copy to clipboard', '', '  ↑/↓ to navigate · Enter to select · Esc to cancel']), 'agy：开着 /export 这类：算界面');
ok(!dlg('claude', ['  ◆ auto[1m] (1M) · xhigh · v2.1.277', '  📁  D:\\proj', '  Context ▬▭▭      4%    45K / 1M', '  ►► auto mode on (shift+tab to cycle) · ← 2 agents', ...pad(4)]), 'Claude Code：只剩状态栏那几行 (Windows 上退出 / 重画到一半)：不算界面');
ok(!dlg('claude', ['● 按 Esc to cancel 可以取消', '', HR, '❯ ', HR, '  ⏸ manual mode on']), 'Claude Code：有输入框：不算界面 (上面回答里写着 Esc to cancel 也不算)');
ok(!dlg('claude', ['● 回答里写着：Esc to cancel', '', '  ⎿  Goodbye!', '', '  ◆ Opus 5.5', '  📁  /data/项目', '  ⏵⏵ auto mode on']), 'Claude Code：退出时上面回答里写着 Esc to cancel：只看最下面三行，不算界面');

// ---- agy (Antigravity CLI)：同 Claude Code，模式画成「►►」
const agy = ['  需要我帮你进一步排查吗？', '', HR, '>', HR, '✦ Gemini 4 Neon (1M) · high · v1.5.18 → General Greeting', '👤  someone  some****** · Pro', '📁  C:\\Users\\me',
  'Context ▬▬▭▭▭▭▭▭▭▭      4%    40K / 1M', '►► bypass permissions on (shift+tab to cycle)', ...pad(20)];
const ag = read('antigravity', agy);
ok(ag?.length === 5 && /^✦ Gemini/.test(ag[0]) && /^►► bypass/.test(ag[4]), 'agy：输入框下面的 5 行 (状态栏画在屏幕中间、下面空着): ' + J(ag));
// (以前还核对 CHAT_AGENTS.antigravity.mode 认出「►► bypass permissions on」：v1.86.58 认模式的 mode 删了 (状态栏不再写模式)，这项没跟着删，一直报错)

// ---- Codex：「› 」输入框 (没有横线)，下面空一行，再下面「模型 · 目录」「? for shortcuts」
const codexIdle = ['  >_ OpenAI Codex (v0.160.0)', '', '› Ask Codex to do anything', '', '  GPT-6.1-Sol default · /tmp/w', '  ← for agents · ? for shortcuts                  ⚠ 1 warning · f2 to view'];
ok(J(read('codex', codexIdle)) === J(['GPT-6.1-Sol default · /tmp/w', '← for agents · ? for shortcuts                  ⚠ 1 warning · f2 to view']), 'Codex：输入框下面空一行以后的两行: ' + J(read('codex', codexIdle)));
const codexSlash = ['› /model         choose what model', '  /fast          2x speed', '', '› /', '', '  GPT-6.1-Sol default · /tmp/w'];
ok(J(read('codex', codexSlash)) === J(['GPT-6.1-Sol default · /tmp/w']), 'Codex：打了 / (命令列表在输入框上面)：照样读下面那行');
ok(J(read('codex', ['› 第一行', '  第二行', '', '  GPT-6.1-Sol default · /tmp/w'])) === J(['GPT-6.1-Sol default · /tmp/w']), 'Codex：输入框里的字折成两行：跳过折过来的');
ok(read('codex', ['  Would you like to run the following command?', '› 1. Yes, proceed', '  2. No', '', '  Press enter to confirm or esc to cancel']) === null, 'Codex：要你选 (「› 1.」)：读不到');

// ---- pi：横线中间是输入框 (前面没有 ❯)，下面「目录 (分支)」「上下文 · 模型」；上面的更新提示也是横线框起来的
const piIdle = [' pi v0.73.1', HR, ' Update Available', HR, '', HR, 'hello', HR, '/tmp/w (master)', '0.0%/1.0M (auto)            (anthropic) claude-opus-4-7 • medium'];
ok(J(read('pi', piIdle)) === J(['/tmp/w (master)', '0.0%/1.0M (auto)            (anthropic) claude-opus-4-7 • medium']), 'pi：输入框下面的两行: ' + J(read('pi', piIdle)));
ok(read('pi', [HR, '/', HR, '→ settings       Open settings menu', '  model          Select model', '  (1/21)', '/tmp/w (master)', '0.0%/1.0M (auto)']) === null, 'pi：打了 / (命令列表插在中间)：读不到 (留着上一次的)');

// ---- OpenCode：方框输入框，框里最后一行「Build · 模型」，框下面提示、最下面「目录:分支 … 版本」
const oc = ['', '                   ┃', '                   ┃  Ask anything… "What is the tech stack?"', '                   ┃', '                   ┃  Build · GPT-5.6 Terra Pro OpenAI',
  '                   ╹' + '▀'.repeat(60), '                                          tab agents  ctrl+p commands', ...pad(8), '  /tmp/w:master                                       1.19.5'];
ok(J(read('opencode', oc)) === J(['┃  Build · GPT-5.6 Terra Pro OpenAI', 'tab agents  ctrl+p commands', '/tmp/w:master                                       1.19.5']), 'OpenCode：框里「Build · 模型」、框下面的提示和最下面一行: ' + J(read('opencode', oc)));

// ---- 别的 (Grok 等，没有自己的读法)：通用的「横线 / 输入框 / 横线」下面的几行；没有就读不到 (不乱显示)
ok(J(read('grok', ['回答', HR, '❯ ', HR, '  grok-5 · 12%'])) === J(['grok-5 · 12%']), '没有自己读法的 Agent：照「横线 / 输入框 / 横线」读下面的');
ok(read('grok', ['回答', '❯ ', '  Ctrl+x:shortcuts']) === null, '没有自己读法的 Agent、没有横线：读不到 (不乱显示)');
ok(read('grok', ['回答', HR, '一大段', HR, ...Array(12).fill('  很多行')]) === null, '横线下面超过 8 行 (不像状态栏)：读不到');
