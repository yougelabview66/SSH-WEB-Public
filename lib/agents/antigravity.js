'use strict';
// Antigravity CLI (agy)：钩子写进 ~/.gemini/config/hooks.json 里的「sshweb-status」分组；
// 会话在 ~/.gemini/antigravity-cli/brain/<对话号>/.system_generated/logs/transcript.jsonl。在 agy 1.4.12 上实测过。
// 官方的钩子说明在主机上：~/.gemini/antigravity-cli/builtin/skills/agy-customizations/docs/hooks.md
const { posix } = require('path');
const { str, parseJson, field, oneLine, cleanPrompt } = require('./util');
const CH = require('./chat');

// ---- 会话历史的格式 (agy 1.4.12 实测；网上的开源项目 rawclaw / cc-sessions-viewer / agent-sessions 写的大体一致)：
// transcript.jsonl 一行一个步骤 { step_index, source, type, created_at, content, … }；你发的话是 type = USER_INPUT，
// content 里真正的话包在 <USER_REQUEST>…</USER_REQUEST> 里，后面还跟着 <ADDITIONAL_METADATA> 之类。
// 文件到检查点 (CHECKPOINT) 会整个重写、压缩，最前面的话可能已经没了 —— 那就用索引 history.jsonl 里的。
// 索引 ~/.gemini/antigravity-cli/history.jsonl 你说的每句话一行 { display, timestamp (毫秒), workspace }：workspace 是项目目录。
// 网上说有 conversationId，实测 1.4.12 没有 —— 那就拿对话第一句话的时间 (transcript 里的 created_at) 去对，两边差不到一秒，再核对文字。
// cache/last_conversations.json 是「目录 → 这个目录里最近一个对话」。agy 自动起的标题在 annotations/<对话号>.pbtxt 的 title:"…"
// (protobuf 文本格式，中文写成 \345\212… 这样的八进制转义)。
// 目录、标题、子 Agent 在 conversation_summaries.db 里最全，但那是 SQLite，主机上不一定有 sqlite3，不用。
// 子 Agent (开头带 <subagent_reminder>) 也有自己的对话目录，不列
const ROOT = '.gemini/antigravity-cli';
const LOGS = '.system_generated/logs';

