'use strict';
// Agent 钩子通知 (Claude Code / Grok / Codex / Antigravity / OpenCode / pi)：钩子脚本 (sh) 把事件写成一行 JSON；在网页上安装 / 卸载 (原来的设置和自己的钩子都保留、有备份、
// 格式不对不动)；事件按标签交给会话 —— 状态以钩子为准，推送写具体内容，要权限时通知带「允许 / 拒绝」；
// 点了只在还是那一次、确认框还在时才发按键 (tmux 里直接发给事件所在的 pane)
// @env PUSH_ALLOW_ANY_ENDPOINT=true NODE_TLS_REJECT_UNAUTHORIZED=0
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { Server, utils: { sftp: { OPEN_MODE, STATUS_CODE } } } = require('ssh2');
const WebSocket = require('ws');
const { BASE, ok, wait, run, launch, shot, hostKey, addHost } = require('./helpers');
// 等测试这边的条件成立 (最多 ms 毫秒)
const until = async (fn, ms) => { for (const end = Date.now() + ms; !fn() && Date.now() < end;) await wait(100); };
const { HOOK_SH, HOOK_EVENTS, OPENCODE_PLUGIN, PI_EXTENSION, tomlSet, tomlUnset, TOML_MARK, jsonSet, jsonUnset } = require('../lib/hooks');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-hk-')));
const settingsF = path.join(home, '.claude', 'settings.json');

// ---- 模拟推送服务：收下推送内容，按 Web Push 标准 (aes128gcm) 解密看推了什么
const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-hkc-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
  '-keyout', path.join(certDir, 'k.pem'), '-out', path.join(certDir, 'c.pem')], { stdio: 'ignore' });
const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
const authSecret = crypto.randomBytes(16);
function decrypt(body) {
  const salt = body.subarray(0, 16), idlen = body[20], asPub = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPub]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdh.computeSecret(asPub), authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce); d.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  let i = pt.length - 1; while (i >= 0 && pt[i] === 0) i--; // 去掉填充 (最后一个非 0 字节是分隔符 0x02)
  return JSON.parse(pt.subarray(0, i).toString());
}
let pushed = [];
const pushSrv = https.createServer({ key: fs.readFileSync(path.join(certDir, 'k.pem')), cert: fs.readFileSync(path.join(certDir, 'c.pem')) }, (req, res) => {
  const chunks = []; req.on('data', (c) => chunks.push(c));
  req.on('end', () => { try { pushed.push(decrypt(Buffer.concat(chunks))); } catch (e) { pushed.push({ error: e.message }); } res.writeHead(201); res.end(); });
}).listen(0, '127.0.0.1');
fs.rmSync(certDir, { recursive: true, force: true });

// ---- 模拟 SSH 服务器：shell (记下输入) + SFTP (相对路径在 home 下) + exec (tail -F 读事件、常驻 sh 执行脚本)
let got = '', shellSt = null, tailCh = null, scripts = [], nextCode = 0;
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => {
    const s = acc();
    s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
    s.on('shell', (a) => { shellSt = a(); shellSt.write('$ '); shellSt.on('data', (d) => { got += d; }); });
    s.on('exec', (a, r, info) => {
      const ch = a();
      if (info.command.includes('tail -n 0 -F')) { // 先报装没装钩子 (有没有 ~/.ssh-web/hook.sh)，再一直开着
        tailCh = ch; tailCh.cmd = info.command;
        ch.write(fs.existsSync(path.join(home, '.ssh-web/hook.sh')) ? 'SSHWEB_HOOKS=1\n' : 'SSHWEB_HOOKS=0\n');
        return;
      }
      if (info.command === 'sh') { // 常驻通道：每段脚本跑完回结束标记和退出码
        ch.on('data', (d) => {
          const m = /printf '\\n%s %s\\n' '(__SSHWEB_[0-9a-f]+__)'/.exec(String(d));
          if (m) { scripts.push(String(d)); ch.write(`\n${m[1]} ${nextCode}\n`); }
        });
        return;
      }
      scripts.push(info.command); ch.exit(nextCode); ch.end();
    });
    s.on('sftp', (accept) => {
      const sf = accept();
      const hs = new Map(); let next = 1;
      const abs = (p) => path.resolve(home, p);
      const handle = (v) => { const h = Buffer.alloc(4); h.writeUInt32BE(next); hs.set(next++, v); return h; };
      const get = (h) => hs.get(h.readUInt32BE());
      const okr = (id) => sf.status(id, STATUS_CODE.OK);
      const err = (id, e) => sf.status(id, e && e.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE);
      const attrs = (st) => ({ mode: st.mode, uid: st.uid, gid: st.gid, size: st.size, atime: st.atimeMs / 1000 | 0, mtime: st.mtimeMs / 1000 | 0 });
      const fsFlags = (f) => (f & OPEN_MODE.READ && f & OPEN_MODE.WRITE ? fs.constants.O_RDWR : f & OPEN_MODE.WRITE ? fs.constants.O_WRONLY : fs.constants.O_RDONLY)
        | (f & OPEN_MODE.CREAT ? fs.constants.O_CREAT : 0) | (f & OPEN_MODE.TRUNC ? fs.constants.O_TRUNC : 0) | (f & OPEN_MODE.EXCL ? fs.constants.O_EXCL : 0);
      sf.on('REALPATH', (id, p) => { const r = abs(p); sf.name(id, [{ filename: r, longname: r, attrs: {} }]); });
      sf.on('STAT', (id, p) => { try { sf.attrs(id, attrs(fs.statSync(abs(p)))); } catch (e) { err(id, e); } });
      sf.on('LSTAT', (id, p) => { try { sf.attrs(id, attrs(fs.lstatSync(abs(p)))); } catch (e) { err(id, e); } });
      sf.on('FSTAT', (id, h) => { try { sf.attrs(id, attrs(fs.fstatSync(get(h).fd))); } catch (e) { err(id, e); } });
      sf.on('MKDIR', (id, p) => { try { fs.mkdirSync(abs(p)); okr(id); } catch (e) { err(id, e); } });
      sf.on('OPEN', (id, p, flags, a) => { try { sf.handle(id, handle({ fd: fs.openSync(abs(p), fsFlags(flags), a && a.mode ? a.mode & 0o777 : 0o644) })); } catch (e) { err(id, e); } });
      sf.on('READ', (id, h, off, len) => { const buf = Buffer.alloc(len); const n = fs.readSync(get(h).fd, buf, 0, len, off); if (!n) return sf.status(id, STATUS_CODE.EOF); sf.data(id, buf.subarray(0, n)); });
      sf.on('WRITE', (id, h, off, data) => { try { fs.writeSync(get(h).fd, data, 0, data.length, off); okr(id); } catch (e) { err(id, e); } });
      sf.on('CLOSE', (id, h) => { const f = get(h); if (f && f.fd != null) fs.closeSync(f.fd); hs.delete(h.readUInt32BE()); okr(id); });
      sf.on('RENAME', (id, a, b) => { if (fs.existsSync(abs(b))) return err(id); try { fs.renameSync(abs(a), abs(b)); okr(id); } catch (e) { err(id, e); } });
      sf.on('REMOVE', (id, p) => { try { fs.unlinkSync(abs(p)); okr(id); } catch (e) { err(id, e); } });
      sf.on('SETSTAT', (id, p, a) => { try { if (a.mode !== undefined) fs.chmodSync(abs(p), a.mode & 0o777); okr(id); } catch (e) { err(id, e); } });
    });
  }));
}).listen(2293, '127.0.0.1');

