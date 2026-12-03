'use strict';
// 对话模式 × 真的 Claude Code 2.1.332 (测试机上装在缓存目录 /cache/cc332，没有就跳过)：模拟的 SSH 主机的 shell 是 python 伪终端 (test/ptywrap.py)
// 里的 claude，钩子事件 (它的 settings.json 里配的命令写进文件) 转给 SSH-WEB，会话文件走 SFTP，接口是假的 (按你说的话照剧本回)。
// 用浏览器 (电脑 Chromium、iPhone WebKit) 操作对话模式，核对项目负责人反复提的几样在真的 Claude Code 上对不对：
// 打 / 的命令列表读全、点了执行的就是它、删掉 / 收起；bash 模式 (!命令)；问你问题的多选题能提交；按 Esc 马上不转圈 (它自己报的 OSC 7501)
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { spawn } = require('child_process');
const { Server, utils: { sftp: { STATUS_CODE } } } = require('ssh2');
const { Terminal } = require('@xterm/headless');
const { BASE, ok, wait, run, hostKey, addHost, launch, waitFor, devices } = require('./helpers');
let CLAUDE = '/cache/cc332/node_modules/.bin/claude';
const CC319 = '/cache/cc/node_modules/.bin/claude'; // 2.1.319 (项目负责人 NAS 上的)：命令列表底下不写还有几个，见最后一段
const CC277 = '/cache/cc277/node_modules/.bin/claude'; // 2.1.277 (项目负责人 Windows 主机上的；测试机1 装了，没装跳过)：/effort 见最后
const WRAP = path.join(__dirname, 'ptywrap.py');
const J = JSON.stringify;
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rw-')));
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rh-')));
const HOOKS = path.join(home, 'hooks.jsonl');
fs.mkdirSync(path.join(work, 'src')); fs.writeFileSync(path.join(work, 'src', 'app.js'), '// app\n'); fs.writeFileSync(path.join(work, 'README.md'), '# 说明\n'); // @ 文件列表用
fs.writeFileSync(HOOKS, '');

// ---- 假的 Anthropic 接口：按你说的话 (SCRIPT 的键) 依次回
const SCRIPT = {
  '说一句话': [{ t: '好的，说完了。' }],
  '问我问题': [{ u: ['AskUserQuestion', { questions: [{ question: '用哪个数据库？', header: '数据库', multiSelect: false, options: [{ label: 'PostgreSQL', description: '关系型' }, { label: 'SQLite', description: '文件型' }] },
    { question: '要哪些功能？', header: '功能', multiSelect: true, options: [{ label: '登录', description: '账号密码' }, { label: '导出', description: 'CSV' }, { label: '通知', description: '推送' }] }] }] }, { t: '收到你的选择了。' }],
  '慢慢说': [{ t: '这句不该看到。', slow: 15000 }],
};
const SLOW = {};
const srv = http.createServer((req, res) => {
  let body = ''; req.on('data', (d) => body += d); req.on('end', () => {
    let j = {}; try { j = JSON.parse(body || '{}'); } catch {}
    if (!/\/v1\/messages/.test(req.url) || /count_tokens/.test(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(J({ input_tokens: 10 })); return; }
    const model = j.model || 'claude-opus-5-5', tools = (j.tools || []).map((t) => t.name), msgs = j.messages || [];
    let pi = -1, prompt = '';
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]; if (m.role !== 'user') continue;
      const c = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content || [];
      if (c.some((b) => b.type === 'tool_result')) continue;
      const txt = c.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      const key = Object.keys(SCRIPT).find((k) => txt.includes(k));
      if (key) { pi = i; prompt = key; break; }
    }
    const k = pi < 0 ? 0 : msgs.slice(pi + 1).filter((m) => m.role === 'assistant').length;
    const lastU = (() => { const m = msgs[msgs.length - 1]; const c = m && (typeof m.content === 'string' ? m.content : (m.content || []).map((x) => x.text || '').join(' ')); return String(c || ''); })();
    const main = tools.includes('Bash') && prompt && !/\[SUGGESTION MODE/.test(lastU);
    // 猜下一句 (prompt suggestion，最后一句是「[SUGGESTION MODE: …]」)：回「跑一下测试」(见下面消息预测那一项)
    const step = /\[SUGGESTION MODE/.test(lastU) ? { t: '跑一下测试' } : main ? (SCRIPT[prompt][k] || { t: '（脚本完了）' }) : { t: '好的' };
    const ev = (t, d) => res.write(`event: ${t}\ndata: ${J({ type: t, ...d })}\n\n`);
    if (/create a detailed summary|summary of the conversation/i.test(lastU)) { // /compact 压缩上下文：慢 3 秒 (看压缩的时候对话里显示什么)
      const sum = '<summary>之前说了一句话。</summary>';
      if (!j.stream) return setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(J({ id: 'msg_c', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: sum }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 30 } })); }, 3000);
      return setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        ev('message_start', { message: { id: 'msg_c', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }); ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: sum } }); ev('content_block_stop', { index: 0 });
        ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 30 } }); ev('message_stop', {}); res.end();
      }, 3000);
    }
    if (!j.stream) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(J({ id: 'msg_n', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: step.t || '好的' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } })); return; }
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      ev('message_start', { message: { id: 'msg_' + Date.now(), type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
      let idx = 0;
      if (step.t) { ev('content_block_start', { index: idx, content_block: { type: 'text', text: '' } }); ev('content_block_delta', { index: idx, delta: { type: 'text_delta', text: step.t } }); ev('content_block_stop', { index: idx }); idx++; }
      if (step.u) { ev('content_block_start', { index: idx, content_block: { type: 'tool_use', id: 'toolu_' + Date.now() + idx, name: step.u[0], input: {} } }); ev('content_block_delta', { index: idx, delta: { type: 'input_json_delta', partial_json: J(step.u[1]) } }); ev('content_block_stop', { index: idx }); idx++; }
      ev('message_delta', { delta: { stop_reason: step.u ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 30 } });
      ev('message_stop', {}); res.end();
    }, /\[SUGGESTION MODE/.test(lastU) ? 1500 : main ? (step.slow || SLOW[prompt] || 0) : 0); // 猜下一句：像真的接口那样慢一点 (马上回的话它这一轮还没收尾，常常不显示)
  });
});

