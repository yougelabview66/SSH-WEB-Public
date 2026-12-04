'use strict';
// 对话模式 (v1.86.0)：各 Agent 的会话记录解析成对话条目 (lib/agents/<agent>.js 的 chat、lib/agents/chat.js)。
// Claude Code 的格式照真的 2.1.319 写出的会话文件 (测试机上接假的 Anthropic 接口跑出来的：Bash、Write、TodoWrite 报错、Read、Edit 带 structuredPatch、
// turn_duration、attachment、api-request 等)；别的 Agent 照各自文件里写的、会话历史测试里用的格式
const { ok } = require('./helpers');
const J = (o) => JSON.stringify(o);
const pendingChecks = []; // 要等的 (异步的检查)
const lines = (...a) => a.map(J).join('\n') + '\n';
const by = (items, id) => items.filter((x) => x.id === id).pop();

// ---- Claude Code：它自己排进去的通知 (后台任务做完的 <task-notification>、子 Agent 交回来的 <agent-message>) 不显示成排队的话 (v1.86.55，
// 项目负责人「会话模式下有时候会自动出现一个发送消息的的气泡，里面内容是 xml 格式的」)；照样占着排队的位置，dequeue 先进先出对得上
{
  const A = require('../lib/agents/claude').chat;
  const Q = (op, content, ts) => ({ type: 'queue-operation', operation: op, timestamp: ts, sessionId: 'S7', ...(content != null && { content }) });
  const items = A.parse(lines(
    Q('enqueue', '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>', 'T1'),
    Q('enqueue', '<agent-message from="a43f">\n[Subagent hand-back] …\n</agent-message>', 'T2'),
    Q('enqueue', '你好，帮我看一下', 'T3'),
    Q('dequeue', null, 'T4'), // 拿走最早的 (通知)：你说的那句还在
    Q('dequeue', null, 'T5'),
  ), {});
  const q = items.filter((x) => x.k === 'queue');
  ok(!q.some((x) => /task-notification|agent-message/.test(x.t)) && q.length === 1 && q[0].t === '你好，帮我看一下' && !q[0].gone, 'Claude：它自己排进去的通知 (task-notification、agent-message) 不显示成排队的话，dequeue 先拿走通知、你说的那句还在: ' + J(q));
  const more = A.parse(lines(Q('enqueue', '<task-notification>x</task-notification>', 'U1'), Q('enqueue', '第二句', 'U2'), Q('dequeue', null, 'U3'), Q('dequeue', null, 'U4')), {});
  const gone = more.filter((x) => x.k === 'queue' && x.gone);
  ok(gone.length === 1 && gone[0].t === '第二句', 'Claude：轮到你说的那句时才把它去掉 (通知的去掉不发): ' + J(gone));
  ok(A.parse(lines(Q('enqueue', '<div>贴了一段 HTML</div>', 'V1')), {}).some((x) => x.k === 'queue' && /贴了一段/.test(x.t)), 'Claude：你说的话以普通 HTML 标签开头照样显示 (只认带连字符的标签)');
}