const J = (m, u, b) => fetch(BASE + u, { method: m, headers: { 'content-type': 'application/json' }, body: b && JSON.stringify(b) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
const ours = (st) => HOOK_EVENTS.map(([ev]) => (st.hooks?.[ev] || []).reduce((n, g) => n + (g.hooks || []).filter((h) => String(h.command).includes('.ssh-web/hook.sh')).length, 0));

run(async () => {
  // ---- 1. 钩子脚本本身：在本机用 sh 跑，输出一行能解析的 JSON，什么都不打印，退出码 0
  const sh = path.join(home, 'hook-test.sh'); fs.writeFileSync(sh, HOOK_SH);
  const fakeHome = path.join(home, 'fakehome'); fs.mkdirSync(fakeHome);
  const runHook = (json, env) => execFileSync('sh', [sh], { input: json, env: { HOME: fakeHome, PATH: '/usr/bin:/bin', ...env } }).toString();
  const out1 = runHook('{"hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"echo \\"hi\\" && ls C:\\\\tmp"}}', { LC_SSHWEB: 'tab-1' });
  const out2 = runHook('{\n  "hook_event_name": "Stop",\n  "last_assistant_message": "第一行\\n第二行"\n}', { LC_SSHWEB: 'tab-1' });
  const lines = fs.readFileSync(path.join(fakeHome, '.cache/ssh-web/hook.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  ok(out1 === '' && out2 === '' && lines.length === 2, '钩子脚本：不往外打印 (Claude Code 不会把它当成内容)，每个事件写一行');
  ok(lines[0].tabs === 'tab-1' && lines[0].hook_event_name === 'PermissionRequest' && lines[0].tool_name === 'Bash' && lines[0].command === 'echo "hi" && ls C:\\tmp',
    '钩子脚本：引号、反斜杠原样保留，带上所属标签: ' + JSON.stringify(lines[0]));
  ok(lines[1].hook_event_name === 'Stop' && lines[1].last_assistant_message === '第一行\n第二行', '钩子脚本：格式化过的多行 JSON 也认得出');
  runHook('{"hook_event_name":"UserPromptSubmit","prompt":"修复登录页的样式问题"}', { LC_SSHWEB: 'tab-1' });
  const lp = JSON.parse(fs.readFileSync(path.join(fakeHome, '.cache/ssh-web/hook.log'), 'utf8').trim().split('\n').pop());
  ok(lp.prompt === '修复登录页的样式问题', '钩子脚本：带上你让它做什么 (prompt，状态卡片上显示)');
  runHook('{"hook_event_name":"Stop"}', { LC_SSHWEB: 'stale', TMUX: '/tmp/none,1,0', TMUX_PANE: '%5' });
  const l3 = JSON.parse(fs.readFileSync(path.join(fakeHome, '.cache/ssh-web/hook.log'), 'utf8').trim().split('\n').pop());
  ok(l3.tabs === '' && l3.pane === '%5', '在 tmux 里：不用残留的 LC_SSHWEB (按挂在这个 tmux 会话上的客户端找)，带上 pane');
  runHook('{"hook_event_name":"Stop"}', { LC_SSHWEB: 'tab-old', SSHWEBD_SESSION: '3' });
  const l4 = JSON.parse(fs.readFileSync(path.join(fakeHome, '.cache/ssh-web/hook.log'), 'utf8').trim().split('\n').pop());
  ok(l4.tabs === 'tab-old' && l4.daemon === '3', '在常驻会话里：另外带上会话编号 (SSHWEBD_SESSION，换了标签接上服务端按它找): ' + JSON.stringify(l4));

  // 别的 Agent：第一个参数是哪个 Agent；各家字段名不一样也认得出；只有要求回话的 Agent 才往外打印
  const lastLine = () => JSON.parse(fs.readFileSync(path.join(fakeHome, '.cache/ssh-web/hook.log'), 'utf8').trim().split('\n').pop());
  const runA = (args, json) => execFileSync('sh', [sh, ...args], { input: json, env: { HOME: fakeHome, PATH: '/usr/bin:/bin', LC_SSHWEB: 'tab-1' } }).toString();
  let o = runA(['grok'], '{"hookEventName":"PreToolUse","toolName":"run_command","toolInput":{"command":"ls -la"},"sessionId":"s1"}');
  let l = lastLine();
  ok(o === '' && l.agent === 'grok' && l.hook_event_name === 'PreToolUse' && l.tool_name === 'run_command' && l.command === 'ls -la', 'Grok：驼峰写法的字段 (hookEventName / toolName) 也认得出，不往外打印: ' + JSON.stringify(l));
  o = runA(['codex'], '{"hook_event_name":"PostToolUse","tool_name":"Bash","agent_id":"child-1"}');
  ok(o === '' && lastLine().agent === 'codex' && lastLine().child === true, 'Codex：子 Agent 的事件标上 child (不算主会话的状态)');
  o = runA(['antigravity', 'PreToolUse'], '{"toolCall":{"name":"run_command","args":{"CommandLine":"make"}}}');
  l = lastLine();
  ok(o === '{"decision":"ask"}\n' && l.hook_event_name === 'PreToolUse' && l.tool_name === 'run_command' && l.command === 'make', 'Antigravity：用工具前回 {"decision":"ask"} (不回当成拒绝)，事件名从命令参数来: ' + JSON.stringify(l));
  o = runA(['antigravity', 'Stop'], '{"fullyIdle":false}');
  ok(o === '{"decision":""}\n' && lastLine().busy === true, 'Antigravity：步骤之间的 Stop (fullyIdle=false) 标上 busy');
  o = runA(['antigravity', 'PostInvocation'], '');
  ok(o === '{}\n' && lastLine().hook_event_name === 'PostInvocation', 'Antigravity：没有内容的事件也记下来');
  // agy 1.4.12 真实传来的字段 (驼峰)：对话号 conversationId、你说的话 lastUserInput、目录 workspacePaths (数组)、Stop 的 terminationReason
  runA(['antigravity', 'PreInvocation'], JSON.stringify({ conversationId: '622b6e19-c54d', invocationNum: 0, lastUserInput: '执行 echo "测试"', workspacePaths: ['/srv/a b', '/srv/c'], modelName: 'gemini-3.8-flash-low' }));
  l = lastLine();
  ok(l.session_id === '622b6e19-c54d' && l.prompt === '执行 echo "测试"' && l.cwd === '/srv/a b', 'Antigravity：对话号、你说的话、目录 (workspacePaths 的第一个) 都取得到: ' + JSON.stringify(l));
  runA(['antigravity', 'Stop'], JSON.stringify({ terminationReason: 'USER_CANCELED', error: '', fullyIdle: true, conversationId: 'c1', cwd: '/x' }));
  l = lastLine();
  ok(l.reason === 'USER_CANCELED' && l.cwd === '/x', 'Antigravity：Stop 的 terminationReason 记成 reason；有 cwd 就不用 workspacePaths: ' + JSON.stringify(l));
  // Stop 不带回复：从记录文件 (transcriptPath) 里取最后一条模型回复
  const tp = path.join(fakeHome, 'transcript_full.jsonl');
  fs.writeFileSync(tp, [JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>x</USER_REQUEST>' }), JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: '先回的' }),
    JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '最后的回复："完成"' })].join('\n') + '\n');
  runA(['antigravity', 'Stop'], JSON.stringify({ terminationReason: 'NO_TOOL_CALL', fullyIdle: true, conversationId: 'c1', transcriptPath: tp }));
  l = lastLine();
  ok(l.last_assistant_message === '最后的回复："完成"', 'Antigravity：Stop 时从 transcriptPath 取最后一条回复: ' + JSON.stringify(l));
  // OpenCode 插件：真的用 node 加载，喂它 OpenCode 的事件，看交给 hook.sh 的是什么
  fs.mkdirSync(path.join(fakeHome, '.ssh-web'), { recursive: true }); fs.writeFileSync(path.join(fakeHome, '.ssh-web/hook.sh'), HOOK_SH);
  const plug = path.join(home, 'sshweb-status.mjs'); fs.writeFileSync(plug, OPENCODE_PLUGIN);
  const n1 = fs.readFileSync(path.join(fakeHome, '.cache/ssh-web/hook.log'), 'utf8').trim().split('\n').length;
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { default: { server: SshWebStatus } } = await import(${JSON.stringify('file://' + plug)}); // OpenCode 1.x 用 default 里的 server()
    const h = await SshWebStatus({ directory: '/srv/oc' });
    const e = (type, properties) => h.event({ event: { type, properties } });
    await e('session.created', { info: { id: 'kid', parentID: 'root' } });
    await e('session.status', { sessionID: 'root', status: { type: 'busy' } });
    await e('message.updated', { info: { id: 'm1', role: 'user', sessionID: 'root' } });
    await e('message.part.updated', { part: { type: 'text', text: '修复登录页', messageID: 'm1', sessionID: 'root' } });
    await e('message.part.updated', { part: { type: 'tool', tool: 'bash', callID: 'c1', state: { status: 'running', input: { command: 'npm test' } }, sessionID: 'root' } });
    await e('message.part.updated', { part: { type: 'tool', tool: 'bash', callID: 'c9', state: { status: 'running', input: { command: 'child work' } }, sessionID: 'kid' } });
    await e('permission.asked', { id: 'p1', sessionID: 'root', permission: 'bash', patterns: ['rm -rf x'], metadata: {} });
    await e('question.asked', { id: 'q1', sessionID: 'root', questions: [{ question: '用哪个库？' }] });
    await e('message.updated', { info: { id: 'm2', role: 'assistant', sessionID: 'root' } });
    await e('message.part.updated', { part: { type: 'text', text: '改好了', messageID: 'm2', sessionID: 'root' } });
    await e('session.status', { sessionID: 'root', status: { type: 'idle' } });
    await e('session.idle', { sessionID: 'root' });
    await e('session.status', { sessionID: 'root', status: { type: 'busy' } });
    await e('session.error', { sessionID: 'root', error: { name: 'MessageAbortedError' } });
    await e('session.status', { sessionID: 'root', status: { type: 'idle' } });
    await new Promise((r) => setTimeout(r, 1500));
  `], { env: { HOME: fakeHome, PATH: process.env.PATH, LC_SSHWEB: 'tab-oc' } });
  const oc = fs.readFileSync(path.join(fakeHome, '.cache/ssh-web/hook.log'), 'utf8').trim().split('\n').slice(n1).map((x) => JSON.parse(x));
  const ocEv = oc.map((x) => [x.hook_event_name, x.prompt || x.command || x.question || x.last_assistant_message || ''].join(':')).sort();
  const wantEv = ['UserPromptSubmit:', 'UserPromptSubmit:修复登录页', 'PreToolUse:npm test', 'PermissionRequest:rm -rf x', 'PreToolUse:用哪个库？', 'Stop:改好了', 'UserPromptSubmit:', 'Interrupt:'].sort();
  ok(oc.every((x) => x.agent === 'opencode' && x.tabs === 'tab-oc' && x.session_id === 'root' && x.cwd === '/srv/oc') && JSON.stringify(ocEv) === JSON.stringify(wantEv),
    'OpenCode 插件：开始干活 / 你说的话 / 用工具 / 要权限 / 问问题 / 做完 (带最后的回复) / 被打断 (MessageAbortedError) 都交给 hook.sh，带上对话号和目录，子会话的不算，做完只报一次: ' + JSON.stringify(ocEv));

  // pi 扩展：真的用 node 加载 (扩展是不带类型的 TS，就是 JS)，假装 pi 发事件，看交给 hook.sh 的是什么
  const piExt = path.join(home, 'sshweb-status-pi.mjs'); fs.writeFileSync(piExt, PI_EXTENSION);
  const n2 = fs.readFileSync(path.join(fakeHome, '.cache/ssh-web/hook.log'), 'utf8').trim().split('\n').length;
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { default: ext } = await import(${JSON.stringify('file://' + piExt)});
    const on = {};
    ext({ on: (n, f) => { (on[n] ||= []).push(f); } });
    const ctx = { sessionManager: { getSessionId: () => 'pi-sess-1' } };
    const e = async (n, ev) => { for (const f of on[n] || []) await f(ev, ctx); };
    await e('session_start', { reason: 'resume' });
    await e('before_agent_start', { messageType: 'user', prompt: '修复登录页' });
    await e('tool_call', { toolName: 'bash', toolCallId: 'c1', input: { command: 'npm test' } });
    await e('tool_call', { toolName: 'bash', toolCallId: 'c1/1', parentToolCallId: 'c1', input: { command: 'nested' } });
    await e('ui_prompt_start', { reason: 'ui_prompt', kind: 'confirm', title: '允许删除 dist？' });
    await e('ui_prompt_end', { reason: 'ui_prompt', kind: 'confirm' });
    await e('message_end', { message: { role: 'user', content: '不算' } });
    await e('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: '改好了' }], stopReason: 'stop' } });
    await e('agent_end', { messages: [] });
    await e('agent_settled', { aborted: false });
    await e('agent_settled', { aborted: false });
    await e('before_agent_start', { messageType: 'user', prompt: '再来' });
    await e('message_end', { message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '额度用完了' } });
    await e('agent_settled', { aborted: false });
    await e('before_agent_start', { messageType: 'user', prompt: '第三次' });
    await e('agent_settled', { aborted: true });
    await e('session_shutdown', {});
    await new Promise((r) => setTimeout(r, 1500));
  `], { env: { HOME: fakeHome, PATH: process.env.PATH, LC_SSHWEB: 'tab-pi' } });
  const pe = fs.readFileSync(path.join(fakeHome, '.cache/ssh-web/hook.log'), 'utf8').trim().split('\n').slice(n2).map((x) => JSON.parse(x));
  const peEv = pe.map((x) => [x.hook_event_name, x.prompt || x.command || x.last_assistant_message || x.error || x.source || ''].join(':')).sort();
  const peWant = ['SessionStart:resume', 'UserPromptSubmit:修复登录页', 'PreToolUse:npm test', 'PermissionRequest:允许删除 dist？', 'PostToolUse:', 'Stop:改好了',
    'UserPromptSubmit:再来', 'StopFailure:额度用完了', 'UserPromptSubmit:第三次', 'Interrupt:', 'SessionEnd:'].sort();
  ok(pe.every((x) => x.agent === 'pi' && x.tabs === 'tab-pi' && x.session_id === 'pi-sess-1') && JSON.stringify(peEv) === JSON.stringify(peWant),
    'pi 扩展：开会话 (恢复的标 resume) / 你说的话 / 用工具 / 确认框 / 做完 (agent_settled，只报一次，带最后的回复) / 出错 / 中断 / 退出都交给 hook.sh，带对话号；工具里嵌套调的不算: ' + JSON.stringify(peEv));
  const PJ = { key: 'tuiMode', value: 'regular' };
  ok(JSON.stringify(jsonSet({ theme: 'dark' }, PJ)) === '{"theme":"dark","tuiMode":"regular"}' && jsonSet({ tuiMode: 'fullscreen' }, PJ) === null
    && JSON.stringify(jsonUnset({ theme: 'dark', tuiMode: 'regular' }, PJ, true)) === '{"theme":"dark"}'
    && jsonUnset({ tuiMode: 'fullscreen' }, PJ, true) === null && jsonUnset({ tuiMode: 'regular' }, PJ, false) === null,
  'pi 的 settings.json：没有 tuiMode 才加；卸载只去掉加过、现在还是 regular 的 (后来自己改了、或者本来就有的不动)');

  // ---- 2. 网页上安装 / 卸载
  await addHost('HK', 2293);
  fs.mkdirSync(path.dirname(settingsF), { recursive: true });
  const original = { theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } };
  const originalText = JSON.stringify(original, null, 2);
  fs.writeFileSync(settingsF, originalText);
  const browser = await launch();
  const p = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  const dialogs = []; p.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
  await p.locator('.host', { hasText: 'HK' }).first().click(); await p.waitForSelector('.tab.active .dot.ok'); await wait(800);
  await p.click('#btnMore'); await p.click('#btnHooks');
  const CL = '.hooksp .hk-row[data-agent=claude]';
  const stateText = () => p.textContent(CL + ' .hk-state').catch(() => '');
  const waitState = async (re) => { for (let i = 0; i < 40 && !re.test(await stateText()); i++) await wait(200); };
  await waitState(/^(?!正在检查)/);
  ok(await stateText() === '未安装', '「⋯ 更多 → 钩子通知」：Claude Code 显示未安装');
  await p.click(CL + ' [data-a=install]');
  await waitState(/已安装/);
  let st = JSON.parse(fs.readFileSync(settingsF, 'utf8'));
  ok(dialogs.some((m) => m.includes('settings.json')) && await stateText() === '✅ 已安装', '点「安装」先确认，装好后显示已安装');
  await p.screenshot({ path: shot('hooks-panel.png') });
  ok(st.theme === 'dark' && st.hooks.Stop.some((g) => g.hooks.some((h) => h.command === 'echo mine')) && ours(st).every((n) => n === 1),
    '安装：原来的设置和自己的钩子都在，每个事件加了一条 SSH-WEB 的钩子: ' + JSON.stringify(ours(st)));
  ok(st.hooks.PreToolUse.some((g) => g.matcher === 'AskUserQuestion') && st.hooks.PermissionRequest.some((g) => g.matcher === '*'), '安装：问问题看 PreToolUse(AskUserQuestion)、要权限看 PermissionRequest');
  ok(fs.readFileSync(path.join(home, '.claude/settings.json.bak-sshweb'), 'utf8') === originalText, '安装前备份了原来的 settings.json');
  const script = path.join(home, '.ssh-web/hook.sh');
  ok(fs.existsSync(script) && (fs.statSync(script).mode & 0o111) && fs.readFileSync(script, 'utf8') === HOOK_SH, '写入了 ~/.ssh-web/hook.sh (可执行)');
  // 装的是旧版本的钩子脚本：面板提示有更新
  fs.appendFileSync(script, '# old\n');
  await p.keyboard.press('Escape'); await wait(200);
  await p.click('#btnMore'); await p.click('#btnHooks'); await waitState(/有更新/);
  ok(/有更新/.test(await stateText()), '装的钩子脚本是旧版本：提示「钩子脚本有更新，点重新安装」');
  // 重新安装：不会多出一份
  dialogs.length = 0;
  await p.click(CL + ' [data-a=install]'); await wait(1500);
  st = JSON.parse(fs.readFileSync(settingsF, 'utf8'));
  ok(ours(st).every((n) => n === 1) && fs.readFileSync(script, 'utf8') === HOOK_SH && await stateText() === '✅ 已安装', '重新安装：还是每个事件一条，不重复，脚本换成新版本');
  // 卸载：回到原来的样子
  await p.click(CL + ' [data-a=uninstall]');
  await waitState(/^未安装$/);
  ok(JSON.stringify(JSON.parse(fs.readFileSync(settingsF, 'utf8'))) === JSON.stringify(original) && !fs.existsSync(script), '卸载：settings.json 回到原来的样子，hook.sh 删掉了');

  // ---- 别的 Agent：面板里每个一行，各自安装 / 卸载；原来的设置和自己的钩子都保留，卸载回到原样
  const R = (id) => `.hooksp .hk-row[data-agent=${id}]`;
  const rowState = (id) => p.textContent(R(id) + ' .hk-state').catch(() => '');
  const waitRow = async (id, re) => { for (let i = 0; i < 40 && !re.test(await rowState(id)); i++) await wait(200); };
  const hf = (f) => path.join(home, f);
  fs.mkdirSync(hf('.grok'), { recursive: true });
  const pagerOrig = '# 我自己的设置\n[ui]\ntheme = "dark"\n';
  fs.writeFileSync(hf('.grok/pager.toml'), pagerOrig);
  fs.mkdirSync(hf('.codex'), { recursive: true });
  const codexOrig = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo codex-mine' }] }] } };
  fs.writeFileSync(hf('.codex/hooks.json'), JSON.stringify(codexOrig));
  const codexTomlOrig = 'model = "gpt-5.6-luna"\n\n[projects."/srv/c"]\ntrust_level = "trusted"\n';
  fs.writeFileSync(hf('.codex/config.toml'), codexTomlOrig);
  fs.mkdirSync(hf('.gemini/config'), { recursive: true });
  const gemOrig = { theme: 'Default' }; // Gemini CLI 已去掉：它的 settings.json 不再碰
  fs.writeFileSync(hf('.gemini/settings.json'), JSON.stringify(gemOrig));
  const agyOrig = { mine: { Stop: [{ type: 'command', command: 'echo agy-mine' }] } };
  fs.writeFileSync(hf('.gemini/config/hooks.json'), JSON.stringify(agyOrig));
  fs.mkdirSync(hf('.pi/agent'), { recursive: true });
  const piOrig = { theme: 'dark', lastChangelogVersion: '1.4.0' };
  fs.writeFileSync(hf('.pi/agent/settings.json'), JSON.stringify(piOrig));
  await p.keyboard.press('Escape'); await wait(200);
  await p.click('#btnMore'); await p.click('#btnHooks'); await waitRow('grok', /未安装/);
  const rowsInfo = await p.evaluate(() => [...document.querySelectorAll('.hooksp .hk-row')].map((r) => [r.dataset.agent, !!r.querySelector('.hk-tag'), r.classList.contains('absent')]));
  ok(rowsInfo.length === 6 && !rowsInfo.some(([id]) => id === 'gemini') && rowsInfo[0][0] === 'claude' && rowsInfo.every(([, tag]) => !tag)
    && rowsInfo.find(([id]) => id === 'opencode')[2] && !rowsInfo.find(([id]) => id === 'grok')[2],
  '面板：6 个 Agent 各一行 (没有 Gemini CLI)，Claude Code 在第一个，都实测过了，没有「未实测」，主机上没找到的变淡排后面: ' + JSON.stringify(rowsInfo));
  ok(await p.evaluate(() => document.querySelector('.hooksp .hk-untested').hidden) && !/未实测/.test(await p.innerText('.hooksp .hk-note')), '都实测过了：说明里不显示「标未实测的…」这句');
  await p.screenshot({ path: shot('hooks-agents.png') });
  dialogs.length = 0;
  for (const id of ['grok', 'codex', 'antigravity', 'opencode', 'pi']) { await p.click(R(id) + ' [data-a=install]'); await waitRow(id, /已安装/); }
  ok((await Promise.all(['grok', 'codex', 'antigravity', 'opencode', 'pi'].map(rowState))).every((t) => t === '✅ 已安装'), '每个 Agent 点「安装」后都显示已安装');
  const piAsk = dialogs.find((m) => m.includes('Pi 的钩子')) || '', codexAsk = dialogs.find((m) => m.includes('Codex 的钩子')) || '';
  ok(piAsk.includes('settings.json 里设 "tuiMode": "regular"') && !piAsk.includes('bak-sshweb') && codexAsk.includes('[tui] 里设 alternate_screen = "never"') && codexAsk.includes('bak-sshweb')
    && /已设 "tuiMode": "regular"/.test(await p.textContent('.hooksp .hk-msg')),
  '确认框里写出顺带改的配置、会不会备份 (服务端给的，网页上不按 Agent 写死): ' + JSON.stringify([piAsk, codexAsk]));
  ok(fs.readFileSync(hf('.pi/agent/extensions/sshweb-status.ts'), 'utf8') === PI_EXTENSION
    && JSON.stringify(JSON.parse(fs.readFileSync(hf('.pi/agent/settings.json'), 'utf8'))) === JSON.stringify({ ...piOrig, tuiMode: 'regular' }) && fs.existsSync(hf('.ssh-web/pi-settings.json')),
  'pi：扩展写进 ~/.pi/agent/extensions/sshweb-status.ts，settings.json 加上 "tuiMode": "regular" (原来的项还在)，~/.ssh-web 里记下是 SSH-WEB 加的');
  const piRow = await p.textContent(R('pi') + ' .hk-tip');
  ok(piRow.includes('sshweb-status.ts') && piRow.includes('tuiMode'), '面板上 pi 那一行写着装的扩展和顺带改的设置: ' + piRow);
  const cmdHas = (g, want) => (g.hooks ? g.hooks : [g]).some((h) => h.command === want);
  const grok = JSON.parse(fs.readFileSync(hf('.grok/hooks/sshweb-status.json'), 'utf8'));
  ok(Object.keys(grok.hooks).length === 10 && grok.hooks.PreToolUse[0].matcher === '.*' && grok.hooks.Notification.every((g) => cmdHas(g, 'sh "$HOME/.ssh-web/hook.sh" grok')),
    'Grok：写进自己的 ~/.grok/hooks/sshweb-status.json，10 个事件，工具事件匹配 .*');
  const pager = fs.readFileSync(hf('.grok/pager.toml'), 'utf8');
  ok(pager.startsWith(pagerOrig) && pager.includes(`[terminal]  ${TOML_MARK}\nalt_screen = "never"  ${TOML_MARK}\n`),
    'Grok：顺带在 ~/.grok/pager.toml 设 alt_screen = "never" (原来的设置还在，加的行带标记): ' + JSON.stringify(pager));
  const codex = JSON.parse(fs.readFileSync(hf('.codex/hooks.json'), 'utf8'));
  ok(Object.keys(codex).join() === 'hooks' && codex.hooks.Stop.some((g) => cmdHas(g, 'echo codex-mine')) && codex.hooks.Interrupt[0].hooks[0].timeout === 3
    && codex.hooks.PermissionRequest.some((g) => cmdHas(g, 'sh "$HOME/.ssh-web/hook.sh" codex')) && fs.existsSync(hf('.codex/hooks.json.bak-sshweb')),
  'Codex：合并进 ~/.codex/hooks.json (自己的钩子还在、顶层只有 hooks)，Interrupt 超时 3 秒，先备份');
  const codexToml = fs.readFileSync(hf('.codex/config.toml'), 'utf8');
  ok(codexToml === `${codexTomlOrig}\n[tui]  ${TOML_MARK}\nalternate_screen = "never"  ${TOML_MARK}\n`,
    'Codex：顺带在 ~/.codex/config.toml 加 [tui] alternate_screen = "never" (加在末尾，顶层的 model 和别的节不动): ' + JSON.stringify(codexToml));
  ok(fs.readFileSync(hf('.gemini/settings.json'), 'utf8') === JSON.stringify(gemOrig), '装 Antigravity 不碰 ~/.gemini/settings.json (Gemini CLI 已去掉)');
  const agy = JSON.parse(fs.readFileSync(hf('.gemini/config/hooks.json'), 'utf8'));
  const b = agy['sshweb-status'];
  ok(JSON.stringify(agy.mine) === JSON.stringify(agyOrig.mine) && b.Stop[0].command === 'sh "$HOME/.ssh-web/hook.sh" antigravity Stop' && b.Stop[0].type === 'command'
    && b.PreToolUse[0].matcher === '*' && b.PreToolUse[0].hooks[0].command.endsWith('antigravity PreToolUse') && b.SessionStart[0].command.endsWith('antigravity SessionStart'),
  'Antigravity：~/.gemini/config/hooks.json 里加一个 sshweb-status 分组 (别的分组不动)，命令带上事件名: ' + JSON.stringify(b.Stop));
  ok(fs.readFileSync(hf('.config/opencode/plugins/sshweb-status.js'), 'utf8') === OPENCODE_PLUGIN, 'OpenCode：插件写进 ~/.config/opencode/plugins/sshweb-status.js');
  // Codex 的 hooks.json 有别的顶层内容：Codex 会整个文件不认，不改
  fs.writeFileSync(hf('.codex/hooks.json'), JSON.stringify({ ...codexOrig, extra: 1 }));
  await p.click(R('codex') + ' [data-a=install]'); await wait(1500);
  ok(JSON.parse(fs.readFileSync(hf('.codex/hooks.json'), 'utf8')).extra === 1 && /hooks \/ description 以外/.test(await p.textContent('.hooksp .hk-msg')), 'Codex 的 hooks.json 有别的顶层内容：不改，说明原因');
  fs.writeFileSync(hf('.codex/hooks.json'), JSON.stringify(codex));
  // 卸载一个：别的还装着，hook.sh 留着
  await p.click(R('grok') + ' [data-a=uninstall]'); await waitRow('grok', /^未安装$/);
  ok(!fs.existsSync(hf('.grok/hooks/sshweb-status.json')) && fs.existsSync(script), '卸载 Grok：删掉它的钩子文件，别的 Agent 还装着，hook.sh 留着');
  ok(fs.readFileSync(hf('.grok/pager.toml'), 'utf8') === pagerOrig, '卸载 Grok：pager.toml 去掉加的行，恢复原样');
  // pager.toml 的各种写法
  const T = { table: 'terminal', key: 'alt_screen', value: '"never"' };
  const fresh = tomlSet(null, T);
  ok(fresh === `[terminal]  ${TOML_MARK}\nalt_screen = "never"  ${TOML_MARK}\n` && tomlUnset(fresh) === '', 'pager.toml 不存在：新建；卸载后空了 (文件删掉)');
  ok(tomlSet('[terminal]\nalt_screen = "always"\n', T) === null && tomlSet('terminal.alt_screen = "auto"\n', T) === null, '自己写过 alt_screen (节里、点号写法)：不动');
  ok(tomlSet('[terminal]\nfoo = 1\n[ui]\n', T) === `[terminal]\nalt_screen = "never"  ${TOML_MARK}\nfoo = 1\n[ui]\n`, '已经有 [terminal] 这一节：加在节里');
  const crlf = tomlSet('[ui]\r\nx = 1\r\n', T);
  ok(crlf.split('\n').every((l, i, a) => i === a.length - 1 || l.endsWith('\r')) && tomlUnset(crlf) === '[ui]\r\nx = 1\r\n', 'Windows 的 \\r\\n 换行照原样，卸载后恢复原样');
  ok(tomlUnset('[ui]\n') === null, '没有加过的：卸载不动');
  const C = { table: 'tui', key: 'alternate_screen', value: '"never"' };
  ok(tomlSet('[tui]\nscreen_reader_detection_done = true\n', C) === `[tui]\nalternate_screen = "never"  ${TOML_MARK}\nscreen_reader_detection_done = true\n`
    && tomlSet('[tui]\nalternate_screen = "always"\n', C) === null, 'Codex 的 config.toml 已经有 [tui]：加在节里；自己写过 alternate_screen 不动');
  // pi 自己写过 tuiMode：卸载后再装不动它，告诉你
  await p.click(R('pi') + ' [data-a=uninstall]'); await waitRow('pi', /^未安装/);
  ok(JSON.stringify(JSON.parse(fs.readFileSync(hf('.pi/agent/settings.json'), 'utf8'))) === JSON.stringify(piOrig) && !fs.existsSync(hf('.ssh-web/pi-settings.json'))
    && !fs.existsSync(hf('.pi/agent/extensions/sshweb-status.ts')), '卸载 pi：删掉扩展，settings.json 去掉加的 tuiMode，回到原来的样子');
  fs.writeFileSync(hf('.pi/agent/settings.json'), JSON.stringify({ ...piOrig, tuiMode: 'fullscreen' }));
  await p.click(R('pi') + ' [data-a=install]'); await waitRow('pi', /已安装/);
  ok(JSON.parse(fs.readFileSync(hf('.pi/agent/settings.json'), 'utf8')).tuiMode === 'fullscreen' && /你自己写过 tuiMode，没有改/.test(await p.textContent('.hooksp .hk-msg')),
    'pi 的 settings.json 里自己写过 tuiMode：不改，说一声');
  await p.click(R('pi') + ' [data-a=uninstall]'); await waitRow('pi', /^未安装/);
  ok(JSON.parse(fs.readFileSync(hf('.pi/agent/settings.json'), 'utf8')).tuiMode === 'fullscreen', '自己写的 tuiMode：卸载也不动');
  for (const id of ['codex', 'antigravity', 'opencode']) { await p.click(R(id) + ' [data-a=uninstall]'); await waitRow(id, /^未安装/); }
  ok(JSON.stringify(JSON.parse(fs.readFileSync(hf('.codex/hooks.json'), 'utf8'))) === JSON.stringify(codexOrig)
    && fs.readFileSync(hf('.codex/config.toml'), 'utf8') === codexTomlOrig
    && JSON.stringify(JSON.parse(fs.readFileSync(hf('.gemini/settings.json'), 'utf8'))) === JSON.stringify(gemOrig)
    && JSON.stringify(JSON.parse(fs.readFileSync(hf('.gemini/config/hooks.json'), 'utf8'))) === JSON.stringify(agyOrig)
    && !fs.existsSync(hf('.config/opencode/plugins/sshweb-status.js')) && !fs.existsSync(script),
  '全部卸载：各 Agent 的设置回到原来的样子，插件删掉，都没装了才删 hook.sh');

  // settings.json 不是合法 JSON：不动它
  fs.writeFileSync(settingsF, '{ broken');
  await p.click(CL + ' [data-a=install]'); await wait(1500);
  ok(fs.readFileSync(settingsF, 'utf8') === '{ broken' && /不是合法的 JSON/.test(await p.textContent('.hooksp .hk-msg')), 'settings.json 格式不对：不改，提示先修好');
  await p.keyboard.press('Escape'); await wait(200);
  ok(!(await p.$('.hooksp')), 'Esc 关掉面板');
  await browser.close();

  // ---- 3. 事件 → 状态、推送、允许 / 拒绝 (用 WebSocket 直接开会话：没有页面在前台，才会推送)
  await J('POST', '/api/push/subscribe', { subscription: { endpoint: `https://127.0.0.1:${pushSrv.address().port}/dev`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: authSecret.toString('base64url') } } });
  const host = (await (await fetch(BASE + '/api/hosts')).json()).find((h) => h.name === 'HK');
  const ws = new WebSocket(BASE.replace('http', 'ws') + '/ws');
  const states = [], details = [], agents = []; ws.on('message', (m) => { try { const x = JSON.parse(m); if (x.type === 'state') { states.push(x.label); details.push(x.detail || ''); agents.push(x.agent || ''); } } catch {} });
  const lastAgent = () => agents[agents.length - 1]; // 运行中的是哪个 Agent (网页在标签上画它的标志)
  const lastDetail = () => details[details.length - 1];
  await new Promise((r) => ws.on('open', r));
  // 第一个标签 (网页关了，会话还在后台) 已经在读这台主机的 hook.log：同一台主机只开一个通道，第二个标签的事件也从这里来
  const firstTail = tailCh;
  ws.send(JSON.stringify({ type: 'connect', hostId: host.id, title: 'HK2', cols: 80, rows: 24 }));
  await wait(2000);
  ok(!!firstTail && tailCh === firstTail && /\$HOME\/\.cache\/ssh-web\/hook\.log/.test(tailCh.cmd), '连上后用一个通道读这台主机的 hook.log (tail -F)，同一台主机只开一个');
  const sid = (await (await fetch(BASE + '/api/sessions')).json()).find((x) => x.title === 'HK2' && x.status === 'connected')?.id;
  const emit = (ev) => tailCh.write(JSON.stringify({ v: 1, t: 1, tabs: sid, pane: '', ...ev }) + '\n');
  const lastState = () => states[states.length - 1];
  const lastPush = () => pushed[pushed.length - 1];

  // 没装钩子的主机 (刚才卸载了)：终端响铃照常推送
  shellSt.write('\x07');
  await until(() => pushed.length >= 1, 5000);
  ok(pushed.length === 1 && pushed[0].body === '终端提示音', '没装钩子的主机：响铃照常推送');
  // 在网页上装了钩子：马上只按钩子推送 (还没收到任何钩子事件也一样)
  fs.writeFileSync(settingsF, '{}');
  const r0 = await J('POST', '/api/hooks/install', { sid });
  await wait(10500); // 离上一次响铃推送超过 10 秒 (不然本来就有「10 秒内不重复推」挡着，测不出来)
  shellSt.write('\x07'); await wait(1500);
  ok(r0.status === 200 && pushed.length === 1, '装了钩子 (还没收到事件)：响铃不再推送');
  pushed = [];

  // 别的标签的事件：不管
  tailCh.write(JSON.stringify({ v: 1, tabs: 'other-tab', hook_event_name: 'PermissionRequest', tool_name: 'Bash', command: 'x' }) + '\n'); await wait(600);
  ok(lastState() !== '待选择' && !pushed.length, '别的标签的事件不算到这个标签上');

  emit({ hook_event_name: 'UserPromptSubmit', prompt: '修复登录页的样式问题\n细节……' }); await wait(500);
  ok(lastState() === '运行中' && lastDetail() === '在做：修复登录页的样式问题', '开始干活 (UserPromptSubmit)：运行中，状态带上「在做：…」: ' + lastDetail());
  ok(lastAgent() === 'claude', '运行中：状态带上是 Claude Code 在跑 (事件里没写是谁的算 Claude Code): ' + lastAgent());

  // 要权限 (不在 tmux 里)
  emit({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', command: 'npm test' });
  await until(() => pushed.length >= 1, 5000);
  let pu = lastPush();
  ok(lastState() === '待选择' && pu.title === 'HK2-1 · 待选择' && pu.body === '要执行命令：npm test', '要权限：待选择，推送写出要执行的命令: ' + JSON.stringify(pu));
  ok(lastAgent() === '', '待选择：不带 Agent (只有运行中才在标签上画标志)');
  ok(Array.isArray(pu.actions) && pu.actions.map((a) => a.action).join() === 'allow,deny' && pu.seq === 1 && pu.sessionId === sid, '推送带「允许 / 拒绝」和这是第几次确认');
  ok(lastDetail() === '要执行命令：npm test', '要权限时状态上写着要执行什么');
  // 紧跟着的 permission_prompt 通知：不再推一次
  emit({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }); await wait(600);
  ok(pushed.length === 1, '紧跟着的「要权限」通知不重复推送');

  let r = await J('POST', `/api/sessions/${sid}/answer`, { choice: 'allow', seq: 99 });
  ok(r.status === 409, '序号对不上 (不是这一次)：不发按键');
  got = '';
  r = await J('POST', `/api/sessions/${sid}/answer`, { choice: 'allow', seq: 1 });
  ok(r.status === 409 && /看不到/.test(r.body.error) && got === '', '屏幕上看不到确认框：不发按键: ' + r.body.error);
  shellSt.write('\r\n Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\r\n'); await wait(400);
  r = await J('POST', `/api/sessions/${sid}/answer`, { choice: 'allow', seq: 1 }); await wait(400);
  ok(r.status === 200 && got === '\r' && lastState() === '运行中', '确认框还在：「允许」发回车 (选中的 1. Yes)，回到运行中: ' + JSON.stringify(got));
  r = await J('POST', `/api/sessions/${sid}/answer`, { choice: 'allow', seq: 1 });
  ok(r.status === 409 && /已经处理过/.test(r.body.error), '再点一次：已经处理过了，不再发');
  shellSt.write('\x1b[2J\x1b[H$ '); // Claude Code 回答后会重画，确认框就没了

  // 在 tmux 里：直接发给事件所在的 pane
  scripts = [];
  emit({ hook_event_name: 'PermissionRequest', tool_name: 'Edit', file_path: 'src/a.js', pane: '%3' });
  await until(() => pushed.length >= 2, 5000);
  ok(lastPush().body === '要修改：src/a.js' && lastPush().seq === 2, '改文件的权限：推送写出文件: ' + lastPush().body);
  r = await J('POST', `/api/sessions/${sid}/answer`, { choice: 'deny', seq: 2 });
  const sc = scripts.join('\n');
  ok(r.status === 200 && sc.includes("p='%3'") && sc.includes('tmux send-keys -t "$p" Escape') && sc.includes('capture-pane'), 'tmux 里「拒绝」：先看那个 pane 上还有确认框，再给它发 Esc');
  emit({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', command: 'rm x', pane: '%3' });
  await until(() => pushed.length >= 3, 5000);
  nextCode = 7;
  r = await J('POST', `/api/sessions/${sid}/answer`, { choice: 'allow', seq: 3 });
  nextCode = 0;
  ok(r.status === 409 && /看不到/.test(r.body.error), 'tmux 里那个 pane 上已经没有确认框：不发');

  // 问问题：推送写出问题，不带按钮
  emit({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', question: '用哪个数据库？' });
  await until(() => pushed.length >= 4, 5000);
  ok(lastPush().body === '问你：用哪个数据库？' && !lastPush().actions, '问问题：推送写出问题，不带「允许 / 拒绝」');

  // 做完了 / 出错
  emit({ hook_event_name: 'PostToolUse', tool_name: 'Bash' }); await wait(400);
  emit({ hook_event_name: 'Stop', last_assistant_message: '全部改好了，测试通过\n细节……' });
  await until(() => pushed.length >= 5, 5000);
  ok(lastState() === '完成' && lastPush().body === '做完了：全部改好了，测试通过' && lastPush().title === 'HK2-1 · 完成', '做完了 (Stop)：完成，推送附上回复的第一行: ' + lastPush().body);
  ok(lastDetail() === '做完了：全部改好了，测试通过', '做完了：状态上也写着回复的第一行');
  ws.send(JSON.stringify({ type: 'data', data: 'x' })); await wait(1500);
  ok(lastState() !== '完成', '往这个标签发了内容：「完成」算看过了');
  emit({ hook_event_name: 'StopFailure', error: 'rate_limit', error_details: 'API Error: 429 rate limited' });
  await until(() => lastPush()?.title === 'HK2-1 · 报错', 5000);
  ok(lastState() === '报错' && lastPush().body === 'API Error: 429 rate limited', '出错 (StopFailure)：报错，推送写出错误: ' + JSON.stringify([states.slice(-4), pushed.length, lastPush()]));
  // 收到过钩子事件以后：只按钩子推送 —— 响铃不推 (Claude Code 做完 / 要权限时也响铃，不然一件事推两次)，看屏幕判断的状态只显示不推
  let n0 = pushed.length;
  shellSt.write('\x07'); await wait(1500);
  ok(pushed.length === n0, '收到过钩子事件的标签：响铃不再推送「终端提示音」');
  ws.send(JSON.stringify({ type: 'data', data: 'y' })); await wait(800); // 「报错」算看过了，改看屏幕
  shellSt.write('\r\n Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\r\n'); await wait(2000);
  ok(lastState() === '待选择' && pushed.length === n0, '看屏幕判断出的「待选择」只显示、不推送');
  // 实际的重复：Claude Code 做完时先响铃、钩子事件稍后才读到 —— 只推钩子的「完成」，不推「终端提示音」
  shellSt.write('\x1b[2J\x1b[H$ ');
  ws.send(JSON.stringify({ type: 'data', data: 'z' })); await wait(500);
  emit({ hook_event_name: 'UserPromptSubmit' });
  await wait(10500); // 离上一条推送超过 10 秒 (不然本来就有「10 秒内不重复推」挡着，测不出来)
  n0 = pushed.length;
  shellSt.write('\x07'); await wait(300);
  emit({ hook_event_name: 'Stop', last_assistant_message: '又做完了一件' });
  await until(() => pushed.length > n0, 5000); await wait(1000);
  ok(pushed.length === n0 + 1 && lastPush().body === '做完了：又做完了一件', '先响铃、后收到钩子的「做完了」：只推一条「完成」，不推「终端提示音」: ' + JSON.stringify(pushed.slice(n0).map((x) => x.body)));
  ok(!pushed.some((x) => x.error), '推送都能解密');

  // 页面上：电脑的状态悬浮窗、手机的状态卡片里，卡片下面一行写着在做什么 (▾ 标签列表只显示主机名和状态)
  const b2 = await launch();
  const dp = await (await b2.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  await dp.goto(BASE + '/'); await dp.waitForSelector('#app:not(.hidden)'); await wait(2000);
  const card = await dp.evaluate(() => [...document.querySelectorAll('#hostFloat .dp-tab')].map((c) => [c.querySelector('.nm').textContent, c.querySelector('.dt')?.textContent || '']));
  ok(card.some(([n, d]) => n === 'HK2-1' && d === '做完了：又做完了一件'), '电脑：状态悬浮窗的卡片下面写着在做什么: ' + JSON.stringify(card));
  // 有在做什么时卡片竖着排、悬浮窗展开时固定 375 宽；字很长也不变宽 (省略)
  const colBox = () => dp.evaluate(() => { const f = document.getElementById('hostFloat'), cs = [...f.querySelectorAll('.dp-tab')].map((c) => c.getBoundingClientRect()); return { w: Math.round(f.getBoundingClientRect().width), lefts: cs.map((c) => Math.round(c.left)), widths: cs.map((c) => Math.round(c.width)), stacked: cs.every((c, i) => !i || c.top >= cs[i - 1].bottom) }; });
  let cb = await colBox();
  ok(cb.w === 375 && cb.stacked && new Set(cb.lefts).size === 1 && new Set(cb.widths).size === 1, '电脑：有在做什么时主机卡片竖着一张一行、一样宽，悬浮窗宽 375: ' + JSON.stringify(cb));
  emit({ hook_event_name: 'Stop', last_assistant_message: '这是一段很长很长的回复'.repeat(8) }); await wait(1500);
  cb = await colBox();
  const ell = await dp.evaluate(() => { const d = [...document.querySelectorAll('#hostFloat .dt')].find((x) => x.textContent.includes('很长')); return !!d && d.scrollWidth > d.clientWidth; });
  ok(cb.w === 375 && ell, '电脑：在做什么很长时悬浮窗不变宽，那行字省略: ' + JSON.stringify(cb));
  await dp.screenshot({ path: require('./helpers').shot('hooks-detail-desk.png'), clip: { x: 840, y: 36, width: 440, height: 160 } });
  const mp = await (await b2.newContext({ ...require('./helpers').devices['Pixel 7'] })).newPage();
  await mp.goto(BASE + '/'); await mp.waitForSelector('#app:not(.hidden)'); await wait(1500);
  // 手机：状态卡片默认关着，「⋯ 更多 → 状态卡片」打开
  ok(await mp.isHidden('#hostFloat'), '手机：状态卡片默认关着 (会盖住一部分终端)');
  await mp.tap('#btnMore'); await mp.tap('#btnFloatM'); await wait(500);
  const list = await mp.evaluate(() => [...document.querySelectorAll('#hostFloat .dp-tab')].map((c) => [c.querySelector('.nm').textContent, c.querySelector('.dt')?.textContent || '']));
  // 固定 250 宽、贴着右边 (不占满屏幕)，卡片一张一整行、左右边正好对齐 (当前标签的描边也不能凸出来)
  const fr = await mp.evaluate(() => { const r = document.getElementById('hostFloat').getBoundingClientRect(), c = document.querySelector('#hostFloat .dp-tab').getBoundingClientRect(); const cs = [...document.querySelectorAll('#hostFloat .dp-tab')].map((x) => { const b = x.getBoundingClientRect(), sh = getComputedStyle(x).boxShadow, w = /inset/.test(sh) || sh === 'none' ? 0 : 1; return [b.left - w, b.right + w]; });
    return Math.round(r.width) === 250 && r.left > 20 && r.right <= innerWidth && innerWidth - r.right <= 20 && c.width > 250 - 40 && cs.every(([l, rr]) => Math.abs(l - cs[0][0]) < 0.5 && Math.abs(rr - cs[0][1]) < 0.5); });
  ok(list.some(([n, d]) => n === 'HK2-1' && d.startsWith('做完了：这是一段很长')) && fr, '手机：「⋯ 更多 → 状态卡片」打开，固定 250 宽贴着右边，卡片一样宽，下面也写着在做什么: ' + JSON.stringify(list));
  await mp.screenshot({ path: require('./helpers').shot('hooks-detail-mobile.png'), clip: { x: 0, y: 0, width: 412, height: 260 } });
  // 收起后只剩标题栏，按内容宽贴在右边；展开又是 250 宽
  await mp.tap('#hostFloat [data-a=min]'); await wait(500);
  const mn = await mp.evaluate(() => { const r = document.getElementById('hostFloat').getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(innerWidth - r.right), w: Math.round(r.width) }; });
  ok(mn.w < 250 && mn.l > 100 && mn.r >= 0 && mn.r <= 20, '手机：状态卡片收起后按内容宽，贴着右边: ' + JSON.stringify(mn));
  await mp.screenshot({ path: require('./helpers').shot('hooks-min-mobile.png'), clip: { x: 0, y: 0, width: 412, height: 120 } });
  await mp.tap('#hostFloat [data-a=min]'); await wait(500);
  const mx = await mp.evaluate(() => Math.round(document.getElementById('hostFloat').getBoundingClientRect().width));
  ok(mx === 250, '手机：再展开又是 250 宽: ' + mx);
  await mp.tap('#btnMore');
  ok(await mp.evaluate(() => document.getElementById('btnFloatM').classList.contains('on')), '手机：菜单里「状态卡片」打着勾 (开着)');
  const mw = await mp.evaluate(() => { const r = document.getElementById('morePop').getBoundingClientRect(), b = document.getElementById('btnHooks').getBoundingClientRect(); const t = document.createRange(); t.selectNodeContents(document.getElementById('btnHooks')); const x = t.getBoundingClientRect(); return { w: Math.round(r.width), mid: Math.abs((x.left + x.right) / 2 - (b.left + b.right) / 2) }; });
  ok(mw.w === 140 && mw.mid < 2, '手机：「⋯ 更多」菜单宽 140px，文字居中: ' + JSON.stringify(mw));
  await mp.screenshot({ path: require('./helpers').shot('hooks-more-mobile.png'), clip: { x: 0, y: 0, width: 412, height: 320 } });
  await mp.tap('#btnFloatM'); await wait(300);
  ok(await mp.isHidden('#hostFloat'), '手机：再点一次关掉');
  await b2.close(); await wait(500);

  // 别的 Agent 的事件：换成同一套状态，推送前面写上是谁；通知上不带「允许 / 拒绝」(只给 Claude Code)
  ws.send(JSON.stringify({ type: 'data', data: 'a' })); await wait(500);
  emit({ agent: 'grok', hook_event_name: 'userPromptSubmit', prompt: '<user_query>修复 Grok 的问题</user_query>' }); await wait(500);
  ok(lastState() === '运行中' && lastDetail() === '在做：修复 Grok 的问题', 'Grok 开始干活：运行中，你说的话去掉 <user_query> 包装: ' + lastDetail());
  ok(lastAgent() === 'grok', 'Grok 运行中：状态带上是 Grok 在跑: ' + lastAgent());
  emit({ agent: 'grok', hook_event_name: 'PreToolUse', tool_name: 'run_command', command: 'ls' }); await wait(400);
  n0 = pushed.length;
  emit({ agent: 'grok', hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'tool permission requested', level: 'info' }); await wait(800);
  ok(lastState() === '运行中' && pushed.length === n0, 'Grok 每次用工具前的「tool permission requested」提醒：不算要权限');
  emit({ agent: 'grok', hook_event_name: 'Notification', message: 'Grok needs your approval to run rm -rf build' });
  await until(() => pushed.length > n0, 5000);
  await until(() => lastState() === '待选择', 3000); // 推送和状态消息先后到 (机器慢时状态晚一点)
  ok(lastState() === '待选择' && lastPush().body === 'Grok · Grok needs your approval to run rm -rf build' && !lastPush().actions, 'Grok 真要你确认：待选择，推送写上 Grok，不带按钮: ' + JSON.stringify(lastPush()));
  emit({ agent: 'codex', hook_event_name: 'PostToolUse', tool_name: 'Bash', child: true }); await wait(500);
  ok(lastState() === '待选择', 'Codex 子 Agent 的事件不算');
  emit({ agent: 'codex', hook_event_name: 'PermissionRequest', tool_name: 'Bash', command: 'npm test' });
  await until(() => pushed.length > n0 + 1, 5000);
  ok(lastPush().body === 'Codex · 要执行命令：npm test' && !lastPush().actions, 'Codex 要权限：推送写出命令和 Codex，不带按钮: ' + JSON.stringify(lastPush()));
  r = await J('POST', `/api/sessions/${sid}/answer`, { choice: 'allow', seq: lastPush().seq || 0 });
  ok(r.status === 409, '别的 Agent 的确认不能从通知上回答');
  emit({ agent: 'antigravity', hook_event_name: 'Stop', busy: true }); await wait(500);
  ok(lastState() === '运行中', 'Antigravity 步骤之间的 Stop：还是运行中');
  emit({ agent: 'antigravity', hook_event_name: 'Stop', last_assistant_message: 'Antigravity 做完了这件事' });
  await until(() => lastPush()?.title === 'HK2-1 · 完成', 5000);
  ok(lastState() === '完成' && lastPush().body === 'Antigravity · 做完了：Antigravity 做完了这件事' && lastDetail() === 'Antigravity · 做完了：Antigravity 做完了这件事', 'Antigravity 真的做完 (Stop)：完成，推送和状态都写上 Antigravity 和回复');
  ws.send(JSON.stringify({ type: 'data', data: 'b' })); await wait(500);
  emit({ agent: 'codex', hook_event_name: 'UserPromptSubmit', prompt: '再来' }); await wait(300);
  emit({ agent: 'codex', hook_event_name: 'Interrupt' }); await wait(500);
  ok(lastState() === '完成' && lastDetail() === 'Codex · 已中断', 'Codex 被打断 (Interrupt)：显示已中断');
  // Antigravity 没有「要权限」事件：钩子说在跑、屏幕上出现它的确认框就算待选择，推送写出命令；确认框没了回到运行中
  ws.send(JSON.stringify({ type: 'data', data: 'c' })); await wait(300);
  emit({ agent: 'antigravity', hook_event_name: 'PreInvocation', prompt: '执行一下测试' }); await wait(300);
  emit({ agent: 'antigravity', hook_event_name: 'PreToolUse', tool_name: 'run_command', command: 'echo 测试' }); await wait(500);
  ok(lastState() === '运行中', 'Antigravity 用工具前 (PreToolUse)：运行中');
  n0 = pushed.length;
  shellSt.write('\x1b[2J\x1b[HRequesting permission for:\r\n   echo 测试\r\nRun this command?\r\n> 1. Yes, run command\r\n  4. No, cancel\r\n');
  await until(() => pushed.length > n0 && lastState() === '待选择', 5000); // 推送和状态消息谁先到不一定
  ok(lastState() === '待选择' && lastPush().body === 'Antigravity · 要执行命令：echo 测试' && !lastPush().actions, 'Antigravity 屏幕上弹出确认框：待选择，推送写出命令，不带按钮: ' + JSON.stringify(lastPush()));
  shellSt.write('\x1b[2J\x1b[H测试\r\n'); await wait(1200);
  ok(lastState() === '运行中' && pushed.length === n0 + 1, 'Antigravity 确认框没了 (点过了)：回到运行中，不再推送');
  emit({ agent: 'antigravity', hook_event_name: 'Stop', reason: 'USER_CANCELED' }); await wait(500);
  ok(lastState() === '完成' && lastDetail() === 'Antigravity · 已中断', 'Antigravity 被你打断 (terminationReason=USER_CANCELED)：已中断');
  emit({ agent: 'antigravity', hook_event_name: 'PreInvocation', prompt: '再来' }); await wait(300);
  emit({ agent: 'antigravity', hook_event_name: 'Stop', reason: 'ERROR', error: 'quota exceeded' }); await wait(500);
  ok(lastState() === '报错' && lastDetail() === 'Antigravity · quota exceeded', 'Antigravity 出错结束 (terminationReason=ERROR)：报错，写出原因: ' + lastDetail());
  // 按 Esc 打断时 agy 一个事件都不报：钩子说在跑、屏幕最下面回到空闲的「? for shortcuts」就算已中断
  ws.send(JSON.stringify({ type: 'data', data: 'd' })); await wait(300);
  shellSt.write('\x1b[2J\x1b[H> 写一篇长文\r\nesc to cancel\r\n'); await wait(300);
  emit({ agent: 'antigravity', hook_event_name: 'PreInvocation', prompt: '写一篇长文' }); await wait(2000);
  ok(lastState() === '运行中', 'Antigravity 在跑 (底部是 esc to cancel)：运行中');
  shellSt.write('\x1b[2J\x1b[H> \r\n? for shortcuts                Gemini 3.8 Flash · low\r\n');
  await until(() => lastState() === '完成', 5000);
  ok(lastState() === '完成' && lastDetail() === 'Antigravity · 已中断', 'Antigravity 底部回到「? for shortcuts」(被 Esc 打断，没报事件)：已中断: ' + lastDetail());

  // Codex 出错结束 (额度用完等) 不报 Stop：钩子说在跑、屏幕上最新的是红色「■ 原因」、底部没在转 → 报错。
  // 终端拉高到 50 行：「■」在屏幕上面、离最底下 30 多行也要看得到 (实测网页上的终端常有 40 多行)
  ws.send(JSON.stringify({ type: 'resize', cols: 80, rows: 50 })); await wait(500);
  ws.send(JSON.stringify({ type: 'data', data: 'e' })); await wait(300);
  shellSt.write('\x1b[2J\x1b[H› 算一下 1+1\r\n\r\n• Working (2s • esc to interrupt)\r\n\r\n› Ask Codex to do anything\r\n'); await wait(300);
  emit({ agent: 'codex', hook_event_name: 'UserPromptSubmit', prompt: '算一下 1+1' }); await wait(2000);
  ok(lastState() === '运行中', 'Codex 在跑 (底部 esc to interrupt)：运行中');
  shellSt.write('\x1b[2J\x1b[H› 算一下 1+1\r\n\r\n■ You’ve hit your usage limit. Upgrade to Pro (https://example.com/pro), visit https://example.com/usage to\r\npurchase more credits or try again at Nov 4th, 2026 12:39 AM.\r\n\r\n  Approaching rate limits\r\n› 1. Switch to a smaller model\r\n  2. Keep current model\r\n');
  await until(() => lastState() === '报错', 5000);
  ok(lastState() === '报错' && /^Codex · You’ve hit your usage limit\. .*try again at Nov 4th/.test(lastDetail()), 'Codex 额度用完 (没报事件，屏幕上是「■」出错行)：报错，写出原因: ' + lastDetail());
  // 出错后又说了话：旧的「■」还在上面，但下面有新的你说的话，不算出错
  ws.send(JSON.stringify({ type: 'data', data: 'f' })); await wait(300);
  shellSt.write('\x1b[2J\x1b[H■ stream disconnected before completion.\r\n\r\n› 再试一次\r\n\r\n› Ask Codex to do anything\r\n'); await wait(300);
  emit({ agent: 'codex', hook_event_name: 'UserPromptSubmit', prompt: '再试一次' }); await wait(2500);
  ok(lastState() === '运行中', 'Codex 出错后又说了话 (旧「■」上面，下面有新问题)：还是运行中: ' + lastState());
  shellSt.write('\x1b[2J\x1b[H› 再试一次\r\n\r\n■ Conversation interrupted - use /feedback if something went wrong\r\n\r\n› Ask Codex to do anything\r\n');
  await until(() => lastState() === '完成', 5000);
  ok(lastState() === '完成' && lastDetail() === 'Codex · 已中断', 'Codex 屏幕上是「■ Conversation interrupted」：已中断: ' + lastDetail());

  // Claude Code 按 Esc 停了不报事件，正常答完报 Stop (可能晚到几百毫秒)。屏幕认不出真假 (对话模式拿走了输入框里的字、
  // 回答长得把你说的那句顶出屏幕：输入框空着、上面看不到回显、也没有 ⎿ Interrupted) 时先等 Stop 4 秒 (v1.86.59)
  const ccIdle = (above) => shellSt.write(`\x1b[2J\x1b[H${above}\r\n\r\n${'─'.repeat(60)}\r\n❯ \r\n${'─'.repeat(60)}\r\n  ⏵⏵ auto mode on (shift+tab to cycle)\r\n`);
  const ccBusy = () => shellSt.write(`\x1b[2J\x1b[H● 在写…\r\n\r\n✽ Spinning… (3s · ↓ 1.2k tokens · esc to interrupt)\r\n\r\n${'─'.repeat(60)}\r\n❯ \r\n${'─'.repeat(60)}\r\n  ⏵⏵ auto mode on (shift+tab to cycle)\r\n`);
  const sinceIntr = (i) => details.slice(i).filter((d) => /已中断/.test(d));
  // 1. 没等到 Stop (真被打断了)：4 秒后定已中断 —— v1.86.60 期限写成 now + 1500，每次复查往后推，一直「运行中」
  ws.send(JSON.stringify({ type: 'data', data: 'g' })); await wait(300);
  ccIdle('● 以前的回答');
  emit({ hook_event_name: 'UserPromptSubmit', prompt: '对话模式里发的第一句' }); await wait(2500);
  ok(lastState() === '运行中', 'Claude Code 屏幕认不出真假中断：先等 Stop (2.5 秒时还是运行中): ' + lastState());
  await until(() => lastState() === '完成', 6000);
  ok(lastState() === '完成' && /· 已中断$/.test(lastDetail()), 'Claude Code 屏幕认不出真假中断、4 秒没等到 Stop：定已中断 (不会一直运行中): ' + JSON.stringify({ s: lastState(), d: lastDetail() }));
  // 2. Stop 晚到 (正常答完)：按事件算做完了，中间不报已中断
  ws.send(JSON.stringify({ type: 'data', data: 'h' })); await wait(300);
  let di = details.length;
  emit({ hook_event_name: 'UserPromptSubmit', prompt: '对话模式里发的第二句' }); await wait(2000);
  emit({ hook_event_name: 'Stop', last_assistant_message: '答完了' });
  await until(() => lastState() === '完成', 4000); await wait(500);
  ok(lastState() === '完成' && lastDetail() === '做完了：答完了' && !sinceIntr(di).length, 'Claude Code 屏幕认不出真假中断、Stop 2 秒后才到：做完了，没报已中断: ' + JSON.stringify({ d: lastDetail(), intr: sinceIntr(di) }));
  // 3. 它自己报 (OSC 7501) idle、这一轮没报过 done = 按 Esc 停了：马上已中断 (屏幕上还画着转圈也一样)
  ws.send(JSON.stringify({ type: 'data', data: 'i' })); await wait(300);
  ccBusy();
  emit({ hook_event_name: 'UserPromptSubmit', prompt: '慢慢说' }); await wait(300);
  shellSt.write('\x1b]7501;state=working:app=claude-code\x1b\\'); await wait(1200);
  ok(lastState() === '运行中', 'Claude Code 报 working：运行中');
  let t0 = Date.now(); shellSt.write('\x1b]7501;state=idle:app=claude-code\x1b\\');
  await until(() => lastState() === '完成', 4000);
  const idleMs = Date.now() - t0;
  ok(lastState() === '完成' && lastDetail() === 'Claude Code · 已中断' && idleMs < 1000, `Claude Code 报 idle (按 Esc)：${idleMs}ms 就是已中断 (不等 Stop)`);
  // 4. 这一轮报过 done (正常答完) 以后又报 idle、Stop 晚到：不是打断，等 Stop 按做完了算
  ws.send(JSON.stringify({ type: 'data', data: 'j' })); await wait(300);
  ccIdle('❯ 正常说完\r\n\r\n● 说完了');
  di = details.length;
  emit({ hook_event_name: 'UserPromptSubmit', prompt: '正常说完' }); await wait(300);
  shellSt.write('\x1b]7501;state=working:app=claude-code\x1b\\'); await wait(300);
  shellSt.write('\x1b]7501;state=done:app=claude-code\x1b\\'); await wait(100);
  shellSt.write('\x1b]7501;state=idle:app=claude-code\x1b\\'); await wait(1500);
  ok(lastState() === '运行中' && !sinceIntr(di).length, 'Claude Code 报 done 再报 idle、Stop 还没到：不算打断: ' + JSON.stringify({ s: lastState(), intr: sinceIntr(di) }));
  emit({ hook_event_name: 'Stop', last_assistant_message: '说完了' });
  await until(() => lastState() === '完成', 4000);
  ok(lastState() === '完成' && lastDetail() === '做完了：说完了' && !sinceIntr(di).length, 'Claude Code 报 done 再报 idle、Stop 晚到：做完了: ' + JSON.stringify({ d: lastDetail(), intr: sinceIntr(di) }));

  // 钩子不是在网页上装的 (主机上已经有 hook.sh)：重新连上这台主机时认出来，同样只按钩子推送
  await J('POST', '/api/hooks/uninstall', { sid });
  fs.mkdirSync(path.join(home, '.ssh-web'), { recursive: true }); fs.writeFileSync(path.join(home, '.ssh-web/hook.sh'), HOOK_SH);
  ws.close();
  for (const x of await (await fetch(BASE + '/api/sessions')).json()) await fetch(BASE + '/api/sessions/' + x.id, { method: 'DELETE' });
  await wait(800);
  tailCh = null;
  // 顺带：主机上 SSH-WEB 装的 OpenCode 插件是旧版 (OpenCode 2 加载不了、每次弹错误框)，连上时自动换成新版；别人的同名文件不动
  const ocPlug = path.join(home, '.config/opencode/plugins/sshweb-status.js'), piExt2 = path.join(home, '.pi/agent/extensions/sshweb-status.ts');
  fs.mkdirSync(path.dirname(ocPlug), { recursive: true }); fs.mkdirSync(path.dirname(piExt2), { recursive: true });
  fs.writeFileSync(ocPlug, '// SSH-WEB 的 OpenCode 状态插件 (旧版)\nexport const SshWebStatus = async () => ({});\n');
  fs.writeFileSync(piExt2, '// 我自己写的扩展，碰巧同名\nexport default () => {};\n');
  const ws3 = new WebSocket(BASE.replace('http', 'ws') + '/ws');
  await new Promise((r) => ws3.on('open', r));
  ws3.send(JSON.stringify({ type: 'connect', hostId: host.id, title: 'HK3', cols: 80, rows: 24 }));
  await until(() => tailCh, 8000); await wait(800);
  n0 = pushed.length;
  shellSt.write('\x07'); await wait(1500);
  ok(!!tailCh && pushed.length === n0, '主机上已经有钩子：重新连上时认出来，响铃不推送');
  await until(() => fs.readFileSync(ocPlug, 'utf8') === OPENCODE_PLUGIN, 5000);
  ok(fs.readFileSync(ocPlug, 'utf8') === OPENCODE_PLUGIN && fs.readFileSync(piExt2, 'utf8').startsWith('// 我自己写的扩展'),
    '连上时 SSH-WEB 装的旧版 OpenCode 插件自动换成新版，别人的同名文件 (没有 SSH-WEB 标记) 不动');
  ws3.close();
  pushSrv.close();
  fs.rmSync(home, { recursive: true, force: true });
  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
});
