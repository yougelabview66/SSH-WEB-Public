'use strict';
// 按 Esc 打断时不报事件的 Agent (Claude Code、agy)：服务端看屏幕认出已中断 (lib/agents/claude.js 的 events.errorScreen，agy 用同一个)。
// 屏幕照测试机上真的 Claude Code 2.1.319 按 Esc 前后录下来的 (statusLine 配了 4 行)，agy 照项目负责人 2026-11-28 的截图 (它和 Claude Code 一样)
const { ok } = require('./helpers');
const claude = require('../lib/agents/claude').events.errorScreen;
const agy = require('../lib/agents/antigravity').events.errorScreen;
const HR = '─'.repeat(70);
const foot = ['  ◆ Opus 5.5 (200K) · high · v2.1.319', '  👤  测试账号 · Pro', '  📁  /data/workspace/项目', '  Context ▬▬▬▬▭▭▭▭▭▭▭▭     35%    70K / 200K', '  ⏸ manual mode on'];
const head = ['❯ 说一句话', '', '● 好的，说完了。', '', '✻ Brewed for 0s · done 12:01 PM', ''];

// 还没回答：在转圈 → 按 Esc：这句放回输入框、上面那条「❯ 这句」去掉 → 对话模式拿走以后输入框空了
const busy1 = [...head, '❯ 没回答就停', '', '✻ Beaming…', '  ⎿  Tip: Start with small features', '', HR, '❯', HR, ...foot];
ok(claude(busy1, { prompt: '没回答就停' }) === null, 'Claude Code 在转圈 (还没回答)：不算停');
ok(claude([...head, HR, '❯ 没回答就停', HR, ...foot], { prompt: '没回答就停' })?.interrupt === true, '还没回答就按 Esc：刚说的话放回了输入框 → 已中断');
ok(claude([...head, HR, '❯', HR, ...foot], { prompt: '没回答就停' })?.interrupt === true, '放回输入框的被对话模式拿走了 (输入框空了、上面也没有这句) → 已中断');
// 回答到一半：在转圈 → 按 Esc：输入框上面最后一行「⎿  Interrupted · What should Claude do instead?」
const busy2 = [...head, '❯ 慢慢说', '', '● 一二三四五六七八九十', '', '* Nucleating… (3s · ↓ 10 tokens)', '  ⎿  Tip: Use Plan Mode', '', HR, '❯', HR, ...foot];
ok(claude(busy2, { prompt: '慢慢说' }) === null, 'Claude Code 回答到一半、在转圈：不算停');
ok(claude([...head, '❯ 慢慢说', '', '● 一二三四五六七八九十', '  ⎿  Interrupted · What should Claude do instead?', '', HR, '❯', HR, ...foot], { prompt: '慢慢说' })?.interrupt === true, '回答到一半按 Esc (写了 Interrupted) → 已中断');
// 写着「esc to interrupt」(2.1.332 的模式行) = 还在干活，就算上面看不到转圈
ok(claude([...head, HR, '❯', HR, '  ⏵⏵ auto mode on · 1 shell · esc to interrupt · ↓ to manage'], { prompt: '别的' }) === null, '模式行写着 esc to interrupt：还在干活，不算停');
ok(claude([...head, '❯ 说一句话', HR, '❯', HR, ...foot], { prompt: '说一句话' }) === null, '这句还画在上面 (在跑)、输入框空着：不算停');

// agy：一样的界面，模式「►►」，跑着时写「esc to cancel」
const af = ['✦ Gemini 4 Neon (1M) · high · v1.5.18', '►► bypass permissions on (shift+tab to cycle)'];
ok(agy(['> 你好', '', '● 回答了一半', '  ⎿  Interrupted · What should Antigravity do instead?', '', HR, '>', HR, ...af], { prompt: '你好' })?.interrupt === true, 'agy 回答到一半按 Esc (写了 Interrupted) → 已中断');
ok(agy(['> 你好', '', '● 回答中', HR, '>', HR, af[0], '►► bypass permissions on · esc to cancel'], { prompt: '你好' }) === null, 'agy 跑着 (写着 esc to cancel)：不算停');
ok(agy(['● 以前的回答', '', HR, '>', HR, ...af], { prompt: '你好' })?.interrupt === true, 'agy 还没回答就按 Esc (这句不在上面了) → 已中断');

// Claude Code 2.1.332 (本机实测，项目负责人「当前主机使用 claude code，点击 esc 就是还在转圈」)：对话起了名字 / 在 git 分支上时
// 输入框上面那条横线中间嵌着字「──── add-workspace-sidebar ─」；跑着时模式行后面「· esc to interrupt」
const LHR = '─'.repeat(94) + ' add-workspace-sidebar ─';
const foot2 = ['  ◆ Opus 5.5 (1M) · xhigh · v2.1.332 → add-workspace-sidebar', '  Context ▬▬▬▬▬▬▬▭▭▭▭▭     62%    622K / 1M'];
ok(claude(['❯ 深色的背景色好丑', '', '● 深色改回之前的纯黑。', '', '● Bash(cd /home/x && python3 - <<\'EOF\'', '      def edit(p, pairs):…)', '  ⎿  Interrupted · What should Claude do instead?', '',
  LHR, '❯ ', HR, ...foot2, '  ⏵⏵ auto mode on (shift+tab to cycle)'], { prompt: '深色的背景色好丑' })?.interrupt === true, '2.1.332 横线中间嵌着对话名：按 Esc 停了 (写了 Interrupted) 认得出');
ok(claude(['❯ 深色的背景色好丑', '', '● 深色改回之前的纯黑。', '', '· Cultivating… ', '  ', LHR, '❯ ', HR, ...foot2, '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'], { prompt: '深色的背景色好丑' }) === null,
  '2.1.332 在跑 (转圈、模式行写着 esc to interrupt)：不算停');
ok(claude(['● 以前的回答', '', LHR, '❯ 深色的背景色好丑', HR, ...foot2, '  ⏵⏵ auto mode on (shift+tab to cycle)'], { prompt: '深色的背景色好丑' })?.interrupt === true, '2.1.332 还没回答就按 Esc：放回了输入框 (横线嵌着字) 认得出');

// 闲着的样子 (events.quietScreen，服务端按输出节奏算的运行中，屏幕是这样的就不算：斜杠命令做完整屏重画 / /clear / 打错命令，
// 项目负责人 2026-11-29 /compact 做完了对话里还多转一两秒「运行中」)
const quiet = require('../lib/agents/claude').events.quietScreen;
ok(quiet([...head, '  ⎿  Compacted (ctrl+o to see full summary)', '', HR, '❯', HR, ...foot]) === true, '闲着：输入框、上面没转圈、下面没写 esc to interrupt → 闲着');
ok(quiet(busy1) === false && quiet(busy2) === false, '在转圈 (还没回答 / 回答到一半)：不算闲着');
ok(quiet([...head, '✶ Compacting conversation… (2s)', '', HR, '❯', HR, ...foot]) === false, '压缩上下文的「✶ Compacting conversation…」：不算闲着');
ok(quiet([...head, HR, '❯', HR, '  ⏵⏵ auto mode on · 1 shell · esc to interrupt · ↓ to manage']) === false, '模式行写着 esc to interrupt：不算闲着');
ok(quiet(['  ❯ Copy to clipboard', '', '  ↑/↓ to navigate · Enter to select · Esc to cancel']) === false, '开着界面 (没有输入框)：不算闲着 (照旧看屏幕)');
