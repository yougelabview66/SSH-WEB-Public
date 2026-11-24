'use strict';
// Claude Code：钩子合并进 ~/.claude/settings.json；会话在 ~/.claude/projects/<目录>/<会话 id>.jsonl
const { posix } = require('path');
const { unq, field, oneLine, cleanPrompt, parseJson, pr, readRange, fencedBlocks } = require('./util');

const CODES_MAX = 1 << 20; // 读代码块时只看会话文件最后这么多 (够最近几轮的回复)
// 读过的会话文件 (主机 + 路径 → { size, blocks })：文件没变直接用；变长了 (会话文件只往后加) 只读新加的那一截。
// 对话号 → 会话文件 (主机 + 对话号 → 路径)，不用每次都找
const codesCache = new Map(), fileCache = new Map();
const CACHE_MAX = 200, BLOCKS_MAX = 200;
const remember = (m, k, v) => { m.delete(k); m.set(k, v); if (m.size > CACHE_MAX) m.delete(m.keys().next().value); };
// 一段会话文件 (整行) 里 assistant 回复的代码块
function blocksIn(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"type":"assistant"')) continue;
    const o = parseJson(line), content = o?.message?.content;
    if (o?.type !== 'assistant' || !Array.isArray(content)) continue;
    for (const c of content) if (c?.type === 'text' && typeof c.text === 'string') out.push(...fencedBlocks(c.text));
  }
  return out;
}

module.exports = {
  id: 'claude', name: 'Claude Code', short: 'Claude', tested: true,
  proc: ['claude'], // 进程名 (主机上找 Agent 进程用，见 index.js 的 AGENT_PROCS)
  icon: '✳', // 常驻会话选择框里代替「Claude：」(Claude Code 自己在终端标题里用的)

  // ---- 钩子 (见 lib/hooks.js)
  hooks: {
    kind: 'settings', file: '.claude/settings.json', backup: true, arg: '',
    tip: '要权限时安卓通知上能直接「允许 / 拒绝」',
    events: [
      ['SessionStart'], ['UserPromptSubmit'], ['PreToolUse', 'AskUserQuestion'], ['PermissionRequest', '*'], ['PostToolUse', '*'],
      ['Notification'], ['Stop'], ['StopFailure'], ['SessionEnd'],
    ],
    detect: ['.claude'],
  },

  // ---- 事件 (见 lib/session/hooks.js)
  events: {
    preToolUseOnlyAsk: true, // PreToolUse 只装了问问题的 (用工具看 PostToolUse)
    answerPerm: true, // 通知上的「允许 / 拒绝」：确认框的按键是确定的 (回车 = 选中的「1. Yes」，Esc = No)
  },

  // ---- 会话历史 (见 lib/agent-sessions.js)。标题优先用 /rename 起的名字，再是自动起的标题，再是第一句话；子 Agent 的在更深一层，不算
  sessions: {
    mark: '/.claude/projects/',
    script: String.raw`
cd "$HOME/.claude/projects" 2>/dev/null || exit 0
ls -t -- */*.jsonl 2>/dev/null | head -n $SCAN | while IFS= read -r f; do hit "$f" && echo "$f"; done | head -n $N | while IFS= read -r f; do
  printf '@@ %s %s\n' "$(st "$f")" "$PWD/$f"
  printf 'cwd\t%s\n' "$(j cwd < "$f")"
  printf 'ctitle\t%s\n' "$(tail -c 2000000 -- "$f" | jl customTitle)"
  v=$(tail -c 2000000 -- "$f" | jl aiTitle); [ -n "$v" ] || v=$(j aiTitle < "$f")
  printf 'title\t%s\n' "$v"
  printf 'prompt\t%s\n' "$(grep -m 30 -E '"role":"user","content":"' -- "$f" | grep -v '"isMeta":true' | grep -vE '"content":"(<|Caveat)' | head -n 1 | j content)"
done`,
    // Windows 主机：用 SFTP 读 (x 是 agent-sessions.js 的 scanSftp 给的工具)，抽出和上面一样的字段
    async sftp(x) {
      const files = await x.filesIn(await x.subdirs([x.J('.claude', 'projects')]), (n) => n.endsWith('.jsonl'));
      await x.collect(await x.pick(files), async (f) => {
        const [h, t] = await Promise.all([x.head(f), x.tail(f)]);
        const line = h.split('\n').find((l) => /"role":"user","content":"/.test(l) && !l.includes('"isMeta":true') && !/"content":"(<|Caveat)/.test(l)) || '';
        return { cwd: x.jfirst(h, 'cwd'), ctitle: x.jlast(t, 'customTitle'), title: x.jlast(t, 'aiTitle') || x.jfirst(h, 'aiTitle'), prompt: x.jfirst(line, 'content') };
      });
    },
    parse: (r) => ({ id: posix.basename(r.path).replace(/\.jsonl$/, ''), title: oneLine(unq(field(r, 'ctitle')) || unq(field(r, 'title'))),
      prompt: cleanPrompt(unq(field(r, 'prompt'))), cwd: unq(field(r, 'cwd')) }),
    // 只有 /clear 之类命令、没说过话的会话不列 (Claude 自己的 --resume 列表也不显示)
    hide: (s) => !s.title && !s.prompt,
    resume: (id) => `claude --resume ${id}`,
    // 删除时一起移走：同名目录 (子 Agent、工具输出)
    items: (file) => [file, file.replace(/\.jsonl$/, '')],
  },

  // ---- 回复里的代码块原文 (复制面板的「复制」按钮，见 lib/code-blocks.js)：Claude Code 在窄屏上自己把长命令折成几行、
  // 前面加上回复的缩进，屏幕上的字复制出来就是坏的命令；会话文件里是原文。x = { sftp, home, id (对话号), cwd (项目目录) }
  codes: {
    async read(x) {
      const fk = `${x.key}|${x.id}`;
      let f = fileCache.get(fk), st = f && await pr((cb) => x.sftp.stat(f, cb)).catch(() => null);
      if (!st) {
        f = await transcriptFile(x);
        if (!f) return [];
        st = await pr((cb) => x.sftp.stat(f, cb));
        remember(fileCache, fk, f);
      }
      const ck = `${x.key}|${f}`, old = codesCache.get(ck);
      if (old && old.size === st.size) return old.blocks;
      let blocks;
      if (old && st.size > old.size && st.size - old.size <= CODES_MAX) {
        const text = await readRange(x.sftp, f, old.size, st.size);
        // 只认读到的完整的行 (最后一行可能正写到一半：下次从它开头再读)
        const end = text.lastIndexOf('\n') + 1;
        blocks = [...old.blocks, ...blocksIn(text.slice(0, end))].slice(-BLOCKS_MAX);
        remember(codesCache, ck, { size: old.size + Buffer.byteLength(text.slice(0, end)), blocks });
      } else {
        const start = Math.max(0, st.size - CODES_MAX);
        let text = await readRange(x.sftp, f, start, st.size);
        if (start) text = text.slice(text.indexOf('\n') + 1);
        const end = text.lastIndexOf('\n') + 1;
        blocks = blocksIn(text.slice(0, end)).slice(-BLOCKS_MAX);
        remember(codesCache, ck, { size: st.size - Buffer.byteLength(text.slice(end)), blocks });
      }
      return blocks;
    },
  },
};