// ---- Claude Code 的家目录：跳过第一次的问答；钩子事件写进 hooks.jsonl (测试转给 SSH-WEB)
const KEY = 'sk-ant-api03-' + 'x'.repeat(70) + 'ABCDEFGHIJKLMNOPQRST';
fs.writeFileSync(path.join(home, '.claude.json'), J({ hasCompletedOnboarding: true, lastOnboardingVersion: '2.1.332', numStartups: 5,
  customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] }, projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, allowedTools: [] } } }));
fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
const EVS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'Stop', 'StopFailure', 'SessionEnd'];
fs.writeFileSync(path.join(home, '.claude', 'settings.json'), J({ tui: 'default', theme: 'dark', permissions: { defaultMode: 'default' },
  hooks: Object.fromEntries(EVS.map((e) => [e, [{ ...(e === 'PreToolUse' || e === 'PostToolUse' || e === 'PermissionRequest' || e === 'PostToolUseFailure' ? { matcher: '*' } : {}), hooks: [{ type: 'command', command: `sh -c 'cat >> ${HOOKS}; echo >> ${HOOKS}'` }] }]])),
  }));

let tailCh = null, sid = '', shellProc = null, tails = 0;
const screen = { term: null };
const osc = []; // Claude Code 报的 OSC 7501 (只记 state=…)
// /effort (状态栏里点思考等级发的)：弹出来的做成按钮，点 high 设好 (2.1.332 是左右滑块，老版本不一样，各版本都看一下；屏幕打出来方便对着改)
async function effortCheck(p, who) {
  const wbox = () => p.evaluate(() => { const w = [...document.querySelectorAll('.term.active .ch-wait:not(.ch-cmdview):not(.ch-atview)')].at(-1); return w && { q: w.querySelector('.ch-wait-q')?.textContent || '', opts: [...w.querySelectorAll('.ch-opts button')].map((b) => b.textContent.trim()) }; });
  await p.locator('#dInput').click(); await p.keyboard.type('/effort'); await wait(700); await p.keyboard.press('Enter');
  await waitFor(p, () => document.querySelectorAll('.term.active .ch-wait .ch-opts button').length >= 3, null, 10000).catch(() => {});
  const ef = await wbox(), efScr = scr().split('\n').filter((l) => l.trim()).slice(-12).map((l) => l.trim().slice(0, 90));
  const iHigh = ef?.opts.findIndex((t) => /^high\b/i.test(t)) ?? -1;
  if (iHigh >= 0) await p.locator('.term.active .ch-wait .ch-opts button').nth(iHigh).click();
  await wait(2000);
  const done = scr().split('\n').filter((l) => /effort/i.test(l)).slice(-2).map((l) => l.trim().slice(0, 100));
  ok(ef && iHigh >= 0 && done.some((l) => /high/i.test(l) && /set|effort level/i.test(l)), `${who}：/effort：做成按钮，点 high 设好了: ${JSON.stringify({ q: ef?.q, opts: ef?.opts, efScr, done })}`);
  for (let i = 0; i < 3 && await p.locator('.term.active .ch-wait [data-k=esc]').count(); i++) { await p.locator('.term.active .ch-wait [data-k=esc]').click().catch(() => {}); await wait(800); }
}
const scr = () => { const t = screen.term; if (!t) return ''; const b = t.buffer.active, out = []; for (let y = 0; y < t.rows; y++) out.push(b.getLine(b.baseY + y)?.translateToString(true) || ''); return out.filter((l, i, a) => l.trim() || a[i - 1]?.trim()).join('\n'); };
// 钩子事件：hooks.jsonl 新加的行 → SSH-WEB 的读钩子通道 (同 hook.sh 写的格式)
let hookPos = 0;
setInterval(() => {
  const sz = fs.statSync(HOOKS).size; if (sz <= hookPos || !tailCh) return;
  const buf = Buffer.alloc(sz - hookPos); const fd = fs.openSync(HOOKS, 'r'); fs.readSync(fd, buf, 0, buf.length, hookPos); fs.closeSync(fd);
  const text = buf.toString('utf8'); const end = text.lastIndexOf('\n'); if (end < 0) return; hookPos += Buffer.byteLength(text.slice(0, end + 1));
  for (const l of text.slice(0, end).split('\n')) { if (!l.trim()) continue; let e; try { e = JSON.parse(l); } catch { continue; } tailCh.write(J({ v: 1, t: 1, tabs: sid, pane: '', proj: work, ...e }) + '\n'); }
}, 80).unref();

