'use strict';
// 对话模式 (v1.86.0) 各 Agent 共用的：把会话记录里的一条条整理成网页画聊天用的「条目」(见 lib/session/chat.js、public/app/67-chat.js)。
// 每个 Agent 自己的会话格式在 lib/agents/<agent>.js 的 chat 一节，读出来都变成这几种：
//   { id, k: 'user', t: 你说的话, img: 带了几张图 }
//   { id, k: 'text', t: 回复 (Markdown) }
//   { id, k: 'think', t: 思考 (网页上折起来) }
//   { id, k: 'tool', tool: 原来的名字, name: 显示的名字, sum: 一行说明 (命令 / 文件 / 搜什么), cmd: 命令, path: 文件,
//     diff: [{ os: 旧的起始行, ns: 新的起始行, l: [' 没变', '-删掉', '+加上'] }], todos: [{ t, s: pending / in_progress / completed }],
//     ask: [{ q: 问题, o: [选项] }], plan: 计划 (Markdown), out: 输出, err: 出错了, st: 'run' (还没结果) / 'ok' / 'err' }
//   { id, k: 'sys', sub: 'cmd' (斜杠命令) / 'out' (命令的输出) / 'compact' (上下文压缩) / 'stop' (被打断) / 'error' (出错), t }
//   { id, k: 'done', ms: 这一轮用了多久 }
// 同一个 id 再出现一次 = 更新 (工具有了结果)。输出、改动截短：网页上只是看，完整的照样在终端 / 文件里
const { str, parseJson } = require('./util');

const OUT_MAX = 6000; // 工具输出最多给这么多字 (头 4500 + 尾 1200)
const DIFF_LINES = 400; // 改动最多给这么多行
const TEXT_MAX = 200000; // 一段回复 / 你说的话最多这么多字

// 太长的输出：留开头和结尾，中间写省略了多少
function clip(s, max = OUT_MAX) {
  s = str(s).replace(/\r\n?/g, '\n');
  if (s.length <= max) return s;
  const head = Math.round(max * 0.75), tail = max - head;
  return `${s.slice(0, head)}\n… 省略 ${s.length - head - tail} 字 …\n${s.slice(-tail)}`;
}
// 终端颜色等控制字符去掉 (命令的输出里常带)
const plain = (s) => str(s).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
const text = (s) => clip(s, TEXT_MAX);

// 结构化的改动 (Claude Code 的 structuredPatch：[{ oldStart, newStart, lines }]) → 条目里的 diff，总行数有上限
function hunks(list) {
  const out = [];
  let n = 0;
  for (const h of Array.isArray(list) ? list : []) {
    if (!h || !Array.isArray(h.lines)) continue;
    const l = h.lines.slice(0, Math.max(0, DIFF_LINES - n)).map((x) => str(x));
    n += l.length;
    out.push({ os: Number(h.oldStart) || 1, ns: Number(h.newStart) || 1, l });
    if (n >= DIFF_LINES) break;
  }
  return out;
}
// 没有现成的改动时：旧的一段换成新的一段 (行号不知道，从 1 起)
function replaced(oldS, newS) {
  const a = str(oldS).split('\n'), b = str(newS).split('\n');
  return hunks([{ oldStart: 1, newStart: 1, lines: [...a.map((x) => '-' + x), ...b.map((x) => '+' + x)] }]);
}
// 新建的文件：整个都是加的
const created = (content) => hunks([{ oldStart: 0, newStart: 1, lines: str(content).replace(/\n$/, '').split('\n').map((x) => '+' + x) }]);
// apply_patch 这类补丁文字 (Codex 等)：按文件拆开，每个文件一份 diff
function patchFiles(patch) {
  const files = [];
  let cur = null;
  for (const line of str(patch).split('\n')) {
    const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line) || /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
    if (m) {
      const path = m[2] || m[1];
      if (/^\+\+\+ /.test(line) && cur && cur.path === path) continue;
      cur = { path, op: m[2] ? m[1] : 'Update', lines: [] };
      files.push(cur);
      continue;
    }
    if (!cur || /^(\*\*\* (Begin|End) Patch|\*\*\* End of File|--- |diff --git|index )/.test(line)) continue;
    if (/^@@/.test(line)) { cur.lines.push(line); continue; }
    if (/^[ +-]/.test(line)) cur.lines.push(line);
  }
  return files.map((f) => {
    const hs = [];
    let h = null;
    for (const l of f.lines) {
      if (l.startsWith('@@')) {
        const m = /-(\d+)(?:,\d+)? \+(\d+)/.exec(l);
        h = { oldStart: m ? +m[1] : 1, newStart: m ? +m[2] : 1, lines: [] };
        hs.push(h);
        continue;
      }
      if (!h) { h = { oldStart: 1, newStart: 1, lines: [] }; hs.push(h); }
      h.lines.push(l);
    }
    return { path: f.path, op: f.op, diff: hunks(hs) };
  });
}