// 对话号对应的会话文件：~/.claude/projects/<项目目录，不是字母数字的都换成 -> / <对话号>.jsonl。
// 先按项目目录直接找；不知道目录 / 不在那里 (目录太长时 Claude 会截短加哈希) 就挨个目录找，最近改过的目录先找
async function transcriptFile(x) {
  if (!/^[\w-]{1,128}$/.test(x.id || '')) return null;
  const base = `${x.home.replace(/\/$/, '')}/.claude/projects`, name = `${x.id}.jsonl`;
  const has = (f) => pr((cb) => x.sftp.stat(f, cb)).then((st) => st.isFile?.() !== false, () => false);
  for (const cwd of x.cwds || []) {
    const f = `${base}/${String(cwd).replace(/[^A-Za-z0-9]/g, '-')}/${name}`;
    if (cwd && await has(f)) return f;
  }
  const dirs = await pr((cb) => x.sftp.readdir(base, cb)).catch(() => []);
  dirs.sort((a, b) => (b.attrs?.mtime || 0) - (a.attrs?.mtime || 0));
  const list = dirs.slice(0, 400).map((d) => `${base}/${d.filename}/${name}`);
  for (let i = 0; i < list.length; i += 16) { // 一次问 16 个 (一个个问，目录多的主机要等很久)
    const hit = (await Promise.all(list.slice(i, i + 16).map(async (f) => (await has(f) ? f : null)))).find(Boolean);
    if (hit) return hit;
  }
  return null;
}