new Server({ hostKeys: [hostKey()] }, (conn) => {
  conn.on('authentication', (ctx) => ctx.accept());
  conn.on('ready', () => conn.on('session', (acc) => {
    const s = acc(); const size = { rows: 40, cols: 110 }; let proc = null;
    s.on('pty', (a, r, info) => { size.rows = info.rows; size.cols = info.cols; a(); });
    s.on('window-change', (a, r, info) => { size.rows = info.rows; size.cols = info.cols; a && a(); if (proc) { proc.stdio[3].write(`${info.rows} ${info.cols}\n`); screen.term?.resize(info.cols, info.rows); } });
    s.on('shell', (a) => {
      const st = a();
      proc = shellProc = spawn('python3', ['-u', WRAP, String(size.rows), String(size.cols), CLAUDE], { cwd: work, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        env: { ...process.env, HOME: home, ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + srv.address().port, ANTHROPIC_API_KEY: KEY, TERM: 'xterm-256color', LANG: 'C.UTF-8', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '1' } });
      screen.term = new Terminal({ cols: size.cols, rows: size.rows, allowProposedApi: true, scrollback: 2000 });
      screen.term.parser.registerOscHandler(7501, (d) => { osc.push(d.replace(/:app=claude-code.*/, '')); return true; }); // 它自己报的状态 (核对正常答完 / 按 Esc 报的什么)
      proc.stdout.on('data', (d) => { st.write(d); screen.term.write(d); });
      proc.stderr.on('data', (d) => process.stderr.write(d));
      st.on('data', (d) => { try { proc.stdin.write(d); } catch {} });
      proc.on('exit', () => { try { st.exit(0); st.end(); } catch {} });
      st.on('close', () => { try { proc.kill(); } catch {} });
    });
    s.on('exec', (a, r, info) => {
      const ch = a();
      if (info.command.includes('tail -n 0 -F')) { tailCh = ch; ch.write('SSHWEB_HOOKS=1\n'); return; }
      const tm = /tail -c \+(\d+) -F -- '([^']+)'/.exec(info.command);
      if (tm) {
        tails++; let pos = +tm[1] - 1;
        const pump = () => { try { const sz = fs.statSync(tm[2]).size; if (sz > pos) { const fd = fs.openSync(tm[2], 'r'), buf = Buffer.alloc(sz - pos); fs.readSync(fd, buf, 0, buf.length, pos); fs.closeSync(fd); pos = sz; ch.write(buf); } } catch {} };
        pump(); const iv = setInterval(pump, 50); ch.on('close', () => clearInterval(iv)); return;
      }
      // 列项目里的文件 (lib/project.js 的 files：不是 git 仓库时 find)：真的跑 (只读；别的命令照旧不跑，免得改了测试的环境)
      if (/ find \. \\\(/.test(info.command)) {
        const pr = spawn('sh', ['-c', info.command], { cwd: work });
        pr.stdout.on('data', (d) => ch.write(d)); pr.stderr.on('data', (d) => ch.stderr.write(d));
        pr.on('close', (code) => { ch.exit(code || 0); ch.end(); }); return;
      }
      ch.exit(1); ch.end();
    });
    s.on('sftp', (accept) => {
      const sf = accept(); const hs = new Map(); let next = 1;
      const abs = (p) => path.resolve(home, p);
      const handle = (v) => { const h = Buffer.alloc(4); h.writeUInt32BE(next); hs.set(next++, v); return h; };
      const get = (h) => hs.get(h.readUInt32BE());
      const err = (id, e) => sf.status(id, e && e.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE);
      const attrs = (st) => ({ mode: st.mode, uid: 0, gid: 0, size: st.size, atime: st.atimeMs / 1000 | 0, mtime: st.mtimeMs / 1000 | 0 });
      sf.on('REALPATH', (id, p) => { const x = abs(p); sf.name(id, [{ filename: x, longname: x, attrs: {} }]); });
      sf.on('STAT', (id, p) => { try { sf.attrs(id, attrs(fs.statSync(abs(p)))); } catch (e) { err(id, e); } });
      sf.on('LSTAT', (id, p) => { try { sf.attrs(id, attrs(fs.lstatSync(abs(p)))); } catch (e) { err(id, e); } });
      sf.on('OPENDIR', (id, p) => { try { sf.handle(id, handle({ dir: abs(p), list: fs.readdirSync(abs(p)), done: false })); } catch (e) { err(id, e); } });
      sf.on('READDIR', (id, h) => { const d = get(h); if (!d || d.done) return sf.status(id, STATUS_CODE.EOF); d.done = true; sf.name(id, d.list.map((n) => ({ filename: n, longname: n, attrs: attrs(fs.statSync(path.join(d.dir, n))) }))); });
      sf.on('OPEN', (id, p) => { try { sf.handle(id, handle({ fd: fs.openSync(abs(p), 'r') })); } catch (e) { err(id, e); } });
      sf.on('READ', (id, h, off, len) => { const buf = Buffer.alloc(len); const n = fs.readSync(get(h).fd, buf, 0, len, off); if (!n) return sf.status(id, STATUS_CODE.EOF); sf.data(id, buf.subarray(0, n)); });
      sf.on('CLOSE', (id, h) => { const f = get(h); if (f && f.fd != null) fs.closeSync(f.fd); hs.delete(h.readUInt32BE()); sf.status(id, STATUS_CODE.OK); });
    });
  }));
}).listen(2431, '127.0.0.1');

const SPY = () => {
  window.__copied = undefined;
  const w = async (t) => { window.__copied = t; };
  try { if (navigator.clipboard) navigator.clipboard.writeText = w; else Object.defineProperty(navigator, 'clipboard', { value: { writeText: w } }); } catch {}
  const g = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (t, ...a) { return /webgl/.test(t) ? null : g.call(this, t, ...a); };
  // 服务端发来的状态 (运行中 / 完成 · 已中断 …)，核对正常答完不报已中断、按 Esc 报
  window.__states = [];
  const W = window.WebSocket;
  window.WebSocket = class extends W { constructor(...a) { super(...a); this.addEventListener('message', (e) => { if (typeof e.data !== 'string') return; try { const m = JSON.parse(e.data); if (m.type === 'state') window.__states.push(m.label + (m.detail ? '：' + m.detail : '')); } catch {} }); } };
};