// ---- Claude Code：工具结果里的图片、这一轮的用量 (v1.86.46，项目负责人 2026-11-30 挑的，借鉴 OpenMausBot：截图折进对话、每次运行写用时和用量)
{
  const A = require('../lib/agents/claude').chat;
  const base = { isSidechain: false, cwd: '/srv/p', sessionId: 'S9', version: '2.1.332' };
  const png = 'iVBORw0KGgo=';
  const u = (out, ctx) => ({ input_tokens: 3, cache_creation_input_tokens: 500, cache_read_input_tokens: ctx - 503, output_tokens: out });
  const L = [
    { ...base, type: 'user', uuid: 'iu1', message: { role: 'user', content: '看一下截图' }, origin: { kind: 'human' } },
    { ...base, type: 'assistant', uuid: 'im1', message: { id: 'msg_a', role: 'assistant', content: [{ type: 'text', text: '我看看' }], usage: u(120, 21000) } },
    { ...base, type: 'assistant', uuid: 'im2', message: { id: 'msg_a', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_i', name: 'Read', input: { file_path: '/srv/p/s.png' } }], usage: u(120, 21000) } },
    { ...base, type: 'user', uuid: 'ir1', message: { role: 'user', content: [{ tool_use_id: 'toolu_i', type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', data: png, media_type: 'image/png' } }] }] },
      toolUseResult: { type: 'image', file: { base64: png, type: 'image/png', originalSize: 10, dimensions: { originalWidth: 1170, originalHeight: 1992 } } } },
    { ...base, type: 'assistant', uuid: 'im3', message: { id: 'msg_b', role: 'assistant', content: [{ type: 'text', text: '看到了' }], usage: u(80, 22503) } },
    { ...base, type: 'system', subtype: 'turn_duration', durationMs: 5000, uuid: 'id1' },
  ];
  const text = lines(...L), items = A.parse(text, {});
  const tool = items.filter((x) => x.k === 'tool' && x.tool === 'Read').pop(), done = by(items, 'id1');
  const buf = Buffer.from(text, 'utf8'), refLine = tool?.ref ? JSON.parse(buf.subarray(tool.ref[0], tool.ref[0] + tool.ref[1]).toString('utf8')) : null;
  ok(tool && tool.img === 1 && refLine?.uuid === 'ir1' && tool.out === '图片 1170×1992', 'Claude：工具结果里带图片：记几张、那一行在文件里的位置 (点开时去读)，读图片写多大: ' + J({ img: tool?.img, ref: refLine?.uuid, out: tool?.out }));
  ok(done && done.tok === 200 && done.ctx === 22503, 'Claude：一轮做完写用量：输出按回答去重加起来 (同一次回答拆的几行只算一次)，上下文是最后一次回答送进去的: ' + J(done));
  const half = A.parse(lines(...L.slice(1)), {}); // 这一轮的开头不在读到的这段里 (往前读的半截)：不写用量
  ok(by(half, 'id1')?.k === 'done' && by(half, 'id1').tok == null, 'Claude：这一轮的开头没读到：不写用量 (免得只算了半截): ' + J(by(half, 'id1')));
}

// ---- Claude Code
{
  const A = require('../lib/agents/claude').chat;
  const base = { isSidechain: false, cwd: '/srv/p', sessionId: 'S1', version: '2.1.319' };
  const text = lines(
    { type: 'permission-mode', permissionMode: 'auto', sessionId: 'S1' },
    { ...base, type: 'user', uuid: 'u1', message: { role: 'user', content: '看一下目录然后写个文件' }, origin: { kind: 'human' }, promptSource: 'typed' },
    { ...base, type: 'attachment', uuid: 'a1', attachment: { type: 'date', date: '2026-11-27' } },
    { type: 'api-request', sessionId: 'S1', params: { model: 'x' } },
    { ...base, type: 'assistant', uuid: 'm1', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: '我先看一下。' }] } },
    { ...base, type: 'assistant', uuid: 'm2', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo hi && ls', description: '列出文件' } }] } },
    { ...base, type: 'user', uuid: 'r1', message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: 'hi\nx', is_error: false }] }, toolUseResult: { stdout: 'hi\n\x1b[32mx\x1b[0m', stderr: '', interrupted: false } },
    { ...base, type: 'assistant', uuid: 'm3', message: { id: 'msg_2', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Edit', input: { file_path: '/srv/p/a.txt', old_string: '第二行', new_string: '改过的' } }] } },
    { ...base, type: 'user', uuid: 'r2', message: { role: 'user', content: [{ tool_use_id: 'toolu_2', type: 'tool_result', content: 'updated' }] },
      toolUseResult: { filePath: '/srv/p/a.txt', structuredPatch: [{ oldStart: 4, oldLines: 3, newStart: 4, newLines: 3, lines: [' 一', '-第二行', '+改过的', ' 三'] }] } },
    { ...base, type: 'assistant', uuid: 'm4', message: { id: 'msg_3', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_3', name: 'TodoWrite', input: { todos: [{ content: '看目录', status: 'completed' }, { content: '汇报', status: 'in_progress' }] } }] } },
    { ...base, type: 'user', uuid: 'r3', message: { role: 'user', content: [{ type: 'tool_result', content: '<tool_use_error>Error: No such tool</tool_use_error>', is_error: true, tool_use_id: 'toolu_3' }] }, toolUseResult: 'Error: No such tool' },
    { ...base, type: 'assistant', uuid: 'm5', message: { id: 'msg_4', role: 'assistant', content: [{ type: 'thinking', thinking: '想一想' }, { type: 'text', text: '完成了：\n\n```bash\ncat a.txt\n```' }] } },
    { ...base, type: 'system', subtype: 'turn_duration', durationMs: 1496, uuid: 'd1' },
    { ...base, type: 'user', uuid: 'c0', isMeta: true, message: { role: 'user', content: '<local-command-caveat>Caveat: …</local-command-caveat>' } },
    { ...base, type: 'user', uuid: 'c1', message: { role: 'user', content: '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>' } },
    { ...base, type: 'user', uuid: 'c2', message: { role: 'user', content: '<local-command-stdout>Set model to \x1b[1mOpus\x1b[22m</local-command-stdout>' } },
    { ...base, type: 'user', uuid: 'i1', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
    { ...base, type: 'system', subtype: 'compact_boundary', uuid: 'k1' },
    { ...base, type: 'user', uuid: 'k2', isCompactSummary: true, message: { role: 'user', content: '前面聊了……' } },
    { ...base, isSidechain: true, type: 'assistant', uuid: 'side', message: { content: [{ type: 'text', text: '子 Agent 的' }] } },
    { type: 'ai-title', aiTitle: '自动的标题' },
    { type: 'custom-title', customTitle: '我起的名字' },
  );
  const st = { off: 0 };
  const items = A.parse(text, st);
  ok(by(items, 'u1')?.k === 'user' && by(items, 'u1').t === '看一下目录然后写个文件', 'Claude：你说的话');
  ok(by(items, 'm1')?.k === 'text' && by(items, 'm1').t === '我先看一下。', 'Claude：回复的文字');
  const bash = by(items, 'toolu_1');
  ok(bash?.k === 'tool' && bash.name === '执行命令' && bash.cmd === 'echo hi && ls' && bash.sum === '列出文件' && bash.st === 'ok' && bash.out === 'hi\nx',
    'Claude：Bash 有命令、说明，结果用 toolUseResult 的 stdout (去掉颜色)，后来的那条是更新: ' + J(bash));
  ok(items.filter((x) => x.id === 'toolu_1').length === 2 && items.find((x) => x.id === 'toolu_1').st === 'run', 'Claude：工具先出一条「在跑」，有结果再更新一次');
  const edit = by(items, 'toolu_2');
  ok(edit?.diff?.[0]?.os === 4 && J(edit.diff[0].l) === J([' 一', '-第二行', '+改过的', ' 三']) && edit.out === '' && edit.path === '/srv/p/a.txt',
    'Claude：Edit 的改动用 structuredPatch (真行号、上下文): ' + J(edit?.diff));
  const todo = by(items, 'toolu_3');
  ok(todo?.todos?.length === 2 && todo.todos[1].s === 'in_progress' && todo.st === 'err' && todo.out === 'Error: No such tool', 'Claude：待办列出来、出错了标红 (去掉 tool_use_error 标签): ' + J(todo));
  ok(by(items, 'm5.0')?.k === 'think' && by(items, 'm5.1')?.k === 'text' && /```bash\ncat a.txt\n```/.test(by(items, 'm5.1').t), 'Claude：一行里有思考和文字时分两条');
  ok(by(items, 'd1')?.k === 'done' && by(items, 'd1').ms === 1496, 'Claude：一轮做完 (用时)');
  ok(!by(items, 'c0') && by(items, 'c1')?.sub === 'cmd' && by(items, 'c1').t === '/model opus' && by(items, 'c2')?.sub === 'out' && by(items, 'c2').t === 'Set model to Opus',
    'Claude：斜杠命令和它的输出 (提示的 caveat 不显示)');
  ok(by(items, 'i1')?.sub === 'stop' && by(items, 'k1')?.sub === 'compact' && by(items, 'k2')?.sub === 'compact' && by(items, 'k2').t === '前面聊了……', 'Claude：打断、压缩、压缩的摘要');
  ok(!items.some((x) => x.id === 'side' || x.id === 'a1'), 'Claude：子 Agent、attachment 不显示');
  ok(st.title === '我起的名字', 'Claude：标题用 /rename 起的 (没有用自动的): ' + st.title);
  // 斜杠命令记成 system / local_command 的 (2.1.277 / 2.1.319 / 2.1.332 实测)：/context 命令那条和格子图都在这里，后面跟一份 Markdown (isMeta)
  // 换掉格子图；/agents 的输出；打错命令的 informational。以前对话里只有命令那一条、下面没有，/context 连命令那条都没有
  const sc = { off: 0 };
  const lc = A.parse(lines(
    { ...base, type: 'system', subtype: 'local_command', uuid: 'x1', level: 'info', isMeta: false, content: '<command-name>/context</command-name>\n            <command-message>context</command-message>\n            <command-args></command-args>' },
    { ...base, type: 'system', subtype: 'local_command', uuid: 'x2', level: 'info', isMeta: false, content: '<local-command-stdout> \x1b[1mContext usage\x1b[22m\n\x1b[38;5;244m⛀ \x1b[38;5;246m⛶ ⛶\x1b[39m  Opus 5.5</local-command-stdout>' },
    { ...base, type: 'user', uuid: 'x3', isMeta: true, rowSource: 'local', message: { role: 'user', content: '## Context Usage\n\n**Tokens:** 2.2k / 1m (0%)\n\n| Category | Tokens |\n|---|---|\n| Free space | 964.8k |\n' } },
    { ...base, type: 'user', uuid: 'x4', message: { role: 'user', content: '<command-name>/agents</command-name>\n<command-message>agents</command-message>\n<command-args></command-args>' } },
    { ...base, type: 'system', subtype: 'local_command', uuid: 'x5', level: 'info', content: '<local-command-stdout>The /agents wizard has been removed.</local-command-stdout>' },
    { ...base, type: 'system', subtype: 'local_command', uuid: 'x6', level: 'info', content: '<local-command-stdout></local-command-stdout>', commandRun: { command: 'clear', args: '' } },
    { ...base, type: 'system', subtype: 'informational', uuid: 'x7', level: 'warning', isMeta: false, content: 'Unknown command: /todos' },
    { ...base, type: 'user', uuid: 'x8', message: { role: 'user', content: '/compact' } },
    { ...base, type: 'user', uuid: 'x9', message: { role: 'user', content: '<local-command-stdout>\x1b[2mCompacted (ctrl+o to see full summary)\x1b[22m</local-command-stdout>' } },
  ), sc);
  const x2 = lc.filter((x) => x.id === 'x2');
  ok(by(lc, 'x1')?.sub === 'cmd' && by(lc, 'x1').t === '/context' && x2[0]?.sub === 'out' && /^Context usage\n⛀ ⛶ ⛶  Opus 5\.5$/.test(x2[0].t)
    && x2[1]?.sub === 'md' && /Free space \| 964\.8k/.test(x2[1].t) && !by(lc, 'x3'),
    'Claude：/context (记成 system / local_command)：命令那条、格子图，后面那份 Markdown 换掉格子图 (同一个 id): ' + J(lc.filter((x) => /^x[123]$/.test(x.id))));
  ok(by(lc, 'x4')?.sub === 'cmd' && by(lc, 'x5')?.sub === 'out' && by(lc, 'x5').t === 'The /agents wizard has been removed.' && !by(lc, 'x6'),
    'Claude：/agents 的输出 (system / local_command) 显示出来，/clear 空的输出不显示');
  ok(by(lc, 'x7')?.sub === 'warn' && by(lc, 'x7').t === '没有这个命令：/todos', 'Claude：打错的命令：写一行「没有这个命令：/todos」: ' + J(by(lc, 'x7')));
  ok(!by(lc, 'x8') && !by(lc, 'x9'), 'Claude：压缩上下文 (2.1.277 / 2.1.319) 先记的原样「/compact」、做完的「Compacted (ctrl+o …)」不显示 (有 /compact 那条和「上下文已压缩」)');
  // 分两段读：工具在前一段、结果在后一段，照样对上
  const st2 = { off: 0 };
  const all = text.split('\n');
  const a1 = A.parse(all.slice(0, 6).join('\n') + '\n', st2), a2 = A.parse(all.slice(6).join('\n'), st2);
  ok(a1.some((x) => x.id === 'toolu_1' && x.st === 'run') && a2.some((x) => x.id === 'toolu_1' && x.st === 'ok'), 'Claude：分两次读，工具的结果在后一次也对得上');
  // 子 Agent (照真的 2.1.319)：Agent 工具的结果是「在后台启动了」(toolUseResult.agentId、async_launched) → 算在跑；
  // 做完写一条 task-notification (origin.kind = task-notification) → 那个工具标成做完、写一行；读子 Agent 自己的文件 (isSidechain) 要 st.side
  const sa = { off: 0 };
  const ag1 = A.parse([J({ type: 'assistant', uuid: 'ag', message: { id: 'mag', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_ag', name: 'Agent', input: { description: '列出文件', prompt: '子任务请列出文件', subagent_type: 'general-purpose' } }] } }),
    J({ type: 'user', uuid: 'agr', message: { role: 'user', content: [{ tool_use_id: 'toolu_ag', type: 'tool_result', content: [{ type: 'text', text: 'Async agent launched successfully.' }] }] }, toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a123', description: '列出文件' } })].join('\n') + '\n', sa);
  const ag2 = A.parse(J({ type: 'user', uuid: 'tn', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>\n<task-id>a123</task-id>\n<tool-use-id>toolu_ag</tool-use-id>\n<status>completed</status>\n<summary>Agent "列出文件" finished</summary>\n</task-notification>' } }) + '\n', sa);
  const agl = ag1.filter((x) => x.id === 'toolu_ag').at(-1);
  ok(agl?.name === '子任务' && agl.agent === 'a123' && agl.st === 'run' && agl.bg === '在后台运行' && ag2[0]?.st === 'ok' && ag2[1]?.k === 'sys' && ag2[1].t === '子 Agent「列出文件」做完了',
    'Claude：子 Agent 在后台跑算在跑、记下编号，做完的通知把它标成做完、写一行 (不当成你说的话): ' + J(agl) + J(ag2));
  const side = J({ type: 'assistant', isSidechain: true, uuid: 's2', message: { id: 'sm2', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_s1', name: 'Bash', input: { command: 'echo sub-hi' } }] } }) + '\n';
  ok(!A.parse(side, { off: 0 }).length && A.parse(side, { off: 0, side: true }).length === 1, 'Claude：子 Agent 的行平常不显示，读它自己的文件时 (side) 照样解析');
  // 不是你打的 (斜杠命令自己写进来的，origin.kind 不是 human)：不当成你说的话
  const nh = A.parse(J({ type: 'user', uuid: 'nh', origin: { kind: 'command' }, message: { role: 'user', content: '## Context Usage' } }) + '\n', { off: 0 });
  ok(!nh.length, 'Claude：不是你打的 (origin 不是 human) 不显示成你说的话: ' + J(nh));
  // 排队的话 (照真的 2.1.319：在干活时又发 → enqueue 带 content；轮到它 / Ctrl+X Ctrl+S → dequeue 不带 content，紧接着一条 user)
  const q = (op, ts, content) => J({ type: 'queue-operation', operation: op, timestamp: ts, sessionId: 's', ...(content != null && { content }) });
  const st3 = { off: 0 };
  const q1 = A.parse([q('enqueue', 'T1', '排队甲'), q('enqueue', 'T2', '排队乙'), q('enqueue', 'T3', '   ')].join('\n') + '\n', st3);
  const q2 = A.parse([q('dequeue', 'T4'), J({ type: 'user', uuid: 'uq', message: { role: 'user', content: '排队甲' } }), q('popAll', 'T5')].join('\n') + '\n', st3);
  ok(J(q1) === J([{ id: 'q:T1', k: 'queue', t: '排队甲' }, { id: 'q:T2', k: 'queue', t: '排队乙' }])
    && J(q2) === J([{ id: 'q:T1', k: 'queue', t: '排队甲', gone: true }, { id: 'uq', k: 'user', t: '排队甲' }, { id: 'q:T2', k: 'queue', t: '排队乙', gone: true }]),
  'Claude：排队的话 (enqueue 出一条 queue，dequeue 去掉最早的，别的操作不带 content 全去掉，空的不算): ' + J(q1) + J(q2));
  // 干活中途插进这一轮的话 (照真的 2.1.332：enqueue → remove (absorbed_mid_turn，带 content) → type=attachment、attachment.type=queued_command，不再记 type=user)：
  // 当成你说的话 (带图片的记下位置)；后台任务做完的通知这样插进来时标成做完；子 Agent 交回来的 (peer) 不显示
  const st4 = { off: 0 };
  A.parse(J({ type: 'assistant', uuid: 'a9', message: { id: 'm9', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Agent', input: { description: '查一下' } }] } }) + '\n', st4);
  A.parse(J({ type: 'user', uuid: 'r9', message: { role: 'user', content: [{ tool_use_id: 'toolu_bg', type: 'tool_result', content: 'launched' }] }, toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'b77' } }) + '\n', st4);
  const att = (uuid, a) => J({ type: 'attachment', uuid, isSidechain: false, attachment: { type: 'queued_command', ...a } });
  const m1 = A.parse([q('enqueue', 'T6', '中途说一句'), J({ type: 'queue-operation', operation: 'remove', timestamp: 'T7', content: '中途说一句', reason: 'absorbed_mid_turn' }),
    att('at1', { prompt: '中途说一句', commandMode: 'prompt', origin: { kind: 'human' }, humanTurn: true }),
    att('at2', { prompt: [{ type: 'text', text: '看这张' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }], commandMode: 'prompt', origin: { kind: 'human' } }),
    att('at3', { prompt: '<task-notification>\n<tool-use-id>toolu_bg</tool-use-id>\n<status>completed</status>\n<summary>Agent "查一下" finished</summary>\n</task-notification>', commandMode: 'task-notification', origin: { kind: 'task-notification' } }),
    att('at4', { prompt: '<agent-message from="x">交回来的</agent-message>', commandMode: 'prompt', origin: { kind: 'peer' } }),
    J({ type: 'attachment', uuid: 'at5', attachment: { type: 'edited_text_file', filename: 'a.txt' } })].join('\n') + '\n', st4);
  const mu = m1.filter((x) => x.k === 'user'), bg = m1.find((x) => x.id === 'toolu_bg');
  ok(mu.length === 2 && mu[0].id === 'at1' && mu[0].t === '中途说一句' && mu[1].t === '看这张' && mu[1].img === 1 && Array.isArray(mu[1].ref)
    && m1.some((x) => x.k === 'queue' && x.gone) && bg?.st === 'ok' && m1.some((x) => x.k === 'sys' && x.t === '子 Agent「查一下」做完了') && !J(m1).includes('交回来的') && m1.length === 6,
  'Claude：干活中途插进这一轮的话显示成你说的话 (带图片的也是)，后台任务做完的通知标成做完，子 Agent 交回来的、别的附件不显示: ' + J(m1));
  // steer：插进正在跑的这轮的话带这个标记 (v1.86.74 用它区分新一轮；v1.86.75 网页端分隔线去掉了，标记留着不碍事)
  ok(mu.every((x) => x.steer === true), 'Claude：插进这轮的话带 steer (不算新一轮): ' + J(mu.map((x) => [x.id, x.steer])));

  // bash 模式 (输入框里「!」开头，你自己执行的命令，2.1.332 实测的记法)：「你执行的命令」一条 (同一个 id，有了输出更新成 ✓)，不当成你说的话
  const bm = A.parse(lines(
    { ...base, type: 'user', uuid: 'b1', message: { role: 'user', content: '<bash-input>echo hi-bash</bash-input>' }, origin: { kind: 'human' } },
    { ...base, type: 'user', uuid: 'b2', message: { role: 'user', content: '<bash-stdout>hi-bash</bash-stdout><bash-stderr></bash-stderr>' }, origin: { kind: 'human' } },
    { ...base, type: 'user', uuid: 'b3', message: { role: 'user', content: '<bash-input>ls /nope</bash-input>' }, origin: { kind: 'human' } },
    { ...base, type: 'user', uuid: 'b4', message: { role: 'user', content: '<bash-stdout></bash-stdout><bash-stderr>ls: cannot access</bash-stderr>' }, origin: { kind: 'human' } }), {});
  const b1 = by(bm, 'b1'), b3 = by(bm, 'b3');
  ok(!bm.some((x) => x.k === 'user') && b1?.k === 'tool' && b1.mine && b1.name === '你执行的命令' && b1.cmd === 'echo hi-bash' && b1.st === 'ok' && b1.out === 'hi-bash' && b3?.st === 'err' && /cannot access/.test(b3.out),
    'Claude：bash 模式 (!命令) 显示成「你执行的命令」+ 输出，出错的标成出错，不当成你说的话: ' + J(bm));
  // 新版的待办 (TaskCreate 建、TaskUpdate 改状态)：记下任务名、编号 (结果里的 #1)、改成什么状态
  const tk = A.parse(lines(
    { ...base, type: 'assistant', uuid: 'tk1', message: { id: 'mt1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_t1', name: 'TaskCreate', input: { subject: '写代码', description: '写' } }] } },
    { ...base, type: 'user', uuid: 'tk2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_t1', content: 'Task #1 created successfully: 写代码' }] } },
    { ...base, type: 'assistant', uuid: 'tk3', message: { id: 'mt2', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_t2', name: 'TaskUpdate', input: { taskId: '1', status: 'in_progress' } }] } }), {});
  const t1 = tk.filter((x) => x.task).pop(), t2 = tk.filter((x) => x.taskUpd).pop();
  ok(t1?.task === '写代码' && t1.taskId === '1' && t2?.taskUpd?.id === '1' && t2.taskUpd.s === 'in_progress', 'Claude：TaskCreate / TaskUpdate 记下任务名、编号、状态: ' + J({ t1, t2 }));
}

// ---- 没装钩子 (不知道对话号) 时找哪个会话文件：同一个目录最近写过好几个，按这个标签终端上出现的你说的话认 (lib/agents/claude.js 的 chatFile)
{
  const fs = require('fs'), os = require('os'), path = require('path');
  const C = require('../lib/agents/claude').chat;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chatfile-'));
  const dir = path.join(home, '.claude/projects/-srv-p');
  fs.mkdirSync(dir, { recursive: true });
  const U = (t) => J({ type: 'user', uuid: t, message: { role: 'user', content: t }, origin: { kind: 'human' } });
  fs.writeFileSync(path.join(dir, 'aaa.jsonl'), [U('标签一问的第一句话'), U('标签一问的第二句话')].join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'bbb.jsonl'), [U('标签二问的另一件事情'), U('标签二接着问的事情')].join('\n') + '\n');
  const now = Date.now() / 1000;
  fs.utimesSync(path.join(dir, 'aaa.jsonl'), now - 60, now - 60); fs.utimesSync(path.join(dir, 'bbb.jsonl'), now, now); // bbb 最近写过
  // 用本地文件模拟 SFTP
  const sftp = {
    readdir: (d, cb) => { try { cb(null, fs.readdirSync(d).map((n) => { const st = fs.statSync(path.join(d, n)); return { filename: n, attrs: { isFile: () => st.isFile(), mtime: st.mtimeMs / 1000 | 0, size: st.size } }; })); } catch (e) { cb(e); } },
    open: (f, m, cb) => { try { cb(null, fs.openSync(f, 'r')); } catch (e) { cb(e); } },
    read: (h, buf, off, len, pos, cb) => { try { cb(null, fs.readSync(h, buf, off, len, pos)); } catch (e) { cb(e); } },
    close: (h, cb) => { fs.closeSync(h); cb && cb(); },
  };
  const x = (screen) => ({ sftp, home, sid: '', cwds: ['/srv/p'], screen });
  pendingChecks.push((async () => {
    const r1 = await C.file(x('❯ 标签一问的第一句话\n● 回答……\n❯ 标签一问的第\n  二句话'));
    const r2 = await C.file(x('❯ 别的什么'));
    ok(path.basename(r1) === 'aaa.jsonl' && path.basename(r2) === 'bbb.jsonl', `Claude：没装钩子时同目录两个对话，按终端上你说的话认 (折行也认)，对不上用最近写过的: ${path.basename(r1)} ${path.basename(r2)}`);
  })());
}

// ---- Grok (同 test/grokhist 的格式)
{
  const A = require('../lib/agents/grok').chat;
  const text = lines(
    { type: 'system', content: 'sys' },
    { type: 'user', content: [{ type: 'text', text: '<user_query>\n修一下\n</user_query>' }], prompt_index: 0 },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: '先看看' }] },
    { type: 'assistant', content: '', tool_calls: [{ id: 'c1', name: 'run_terminal_command', arguments: J({ command: 'uptime', description: '看运行时间' }) }] },
    { type: 'tool_result', tool_call_id: 'c1', content: 'up 3 days' },
    { type: 'assistant', content: '好了' },
  );
  const items = A.parse(text, { off: 100 });
  const tool = by(items, 'c1');
  ok(items[0].k === 'user' && items[0].t === '修一下' && items[1].k === 'think' && tool?.cmd === 'uptime' && tool.st === 'ok' && tool.out === 'up 3 days' && items.at(-1).t === '好了',
    'Grok：你说的话、思考、工具 (按 tool_call_id 对上结果)、回答: ' + J(items.map((x) => x.k)));
  ok(items[0].id.startsWith('g') && +items[0].id.slice(1) > 100, 'Grok：没有自带编号的按在文件里的位置编号 (往前翻也不重号): ' + items[0].id);
}

// ---- Codex (rollout)
{
  const A = require('../lib/agents/codex').chat;
  const text = lines(
    { type: 'session_meta', payload: { id: 'x', cwd: '/srv/c' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>…</environment_context>' }] } },
    { type: 'event_msg', payload: { type: 'user_message', message: '写个测试' } },
    { type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: '想想' }] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: J({ command: ['bash', '-lc', 'ls'] }), call_id: 'k1' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'k1', output: J({ output: 'a.txt\n', metadata: { exit_code: 0 } }) } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'k2', input: '*** Begin Patch\n*** Update File: a.txt\n@@\n-old\n+new\n*** End Patch' } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'k2', output: 'Done' } },
    { type: 'response_item', payload: { type: 'function_call', name: 'update_plan', arguments: J({ plan: [{ step: '写', status: 'completed' }] }), call_id: 'k3' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '写好了' }] } },
    { type: 'event_msg', payload: { type: 'agent_message', message: '写好了' } },
    { type: 'event_msg', payload: { type: 'task_complete' } },
    { type: 'event_msg', payload: { type: 'turn_aborted' } },
  );
  const items = A.parse(text, { off: 0 });
  const ks = items.map((x) => x.k).join(',');
  const sh = by(items, 'k1'), pa = by(items, 'k2'), pl = by(items, 'k3');
  ok(items.filter((x) => x.k === 'user').length === 1 && items.find((x) => x.k === 'user').t === '写个测试', 'Codex：你说的话只认 user_message (不认夹着环境说明的 response_item): ' + ks);
  ok(sh?.cmd === 'bash -lc ls' && sh.out === 'a.txt\n' && sh.st === 'ok', 'Codex：shell 命令和输出 (output 是 JSON 时取 output): ' + J(sh));
  ok(pa?.path === 'a.txt' && J(pa.diff?.[0]?.l) === J(['-old', '+new']), 'Codex：apply_patch 拆成改动: ' + J(pa?.diff));
  ok(pl?.todos?.[0]?.t === '写', 'Codex：update_plan 当待办');
  ok(items.filter((x) => x.k === 'text').length === 1 && items.some((x) => x.k === 'done') && items.some((x) => x.sub === 'stop'), 'Codex：回答一条 (agent_message 不重复)、做完、打断');
}

// ---- pi
{
  const A = require('../lib/agents/pi').chat;
  const text = lines(
    { type: 'session', id: 'S', cwd: '/srv/pi' },
    { type: 'message', id: 'u', message: { role: 'user', content: [{ type: 'text', text: '打个招呼' }] } },
    { type: 'message', id: 'a', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '嗯' }, { type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'echo hi' } }] } },
    { type: 'message', id: 'r', message: { role: 'toolResult', toolCallId: 't1', toolName: 'bash', content: [{ type: 'text', text: 'hi' }], isError: false } },
    { type: 'message', id: 'b', message: { role: 'assistant', content: [{ type: 'text', text: '你好' }], stopReason: 'stop' } },
    { type: 'compaction', id: 'c', summary: '摘要' },
  );
  const items = A.parse(text, { off: 0 });
  const t = by(items, 't1');
  ok(by(items, 'u')?.t === '打个招呼' && by(items, 'a.0')?.k === 'think' && t?.cmd === 'echo hi' && t.out === 'hi' && t.st === 'ok' && by(items, 'b.0')?.t === '你好' && by(items, 'c')?.sub === 'compact',
    'pi：你说的话、思考、工具 (toolResult 对上)、回答、压缩: ' + J(items.map((x) => [x.id, x.k])));
}

// ---- Antigravity (同 test/agentsess 的格式)
{
  const A = require('../lib/agents/antigravity').chat;
  const text = lines(
    { step_index: 0, source: 'SYSTEM', type: 'CONVERSATION_HISTORY' },
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n执行 echo 测试\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>' },
    { step_index: 2, source: 'MODEL', type: 'RUN_COMMAND', status: 'DONE', content: 'echo 测试\n测试' },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '好的' },
    { step_index: 4, source: 'SYSTEM', type: 'CHECKPOINT', content: 'summary' },
  );
  const items = A.parse(text, { off: 0 });
  ok(J(items.map((x) => x.k)) === J(['user', 'tool', 'text', 'sys']) && items[0].t === '执行 echo 测试' && items[1].name === '执行命令' && items[2].t === '好的',
    'Antigravity：你说的话 (<USER_REQUEST> 里的)、执行命令、回答、检查点: ' + J(items.map((x) => [x.k, x.t || x.name])));
}

// ---- OpenCode (数据库读出来的消息，同历史视图)
{
  const { chatItems } = require('../lib/agents/opencode')._test;
  const items = chatItems([
    { role: 'user', parts: [{ type: 'text', text: '改代码' }] },
    { role: 'assistant', parts: [{ type: 'reasoning', text: '想' }, { type: 'tool', tool: 'edit', input: { filePath: '/a.ts', oldString: 'a', newString: 'b' }, title: 'a.ts', output: '' },
      { type: 'tool', tool: 'bash', input: { command: 'npm test' }, output: 'ok' }, { type: 'text', text: '好了' }] },
  ]);
  ok(J(items.map((x) => x.k)) === J(['user', 'think', 'tool', 'tool', 'text']) && items[2].path === '/a.ts' && J(items[2].diff[0].l) === J(['-a', '+b']) && items[3].cmd === 'npm test' && items[3].out === 'ok',
    'OpenCode：你说的话、思考、改文件 (改动)、命令 (输出)、回答: ' + J(items.map((x) => x.id)));
}

// ---- 共用：太长的输出截短，补丁按文件拆
{
  const C = require('../lib/agents/chat');
  const long = C.clip('x'.repeat(10000));
  ok(long.length < 6100 && /省略 \d+ 字/.test(long), '太长的输出留开头结尾，中间写省略了多少');
  const files = C.patchFiles('*** Begin Patch\n*** Add File: n.txt\n+hello\n*** Update File: o.txt\n@@ -3,2 +3,2 @@\n a\n-b\n+c\n*** End Patch');
  ok(files.length === 2 && files[0].path === 'n.txt' && files[1].diff[0].os === 3 && J(files[1].diff[0].l) === J([' a', '-b', '+c']), '补丁按文件拆、带行号: ' + J(files));
}

// ---- 服务端跟读会话文件 (lib/session/chat.js，v1.87.1)：主机上 tail 送来的一块块拼成整行 (长行不每块都整个重拼)、
// 内存里条目到上限丢掉最早的、往前翻读出错 / 正在读的时候来要的都回一声 (以前不回，网页往上翻再也不读)
{
  const sftpMod = require('../lib/sftp');
  sftpMod.sftpOf = async (s) => s.fakeSftp; // lib/session/chat.js 载入时取 sftpOf，要在 require 它之前换掉
  const SessionChat = require('../lib/session/chat');
  const { EventEmitter } = require('events');
  const base = { isSidechain: false, cwd: '/srv/p', sessionId: 'S11', version: '2.1.332' };
  const uLine = (id, t) => J({ ...base, type: 'user', uuid: id, message: { role: 'user', content: t }, origin: { kind: 'human' } }) + '\n';
  const aLine = (id, t) => J({ ...base, type: 'assistant', uuid: id, message: { id: 'm' + id, role: 'assistant', content: [{ type: 'text', text: t }] } }) + '\n';
  const feed = (o = {}) => ({ key: 'claude|S11', agent: 'claude', file: '/srv/p/S11.jsonl', end: 0, begin: 0, items: [], pos: new Map(), st: {}, fresh: false,
    conv: { agent: 'claude', sid: 'S11', title: '', live: true }, id: 'f1', seq: 0, vers: new Map(), ...o });
  const sock = (on = true) => ({ chatOn: on, readyState: 1, OPEN: 1, got: [] });
  const sess = (f, sftp) => Object.assign(Object.create(SessionChat.prototype), { chatFeed: f, clients: new Set(), fakeSftp: sftp, status: 'connected',
    sendTo: (ws, o) => ws.got.push(o) });

  // 主机上 tail 送来的：一行 24MB (带截图的那种) 分 1536 块送来，最后一块带着换行和下一行的开头。
    // 拼一次 (新) 在测试机上 78ms；以前每块都整个重拼、从头找换行，3.3 秒
  {
    const f = feed();
    const s = sess(f);
    const ch = Object.assign(new EventEmitter(), { close() {} });
    s.ssh = { exec: (cmd, cb) => cb(null, ch) };
    s.chatTail(null, f);
    const big = uLine('u1', '截图' + 'x'.repeat(24 << 20)), next = aLine('a1', '看到了');
    const all = Buffer.from(big + next);
    const cut = Buffer.byteLength(big) + 20; // 第二行开头 20 个字节跟着第一行的最后一块来
    const t0 = Date.now();
    for (let at = 0; at < cut; at += 16384) ch.emit('data', all.subarray(at, Math.min(cut, at + 16384)));
    const ms = Date.now() - t0;
    const after1 = f.items.map((x) => x.id);
    ch.emit('data', all.subarray(cut));
    ok(J(after1) === J(['u1']) && f.items.length === 2 && f.items[1].k === 'text' && f.end === all.length && f.st.off === Buffer.byteLength(big) && ms < 1000,
      `服务端：主机上 tail 一块块送来的长行 (24MB、1536 块) 1 秒内拼成整行，下一行半截先留着 (${ms}ms): ` + J({ after1, n: f.items.length, end: f.end, len: all.length, off: f.st.off }));
  }

  // 内存里超过 8000 条 (多 500 条再收)：丢掉最早的，前面没有了 (begin 0)；版本号、位置跟着；OpenCode (没有 file) 不收
  {
    const f = feed({ begin: 4096 });
    const s = sess(f);
    s.chatMerge(f, Array.from({ length: 8501 }, (_, i) => ({ id: 'i' + i, k: 'text', t: String(i) })));
    const okPos = f.items.every((it, k) => f.pos.get(it.id) === k);
    ok(f.items.length === 8000 && f.items[0].id === 'i501' && f.begin === 0 && f.vers.size === 8000 && !f.vers.has('i0') && okPos,
      '服务端：对话一直往后加超过 8000 条，丢掉最早的 501 条，前面算没有了: ' + J({ n: f.items.length, first: f.items[0].id, begin: f.begin, vers: f.vers.size, okPos }));
    const g = feed({ file: undefined });
    sess(g).chatMerge(g, Array.from({ length: 8600 }, (_, i) => ({ id: 'o' + i, k: 'text', t: '' })));
    ok(g.items.length === 8600, 'OpenCode (读数据库，每次给全部条目) 不收: ' + g.items.length);
  }

  // 往上翻要更早的：读出错回「这次没读到、前面还有」(以前回「前面没有了」)；正在读的时候又来要的 (别的网页)，读出错也回它一声 (以前不回)；
  // 读到了发给所有在看的
  pendingChecks.push((async () => {
    const bad = { open: (fl, m, cb) => setTimeout(() => cb(new Error('No such file')), 30), read() {}, close: (h, cb) => cb && cb() };
    const f = feed({ begin: 5000, end: 9000, items: [{ id: 'a', k: 'text', t: '' }], pos: new Map([['a', 0]]) });
    const s = sess(f, bad);
    const w1 = sock(), w2 = sock();
    s.clients.add(w1); s.clients.add(w2);
    await Promise.all([s.chatMore(w1, 'a'), s.chatMore(w2, 'a')]);
    const r1 = w1.got.map((o) => o.more), r2 = w2.got.map((o) => o.more);
    ok(J(r1) === '[true]' && J(r2) === '[true]' && w1.got[0].older.length === 0 && !f.loadingOlder && !f.olderWait,
      '服务端：往上翻读出错，要的网页和正在读时又来要的网页都回「前面还有」各一次: ' + J({ r1, r2 }));
    // 读得到：两个网页都收到读到的那段 (各一次)
    const text = uLine('u0', '更早的一句') + aLine('a0', '更早的回答');
    const buf = Buffer.from('x'.repeat(100) + '\n' + text);
    const good = { open: (fl, m, cb) => setTimeout(() => cb(null, 1), 30), read: (h, b, off, len, pos, cb) => { const n = buf.copy(b, off, pos, Math.min(buf.length, pos + len)); cb(null, n); }, close: (h, cb) => cb && cb() };
    const g = feed({ begin: buf.length, end: buf.length, items: [{ id: 'a', k: 'text', t: '' }], pos: new Map([['a', 0]]) });
    const s2 = sess(g, good);
    const v1 = sock(), v2 = sock();
    s2.clients.add(v1); s2.clients.add(v2);
    await Promise.all([s2.chatMore(v1, 'a'), s2.chatMore(v2, 'a')]);
    const ids = (w) => w.got.map((o) => (o.older || []).map((x) => x.id).join(','));
    ok(J(ids(v1)) === J(["u0,a0"]) && J(ids(v2)) === J(["u0,a0"]) && g.begin === 0 && g.items[0].id === 'u0',
      '服务端：往上翻读到了，两个网页各收到一次读到的: ' + J({ v1: ids(v1), v2: ids(v2), begin: g.begin }));
  })());
}