// 第一条 USER_INPUT 那一行 (可能截断了) → 你说的话
function firstPrompt(line) {
  if (!line) return '';
  const o = parseJson(line);
  let text = o ? str(o.content) : '';
  if (!o) { // 截断了：取 "content":" 后面的，尽量解出转义
    const m = /"content"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(line);
    const raw = m ? m[1].replace(/\\u[0-9a-fA-F]{0,3}$|\\$/, '') : '';
    try { text = JSON.parse(`"${raw}"`); } catch { text = raw; }
  }
  const req = /<USER_REQUEST>([\s\S]*?)(<\/USER_REQUEST>|$)/.exec(text);
  return cleanPrompt(req ? req[1] : text);
}
// 索引里的目录：一般是绝对路径，万一是 file:// 地址也认
const wsDir = (w) => {
  const s = str(w);
  if (!s.startsWith('file://')) return s;
  try { return decodeURIComponent(s.slice(7)).replace(/^\/([A-Za-z]:)/, '$1'); } catch { return s.slice(7); }
};
// protobuf 文本格式的字符串 (title:"…" 引号里面) → 文字：\" \\ \n \t、八进制 \345、十六进制 \xe4 是 UTF-8 的字节
function pbStr(raw) {
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c !== '\\') { bytes.push(...Buffer.from(c, 'utf8')); continue; }
    const n = raw[++i];
    if (/[0-7]/.test(n)) { const m = /^[0-7]{1,3}/.exec(raw.slice(i))[0]; bytes.push(parseInt(m, 8) & 255); i += m.length - 1; }
    else if (n === 'x') { const m = /^[0-9a-fA-F]{1,2}/.exec(raw.slice(i + 1))?.[0] || ''; if (m) bytes.push(parseInt(m, 16)); i += m.length; }
    else bytes.push(({ n: 10, t: 9, r: 13 })[n] ?? (n || '').charCodeAt(0));
  }
  return Buffer.from(bytes).toString('utf8');
}
const titleOf = (t) => { const m = /title:\s*"((?:[^"\\]|\\.)*)"/.exec(t || ''); return m ? pbStr(m[1]) : ''; };
// 第一条 USER_INPUT 那一行 → 它的时间 (毫秒；created_at 在 content 前面，截断了也取得到)
const createdOf = (line) => { const m = /"created_at"\s*:\s*"([^"]+)"/.exec(line || ''); const t = m ? Date.parse(m[1]) : NaN; return Number.isFinite(t) ? t : 0; };
// 对话号：路径里 brain/ 后面那一层
const idOf = (p) => (/\/brain\/([^/]+)\//.exec(p) || [])[1] || '';

// ---- 对话模式 (v1.86.0，见 lib/session/chat.js)：transcript.jsonl 一行一个步骤 —— USER_INPUT 是你说的话 (取 <USER_REQUEST> 里的)，
// PLANNER_RESPONSE 是回复，CHECKPOINT 是压缩 (之后文件整个重写，服务端看到文件变短就从头读)，ERROR_MESSAGE 是出错；
// 别的模型步骤 (执行命令、看文件、改代码、搜索…) 当成工具，显示类型和第一行。回答要在 Google 支持的地区才能测，工具步骤没在真机上看全
const AGY_SKIP = /^(CONVERSATION_HISTORY|SYSTEM_MESSAGE|EPHEMERAL_MESSAGE|USER_SETTINGS|KNOWLEDGE_ARTIFACTS|MEMORY|PLANNER_RESPONSE_DELTA)$/;
const AGY_TOOL = { RUN_COMMAND: 'shell', VIEW_FILE: 'read_file', CODE_ACTION: 'edit_file', WRITE_TO_FILE: 'write_file', LIST_DIRECTORY: 'list_dir', GREP_SEARCH: 'grep',
  FIND: 'find', SEARCH_WEB: 'web_search', READ_URL_CONTENT: 'web_fetch', VIEW_CODE_ITEM: 'read_file', COMMAND_STATUS: 'shell' };
function chatParse(jsonl, st) {
  const out = [];
  CH.eachLine(jsonl, st.off, (o, off) => {
    const id = o.step_index != null ? `a${o.step_index}` : `a@${off}`, type = str(o.type), c = str(o.content);
    if (type === 'USER_INPUT') {
      if (/^\s*<subagent_reminder>/.test(c)) return;
      const req = /<USER_REQUEST>([\s\S]*?)(<\/USER_REQUEST>|$)/.exec(c);
      const t = (req ? req[1] : c).trim();
      if (t) out.push({ id, k: 'user', t: CH.text(t) });
    } else if (type === 'PLANNER_RESPONSE') {
      if (c.trim()) out.push({ id, k: 'text', t: CH.text(c.trim()) });
    } else if (type === 'CHECKPOINT') out.push({ id, k: 'sys', sub: 'compact', t: '' });
    else if (type === 'ERROR_MESSAGE') { if (c.trim()) out.push({ id, k: 'sys', sub: 'error', t: CH.clip(c, 2000) }); }
    else if (type && !AGY_SKIP.test(type) && o.source !== 'USER_EXPLICIT' && c.trim()) {
      const tool = AGY_TOOL[type] || type.toLowerCase();
      const it = CH.toolItem(id, tool, {});
      if (!AGY_TOOL[type]) it.name = type.replace(/_/g, ' ').toLowerCase();
      it.sum = oneLine(c, 160);
      it.out = CH.clip(CH.plain(c));
      it.st = /ERROR|FAIL/i.test(str(o.status)) ? 'err' : 'ok';
      it.err = it.st === 'err';
      out.push(it);
    }
  });
  return out;
}
async function chatFile(x) {
  const pr = (fn) => new Promise((resolve, reject) => fn((e, v) => (e ? reject(e) : resolve(v))));
  const has = (f) => pr((cb) => x.sftp.stat(f, cb)).then(() => true, () => false);
  const file = (id) => posix.join(x.home, ROOT, 'brain', id, LOGS, 'transcript.jsonl');
  if (/^[\w-]{8,64}$/.test(x.sid || '') && await has(file(x.sid))) return file(x.sid);
  // 不知道对话号：cache/last_conversations.json 是「目录 → 最近一个对话」
  const last = parseJson(await x.readHead(posix.join(x.home, ROOT, 'cache', 'last_conversations.json'), 262144).catch(() => '')) || {};
  for (const c of x.cwds || []) { const id = str(last[c]); if (/^[\w-]{8,64}$/.test(id) && await has(file(id))) return file(id); }
  return null;
}

module.exports = {
  id: 'antigravity', name: 'Antigravity', short: 'Antigravity', tested: true, // agy 1.4.12 实测过钩子和会话历史
  chat: { file: chatFile, parse: chatParse },
  proc: ['agy'],
  noEndEvent: true, // 退出时不报事件：终端回到 shell 提示符就算退出了 (见 lib/session/hooks.js 的 checkAgentGone)
  logo: true, // 常驻会话选择框里名字前面画它的标志 (SVG，见 public/app/09-agents.js 的 AGENT_LOGOS)

  // ---- 钩子：传来的内容不带事件名，命令里带上；PreToolUse 要回 {"decision":"ask"} (见 hooks.js 的 HOOK_SH)。
  // 字段是驼峰写法：对话号 conversationId、你说的话 lastUserInput、目录 workspacePaths (数组)，hook.sh 里有别名。
  // 主界面不是全屏 (实测 alt=0，只有第一次进一个目录问「信不信任」那一屏是全屏)，不用另外设
  hooks: {
    kind: 'bundle', file: '.gemini/config/hooks.json', bundle: 'sshweb-status',
    tip: '用工具前回「ask」：照你自己的权限设置问你，不会自动允许',
    arg: (ev) => `antigravity ${ev}`,
    winWrap: true, // Windows：钩子命令换成每个事件一个 .cmd 小文件的路径 (agy 交给 cmd 跑，带引号的命令跑不起来，见 lib/hooks.js 的 wrapText)
    events: [['SessionStart'], ['PreInvocation'], ['PostInvocation'], ['Stop'], ['PreToolUse', '*'], ['PostToolUse', '*']],
    detect: ['.gemini/antigravity', '.gemini/antigravity-ide', '.gemini/antigravity-cli', '.gemini/config'],
  },

  // ---- 事件：用 ask_permission 工具 = 要你确认。
  // 没有「要权限」的钩子事件 (用工具前只有 PreToolUse，回 ask 后它自己按权限设置决定弹不弹)：
  // 钩子说在跑、屏幕上是它的确认框 (「Requesting permission for:」下面「> 1. Yes, run command」) 就算要你确认 (见 session/hooks.js 的 hookState)。
  // Stop 的 terminationReason：USER_CANCELED = 你打断了，ERROR = 出错 (别的是正常做完)
  events: {
    permTool: 'ask_permission',
    permScreen: /^\s*Requesting permission for:/m,
    // 按 Esc 打断时一个事件都不报 (实测 1.4.12：没有 Stop，文档说的 USER_CANCELED 没来)：钩子说在跑、底部却回到空闲的「? for shortcuts」
    // (跑着的时候是「esc to cancel」) 就算已中断 (见 session/hooks.js 的 hookState)
    idleScreen: /^\? for shortcuts/m,
    // agy 1.5 的界面和 Claude Code 一样 (横线夹着「> 」输入框，下面 statusLine 配的几行和模式行，项目负责人 2026-11-28 截图)：
    // 配了 statusLine 底下就不是「? for shortcuts」，上面那条认不出，按 Esc 停了以后一直算在干活、对话模式里一直转圈
    // (项目负责人「点击 esc agent 停止了，但是对话模式还是显示转圈」)。照 Claude Code 的认：回到输入框、上面没转圈、
    // 最后一行是「⎿ Interrupted …」或者刚说的话放回了输入框 / 被拿走了 (见 claude.js 的 errorScreen)
    errorScreen: (rows, ctx) => require('./claude').events.errorScreen(rows, ctx),
    stopAs: (ev) => (ev.reason === 'USER_CANCELED' ? 'interrupt' : ev.reason === 'ERROR' || ev.error ? 'error' : ''),
  },

  // ---- 会话历史 (格式见上面)
  sessions: {
    mark: `/${ROOT}/brain/`,
    script: String.raw`
D="$HOME/${ROOT}"
cd "$D/brain" 2>/dev/null || exit 0
ls -t -- */${LOGS}/transcript.jsonl 2>/dev/null | head -n $SCAN | while IFS= read -r f; do hit "$f" "$(dirname -- "$f")/transcript_full.jsonl" && echo "$f"; done | head -n $N | while IFS= read -r f; do
  printf '@@ %s %s\n' "$(st "$f")" "$PWD/$f"
  printf 'input\t%s\n' "$(grep -m1 -E '"type"[[:space:]]*:[[:space:]]*"USER_INPUT"' -- "$f" | head -c 20000 | one)"
  printf 'title\t%s\n' "$(head -c 4096 -- "$D/annotations/$(printf '%s' "$f" | cut -d/ -f1).pbtxt" 2>/dev/null | one)"
  head -c 200000 -- "$f" | grep -q 'subagent_reminder' && printf 'sub\t1\n'
done
tail -n 3000 "$D/history.jsonl" 2>/dev/null | while IFS= read -r l; do printf 'idx\t%s\n' "$l"; done
[ -f "$D/cache/last_conversations.json" ] && printf 'idx\t{"lastConversations":%s}\n' "$(head -c 200000 "$D/cache/last_conversations.json" | one)"`,
    async sftp(x) {
      const dirs = await x.subdirs([x.J(ROOT, 'brain')]);
      const files = await x.filesIn(dirs.map((d) => posix.join(d, LOGS)), (n) => n === 'transcript.jsonl');
      const annDir = x.J(ROOT, 'annotations'), ann = new Map((await x.ls(annDir)).map((e) => [e.filename, e]));
      await x.collect(await x.pick(files), async (f) => {
        const h = await x.head(f, 200000);
        const input = h.split('\n').find((l) => /"type"\s*:\s*"USER_INPUT"/.test(l)) || '';
        const a = ann.get(`${idOf(f.path)}.pbtxt`);
        const title = a ? x.oneLn(await x.head(x.file(annDir, a), 4096)) : '';
        return { input: x.oneLn(input.slice(0, 20000)), title, ...(h.includes('subagent_reminder') ? { sub: '1' } : {}) };
      });
      const top = await x.ls(x.J(ROOT));
      const idx = top.find((e) => e.filename === 'history.jsonl');
      if (idx) x.extra.push(...(await x.tail(x.file(x.J(ROOT), idx), 1 << 20)).split('\n').filter(Boolean));
      const lc = (await x.ls(x.J(ROOT, 'cache'))).find((e) => e.filename === 'last_conversations.json');
      if (lc) x.extra.push(`{"lastConversations":${x.oneLn(await x.head(x.file(x.J(ROOT, 'cache'), lc), 200000))}}`);
    },
    // 索引：对话号 → 目录、第一句话 (有 conversationId 的；按时间往后写，第一次出现的就是第一句)；
    // 没有对话号的每句话 (按时间对)；last_conversations.json 的「目录 → 最近一个对话」反过来查
    context(extra) {
      const conv = new Map(), lines = [], last = new Map();
      for (const l of extra) {
        const o = parseJson(l);
        if (!o) continue;
        if (o.lastConversations && typeof o.lastConversations === 'object') {
          for (const [dir, id] of Object.entries(o.lastConversations)) if (str(id)) last.set(id, dir);
          continue;
        }
        const id = str(o.conversationId), dir = wsDir(o.workspace), text = str(o.display);
        if (!id) { if (dir && Number.isFinite(o.timestamp)) lines.push({ t: o.timestamp, dir, text: text.trim() }); continue; }
        const c = conv.get(id) || {};
        if (!c.cwd && dir) c.cwd = dir;
        if (!c.prompt && text.trim()) c.prompt = text;
        conv.set(id, c);
      }
      return { conv, lines, last };
    },
    parse(r, ctx) {
      const id = idOf(r.path), input = field(r, 'input');
      const c = ctx.conv.get(id) || {};
      const prompt = firstPrompt(input) || cleanPrompt(c.prompt);
      // 按时间对：第一句话前后 2 分钟内、文字一样的那一行；文字对不上 (改写过) 就取 10 秒内最近的
      let cwd = c.cwd || ctx.last.get(id) || '';
      const t0 = createdOf(input);
      if (!cwd && t0) {
        const near = ctx.lines.filter((x) => Math.abs(x.t - t0) <= 120000);
        const same = near.filter((x) => cleanPrompt(x.text) === prompt).sort((a, b) => Math.abs(a.t - t0) - Math.abs(b.t - t0))[0];
        const close = near.filter((x) => Math.abs(x.t - t0) <= 10000).sort((a, b) => Math.abs(a.t - t0) - Math.abs(b.t - t0))[0];
        cwd = (same || close)?.dir || '';
      }
      return { id, title: oneLine(titleOf(field(r, 'title'))), prompt, cwd: oneLine(cwd, 4096), sub: !!field(r, 'sub') };
    },
    hide: (s) => s.sub, // 子 Agent 的对话
    resume: (id) => `agy --conversation ${id}`,
    // 删除：整个对话目录 brain/<对话号>，还有 conversations/<对话号>.db (连同 -wal / -shm)
    items: (file, id) => {
      const brain = posix.dirname(posix.dirname(posix.dirname(file)));
      const db = posix.join(posix.dirname(posix.dirname(brain)), 'conversations', `${id}.db`);
      return [brain, db, `${db}-wal`, `${db}-shm`];
    },
  },
};
