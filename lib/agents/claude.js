'use strict';
// Claude Code：钩子合并进 ~/.claude/settings.json；会话在 ~/.claude/projects/<目录>/<会话 id>.jsonl
const { posix } = require('path');
const { str, unq, field, oneLine, cleanPrompt, parseJson, pr, readRange, readBuf, fencedBlocks } = require('./util');
const C = require('./chat');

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
    // 按 Esc 打断时一个事件都不报 (2.1.319 实测：Stop 只在正常答完时报；以前一直停在「运行中」，钩子说在跑的 10 分钟后才不信，
    // 对话模式里那一轮一直转圈，项目负责人「发送消息出去之后，我点击 esc 执行根本不会停止」)。钩子说在跑、屏幕上回到了它的输入框、
    // 上面没有转圈的那一行，而且 ① 输入框上面最后一行是「⎿  Interrupted · What should Claude do instead?」(回答 / 用工具到一半被打断)，
    // 或者 ② 还没回答就打断：它把刚说的话放回了输入框 (输入框里就是最近一次说的话，ctx.prompt)、上面那条「❯ 这句话」也去掉了 ——
    // 对话模式会马上把输入框里的拿走 (见 public/app/67-chat.js 的 chatTakeBack)，所以输入框空了、上面也没有这句也算 → 已中断
    // (见 session/hooks.js 的 hookState，钩子事件来了 1.5 秒以后才看：在跑的时候这句一直画在上面、下面在转圈)。
    // 输入框那一行以「❯」开头，Windows 上是「>」(它在 Windows、TERM=linux 时用 > 代替 ❯，实测 TERM=linux 的 2.1.319 别的都一样)
    errorScreen(rows, ctx = {}) {
      // 横线中间可能嵌着字：2.1.332 给对话起了名字 / 在 git 分支上时输入框上面那条是「──── add-workspace-sidebar ─」(本机实测；
      // 以前要整行都是横线，认不出输入框，按 Esc 停了以后一直算在干活，项目负责人「当前主机使用 claude code，点击 esc 就是还在转圈」)
      const sep = (l) => /^\s*─{8,}/.test(l || '');
      let i = rows.length - 1;
      for (; i > 0; i--) if (/^\s*[❯>](?:[\s\u00a0]|$)/.test(rows[i]) && sep(rows[i - 1])) break;
      if (i <= 0) return null;
      // 屏幕下面写着「esc to interrupt / esc to cancel」(2.1.332 模式行后面、agy 跑着时) = 还在干活
      if (rows.slice(i).some((l) => /\besc to (interrupt|cancel)\b/i.test(l))) return null;
      const above = rows.slice(Math.max(0, i - 13), i - 1);
      if (above.some((l) => /^\s*[·✢✳✶✻✽*]\s+\S+…/.test(l))) return null; // 还在转圈
      const last = [...above].reverse().find((l) => l.trim()) || '';
      if (/^\s*⎿\s+Interrupted\b/.test(last)) return { interrupt: true };
      const norm = (t) => String(t || '').replace(/\s+/g, '');
      const want = norm(ctx.prompt);
      if (!want) return null;
      const n = Math.min(24, want.length), head = want.slice(0, n);
      let t = rows[i].replace(/^\s*[❯>]/, ''); // 输入框里的字，折成几行的接起来 (到下面那条横线)
      for (let k = i + 1; k < rows.length && !sep(rows[k]); k++) t += rows[k];
      if (norm(t).slice(0, n) === head) return { interrupt: true };
      const echoed = rows.slice(0, i - 1).some((l) => /^\s*[❯>][\s\u00a0]/.test(l) && norm(l.replace(/^\s*[❯>]/, '')).slice(0, n) === head);
      if (echoed) return null;
      // 走到这：屏幕上是它闲着的样子，但上面没有 ⎿ Interrupted、输入框里也没有这句话 —— 对话模式 chatTakeBack
      // 把输入框拿走了以后，正常答完的屏幕也是这样，认不出真假。assume：钩子那边先等一下 Stop 事件再定
      // 已中断 (见 session/hooks.js 的 INTERRUPT_GRACE)；CLI 模式打的字还在屏幕上，走不到这
      return { interrupt: true, assume: true };
    },
    // 屏幕上是它闲着的样子：最下面是输入框，下面没写「esc to interrupt / esc to cancel」，上面没有转圈的那一行
    // (压缩上下文的「✶ Compacting conversation…」也算转圈)。斜杠命令做完 (/compact、/clear、打错的命令) 它整屏重画，
    // 服务端按输出节奏会当成运行中、对话里多转一两秒；这时候屏幕是这样的就不算 (见 session/index.js 的 updateState)
    quietScreen(rows) {
      const sep = (l) => /^\s*─{8,}/.test(l || '');
      let i = rows.length - 1;
      for (; i > 0; i--) if (/^\s*[❯>](?:[\s\u00a0]|$)/.test(rows[i]) && sep(rows[i - 1])) break;
      if (i <= 0) return false;
      if (rows.slice(i).some((l) => /\besc to (interrupt|cancel)\b/i.test(l))) return false;
      return !rows.slice(Math.max(0, i - 20), i - 1).some((l) => /^\s*[·✢✳✶✻✽*]\s+(?:\S+…|Compacting\b)/.test(l));
    },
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