// 常见工具的中文名 (各 Agent 的工具名不一样，这里收一份；认不出的照原名显示)
const NAMES = {
  bash: '执行命令', shell: '执行命令', run_terminal_command: '执行命令', exec_command: '执行命令', local_shell: '执行命令', run_command: '执行命令',
  read: '读文件', read_file: '读文件', view_file: '读文件', write: '写文件', write_file: '写文件', create_file: '新建文件',
  edit: '改文件', multiedit: '改文件', edit_file: '改文件', apply_patch: '改文件', str_replace: '改文件', notebookedit: '改笔记本',
  delete_file: '删文件', ls: '列目录', list: '列目录', list_dir: '列目录', list_directory: '列目录',
  glob: '找文件', find: '找文件', search_files: '找文件', grep: '搜索', search: '搜索', codebase_search: '搜索',
  webfetch: '读网页', web_fetch: '读网页', fetch: '读网页', read_url_content: '读网页', websearch: '搜网页', web_search: '搜网页', search_web: '搜网页',
  task: '子任务', agent: '子任务', todowrite: '待办', todo_write: '待办', update_plan: '待办', askuserquestion: '问你', ask_user_question: '问你', question: '问你',
  exitplanmode: '计划', enterplanmode: '计划模式', skill: '技能', monitor: '盯着', sendmessage: '发消息', taskstop: '停止任务',
};
const nameOf = (tool) => NAMES[str(tool).toLowerCase()] || str(tool) || '工具';

// 一个工具调用的通用说明：命令、文件、搜什么、网址……(各家参数名不一样，常见的都认)
function toolItem(id, tool, input) {
  const a = input && typeof input === 'object' ? input : {};
  const cmd = Array.isArray(a.command) ? a.command.join(' ') : str(a.command) || str(a.cmd);
  const path = str(a.file_path) || str(a.filePath) || str(a.path) || str(a.notebook_path) || str(a.AbsolutePath) || str(a.TargetFile);
  const it = { id, k: 'tool', tool: str(tool), name: nameOf(tool), st: 'run' };
  if (cmd) it.cmd = clip(cmd, 4000);
  if (path) it.path = path;
  it.sum = str(a.description) || (cmd ? '' : path) || str(a.pattern) || str(a.query) || str(a.url) || str(a.prompt).slice(0, 200) || str(a.subagent_type) || '';
  if (a.pattern && path && !it.sum.includes(path)) it.sum += `  ${path}`;
  return it;
}

// 工具输出：字符串，或 [{ type: 'text', text }]、{ output } 这些常见写法
function outText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (typeof b === 'string' ? b : b?.type === 'text' ? str(b.text) : b?.type === 'image' ? '[图片]' : '')).join('\n');
  if (c && typeof c === 'object') return str(c.output) || str(c.text) || str(c.content) || JSON.stringify(c).slice(0, OUT_MAX);
  return '';
}

// 一行一条 JSON 的会话文件：逐条交给 fn(对象, 这一行在文件里的位置)。base = 这一段从文件的第几个字节开始 (见 lib/session/chat.js)，
// 没有自带编号的 Agent 拿位置当条目的 id，往前翻读更早的一段时也不会重号
function eachLine(textIn, base, fn) {
  let off = base || 0;
  for (const line of textIn.split('\n')) {
    const o = line ? parseJson(line) : null;
    if (o) fn(o, off);
    off += Buffer.byteLength(line) + 1;
  }
}

module.exports = { eachLine, clip, plain, text, hunks, replaced, created, patchFiles, nameOf, toolItem, outText, OUT_MAX };