const start = async (browser, dev, first) => {
  const ctx = await browser.newContext(dev); await ctx.addInitScript(SPY);
  const p = await ctx.newPage(); p.on('pageerror', (e) => ok(false, '页面出错: ' + e.message));
  const before = new Set(first ? (await (await fetch(BASE + '/api/sessions')).json()).map((x) => x.id) : []); // 新开的标签：不认之前开着的
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)'); await wait(800);
  if (first) await p.evaluate(() => [...document.querySelectorAll('.host')].find((h) => h.textContent.includes('REAL'))?.click());
  else { await p.waitForSelector('.tab', { timeout: 10000 }).catch(() => {}); await p.locator('.tab').first().click().catch(() => {}); } // 别的设备：接上同一个标签
  await waitFor(p, () => !!document.querySelector('.tab.active .dot.ok'), null, 20000).catch(() => {});
  for (let i = 0; i < 40 && !sid; i++) { sid = ((await (await fetch(BASE + '/api/sessions')).json()).find((x) => x.status === 'connected' && !before.has(x.id))?.id) || ''; if (!sid) await wait(250); }
  for (let i = 0; i < 60 && !/❯|>/.test(scr().split('\n').slice(-12).join('\n')); i++) await wait(250); // 等它画出输入框
  await wait(1500);
  return { ctx, p };
};
const cmdInfo = (p) => p.evaluate(() => ({ q: document.querySelector('.term.active .ch-cmdview .ch-wait-q')?.textContent || '', names: [...document.querySelectorAll('.term.active .ch-slash-opts button b')].map((b) => b.textContent),
  cur: [...document.querySelectorAll('.term.active .ch-slash-opts button')].findIndex((b) => b.classList.contains('cur')),
  vis: (() => { const c = document.querySelector('.term.active .ch-slash-opts button.cur'), b = c?.parentElement; if (!c) return false; const r = c.getBoundingClientRect(), br = b.getBoundingClientRect(); return r.top >= br.top - 1 && r.bottom <= br.bottom + 1; })(), waits: document.querySelectorAll('.term.active .ch-wait').length }));