// ---- 对话模式 (v1.86.0，见 lib/session/chat.js)：会话文件一行一条，格式照 Claude Code 2.1.319 实测 ——
// 你说的话 type=user、content 是字符串 (斜杠命令是 <command-name>…，命令的输出 <local-command-stdout>…，isMeta 的是提示不显示)；
// 回复 type=assistant，一行一段 (text / thinking / tool_use，同一次回答 message.id 一样)；工具的结果 type=user、content 是 tool_result，
// toolUseResult 里有整理好的 (改文件的 structuredPatch、命令的 stdout / stderr、读文件的行数)；一轮做完 system / turn_duration；
// 上下文压缩 system / compact_boundary + isCompactSummary 的那条；子 Agent (isSidechain) 不显示。插进这一轮的话 (attachment / queued_command) 当你说的话，
// 别的 (别的 attachment、api-request、mode…) 不管。
// 排队的话 (它在干活时你又说的，屏幕上那条下面写「ctrl+x ctrl+s to send now」)：type=queue-operation，enqueue 带 content，
// 轮到它 (这轮做完、或按了 Ctrl+X Ctrl+S 立即发送) 时 dequeue (不带 content，先进先出)，紧接着照常记一条 type=user。
// 出成 k=queue 的条目 (id 按 enqueue 的时间)，dequeue 时同一个 id 带 gone (见 public/app/67-chat.js)
const CMD_RE = /<command-name>([^<]*)<\/command-name>/, ARGS_RE = /<command-args>([^<]*)<\/command-args>/;
function chatParse(textIn, st) {
  const out = [];
  st.tools ||= new Map(); // tool_use 的 id → 条目 (等结果)
  let off = st.off || 0; // 这一行在文件里从哪个字节开始 (带图片的你说的话记下来，点开看图时按它去读，见 lib/session/chat.js 的 chatImg)
  for (const line of textIn.split('\n')) {
    const at = off, len = Buffer.byteLength(line, 'utf8');
    off += len + 1;
    const o = parseJson(line);
    if (!o || (o.isSidechain && !st.side)) continue; // 子 Agent 的 (st.side：读子 Agent 自己的文件时要)
    const id = String(o.uuid || '');
    if (o.type === 'user') {
      const c = o.message?.content;
      if (typeof c === 'string') {
        // 子 Agent 做完了 (在后台跑的，做完了写一条 task-notification)：那个工具标成做完 / 出错，再写一行
        if (/^\s*<task-notification>/.test(c)) { taskNote(c, id, st, out); continue; }
        // /context 的结果：紧接着屏幕上那张格子图 (system / local_command 的 stdout，见下面) 又记一份 Markdown 的
        // (isMeta，「## Context Usage」+ 总用量 + 各项占多少的表)，换掉那张格子图 (同一个 id)：手机上表格比格子图好认。
        // 2.1.277 / 2.1.319 / 2.1.332 实测都这样 (项目负责人 2026-11-29「/context 对话里什么都没有」)
        if (o.isMeta && /^\s*## Context Usage\b/.test(c)) { out.push({ id: st.ctxOut || id, k: 'sys', sub: 'md', t: C.clip(c.trim(), 12000) }); st.ctxOut = ''; continue; }
        // 不是你打的 (斜杠命令自己写进来的结果，如上面 /context 的「## Context Usage」；真的你说的话 origin.kind 是 human)
        if (o.isMeta || o.isVisibleInTranscriptOnly || (o.origin?.kind && o.origin.kind !== 'human') || /^\s*<local-command-caveat>/.test(c)) continue;
        if (o.isCompactSummary) { out.push({ id, k: 'sys', sub: 'compact', t: C.text(c) }); continue; }
        const m = CMD_RE.exec(c);
        if (m) { const g = (ARGS_RE.exec(c)?.[1] || '').trim(); out.push({ id, k: 'sys', sub: 'cmd', t: `${m[1].trim()}${g ? ' ' + g : ''}` }); continue; }
        // bash 模式 (输入框里「!」开头，你自己执行的命令)：一条 <bash-input>命令</bash-input>，紧接着一条
        // <bash-stdout>输出</bash-stdout><bash-stderr>…</bash-stderr> (2.1.332 实测)。以前当成你说的话，两个气泡带着原样的标签
        const bi = /^\s*<bash-input>([\s\S]*?)<\/bash-input>\s*$/.exec(c);
        if (bi) { const it = { id, k: 'tool', tool: 'Bash', name: '你执行的命令', mine: true, cmd: C.clip(C.plain(bi[1]).trim(), 4000), st: 'run', sum: '' }; st.bash = it; out.push({ ...it }); continue; }
        const bo = /^\s*<bash-stdout>([\s\S]*?)<\/bash-stdout>\s*(?:<bash-stderr>([\s\S]*?)<\/bash-stderr>)?\s*$/.exec(c);
        if (bo) {
          const it = st.bash || { id, k: 'tool', tool: 'Bash', name: '你执行的命令', mine: true, cmd: '', st: 'run', sum: '' };
          const o = C.plain(bo[1] || '').trim(), e = C.plain(bo[2] || '').trim();
          it.out = C.clip([o, e].filter(Boolean).join('\n'));
          it.st = e && !o ? 'err' : 'ok'; it.err = it.st === 'err';
          st.bash = null; out.push({ ...it }); continue;
        }
        const so = /<local-command-std(out|err)>([\s\S]*?)<\/local-command-std(?:out|err)>/.exec(c);
        // /compact 做完写的「Compacted (ctrl+o to see full summary)」不要：上面已经有「— 上下文已压缩 —」，ctrl+o 是 CLI 里的
        if (so) { const t = C.plain(so[2]).trim(); if (t && !/^Compacted\b/.test(t)) { out.push({ id, k: 'sys', sub: 'out', t: C.clip(t) }); st.ctxOut = /^Context usage\b/i.test(t) ? id : ''; } continue; }
        if (/^\[Request interrupted by user/.test(c)) { out.push({ id, k: 'sys', sub: 'stop', t: '已打断' }); continue; }
        // 2.1.277 / 2.1.319 压缩上下文时先记一条原样的「/compact」(之后还有 <command-name>/compact 那条)：对话里不当成你说的话，不然两条 /compact
        if (/^\s*\/compact(?:\s|$)/.test(c)) continue;
        out.push({ id, k: 'user', t: C.text(c) });
        st.use = new Map(); // 新的一轮：从这里起算这一轮的用量 (见 turn_duration)
        continue;
      }
      if (!Array.isArray(c)) continue;
      const texts = [];
      let img = 0;
      for (const b of c) {
        if (b?.type === 'tool_result') {
          const it = st.tools.get(b.tool_use_id);
          if (!it) continue;
          chatResult(it, b, o.toolUseResult);
          // 结果里带图片 (读图片文件、浏览器截图……)：对话里写「🖼 N 张图片 · 点开看」，点了按这一行的位置去读 (同你说的话里的图片，见 lib/session/chat.js 的 chatImg)
          // (v1.86.46，项目负责人 2026-11-30 让我看 OpenMausBot 有什么能借鉴的，挑了「截图折进对话」)
          const ti = Array.isArray(b.content) ? b.content.filter((x) => x?.type === 'image').length : 0;
          if (ti) { it.img = ti; it.ref = [at, len]; }
          out.push({ ...it });
        } else if (b?.type === 'text') texts.push(str(b.text));
        else if (b?.type === 'image') img++;
      }
      const t = texts.join('\n').trim();
      if (/^\[Request interrupted by user/.test(t)) out.push({ id, k: 'sys', sub: 'stop', t: '已打断' });
      else if ((t || img) && !o.isMeta && !c.some((b) => b?.type === 'tool_result')) { out.push({ id, k: 'user', t: C.text(t), ...(img && { img, ref: [at, len] }) }); st.use = new Map(); }
    } else if (o.type === 'assistant') {
      const c = Array.isArray(o.message?.content) ? o.message.content : [];
      // 这一轮的用量：一次回答拆成好几行 (同一个 message.id，用量每行都一样)，按 id 记一份；这一轮做完 (turn_duration) 加起来 (v1.86.46)
      if (st.use && o.message?.id && o.message.usage) st.use.set(String(o.message.id), o.message.usage);
      c.forEach((b, i) => {
        const bid = c.length > 1 ? `${id}.${i}` : id;
        if (b?.type === 'text' && str(b.text).trim()) {
          out.push(o.isApiErrorMessage ? { id: bid, k: 'sys', sub: 'error', t: C.text(b.text) } : { id: bid, k: 'text', t: C.text(b.text) });
        } else if (b?.type === 'thinking' && str(b.thinking).trim()) out.push({ id: bid, k: 'think', t: C.clip(b.thinking, 20000) });
        else if (b?.type === 'tool_use' && b.id) {
          const it = chatTool(b);
          st.tools.set(b.id, it);
          if (st.tools.size > 2000) st.tools.delete(st.tools.keys().next().value);
          out.push({ ...it });
        }
      });
    } else if (o.type === 'attachment' && o.attachment?.type === 'queued_command') {
      // 它在干活时你说的话，没等这一轮做完就插进了这一轮 (Claude Code 2.1.332 实测：先 queue-operation enqueue，插进去时
      // queue-operation remove (reason absorbed_mid_turn)，再记一条 type=attachment、attachment.type=queued_command，不再记 type=user)。
      // 以前不认，排队那条去掉以后这句话在对话里就没了 (项目负责人「为何我在聊天记录中看不见对应的消息」)。
      // 后台任务 / 子 Agent 做完的通知也可能这样插进来 (origin.kind = task-notification)；别的 (子 Agent 交回来的 peer) 不显示
      const a = o.attachment, p = a.prompt, kind = a.origin?.kind || '';
      const t = typeof p === 'string' ? p : Array.isArray(p) ? p.filter((b) => b?.type === 'text').map((b) => str(b.text)).join('\n') : '';
      const img = Array.isArray(p) ? p.filter((b) => b?.type === 'image').length : 0;
      if (kind === 'task-notification' || /^\s*<task-notification>/.test(t)) taskNote(t, id, st, out);
      // steer = 插进正在跑的这一轮的话 (不是新的一轮)：网页上它下面不画轮次分隔线，同 Orca 一轮一条线 (见 67-chat.js 的 chatSepSync)
      else if ((kind === 'human' || (!kind && a.commandMode === 'prompt')) && (t.trim() || img)) out.push({ id, k: 'user', t: C.text(t.trim()), steer: true, ...(img && { img, ref: [at, len] }) });
    } else if (o.type === 'queue-operation') {
      st.queue ||= [];
      const t = C.text(typeof o.content === 'string' ? o.content : Array.isArray(o.content) ? o.content.map((b) => str(b?.text)).join('\n') : '');
      if (o.operation === 'enqueue') {
        if (!t.trim()) continue;
        const it = { id: `q:${o.timestamp || (st.qn = (st.qn || 0) + 1)}`, k: 'queue', t };
        st.queue.push(it);
        // Claude Code 自己排进去的通知 (后台任务做完的「<task-notification>…」、子 Agent 交回来的「<agent-message from=…>」，
        // 都是带连字符的标签开头)：不是你说的话，不显示 —— 以前显示成排队中的气泡、里面是 XML，你一发消息它被处理掉气泡又没了
        // (项目负责人 2026-11-30「会话模式下有时候会自动出现一个发送消息的的气泡，里面内容是 xml 格式的…发送消息他又不见了」，v1.86.55)。
        // 照样记在 st.queue 里：dequeue 按先进先出拿走最早的那条，不记的话后面对不上
        if (/^\s*<[a-z]+(?:-[a-z]+)+[\s>]/.test(t)) { it.hide = true; continue; }
        out.push(it);
      } else { // dequeue：最早的那条；别的 (改排队的话时拿回输入框之类)：带 content 的去掉那条，不带的全去掉
        const i = o.operation === 'dequeue' || !t ? -1 : st.queue.findIndex((x) => x.t === t);
        const gone = o.operation === 'dequeue' ? st.queue.splice(0, 1) : i >= 0 ? st.queue.splice(i, 1) : st.queue.splice(0);
        for (const it of gone) if (!it.hide) out.push({ ...it, gone: true });
      }
    } else if (o.type === 'custom-title' || o.type === 'ai-title') { // 标题：/rename 起的优先 (同会话历史)
      if (o.type === 'custom-title') st.ctitle = str(o.customTitle); else st.atitle = str(o.aiTitle);
      st.title = st.ctitle || st.atitle || '';
    } else if (o.type === 'system') {
      if (o.subtype === 'turn_duration') {
        // 写上这一轮的用量 (项目负责人 2026-11-30 挑的「每轮做完写上用量」，借鉴 OpenMausBot 每次运行的用时、花费)：
        // 输出 = 这一轮每次回答的 output_tokens 加起来 (同 CLI 干活时的「↓ 4.3k tokens」)；上下文 = 最后一次回答送进去的 (输入 + 缓存写 + 缓存读)，
        // 每次回答都送整段上下文，输入加起来会大得没意义，不加。这一轮的开头不在读到的这段里 (往前读的半截) 不写
        const use = st.use?.size ? [...st.use.values()] : null, last = use?.at(-1), n = (v) => Number(v) || 0;
        out.push({ id, k: 'done', ms: Number(o.durationMs) || 0, ...(use && { tok: use.reduce((a, u) => a + n(u.output_tokens), 0), ctx: n(last.input_tokens) + n(last.cache_creation_input_tokens) + n(last.cache_read_input_tokens) }) });
        st.use = null;
      }
      else if (o.subtype === 'compact_boundary') out.push({ id, k: 'sys', sub: 'compact', t: '' });
      else if (o.subtype === 'local_command') {
        // 斜杠命令自己写的 (2.1.277 / 2.1.319 / 2.1.332 实测)：/context 连「<command-name>/context」那条都记在这里，
        // /agents、/clear 的输出 (<local-command-stdout>) 也是；以前只认 type=user 的，对话里只有命令那一条、下面什么都没有，或者干脆什么都没有
        const c = str(o.content), m = CMD_RE.exec(c);
        if (m) { const g = (ARGS_RE.exec(c)?.[1] || '').trim(); out.push({ id, k: 'sys', sub: 'cmd', t: `${m[1].trim()}${g ? ' ' + g : ''}` }); }
        else {
          const so = /<local-command-std(out|err)>([\s\S]*?)<\/local-command-std(?:out|err)>/.exec(c), t = so ? C.plain(so[2]).trim() : '';
          if (t) { out.push({ id, k: 'sys', sub: 'out', t: C.clip(t) }); st.ctxOut = /^Context usage\b/i.test(t) ? id : ''; } // /context 的格子图：等后面那份 Markdown 来换
        }
      } else if (o.subtype === 'api_error' || o.level === 'error') { const t = str(o.content) || str(o.error?.message); if (t) out.push({ id, k: 'sys', sub: 'error', t: C.clip(t, 2000) }); }
      // 提示 (打错命令的「Unknown command: /todos」等，CLI 里写一行)：对话里也写一行；以前对话里什么都不留
      else if (o.subtype === 'informational') {
        const t = C.plain(str(o.content)).trim(), u = /^Unknown (?:command|skill): (.+)$/i.exec(t);
        if (t) out.push({ id, k: 'sys', sub: o.level === 'warning' ? 'warn' : 'note', t: u ? `没有这个命令：${u[1]}` : C.clip(t, 2000) });
      }
    }
  }
  return out;
}
// 后台跑的子 Agent / 任务做完了的通知 (<task-notification>，记成你说的话、或者插进这一轮的附件)：那个工具标成做完 / 出错，再写一行
function taskNote(c, id, st, out) {
  const tuid = /<tool-use-id>([^<]*)</.exec(c)?.[1], status = /<status>([^<]*)</.exec(c)?.[1] || '', sum = /<summary>([^<]*)</.exec(c)?.[1] || '';
  const it = tuid && st.tools.get(tuid);
  const bad = /fail|error|kill|cancel/i.test(status);
  if (it) { it.st = bad ? 'err' : 'ok'; it.bg = ''; out.push({ ...it }); }
  const desc = /Agent "([^"]*)"/.exec(sum)?.[1] || it?.sum || '';
  out.push({ id, k: 'sys', sub: bad ? 'error' : 'agent', t: `子 Agent${desc ? `「${desc}」` : ''}${bad ? `没做完 (${status})` : '做完了'}` });
}
// 一个 tool_use → 条目：各个工具要显示的不一样
function chatTool(b) {
  const a = b.input && typeof b.input === 'object' ? b.input : {};
  const it = C.toolItem(b.id, b.name, a);
  if (b.name === 'Write') it.diff = C.created(a.content);
  else if (b.name === 'Edit') it.diff = C.replaced(a.old_string, a.new_string);
  else if (b.name === 'MultiEdit' && Array.isArray(a.edits)) it.diff = a.edits.flatMap((e) => C.replaced(e?.old_string, e?.new_string));
  else if (b.name === 'TodoWrite' && Array.isArray(a.todos)) it.todos = a.todos.map((x) => ({ t: str(x?.content), s: str(x?.status) }));
  // 新版的待办是一条条的任务 (TaskCreate 建、TaskUpdate 改状态；2.1.332 里有，测试机上 API key 登录时没开放，照参数认，见 public/app/67-chat.js 的 chatTodos)
  else if (b.name === 'TaskCreate') it.task = str(a.subject) || str(a.description).slice(0, 120) || '任务';
  else if (b.name === 'TaskUpdate') it.taskUpd = { id: str(a.taskId), s: str(a.status), t: str(a.subject) };
  else if (b.name === 'AskUserQuestion' && Array.isArray(a.questions)) it.ask = a.questions.map((q) => ({ q: str(q?.question), o: (Array.isArray(q?.options) ? q.options : []).map((x) => str(x?.label)) }));
  else if (b.name === 'ExitPlanMode') it.plan = C.text(a.plan);
  else if (b.name === 'Task' || b.name === 'Agent') it.sum = str(a.description) || str(a.subagent_type);
  return it;
}
// 工具有了结果：输出、出没出错；改文件用 toolUseResult 里整理好的改动 (有真的行号)
function chatResult(it, b, r) {
  it.err = !!b.is_error;
  it.st = it.err ? 'err' : 'ok';
  // 子 Agent (Agent / Task 工具)：记下它的编号 (点开时读它自己的文件，见 lib/session/chat.js 的 chatSub)；在后台跑的做完前一直算在跑
  if (r && typeof r === 'object' && r.agentId && /^(agent|task)$/i.test(it.tool)) {
    it.agent = str(r.agentId);
    if (r.status === 'async_launched' || r.isAsync) { it.st = 'run'; it.bg = '在后台运行'; it.out = ''; return; }
  }
  if (r && typeof r === 'object' && Array.isArray(r.structuredPatch) && r.structuredPatch.length) it.diff = C.hunks(r.structuredPatch);
  if (it.tool === 'Read' && r?.file) { // 读图片：写多大 (图片本身点开看，见上面 chatParse 的 img)
    const d = r.type === 'image' && r.file.dimensions;
    it.out = r.type === 'image' ? `图片${d?.originalWidth ? ` ${d.originalWidth}×${d.originalHeight}` : ''}` : `${r.file.numLines || ''} 行`;
    return;
  }
  if (it.tool === 'Bash' && r && typeof r === 'object' && ('stdout' in r || 'stderr' in r)) {
    it.out = C.clip(C.plain([str(r.stdout), str(r.stderr)].filter(Boolean).join('\n')));
    if (r.interrupted) it.out += '\n(被打断)';
    return;
  }
  if ((it.tool === 'Write' || it.tool === 'Edit' || it.tool === 'MultiEdit') && !it.err) { it.out = ''; return; }
  it.out = C.clip(C.plain(C.outText(b.content)).replace(/<\/?tool_use_error>/g, ''));
  if (it.task) { const m = /#\s*(\d+)|\b(?:task|id)\b\D{0,4}(\d+)/i.exec(it.out || '') || (r && typeof r === 'object' && /(\d+)/.exec(str(r.task?.id ?? r.taskId ?? r.id))); if (m) it.taskId = m[1] || m[2]; } // 建出来的任务编号 (TaskUpdate 按它改)
}
// 这个标签里 Claude Code 在用的会话文件：知道对话号 (钩子报的) 按对话号找；不知道就找项目目录里最近写过的
// 没有对话号 (没装钩子) 时按目录找：这个项目最近写过的会话文件。同一个目录开着两个 Claude Code 时最近写过的不一定是这个标签的：
// 最近 10 分钟内写过的有好几个，就看各自最近你说的几句话 (文件最后 96KB 里的) 有几句出现在这个标签的终端上 (x.screen：服务端终端最近几百行)，
// 对上最多的那个；都对不上还是最近写过的 (以前直接取最近写过的，两个标签可能显示同一段对话)
async function chatFile(x) {
  if (x.sid) return transcriptFile({ ...x, id: x.sid });
  const base = `${x.home.replace(/\/$/, '')}/.claude/projects`;
  let list = [];
  for (const cwd of x.cwds || []) {
    const dir = `${base}/${String(cwd).replace(/[^A-Za-z0-9]/g, '-')}`;
    const ents = await pr((cb) => x.sftp.readdir(dir, cb)).catch(() => []);
    list = ents.filter((e) => e.filename.endsWith('.jsonl') && e.attrs?.isFile?.()).map((e) => ({ f: `${dir}/${e.filename}`, mtime: e.attrs.mtime || 0, size: e.attrs.size || 0 }));
    if (list.length) break;
  }
  if (!list.length) return null;
  list.sort((a, b) => b.mtime - a.mtime);
  const recent = list.filter((e) => e.mtime >= list[0].mtime - 600).slice(0, 5);
  if (recent.length < 2 || !x.screen) return list[0].f;
  const flat = (t) => String(t || '').replace(/\s+/g, '');
  const screen = flat(x.screen);
  let best = list[0].f, bestScore = 0;
  for (const e of recent) {
    const text = (await readBuf(x.sftp, e.f, Math.max(0, e.size - 96 * 1024), e.size).catch(() => Buffer.alloc(0))).toString('utf8');
    const said = chatParse(text.slice(text.indexOf('\n') + 1), {}).filter((it) => it.k === 'user').slice(-6).map((it) => flat(it.t).slice(0, 24)).filter((t) => t.length >= 4);
    const score = said.filter((t) => screen.includes(t)).length;
    if (score > bestScore) { best = e.f; bestScore = score; }
  }
  return best;
}
module.exports.chat = { file: chatFile, parse: chatParse };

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
