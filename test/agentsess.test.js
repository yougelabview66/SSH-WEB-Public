'use strict';
// Agent 会话历史：「⋯ 更多 → 会话历史」列出目标主机上 Claude Code / Grok / Codex / Antigravity / OpenCode 以前的会话 (标题、第一句话、目录、时间)，
// 打字筛选、回车搜全部内容，「继续」在当前终端执行恢复命令 (cd 到原来的目录 && claude --resume <id>)，「复制」复制命令。
// 模拟的 SSH 服务器收到命令就在本机用 sh 真的跑 (HOME 指向放着各家会话文件的临时目录)，测的是真的脚本
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { Server } = require('ssh2');
const { BASE, ok, wait, run, launch, shot, hostKey, addHost, devices } = require('./helpers');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-as-')));
const put = (f, text, ageMin) => {
  const p = path.join(home, f);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  const t = Date.now() / 1000 - ageMin * 60;
  fs.utimesSync(p, t, t);
};
const J = (o) => JSON.stringify(o);
const CWD = "/srv/my proj's";
// Claude：自动起的标题、/rename 起的名字、只有命令没说过话的 (不列)、子 Agent 的 (更深一层，不列)
put('.claude/projects/-srv-my-proj/11111111-1111-1111-1111-111111111111.jsonl', [
  J({ type: 'user', message: { role: 'user', content: '<local-command-caveat>Caveat: ...</local-command-caveat>' }, isMeta: true, cwd: CWD }),
  J({ type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name>' }, cwd: CWD }),
  J({ type: 'user', message: { role: 'user', content: '修复登录页的样式 "引号" 问题' }, cwd: CWD, sessionId: '11111111-1111-1111-1111-111111111111' }),
  J({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '改好了，用到了 zebra-unique-word' }] }, cwd: CWD }),
  J({ type: 'ai-title', aiTitle: '旧标题' }),
  J({ type: 'ai-title', aiTitle: '登录页样式修复' }),
].join('\n') + '\n', 30);
put('.claude/projects/-srv-other/22222222-2222-2222-2222-222222222222.jsonl', [
  J({ type: 'user', message: { role: 'user', content: '第二个会话' }, cwd: '/srv/other' }),
  J({ type: 'ai-title', aiTitle: '自动标题' }),
  J({ type: 'custom-title', customTitle: '我起的名字' }),
].join('\n') + '\n', 10);
put('.claude/projects/-srv-other/33333333-3333-3333-3333-333333333333.jsonl', J({ type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name>' }, cwd: '/srv/other' }) + '\n', 5);
put('.claude/projects/-srv-other/22222222-2222-2222-2222-222222222222/subagents/agent-a1.jsonl', J({ type: 'user', message: { role: 'user', content: '子 Agent' } }) + '\n', 1);
// Grok
put('.grok/sessions/%2Fsrv%2Fg/0198a-grok-id/summary.json', J({ info: { id: '0198a-grok-id', cwd: '/srv/g' }, generated_title: 'Grok 修 bug', updated_at: '2026-10-20T10:00:00Z' }), 20);
// 系统提示里也提到 <user_query>：只认内容以它开头的 (实测 Grok 1.0.70 的格式：text 里带换行，有 prompt_index)
put('.grok/sessions/%2Fsrv%2Fg/0198a-grok-id/chat_history.jsonl', [J({ type: 'system', content: 'The user message is wrapped in a <user_query> tag. <dangerous_actions> ...' }),
  J({ type: 'user', content: '<user_info>os</user_info>' }), J({ type: 'user', content: [{ type: 'text', text: '<user_query>\n帮我修复 Grok 那边的问题\n</user_query>' }], prompt_index: 0 })].join('\n') + '\n', 20);
// 开了没说过话就退出的：不列
put('.grok/sessions/%2Fsrv%2Fg/0198b-empty/summary.json', J({ info: { id: '0198b-empty', cwd: '/srv/g' } }), 19);
put('.grok/sessions/%2Fsrv%2Fg/0198b-empty/chat_history.jsonl', J({ type: 'system', content: 'mentions <user_query> here' }) + '\n', 19);
// Codex
put('.codex/sessions/2026/10/20/rollout-2026-10-20T10-00-00-0199b3c4-aaaa-bbbb-cccc-123456789abc.jsonl', [
  J({ timestamp: '2026-10-20T10:00:00Z', type: 'session_meta', payload: { id: '0199b3c4-aaaa-bbbb-cccc-123456789abc', cwd: '/srv/c', base_instructions: { text: 'x'.repeat(5000) } } }),
  J({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>...</environment_context>' }] } }),
  J({ type: 'event_msg', payload: { type: 'user_message', message: 'Codex 帮我写测试' } }),
].join('\n') + '\n', 40);
put('.codex/session_index.jsonl', J({ id: '0199b3c4-aaaa-bbbb-cccc-123456789abc', thread_name: 'Codex 写测试' }) + '\n', 40);
// Codex 新版 (实测 0.166)：没有 user_message，你说的话在 item_completed 的 UserMessage 里
put('.codex/sessions/2026/11/01/rollout-2026-11-01T17-59-08-01a199fb-56a9-7962-9e6f-32a31aafc584.jsonl', [
  J({ timestamp: '2026-11-02T01:59:09Z', ordinal: 0, type: 'session_meta', payload: { session_id: '01a199fb-56a9-7962-9e6f-32a31aafc584', id: '01a199fb-56a9-7962-9e6f-32a31aafc584', cwd: '/srv/c2' } }),
  J({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>...</environment_context>' }] } }),
  J({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: '新版 Codex 你好', text_elements: [] }] } } }),
].join('\n') + '\n', 35);
// Antigravity CLI (agy)：brain/<对话号>/.system_generated/logs/transcript.jsonl；索引 history.jsonl 给目录 (和压缩掉的第一句话)；子 Agent 不列
const AGY = '.gemini/antigravity-cli';
put(`${AGY}/brain/aaaa1111-0000-4000-8000-000000000001/.system_generated/logs/transcript.jsonl`, [
  J({ step_index: 0, source: 'SYSTEM', type: 'CONVERSATION_HISTORY' }),
  J({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nagy 帮我修登录页\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>' }),
].join('\n') + '\n', 46);
put(`${AGY}/brain/bbbb2222-0000-4000-8000-000000000002/.system_generated/logs/transcript.jsonl`, J({ step_index: 40, source: 'SYSTEM', type: 'CHECKPOINT', content: 'summary' }) + '\n', 47);
put(`${AGY}/brain/cccc3333-0000-4000-8000-000000000003/.system_generated/logs/transcript.jsonl`, J({ type: 'SYSTEM_MESSAGE', content: '<subagent_reminder>id: aaaa1111</subagent_reminder>' }) + '\n', 45);
// agy 1.4.12 实测：索引里没有 conversationId，按第一句话的时间 (created_at) 对；标题在 annotations/<对话号>.pbtxt (中文是八进制转义)；
// cache/last_conversations.json 是「目录 → 最近一个对话」
put(`${AGY}/brain/dddd4444-0000-4000-8000-000000000004/.system_generated/logs/transcript.jsonl`, [
  J({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-02T05:54:01Z', content: '<USER_REQUEST>\n用终端执行命令 echo 测试\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x\n</ADDITIONAL_METADATA>' }),
  J({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '好的' }),
].join('\n') + '\n', 44);
put(`${AGY}/annotations/dddd4444-0000-4000-8000-000000000004.pbtxt`, 'title:"\\346\\211\\247\\350\\241\\214 echo \\"\\346\\265\\213\\350\\257\\225\\""', 44);
put(`${AGY}/brain/eeee5555-0000-4000-8000-000000000005/.system_generated/logs/transcript.jsonl`,
  J({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-10-01T00:00:00Z', content: '<USER_REQUEST>\n索引里找不到的\n</USER_REQUEST>' }) + '\n', 43);
put(`${AGY}/cache/last_conversations.json`, '{\n  "/srv/last": "eeee5555-0000-4000-8000-000000000005"\n}', 43);
put(`${AGY}/history.jsonl`, [
  J({ display: 'agy 帮我修登录页', timestamp: 1, workspace: '/srv/agy', conversationId: 'aaaa1111-0000-4000-8000-000000000001' }),
  J({ display: '压缩前的第一句', timestamp: 2, workspace: '/srv/agy2', conversationId: 'bbbb2222-0000-4000-8000-000000000002' }),
  J({ display: '别的对话里同一时间说的', timestamp: Date.parse('2026-11-02T05:54:05Z'), workspace: '/srv/wrong' }),
  J({ display: '用终端执行命令 echo 测试', timestamp: Date.parse('2026-11-02T05:54:00.976Z'), workspace: '/srv/agy3' }),
].join('\n') + '\n', 45);
// OpenCode：子会话 (有 parentID) 不列
put('.local/share/opencode/storage/session/proj1/ses_main1.json', J({ id: 'ses_main1', title: 'OpenCode 会话', directory: '/srv/oc', time: { created: 1, updated: 2 } }), 60);
put('.local/share/opencode/storage/session/proj1/ses_kid1.json', J({ id: 'ses_kid1', parentID: 'ses_main1', title: '子会话', directory: '/srv/oc' }), 59);
// OpenCode 新版 (实测 1.19.5)：SQLite 数据库 opencode.db (session / message / part)，用主机上的 python3 读
require('child_process').execFileSync('python3', ['-I', '-c', `
import sqlite3, json, sys
c = sqlite3.connect(sys.argv[1])
c.executescript('''create table session (id text primary key, project_id text, parent_id text, slug text, directory text, title text, version text, time_created integer, time_updated integer, time_archived integer);
create table message (id text primary key, session_id text, time_created integer, time_updated integer, data text);
create table part (id text primary key, message_id text, session_id text, time_created integer, time_updated integer, data text);''')
c.execute("insert into session values ('ses_db1','global',null,'s','/srv/ocdb','数据库里的会话','1',1,1793600000000,null)")
c.execute("insert into session values ('ses_dbkid','global','ses_db1','s','/srv/ocdb','子会话','1',1,1793600000001,null)")
c.execute("insert into message values ('m1','ses_db1',1,1,?)", (json.dumps({'role': 'user'}),))
c.execute("insert into part values ('p0','m1','ses_db1',1,1,?)", (json.dumps({'type': 'text', 'text': '系统加的', 'synthetic': True}),))
c.execute("insert into part values ('p1','m1','ses_db1',2,2,?)", (json.dumps({'type': 'text', 'text': '新版 OpenCode 帮我改代码'}, ensure_ascii=False),))
c.execute("insert into message values ('m2','ses_db1',3,3,?)", (json.dumps({'role': 'assistant'}),))
c.execute("insert into part values ('p2','m2','ses_db1',4,4,?)", (json.dumps({'type': 'text', 'text': '改好了 NEEDLE-OC'}),))
c.commit()
`, path.join(home, '.local/share/opencode/opencode.db')]);
// pi：~/.pi/agent/sessions/--<目录>--/<时间>_<id>.jsonl；第一行 session 给 id 和目录，名字是最后一条 session_info (格式照 pi 1.4.0 真实文件)
const PI = '.pi/agent/sessions/--srv-pi--';
put(`${PI}/2026-11-02T05-45-23-290Z_01a19aca-7a59-7439-81e4-edc2763b9dde.jsonl`, [
  J({ type: 'session', version: 3, id: '01a19aca-7a59-7439-81e4-edc2763b9dde', timestamp: '2026-11-02T05:45:23.290Z', cwd: '/srv/pi' }),
  J({ type: 'model_change', id: '6bd306cb', parentId: null, provider: 'fake', modelId: 'fake-1' }),
  J({ type: 'message', id: '20c3b1d0', parentId: '6bd306cb', message: { role: 'system', content: '', sections: { preamble: 'You are an expert coding assistant... {"role":"user"}' } } }),
  J({ type: 'message', id: 'be695751', parentId: '20c3b1d0', message: { role: 'user', content: [{ type: 'text', text: 'pi 帮我打个招呼' }], timestamp: 1 } }),
  J({ type: 'session_info', id: 'k1', parentId: 'be695751', name: '旧名字' }),
  J({ type: 'session_info', id: 'k2', parentId: 'k1', name: '打招呼测试' }),
].join('\n') + '\n', 48);
// 第一句话特别长 (超过一行读的上限，JSON 截断了)、content 是字符串的旧写法
put('.pi/agent/sessions/--srv-pi2--/2026-11-01T01-00-00-000Z_02b2c3d4-0000-4000-8000-000000000002.jsonl', [
  J({ type: 'session', version: 3, id: '02b2c3d4-0000-4000-8000-000000000002', cwd: '/srv/pi2' }),
  J({ type: 'message', id: 'a1', parentId: null, message: { role: 'user', content: '很长的需求\n' + '字'.repeat(30000) } }),
].join('\n') + '\n', 49);

let got = '';
let shellSt = null; // 模拟主机的终端：往屏幕上写字 (假装里面跑着某个 Agent)
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => {
    const s = acc();
    s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
    s.on('shell', (a) => { const st = a(); shellSt = st; st.write('$ '); st.on('data', (d) => { got += d; }); });
    s.on('exec', (a, r, info) => {
      const ch = a();
      if (info.command.includes('hook.log') || info.command === 'sh') return; // 读钩子事件、常驻通道：不管
      // 像 OpenSSH：命令交给用户的 shell (sh -c) 执行
      const p = execFile('sh', ['-c', info.command], { env: { HOME: home, PATH: process.env.PATH }, encoding: 'buffer', maxBuffer: 1 << 26 }, () => {});
      p.stdout.on('data', (d) => ch.write(d));
      p.on('close', (code) => { ch.exit(code || 0); ch.end(); });
    });
  }));
}).listen(2296, '127.0.0.1');

run(async () => {
  await addHost('AS', 2296);
  const browser = await launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const p = await ctx.newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  const dialogs = []; p.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
  await p.locator('.host', { hasText: 'AS' }).first().click(); await p.waitForSelector('.tab.active .dot.ok'); await wait(800);
  const sid = (await (await fetch(BASE + '/api/sessions')).json())[0].id;
  const api = (agent, q) => fetch(BASE + '/api/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: J({ sid, agent, q }) }).then((r) => r.json());

  // ---- 接口：各家都读得出来
  let r = await api('claude');
  const c1 = r.sessions.find((x) => x.id.startsWith('1111')), c2 = r.sessions.find((x) => x.id.startsWith('2222'));
  ok(r.sessions.length === 2 && r.sessions[0] === c2, 'Claude：列出 2 个会话 (只有命令没说过话的、子 Agent 的不列)，最近的在前: ' + J(r.sessions.map((x) => x.id)));
  ok(c1.title === '登录页样式修复' && c1.prompt === '修复登录页的样式 "引号" 问题' && c1.cwd === CWD, 'Claude：标题用最新的自动标题，第一句话跳过命令和提示，取到目录: ' + J(c1));
  ok(c1.cmd === `cd '/srv/my proj'\\''s' && claude --resume 11111111-1111-1111-1111-111111111111`, 'Claude：恢复命令 cd 到原来的目录 (带引号也不出错) 再 claude --resume: ' + c1.cmd);
  ok(c2.title === '我起的名字', 'Claude：/rename 起的名字优先');
  r = await api('claude', 'ZEBRA-unique');
  ok(r.sessions.length === 1 && r.sessions[0].id.startsWith('1111'), '搜索：在全部内容里找 (回复里的字也算，不分大小写)');
  r = await api('grok');
  ok(r.sessions.length === 1 && r.sessions[0].title === 'Grok 修 bug' && r.sessions[0].prompt === '帮我修复 Grok 那边的问题' && r.sessions[0].cmd === "cd '/srv/g' && grok --resume 0198a-grok-id",
    'Grok：summary.json 的标题和目录，第一句话从 <user_query> 里取: ' + J(r.sessions[0]));
  r = await api('codex');
  const cx2 = r.sessions.shift();
  ok(cx2?.prompt === '新版 Codex 你好' && cx2.cmd === "cd '/srv/c2' && codex resume 01a199fb-56a9-7962-9e6f-32a31aafc584", 'Codex 新版：第一句话从 UserMessage 里取: ' + J(cx2));
  ok(r.sessions.length === 1 && r.sessions[0].title === 'Codex 写测试' && r.sessions[0].prompt === 'Codex 帮我写测试' && r.sessions[0].cmd === "cd '/srv/c' && codex resume 0199b3c4-aaaa-bbbb-cccc-123456789abc",
    'Codex：id 和目录在第一行，起的名字在 session_index，第一句话是 user_message: ' + J(r.sessions[0]));
  r = await api('antigravity');
  const agyNew = ['dddd', 'eeee'].map((k) => r.sessions.find((x) => x.id.startsWith(k)) || {});
  ok(agyNew[0].title === '执行 echo "测试"' && agyNew[0].prompt === '用终端执行命令 echo 测试' && agyNew[0].cwd === '/srv/agy3'
    && agyNew[1].cwd === '/srv/last' && agyNew[1].title === '',
  'Antigravity (1.4.12 实测格式)：索引没有对话号时按第一句话的时间和文字对出目录 (同一时间别的话不算)，标题从 annotations 里读 (中文八进制转义解得出)，last_conversations.json 也能给目录: ' + J(agyNew.map((x) => [x.title, x.prompt, x.cwd])));
  r.sessions = r.sessions.filter((x) => !/^(dddd|eeee)/.test(x.id));
  ok(r.sessions.length === 2 && r.sessions[0].prompt === 'agy 帮我修登录页' && r.sessions[0].cmd === "cd '/srv/agy' && agy --conversation aaaa1111-0000-4000-8000-000000000001"
    && r.sessions[1].prompt === '压缩前的第一句' && r.sessions[1].cwd === '/srv/agy2',
  'Antigravity：第一句话从 <USER_REQUEST> 里取 (压缩掉了就用索引的)，目录用索引的，子 Agent 不列: ' + J(r.sessions));
  const agyItems = require('../lib/agents/antigravity').sessions.items('/h/.gemini/antigravity-cli/brain/ID/.system_generated/logs/transcript.jsonl', 'ID');
  ok(J(agyItems) === J(['/h/.gemini/antigravity-cli/brain/ID', '/h/.gemini/antigravity-cli/conversations/ID.db', '/h/.gemini/antigravity-cli/conversations/ID.db-wal', '/h/.gemini/antigravity-cli/conversations/ID.db-shm']),
    'Antigravity 删除时移走：整个对话目录和 conversations/<对话号>.db: ' + J(agyItems));
  r = await api('gemini');
  ok(!!r.error, 'Gemini CLI 已去掉：当成不认识的 Agent');
  r = await api('opencode');
  const ocDb = r.sessions.find((x) => x.id === 'ses_db1');
  ok(ocDb && ocDb.title === '数据库里的会话' && ocDb.prompt === '新版 OpenCode 帮我改代码' && ocDb.cwd === '/srv/ocdb' && !r.sessions.some((x) => x.id === 'ses_dbkid'),
    'OpenCode 新版 (SQLite)：标题、第一句话 (系统加的不算)、目录，子会话不列: ' + J(ocDb));
  r.sessions = r.sessions.filter((x) => !x.id.startsWith('ses_db'));
  ok(r.sessions.length === 1 && r.sessions[0].title === 'OpenCode 会话' && r.sessions[0].cmd === "cd '/srv/oc' && opencode --session ses_main1", 'OpenCode 旧版 (JSON 文件)：标题和目录，子会话不列: ' + J(r.sessions));
  r = await api('opencode', 'needle-oc');
  ok(r.sessions.length === 1 && r.sessions[0].id === 'ses_db1', 'OpenCode 新版搜索：搜得到回复里的词 (英文不分大小写): ' + J(r.sessions.map((x) => x.id)));
  r = await api('pi');
  ok(r.sessions.length === 2 && r.sessions[0].title === '打招呼测试' && r.sessions[0].prompt === 'pi 帮我打个招呼'
    && r.sessions[0].cmd === "cd '/srv/pi' && pi --session 01a19aca-7a59-7439-81e4-edc2763b9dde"
    && r.sessions[1].prompt.startsWith('很长的需求 字字') && r.sessions[1].cwd === '/srv/pi2' && r.sessions[1].title === '',
  'pi：id 和目录在第一行，名字用最后一条 session_info，第一句话不会认成系统提示里的 "role":"user"，太长截断了也取得出来: ' + J(r.sessions.map((x) => [x.title, x.prompt.slice(0, 20), x.cwd, x.cmd])));
  r = await api('nope');
  ok(!!r.error, '不认识的 Agent：报错');

  // ---- 页面：「🕘 历史 → 💬 会话历史」(v1.86.0 起「⋯ 更多」里的「会话历史」弹窗去掉了)
  const openAS = async (pg, tap) => {
    if (tap) await pg.tap('#btnHistory'); else await pg.click('#btnHistory');
    await pg.waitForSelector('#history:not(.hidden)');
    if (tap) await pg.tap('#history .htabs [data-tab=agents]'); else await pg.click('#history .htabs [data-tab=agents]');
  };
  await openAS(p);
  await p.waitForSelector('#histAgents .as-row');
  const titles = () => p.$$eval('#histAgents .as-row .as-title', (xs) => xs.map((x) => x.textContent));
  ok(J(await titles()) === J(['我起的名字', '登录页样式修复']) && /最近 2 个会话/.test(await p.textContent('#histAgents .as-info')), '「🕘 历史 → 💬 会话历史」：默认 Claude，按最近列出来');
  const caps = await p.$$eval('#histAgents .as-row .as-meta .dp-name', (xs) => xs.map((x) => x.textContent));
  const tabTitle = await p.textContent('#tabs .tab.active .title');
  ok(caps.length === 0, '以前的对话 (没在命过名的标签里聊过)：不显示名字胶囊，不跟着现在的标签「' + tabTitle + '」: ' + J(caps));
  const btns = await p.$$eval('#histAgents .as-row .as-btns', (xs) => xs.map((x) => [...x.querySelectorAll('button')].map((b) => b.textContent).join(' ')));
  ok(btns.length === 2 && btns.every((b) => b === '继续 删除'), '只有「继续」「删除」(没有「复制」)，「继续」在左、「删除」在右 (同常驻会话选择框的「接上 删除」): ' + J(btns));
  await p.screenshot({ path: shot('agent-sessions.png') });
  await p.fill('#histAgents .as-search input', '登录'); await wait(200);
  ok(J(await titles()) === J(['登录页样式修复']), '打字：筛选列出来的 (标题、第一句话、目录)');
  await p.fill('#histAgents .as-search input', 'zebra'); await wait(200);
  ok(/回车/.test(await p.textContent('#histAgents .as-list')), '筛选不到：提示回车在全部内容里搜');
  await p.press('#histAgents .as-search input', 'Enter'); await wait(1500);
  ok(J(await titles()) === J(['登录页样式修复']) && /含「zebra」/.test(await p.textContent('#histAgents .as-info')), '回车：在全部会话内容里搜到');
  await p.fill('#histAgents .as-search input', '引号'); await p.click('#histAgents [data-a=search]'); await wait(1500);
  ok(J(await titles()) === J(['登录页样式修复']) && /含「引号」/.test(await p.textContent('#histAgents .as-info')), '点「搜索」按钮：同样在全部内容里搜');
  got = '';
  await p.click('#histAgents .as-row [data-a=resume]'); await wait(800);
  ok(dialogs.some((m) => m.includes(c1.cmd)) && got === c1.cmd + '\r' && !(await p.$('#history:not(.hidden)')), '「继续」：确认后在当前终端执行恢复命令，面板关掉: ' + J(got));
  // 换 Agent，记住选的
  await openAS(p); await p.waitForSelector('#histAgents .as-row');
  await p.click('#histAgents .as-tabs [data-agent=grok]'); await wait(1500);
  ok(J(await titles()) === J(['Grok 修 bug']), '切到 Grok：列出 Grok 的会话');
  await p.click('#histAgents .as-tabs [data-agent=codex]'); await wait(1500);
  ok(!/未实测/.test(await p.textContent('#histAgents .as-info')), '实测过的 Agent 不标「未实测」 (现在都实测过了)');
  await p.click('#histAgents .as-tabs [data-agent=grok]'); await wait(1000);
  await p.keyboard.press('Escape'); await wait(200);
  ok(!(await p.$('#history:not(.hidden)')), 'Esc 关掉');
  await openAS(p); await wait(1500);
  ok(await p.evaluate(() => document.querySelector('#histAgents .as-tabs .on')?.dataset.agent) === 'grok', '再打开：还是上次选的 Grok');
  // 标签里正在跑 Agent：打开时先切到它的选项卡 (屏幕最下面是 OpenCode 的「ctrl+p commands」)；自动切的不记，Agent 退出后又是上次点的
  await p.keyboard.press('Escape'); await wait(200);
  shellSt.write('\x1b[2J\x1b[H┃ 问点什么\x1b[999;1H  ctrl+p commands'); await wait(800);
  await openAS(p); await wait(1500);
  ok(await p.evaluate(() => document.querySelector('#histAgents .as-tabs .on')?.dataset.agent) === 'opencode', '标签里在跑 OpenCode：打开会话历史先切到 OpenCode');
  await p.keyboard.press('Escape'); await wait(200);
  shellSt.write('\x1b[2J\x1b[H$ '); await wait(800);
  await openAS(p); await wait(1500);
  ok(await p.evaluate(() => document.querySelector('#histAgents .as-tabs .on')?.dataset.agent) === 'grok', 'OpenCode 退出了：又是上次自己点的 Grok (自动切的没记住)');
  // 再打开：先显示上次读到的列表 (接口故意慢 1.5 秒)，后台刷新
  await p.keyboard.press('Escape'); await wait(200);
  await p.route('**/api/agent-sessions', async (rt) => { await new Promise((r) => setTimeout(r, 1500)); rt.continue(); });
  await openAS(p); await wait(300);
  const quick = await p.evaluate(() => ({ rows: document.querySelectorAll('#histAgents .as-row').length, info: document.querySelector('#histAgents .as-info').textContent }));
  ok(quick.rows === 1 && /正在刷新/.test(quick.info), '再打开：马上显示上次读到的会话，提示正在刷新: ' + J(quick));
  await wait(2500);
  ok(!/正在刷新/.test(await p.textContent('#histAgents .as-info')) && await p.locator('#histAgents .as-row').count() === 1, '刷新完：提示消失，列表换成新读到的');
  await p.unroute('**/api/agent-sessions');
  await p.keyboard.press('Escape');

  // ---- 「历史」面板里的「💬 会话历史」选项卡：同样的会话列表，「继续」后关掉历史面板
  await p.click('#btnHistory'); await wait(500);
  const tabs = await p.$$eval('#history .htabs button', (xs) => xs.map((x) => x.textContent.trim()));
  ok(J(tabs) === J(['★ 收藏', '🕘 历史', '💬 会话历史']), '历史面板：「🕘 历史」右边有「💬 会话历史」: ' + J(tabs));
  await p.click('#history .htabs [data-tab=agents]'); await p.waitForSelector('#histAgents .as-row');
  const hv = await p.evaluate(() => ({ list: getComputedStyle(document.getElementById('histList')).display, search: getComputedStyle(document.getElementById('histSearch')).display,
    titles: [...document.querySelectorAll('#histAgents .as-row .as-title')].map((x) => x.textContent) }));
  ok(hv.list === 'none' && hv.search === 'none' && J(hv.titles) === J(['Grok 修 bug']), '切到「💬 会话历史」：命令列表藏起来，显示 Agent 会话 (记得上次选的 Grok): ' + J(hv));
  await p.screenshot({ path: shot('history-agents.png') });
  await p.click('#histAgents .as-tabs [data-agent=claude]'); await p.waitForSelector('#histAgents .as-row'); await wait(500);
  got = ''; dialogs.length = 0;
  await p.click('#histAgents .as-row [data-a=resume] >> nth=1'); await wait(800);
  ok(got === c1.cmd + '\r' && await p.isHidden('#history'), '在历史面板里点「继续」：在终端执行恢复命令，历史面板关掉: ' + J(got));
  await p.click('#btnHistory'); await wait(500);
  ok(await p.evaluate(() => document.querySelector('#history .htabs .on')?.dataset.tab) === 'agents' && await p.isVisible('#histAgents'), '再打开历史面板：还在上次看的「💬 会话历史」(记住选项卡)');
  await p.reload(); await p.waitForSelector('.tab.active .dot.ok'); await wait(800);
  await p.click('#btnHistory'); await wait(500);
  ok(await p.evaluate(() => document.querySelector('#history .htabs .on')?.dataset.tab) === 'agents', '刷新页面后再打开：也还在「💬 会话历史」');
  await p.click('#history .htabs [data-tab=hist]'); await wait(300);
  ok(await p.isVisible('#histList') && await p.isVisible('#histSearch') && await p.isHidden('#histAgents'), '切回「🕘 历史」：命令列表回来了');
  await p.keyboard.press('Escape'); await wait(300);

  // ---- 手机：面板在屏幕里
  const m = await (await browser.newContext({ ...devices['Pixel 7'] })).newPage();
  m.on('pageerror', (e) => errors.push(e.message));
  await m.goto(BASE + '/'); await m.waitForSelector('#app:not(.hidden)'); await wait(1500);
  if (await m.isVisible('.term.active .owner-notice button')) { await m.tap('.term.active .owner-notice button'); await wait(800); }
  // ---- 手机：历史面板先显示，历史 / 收藏在后台读 (接口慢也不等)
  await m.route('**/api/history', async (rt) => { await new Promise((r) => setTimeout(r, 2000)); rt.continue(); });
  await m.tap('#btnHistory'); await wait(300);
  const early = await m.evaluate(() => ({ shown: getComputedStyle(document.getElementById('history')).display !== 'none', list: document.getElementById('histList').textContent }));
  ok(early.shown && /加载中/.test(early.list), '手机：历史接口慢，面板也马上出来，列表显示加载中: ' + J(early));
  await m.tap('#history .htabs [data-tab=agents]'); await wait(200);
  const ag = await m.evaluate(() => ({ rows: document.querySelectorAll('#histAgents .as-row').length, info: document.querySelector('#histAgents .as-info')?.textContent || '' }));
  ok(ag.rows > 0 || /正在/.test(ag.info), '手机：「💬 会话历史」不等历史接口，马上开始读: ' + J(ag));
  await m.tap('#history .htabs [data-tab=hist]'); await wait(200);
  ok(/加载中/.test(await m.textContent('#histList')), '手机：历史还没读到，「🕘 历史」也显示加载中');
  await wait(2200);
  ok(!/加载中/.test(await m.textContent('#histList')), '读到后：「🕘 历史」换成内容');
  await m.unroute('**/api/history');
  await m.tap('#histClose'); await wait(300);
  // 面板在屏幕里 (放在「接口慢」后面：先开过会话历史的话历史面板已经读过，测不到「加载中」)
  await openAS(m, true); await m.waitForSelector('#histAgents .as-row');
  const mb = await m.evaluate(() => { const c = document.querySelector('#history > .card').getBoundingClientRect(), b = document.querySelector('.as-row [data-a=resume]').getBoundingClientRect(); return { l: c.left, r: c.right, w: innerWidth, br: b.right }; });
  ok(mb.l >= 0 && mb.r <= mb.w && mb.br <= mb.r, '手机：面板和「继续」按钮都在屏幕里: ' + J(mb));
  await m.screenshot({ path: shot('agent-sessions-mobile.png') });
  await m.locator('#histClose').tap(); await wait(300);


  // ---- 手机：在一个标签上打开过历史面板，切到另一个标签再打开，面板还能出来 (以前带着 tab-away 一直藏着)
  await m.tap('#btnToggle'); await m.locator('.host', { hasText: 'AS' }).first().tap(); await m.waitForSelector('.tab.active .dot.ok'); await wait(800);
  await m.tap('#btnHistory'); await wait(300);
  await m.tap('#histClose'); await wait(300);
  await m.locator('.tab').first().tap(); await wait(500);
  if (await m.isVisible('.term.active .owner-notice button')) { await m.tap('.term.active .owner-notice button'); await wait(800); }
  await m.tap('#btnHistory'); await wait(300);
  ok(await m.isVisible('#history'), '手机：切到别的标签再打开历史面板，面板显示出来');
  await m.tap('#histClose'); await wait(300);
  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await browser.close();
  fs.rmSync(home, { recursive: true, force: true });
});