run(async () => {
  if (!fs.existsSync(CLAUDE)) { ok(true, '没有 Claude Code 2.1.332 (/cache/cc332)，跳过'); process.exit(0); }
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  await addHost('REAL', 2431);
  await fetch(BASE + '/api/settings/chat', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: J({ on: true }) });
  const { webkit } = require('playwright-core');
  for (const [who, mk, dev] of [['电脑', () => launch(), { viewport: { width: 1280, height: 860 } }], ['iPhone', () => webkit.launch(), devices['iPhone 13']]]) {
    const browser = await mk();
    const { ctx, p } = await start(browser, dev, who === '电脑');
    const mobile = who === 'iPhone';
    const typeIn = async (t) => { if (mobile) { await p.tap('#mInput'); await p.keyboard.type(t); } else { await p.locator('#dInput').click(); await p.keyboard.type(t); } };
    const sendIt = async (t) => { await typeIn(t); if (mobile) await p.tap('#mForm button[type=submit]'); else await p.keyboard.press('Enter'); };
    if (!mobile) {
      const o0 = osc.length;
      await sendIt('说一句话');
      await waitFor(p, () => /好的，说完了/.test(document.querySelector('.term.active .ch-items')?.textContent || ''), null, 25000).catch(() => {});
      // 正常答完：它报 done (按 Esc 才报 idle)，状态是完成、不报已中断 (过了等 Stop 的 4 秒再看；v1.86.59 修的「正常答完偶报已中断」)
      await wait(5000);
      const st1 = await p.evaluate(() => window.__states.slice());
      ok(osc.slice(o0).includes('state=done') && st1.some((x) => /^完成/.test(x)) && !st1.some((x) => /已中断/.test(x)),
        `${who}：正常答完：它报 done，状态完成、没报已中断: ${JSON.stringify({ osc: osc.slice(o0), st: st1.slice(-4) })}`);
    }
    await waitFor(p, () => !!document.querySelector('.term.active .chat:not(.hidden) .ch-item'), null, 25000).catch(() => {});
    ok(await p.evaluate(() => !!document.querySelector('.term.active .chat:not(.hidden) .ch-item')), `${who}：对话模式显示出对话`);
    // 打 /：Claude Code 一页只画 20 来个 (底下「↑ n more ↓ m more」)，在后台读全了 (80 多个)，它那边挪回第一个
    await typeIn('/');
    await waitFor(p, () => /共 \d+ 个/.test(document.querySelector('.term.active .ch-cmdview .ch-wait-q')?.textContent || ''), null, 15000).catch(() => {});
    await wait(500);
    const v = await cmdInfo(p), sel = scr().split('\n').find((l) => /^\s+❯ \//.test(l)) || '';
    // 第一个不一定是 /add-dir：它把最近用过的排在前面
    ok(v.names.length >= 70 && v.cur === 0 && v.vis && sel.includes(v.names[0] + ' ') && v.names.length === new Set(v.names).size && /共 \d+ 个/.test(v.q),
      `${who}：打 / ：全部命令都读出来了 (${v.names.length} 个，不重复)，Claude Code 那边挪回了第一个，列表里看得到它: ${JSON.stringify({ vis: v.vis, q: v.q, ...(!v.names.length && { cols: screen.term?.cols, scr: scr().split('\n').slice(-14) }), first: v.names.slice(0, 2), last: v.names.slice(-2), sel: sel.trim().slice(0, 20) })}`);
    // 删掉 /：命令列表那块收起，不留黄框
    if (mobile) await p.tap('#mobileBar .mkeys button[data-k=bs]'); else await p.keyboard.press('Backspace');
    await waitFor(p, () => !document.querySelector('.term.active .ch-wait'), null, 4000).catch(() => {});
    const after = await cmdInfo(p);
    ok(!after.waits && !(await p.evaluate(() => document.querySelector('#deskBar.cmd, #mobileBar.cmd'))), `${who}：删掉 /：命令列表那块收起，没有黄框: ${JSON.stringify(after.waits)}`);
    // 再打 /，点后面的 /output-style：执行的就是它
    await typeIn('/');
    await waitFor(p, () => /共 \d+ 个/.test(document.querySelector('.term.active .ch-cmdview .ch-wait-q')?.textContent || ''), null, 15000).catch(() => {});
    await wait(400);
    const v2 = await cmdInfo(p), idx = v2.names.indexOf('/output-style');
    if (idx >= 0) await p.locator('.term.active .ch-slash-opts button').nth(idx).click();
    await waitFor(p, () => false, null, 2500).catch(() => {});
    ok(idx >= 0 && /output styles?|Available styles/i.test(scr()), `${who}：点后面的 /output-style：执行的就是它 (第 ${idx + 1} 个)`);
    if (!mobile) {
      // 斜杠命令打开的界面 (/config，最下面「↓ to navigate · ↑ to switch tabs · Esc to go back」)：对话最下面显示终端画面和 ↑ ↓ 回车 Esc；点 Esc 关掉，那块收起
      // (/model 那种带编号的做成了选项按钮，不是这个)
      // (v1.86.33 起 /config 的设置做成了按钮，见下面；这里看 Esc 关得掉)
      await typeIn('/config'); await wait(600); await p.keyboard.press('Enter');
      await waitFor(p, () => document.querySelectorAll('.term.active .ch-wait .ch-opts button').length >= 10, null, 10000).catch(() => {});
      const pm = await p.evaluate(() => ({ q: document.querySelector('.term.active .ch-wait-q')?.textContent || '', snap: document.querySelector('.term.active .ch-wait .ch-snap')?.textContent || '', n: document.querySelectorAll('.term.active .ch-wait .ch-opts button').length }));
      for (let i = 0; i < 3 && await p.locator('.term.active .ch-wait [data-k=esc]').count(); i++) { // 它的 /config 按一下 Esc 先退回上一层，再按一下才关
        await p.locator('.term.active .ch-wait [data-k=esc]').click().catch(() => {});
        await waitFor(p, () => !document.querySelector('.term.active .ch-wait'), null, 2500).catch(() => {});
      }
      const pmGone = !(await p.locator('.term.active .ch-wait').count());
      ok(pm.n >= 10 && pmGone,
        `${who}：/config 打开的界面：设置做成按钮，点 Esc 关掉 (它要按两下)、那块收起: ${JSON.stringify({ q: pm.q.slice(0, 20), n: pm.n, gone: pmGone })}`);
      // 记成 system 的斜杠命令 (项目负责人 2026-11-29 问「其他的 / 命令也有执行过程吗」，实测这几个 CLI 里有、对话里没有)：
      // /context 显示成表 (总用量、各项占多少)，/agents 的说明，打错的命令写「没有这个命令」；做完不多转「运行中」
      const spinning = () => p.evaluate(() => !!document.querySelector('.term.active .ch-busy .ch-spin'));
      const spinLog = [];
      const runCmd = async (c, done) => {
        await typeIn(c); await wait(700); const t0 = Date.now(); await p.keyboard.press('Enter');
        let spun = 0;
        for (let i = 0; i < 25; i++) {
          await wait(200);
          if (await spinning()) { spun++; spinLog.push(`${c} ${Date.now() - t0}ms ${await p.evaluate(() => (document.querySelector('.term.active .ch-busy-t')?.textContent || '') + ' 点:' + (document.querySelector('.tab.active .dot')?.className || ''))} 屏幕:${JSON.stringify(scr().split('\n').filter((l) => l.trim()).slice(-4).map((l) => l.trim().slice(0, 40)))}`); }
          if (i >= 14 && await p.evaluate(done)) break;
        }
        return spun;
      };
      const sp1 = await runCmd('/context', () => /Free space/.test([...document.querySelectorAll('.term.active .ch-sysmd')].at(-1)?.textContent || ''));
      const cx = await p.evaluate(() => { const m = [...document.querySelectorAll('.term.active .ch-sysmd')].at(-1);
        return { rows: m ? m.querySelectorAll('table tr').length : 0, h: m?.querySelector('h2')?.textContent || '', chip: [...document.querySelectorAll('.term.active .ch-cmd-chip')].some((c) => c.textContent === '/context'),
          grid: [...document.querySelectorAll('.term.active .ch-out')].some((x) => /⛶/.test(x.textContent)) }; });
      ok(cx.chip && /Context Usage/.test(cx.h) && cx.rows >= 4 && !cx.grid && !sp1, `${who}：/context：对话里有这条命令，下面显示成表 (总用量、各项)，不留格子图，不转圈: ${JSON.stringify({ ...cx, sp1, spinLog })}`);
      const sp2 = await runCmd('/agents', () => [...document.querySelectorAll('.term.active .ch-out')].some((x) => /wizard has been removed/.test(x.textContent)));
      const ag = await p.evaluate(() => [...document.querySelectorAll('.term.active .ch-out')].some((x) => /wizard has been removed/.test(x.textContent)));
      ok(ag && !sp2, `${who}：/agents：下面显示它写的说明，不转圈: ${JSON.stringify({ ag, sp2 })}`);
      const sp3 = await runCmd('/todos', () => [...document.querySelectorAll('.term.active .ch-sys.sub-warn')].some((x) => x.textContent === '没有这个命令：/todos'));
      const un = await p.evaluate(() => [...document.querySelectorAll('.term.active .ch-sys.sub-warn')].map((x) => x.textContent));
      ok(un.includes('没有这个命令：/todos') && !sp3, `${who}：打错的命令 (/todos)：写一行「没有这个命令：/todos」，不转圈: ${JSON.stringify({ un, sp3, scr: /Unknown command/.test(scr()) })}`);
      // 列表那种界面做成按钮 (项目负责人 2026-11-29「都做」：/resume、/hooks、/release-notes、/rewind 以前是终端画面 + ↑ ↓)：
      // /release-notes 二十几项 (底下「↓ 428 more」、提示在二十几行以下)、点 Version 2.1.331 一步步挪过去、看指着的是它再回车 (打开的就是它)。
      // 它是第几个看在线的更新记录 (以前是第 3 个，2026-12-03 出了更新的版本成了第 6 个)，不写死
      const wbox = () => p.evaluate(() => { const w = [...document.querySelectorAll('.term.active .ch-wait:not(.ch-cmdview):not(.ch-atview)')].at(-1); return w && { q: w.querySelector('.ch-wait-q')?.textContent || '', opts: [...w.querySelectorAll('.ch-opts button')].map((b) => b.textContent.trim()), hdr: w.querySelectorAll('.ch-opt-h').length, more: !!w.querySelector('.ch-opt-more'), keys: [...w.querySelectorAll('.ch-wait-keys button')].map((b) => b.textContent) }; });
      const closeAll = async () => { for (let i = 0; i < 4 && await p.locator('.term.active .ch-wait [data-k=esc]').count(); i++) { await p.locator('.term.active .ch-wait [data-k=esc]').click().catch(() => {}); await wait(800); } };
      await typeIn('/release-notes'); await wait(700); await p.keyboard.press('Enter');
      await waitFor(p, () => document.querySelectorAll('.term.active .ch-wait .ch-opts button').length >= 10, null, 10000).catch(() => {});
      const rn = await wbox();
      const i331 = rn?.opts.findIndex((t) => /^Version 2\.1\.331\b/.test(t)) ?? -1;
      if (i331 >= 0) await p.locator('.term.active .ch-wait .ch-opts button').nth(i331).click();
      await wait(2500);
      const rnScr = scr().split('\n').filter((l) => l.trim()).slice(-12).map((l) => l.trim().slice(0, 60));
      const rnOut = await p.evaluate(() => [...document.querySelectorAll('.term.active .ch-items .ch-out, .term.active .ch-items .ch-sys')].slice(-2).map((e) => e.textContent.slice(0, 160)));
      ok(rn && rn.q === 'Release notes' && rn.opts.length >= 15 && /^All versions/.test(rn.opts[0]) && rn.more && rn.keys.includes('←') && i331 >= 1 && /2\.1\.331/.test(rnScr.join('\n') + rnOut.join('\n')),
        `${who}：/release-notes 做成按钮 (二十几项、写着还有更多)，点 Version 2.1.331 挪过去回车打开了它: ${JSON.stringify({ q: rn?.q, n: rn?.opts.length, first: rn?.opts[0], more: rn?.more, keys: rn?.keys, i331, rnScr, rnOut })}`);
      await closeAll();
      // /hooks：按事件分组，事件名是分组标题 (只显示)，下面的钩子是按钮
      await typeIn('/hooks'); await wait(700); await p.keyboard.press('Enter');
      await waitFor(p, () => !!document.querySelector('.term.active .ch-wait .ch-opt-h'), null, 10000).catch(() => {});
      const hk = await wbox();
      ok(hk && hk.hdr >= 3 && hk.opts.length >= 3 && hk.opts.every((t) => /\[User\]/.test(t)), `${who}：/hooks：事件名是分组标题 (不能点)，钩子是按钮: ${JSON.stringify({ hdr: hk?.hdr, opts: hk?.opts.slice(0, 2), n: hk?.opts.length })}`);
      await closeAll();
      // /effort (状态栏里点思考等级发的，v1.86.48)：它是左右挪的滑块 (▲ 指着现在的、下面 low medium high xhigh max、「←/→ to adjust」)，
      // 做成按钮；点 high：用 ← → 挪过去、看准了回车，它写「Set effort level to high」
      await typeIn('/effort'); await wait(700); await p.keyboard.press('Enter');
      await waitFor(p, () => document.querySelectorAll('.term.active .ch-wait .ch-opts button').length >= 3, null, 10000).catch(() => {});
      const ef = await wbox(), efScr = scr().split('\n').filter((l) => l.trim()).slice(-8).map((l) => l.trim().slice(0, 70));
      const iHigh = ef?.opts.findIndex((t) => t === 'high') ?? -1;
      if (iHigh >= 0) await p.locator('.term.active .ch-wait .ch-opts button').nth(iHigh).click();
      await wait(2000);
      const efDone = scr();
      ok(ef && ef.q === 'Effort' && ['low', 'medium', 'high'].every((t) => ef.opts.includes(t)) && ef.keys.includes('←') && /Set effort level to high/.test(efDone),
        `${who}：/effort 的滑块做成按钮 (low medium high …)，点 high 挪过去回车设好了: ${JSON.stringify({ q: ef?.q, opts: ef?.opts, efScr, done: efDone.split('\n').filter((l) => /effort/i.test(l)).slice(-2) })}`);
      await closeAll();
      // /config：设置做成按钮 (提示在二十几行以下，以前认不出)；不点 (会改设置)
      await typeIn('/config'); await wait(700); await p.keyboard.press('Enter');
      await waitFor(p, () => document.querySelectorAll('.term.active .ch-wait .ch-opts button').length >= 10, null, 10000).catch(() => {});
      const cf = await wbox();
      ok(cf && /^Auto-compact\b/.test(cf.opts[0] || '') && cf.opts.length >= 15 && cf.keys.includes('→'), `${who}：/config：设置做成按钮，界面键里有 ← →: ${JSON.stringify({ q: cf?.q, first: cf?.opts[0], n: cf?.opts.length, keys: cf?.keys })}`);
      await closeAll();
      // @ 文件 (项目负责人 2026-11-29「都做」：CLI 里打 @ 列出文件，对话模式里没有)：打「看一下 @app」列出项目里的 src/app.js，回车填成「@src/app.js 」
      await typeIn('看一下 @app');
      await waitFor(p, () => [...document.querySelectorAll('.term.active .ch-atview button')].some((b) => /app\.js/.test(b.textContent)), null, 10000).catch(() => {});
      const at = await p.evaluate(() => ({ q: document.querySelector('.term.active .ch-atview .ch-wait-q')?.textContent || '', opts: [...document.querySelectorAll('.term.active .ch-atview button')].map((b) => b.textContent) }));
      await p.keyboard.press('Enter'); await wait(300);
      const atv = await p.locator('#dInput').inputValue();
      ok(at.opts[0] === 'app.jssrc/' && atv === '看一下 @src/app.js ' && !(await p.locator('.term.active .ch-atview').count()), `${who}：打 @app：列出项目里的 src/app.js，回车填成「@src/app.js 」、列表收起: ${JSON.stringify({ at, atv })}`);
      await p.locator('#dInput').fill('');
      // bash 模式：在下方输入框打「!echo hi-bash」回车：显示成「你执行的命令」+ 输出，不是带标签的气泡
      await sendIt('!echo hi-bash');
      await waitFor(p, () => [...document.querySelectorAll('.term.active .ch-tool')].some((x) => /你执行的命令/.test(x.textContent) && x.classList.contains('st-ok')), null, 15000).catch(() => {});
      const bs = await p.evaluate(() => ({ row: [...document.querySelectorAll('.term.active .ch-tool')].find((x) => /你执行的命令/.test(x.textContent))?.textContent.replace(/\s+/g, ' ').trim().slice(0, 60), tags: [...document.querySelectorAll('.term.active .ch-user .ch-bubble')].some((b) => /bash-/.test(b.textContent)) }));
      ok(/echo hi-bash/.test(bs.row || '') && !bs.tags, `${who}：bash 模式：「你执行的命令 echo hi-bash」✓，没有带标签的气泡: ${JSON.stringify(bs)}`);
      // 消息预测 (项目负责人「cli 有出现文字，输入框没有自动出文字」)：说一句话，它猜的下一句 (假接口回「跑一下测试」) 画在它输入框里，
      // 下方输入框的提示字换成它，空着按 Tab 填进来 (不发给终端)
      await sendIt('说一句话');
      await waitFor(p, () => /^跑一下测试/.test(document.getElementById('dInput').placeholder), null, 15000).catch(() => {});
      const sgp = await p.evaluate(() => document.getElementById('dInput').placeholder);
      await p.locator('#dInput').click(); await p.keyboard.press('Tab'); await wait(300);
      const sgv = await p.locator('#dInput').inputValue();
      await p.locator('#dInput').fill('');
      ok(/^跑一下测试 · Tab 填入$/.test(sgp) && sgv === '跑一下测试', `${who}：它猜的下一句显示成下方输入框的提示字，按 Tab 填进来: ${JSON.stringify({ sgp, sgv, scr: scr().split('\n').filter((l) => /^\s*[❯>]/.test(l)).at(-1) })}`);
      // 问你问题：单选点一个 → 多选勾一个、点「提交这一题」→ 最后一屏点「Submit answers」→ 它收到了
      await sendIt('问我问题');
      await waitFor(p, () => /PostgreSQL/.test(document.querySelector('.term.active .ch-wait .ch-opts')?.textContent || ''), null, 20000).catch(() => {});
      await p.locator('.term.active .ch-wait .ch-opts button', { hasText: 'PostgreSQL' }).click();
      await waitFor(p, () => /登录/.test(document.querySelector('.term.active .ch-wait .ch-opts')?.textContent || ''), null, 8000).catch(() => {});
      await p.locator('.term.active .ch-wait .ch-opts button', { hasText: '登录' }).click();
      await waitFor(p, () => /\[✔\] 登录/.test(document.querySelector('.term.active .ch-wait .ch-opts')?.textContent || ''), null, 5000).catch(() => {});
      const ticked = await p.evaluate(() => document.querySelector('.term.active .ch-wait .ch-opts')?.textContent || '');
      await p.locator('.term.active .ch-wait .ch-opts button.submit').click();
      await waitFor(p, () => /Submit answers/.test(document.querySelector('.term.active .ch-wait .ch-opts')?.textContent || ''), null, 8000).catch(() => {});
      const review = await p.evaluate(() => document.querySelector('.term.active .ch-wait-q')?.textContent || '');
      await p.locator('.term.active .ch-wait .ch-opts button', { hasText: 'Submit answers' }).click();
      await waitFor(p, () => /收到你的选择了/.test(document.querySelector('.term.active .ch-items')?.textContent || ''), null, 15000).catch(() => {});
      ok(/\[✔\] 登录/.test(ticked) && /PostgreSQL/.test(review) && /登录/.test(review) && /收到你的选择了/.test(await p.evaluate(() => document.querySelector('.term.active .ch-items')?.textContent || '')),
        `${who}：问你问题：单选、多选勾上、点「提交这一题」、最后一屏「Submit answers」都用按钮做完了，它收到了: ${JSON.stringify({ review: review.slice(0, 80) })}`);
      // 按 Esc 打断：它自己报 (OSC 7501) 停了，对话里马上不转圈
      await sendIt('慢慢说');
      await waitFor(p, () => !!document.querySelector('.term.active .ch-busy .ch-spin'), null, 15000).catch(() => {});
      await wait(2500);
      const sp0 = await p.locator('.term.active .ch-busy .ch-spin').count();
      const te = Date.now(); await p.locator('#dInput').press('Escape');
      await waitFor(p, () => !document.querySelector('.term.active .ch-busy .ch-spin'), null, 8000).catch(() => {});
      const ted = Date.now() - te;
      ok(sp0 === 1 && !(await p.locator('.term.active .ch-busy .ch-spin').count()) && ted < 2000, `${who}：按 Esc 打断：${ted}ms 就不再转圈`);
      const st2 = await p.evaluate(() => window.__states.at(-1));
      ok(/^完成：Claude Code · 已中断/.test(st2 || ''), `${who}：按 Esc 打断：状态是已中断: ${JSON.stringify({ st: st2, osc: osc.slice(-3) })}`);
    }
    await ctx.close(); await browser.close();
  }
  // ---- Claude Code 2.1.319 (项目负责人 NAS 上的，项目负责人 2026-11-29 截图「打了 / 没出现命令」「彻底解决这个 / 命令 bug」)：
  // 命令列表一屏只画放得下的 9 个左右，底下不写还有几个，指着的过了中间跟着往下滚，最后一个再按 ↓ 回到第一个。窗口窄 (520px，终端 84 列) 时说明折成两行
  if (fs.existsSync(CC319)) {
    CLAUDE = CC319; sid = '';
    const who = '2.1.319', browser = await launch();
    const { ctx, p } = await start(browser, { viewport: { width: 520, height: 640 } }, true);
    await p.locator('#dInput').click(); await p.keyboard.type('说一句话'); await p.keyboard.press('Enter');
    await waitFor(p, () => /好的，说完了/.test(document.querySelector('.term.active .ch-items')?.textContent || ''), null, 25000).catch(() => {});
    ok(/Claude Code v2\.1\.319/.test(scr()) && await p.evaluate(() => !!document.querySelector('.term.active .chat:not(.hidden) .ch-item')), `${who}：对话模式显示出对话`);
    await p.locator('#dInput').click(); await p.keyboard.type('/');
    await waitFor(p, () => /共 \d+ 个/.test(document.querySelector('.term.active .ch-cmdview .ch-wait-q')?.textContent || ''), null, 20000).catch(() => {});
    await wait(500);
    const v = await cmdInfo(p), sel = scr().split('\n').find((l) => /^\s+❯ \//.test(l)) || '';
    ok(v.names.length >= 70 && v.cur === 0 && v.vis && sel.includes(v.names[0] + ' ') && v.names.length === new Set(v.names).size && v.names.includes('/add-dir'),
      `${who}：打 / ：底下不写还有几个，一屏屏挪着读全了 (${v.names.length} 个，不重复)，指着的回到第一个: ${JSON.stringify({ q: v.q, vis: v.vis, first: v.names.slice(0, 2), last: v.names.slice(-2), sel: sel.trim().slice(0, 20), ...(!v.names.length && { scr: scr().split('\n').slice(-12) }) })}`);
    const idx = v.names.indexOf('/output-style');
    if (idx >= 0) await p.locator('.term.active .ch-slash-opts button').nth(idx).click();
    await waitFor(p, () => false, null, 2500).catch(() => {});
    ok(idx >= 0 && /output styles?|Available styles/i.test(scr()), `${who}：点后面的 /output-style：执行的就是它 (第 ${idx + 1} 个)`);
    // /compact 压缩上下文 (不报钩子)：压缩的时候对话最下面转圈、写「正在压缩上下文」，做完了写「上下文已压缩」
    await p.locator('#dInput').click(); await p.keyboard.type('/compact'); await wait(700); await p.keyboard.press('Enter');
    await waitFor(p, () => /压缩/.test(document.querySelector('.term.active .ch-busy-t')?.textContent || ''), null, 3000).catch(() => {});
    const cz = await p.evaluate(() => ({ spin: !!document.querySelector('.term.active .ch-busy .ch-spin'), t: document.querySelector('.term.active .ch-busy-t')?.textContent || '' }));
    await waitFor(p, () => /上下文已压缩/.test(document.querySelector('.term.active .ch-items')?.textContent || ''), null, 10000).catch(() => {});
    // 压缩完它整屏重画，服务端以前按输出多少算「运行中」再转一两秒 (项目负责人 2026-11-29 要去掉)：屏幕上是它闲着的输入框就不算，马上停、之后也不再转
    const tc = Date.now();
    await waitFor(p, () => !document.querySelector('.term.active .ch-busy .ch-spin'), null, 8000).catch(() => {});
    const tcs = Date.now() - tc;
    let again = 0;
    for (let i = 0; i < 15; i++) { await wait(200); if (await p.evaluate(() => !!document.querySelector('.term.active .ch-busy .ch-spin'))) again++; }
    const czDone = await p.evaluate(() => ({ item: /上下文已压缩/.test(document.querySelector('.term.active .ch-items')?.textContent || ''), spin: !!document.querySelector('.term.active .ch-busy .ch-spin') }));
    ok(cz.spin && /正在压缩上下文/.test(cz.t) && czDone.item && !czDone.spin && tcs < 1500 && !again,
      `${who}：/compact：压缩的时候转圈、写「${cz.t}」，做完了写上下文已压缩、${tcs}ms 就不转了、之后不再转: ${JSON.stringify({ cz, czDone, again })}`);
    // /context (2.1.319 也记成 system 的)：显示成表
    await p.locator('#dInput').click(); await p.keyboard.type('/context'); await wait(700); await p.keyboard.press('Enter');
    await waitFor(p, () => /Free space/.test([...document.querySelectorAll('.term.active .ch-sysmd')].at(-1)?.textContent || ''), null, 10000).catch(() => {});
    const cx = await p.evaluate(() => ({ rows: [...document.querySelectorAll('.term.active .ch-sysmd')].at(-1)?.querySelectorAll('table tr').length || 0, spin: !!document.querySelector('.term.active .ch-busy .ch-spin') }));
    ok(cx.rows >= 4 && !cx.spin, `${who}：/context：显示成表、不转圈: ${JSON.stringify(cx)}`);
    await effortCheck(p, who);
    await ctx.close(); await browser.close();
  }
  // ---- Claude Code 2.1.277 (项目负责人 Windows 主机上的)：状态栏点思考等级发的 /effort 也能选 (项目负责人「其他主机思考等级点击不了的问题也修复了吗」)
  if (fs.existsSync(CC277)) {
    CLAUDE = CC277; sid = '';
    const who = '2.1.277', browser = await launch();
    const { ctx, p } = await start(browser, { viewport: { width: 1000, height: 760 } }, true);
    await p.locator('#dInput').click(); await p.keyboard.type('说一句话'); await p.keyboard.press('Enter');
    await waitFor(p, () => /好的，说完了/.test(document.querySelector('.term.active .ch-items')?.textContent || ''), null, 25000).catch(() => {});
    ok(/Claude Code v2\.1\.277/.test(scr()), `${who}：起来了`);
    await effortCheck(p, who);
    await ctx.close(); await browser.close();
  }
  process.exit(0);
});
