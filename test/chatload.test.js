'use strict';
// 对话模式打开得快不快 (v1.86.13，项目负责人「从 cli 模式切换到对话模式要好久」)：慢的线路 (假主机前面一个转发，来回 80 毫秒、每秒 600KB)，
// 开着 3 个标签、每个标签的会话文件 6MB 多 (像真的一样：读过的文件全文、改文件带原文件、命令的输出，1MB 只有一百来条)。
// 查：切到对话模式时看着的标签先读、3 秒内显示 (以前每个标签都先读满 1MB 才发，3 个一起读要 5 秒多)；等的时候小条写「正在读对话…」；
// 别的标签排队 (看着的有了回话才叫下一个)；显示以后后台接着往前读，更早的接在上面，看着的还在最下面；切到别的标签对话已经在了；
// 关了马上再开：直接画出手里的 (不等服务端)；Claude Code 退出了 (/exit) 但退出事件没送到：认出来，不再当成在跑 (以前对话里一直一个黄框)
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { Server, utils: { sftp: { STATUS_CODE } } } = require('ssh2');
const { BASE, ok, wait, run, launch, hostKey, addHost, waitFor } = require('./helpers');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-chatload-')));
const PROJ = '/srv/proj', NT = 3;
const SIDS = Array.from({ length: NT }, (_, i) => `bbbbbbbb-1111-2222-3333-44444444444${i}`);
const J = (o) => JSON.stringify(o);
const dir = path.join(home, '.claude/projects/-srv-proj');
fs.mkdirSync(dir, { recursive: true });
const fileBody = (n) => Array.from({ length: n }, (_, i) => `  const v${i} = compute(${i}, "some string value here"); // line ${i}`).join('\n');
function makeFile(sid, tag) {
  const base = { isSidechain: false, cwd: PROJ, sessionId: sid, version: '2.1.332' };
  let uid = 0;
  const L = [];
  for (let t = 0; t < 45; t++) {
    L.push(J({ ...base, type: 'user', uuid: 'u' + (++uid), message: { role: 'user', content: `${tag} 第 ${t} 轮：改一下登录页` }, origin: { kind: 'human' } }));
    for (let k = 0; k < 6; k++) {
      const id = `toolu_${t}_${k}`, body = fileBody(300);
      if (k % 3 === 0) {
        L.push(J({ ...base, type: 'assistant', uuid: 'a' + (++uid), message: { id: 'm' + uid, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: PROJ + `/f${k}.js` } }] } }));
        L.push(J({ ...base, type: 'user', uuid: 'r' + (++uid), message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: body }] }, toolUseResult: { type: 'text', file: { filePath: PROJ + `/f${k}.js`, content: body, numLines: 300 } } }));
      } else if (k % 3 === 1) {
        L.push(J({ ...base, type: 'assistant', uuid: 'a' + (++uid), message: { id: 'm' + uid, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: PROJ + `/f${k}.js`, old_string: 'const v1 =', new_string: 'let v1 =' } }] } }));
        L.push(J({ ...base, type: 'user', uuid: 'r' + (++uid), message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: 'updated' }] }, toolUseResult: { filePath: PROJ + `/f${k}.js`, originalFile: body, structuredPatch: [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ['-  const v1 =', '+  let v1 ='] }] } }));
      } else {
        const out = Array.from({ length: 120 }, (_, i) => `✓ test ${i} passed`).join('\n');
        L.push(J({ ...base, type: 'assistant', uuid: 'a' + (++uid), message: { id: 'm' + uid, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm test' } }] } }));
        L.push(J({ ...base, type: 'user', uuid: 'r' + (++uid), message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: out }] }, toolUseResult: { stdout: out, stderr: '' } }));
      }
    }
    L.push(J({ ...base, type: 'assistant', uuid: 'a' + (++uid), message: { id: 'm' + uid, role: 'assistant', content: [{ type: 'text', text: `${tag} 第 ${t} 轮改好了` }] } }));
    L.push(J({ ...base, type: 'system', subtype: 'turn_duration', durationMs: 30000, uuid: 'd' + (++uid) }));
  }
  fs.writeFileSync(path.join(dir, `${sid}.jsonl`), L.join('\n') + '\n');
}
SIDS.forEach((sid, i) => makeFile(sid, `标签${i + 1}`));

// ---- 模拟主机：屏幕上是 Claude Code (exited：退出了，打那两行、回到提示符)
const hookChs = new Set(), shells = new Set();
let exited = false;
const draw = (st) => {
  const { rows, cols } = st.size;
  if (exited) return st.write(`\x1b[2J\x1b[H● 回答\r\n✻ Worked for 41s\r\n\r\nResume this session with:\r\nclaude --resume ${SIDS[0]}\r\nuser@host:~/proj$ `);
  st.write(`\x1b[2J\x1b[H● 回答\x1b[${rows - 3};1H${'─'.repeat(cols)}\x1b[${rows - 2};1H❯ \x1b[${rows - 1};1H${'─'.repeat(cols)}\x1b[${rows};1H  ⏵⏵ auto mode on (shift+tab to cycle)\x1b[${rows - 2};3H`);
};
new Server({ hostKeys: [hostKey()] }, (conn) => {
  conn.on('error', () => {});
  conn.on('authentication', (ctx) => ctx.accept());
  conn.on('ready', () => conn.on('session', (acc) => {
    const s = acc();
    const size = { rows: 24, cols: 80 };
    s.on('pty', (a, r, info) => { size.rows = info.rows; size.cols = info.cols; a(); });
    s.on('window-change', (a, r, info) => { size.rows = info.rows; size.cols = info.cols; a && a(); });
    s.on('shell', (a) => { const st = a(); st.size = size; shells.add(st); draw(st); st.on('data', () => {}); st.on('close', () => shells.delete(st)); });
    s.on('exec', (a, r, info) => {
      const ch = a();
      if (info.command.includes('tail -n 0 -F')) { hookChs.add(ch); ch.write('SSHWEB_HOOKS=1\n'); ch.on('close', () => hookChs.delete(ch)); return; }
      if (/tail -c \+\d+ -F/.test(info.command)) return; // 跟着读：这里不再写了
      if (/echo %OS%/.test(info.command)) { ch.write('%OS%\n'); ch.exit(0); ch.end(); return; }
      ch.exit(1); ch.end();
    });
    s.on('sftp', (accept) => {
      const sf = accept();
      const hs = new Map(); let next = 1;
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
}).listen(2405, '127.0.0.1');

// ---- 慢的线路：每个方向晚 LAT 毫秒；主机 → 服务端所有连接一起每秒 BW 字节 (同一条线路)，按顺序一段段送
const LAT = 40, BW = 600 * 1024;
let downBytes = 0, busyUntil = 0;
net.createServer((c) => {
  const u = net.connect(2405, '127.0.0.1');
  c.on('data', (d) => setTimeout(() => { if (!u.destroyed) u.write(d); }, LAT));
  const q = []; let tm = null;
  const pump = () => { tm = null; const now = Date.now(); while (q.length && q[0].at <= now) { const x = q.shift(); if (!c.destroyed) c.write(x.d); } if (q.length) tm = setTimeout(pump, q[0].at - now); };
  u.on('data', (d) => {
    downBytes += d.length;
    const now = Date.now();
    busyUntil = Math.max(busyUntil, now) + (d.length / BW) * 1000;
    q.push({ d, at: busyUntil + LAT });
    if (!tm) tm = setTimeout(pump, Math.max(0, q[0].at - now));
  });
  const end = () => { c.destroy(); u.destroy(); };
  c.on('error', end); u.on('error', end); c.on('close', end); u.on('close', end);
}).listen(2406, '127.0.0.1');

// 记下页面每个 WebSocket 发的对话模式开关、收到的第一条对话消息的时间
const SPY = () => {
  const W = window.WebSocket; window.__ev = []; let n = 0;
  window.WebSocket = class extends W {
    constructor(...a) {
      super(...a); const k = n++;
      this.addEventListener('message', (e) => {
        if (typeof e.data !== 'string') return;
        if (e.data.startsWith('{"type":"chat"')) window.__ev.push({ k, t: performance.now(), dir: 'in', reset: e.data.includes('"reset":true'), older: e.data.includes('"older":') });
        if (e.data.startsWith('{"type":"agent"')) (window.__agent ||= {})[k] = JSON.parse(e.data).agent; // 钩子报的在跑的 Agent (退出了是空的)
      });
      const send = this.send.bind(this);
      this.send = (d) => { if (typeof d === 'string' && d.includes('"type":"chat"') && d.includes('"on":true')) window.__ev.push({ k, t: performance.now(), dir: 'on' }); return send(d); };
    }
  };
  const g = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (t, ...a) { return /webgl/.test(t) ? null : g.call(this, t, ...a); };
};
const sessionsNow = async () => (await (await fetch(BASE + '/api/sessions')).json());

run(async () => {
  await addHost('SLOW', 2406);
  const browser = await launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(SPY);
  const p = await ctx.newPage();
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
  await wait(800);
  const seen = new Set(), sids = [];
  for (let i = 0; i < NT; i++) {
    const n0 = await p.locator('.tab').count();
    await p.evaluate(() => [...document.querySelectorAll('.host')].find((h) => h.textContent.includes('SLOW'))?.click());
    await waitFor(p, (n) => document.querySelectorAll('.tab').length > n && !!document.querySelector('.tab.active .dot.ok'), n0, 30000);
    let sid = '';
    for (let k = 0; k < 40 && !sid; k++) { sid = (await sessionsNow()).find((x) => !seen.has(x.id) && x.status === 'connected')?.id || ''; if (!sid) await wait(250); }
    seen.add(sid); sids.push(sid);
    for (let k = 0; k < 40 && hookChs.size <= i; k++) await wait(200);
    await wait(500);
    for (const ch of hookChs) ch.write(J({ v: 1, t: 1, tabs: sid, pane: '', session_id: SIDS[i], proj: PROJ, cwd: PROJ, hook_event_name: 'SessionStart', source: 'startup' }) + '\n');
  }
  await wait(2500);
  // 看着的是最后开的 (第 3 个)
  const drawn = () => p.evaluate(() => !!document.querySelector('.term.active .chat:not(.hidden) .ch-items .ch-item'));
  await p.evaluate(() => { window.__ev = []; window.__t0 = performance.now(); });
  const b0 = downBytes, t0 = Date.now();
  await p.click('#btnMore'); await p.click('#btnChat');
  await wait(120);
  const chip = await p.locator('.term.active .chat-chip').textContent().catch(() => '');
  ok(/正在读对话/.test(chip), `等服务端读的时候小条写「正在读对话…」: ${JSON.stringify(chip)}`);
  let ms = -1;
  try { await waitFor(p, () => !!document.querySelector('.term.active .chat:not(.hidden) .ch-items .ch-item'), null, 20000); ms = Date.now() - t0; } catch {}
  const kb = ((downBytes - b0) / 1024) | 0;
  const n1 = await p.evaluate(() => document.querySelectorAll('.term.active .ch-items .ch-item').length); // 刚显示时几条 (后台往前读之前)
  ok(ms > 0 && ms < 3000, `慢的线路上切到对话模式 ${ms}ms 显示出来 (以前 3 个标签各读 1MB 才发，要 5 秒多)，这时读了 ${kb}KB`);
  const last = await p.evaluate(() => [...document.querySelectorAll('.term.active .ch-items .ch-text')].at(-1)?.textContent);
  ok(last === '标签3 第 44 轮改好了', `看着的标签显示的是它自己的对话、最新的一轮: ${JSON.stringify(last)}`);
  // 叫服务端的顺序：看着的先叫，别的等前一个有了回话才叫 (一次一个)
  await waitFor(p, (n) => window.__ev.filter((e) => e.dir === 'on').length >= n, NT, 15000).catch(() => {});
  const ev = await p.evaluate(() => window.__ev.map((e) => ({ ...e, t: Math.round(e.t - window.__t0) })));
  const ons = ev.filter((e) => e.dir === 'on'), firstIn = (k) => ev.find((e) => e.dir === 'in' && e.k === k)?.t ?? Infinity;
  const activeK = ons[0]?.k;
  const serial = ons.length === NT && ons.every((o, i) => i === 0 || o.t >= firstIn(ons[i - 1].k) - 5);
  ok(serial && ons[1].t > 300, `看着的标签先叫服务端读，别的排队一个个叫: ${JSON.stringify(ons)} 第一次回话 ${JSON.stringify(ons.map((o) => firstIn(o.k)))}`);
  // 后台接着往前读：更早的接在上面，看着的还在最下面 (不进历史画面)
  await waitFor(p, (k) => window.__ev.some((e) => e.k === k && e.older), activeK, 20000).catch(() => {});
  await wait(800);
  const after = await p.evaluate(() => { const sc = document.querySelector('.term.active .ch-scroll'); return { n: document.querySelectorAll('.term.active .ch-items .ch-item').length, bottom: sc.scrollHeight - sc.scrollTop - sc.clientHeight, hist: document.getElementById('app').classList.contains('chat-hist') }; });
  ok(after.n > n1 && after.bottom < 4 && !after.hist, `显示以后后台接着往前读：更早的接在上面 (${n1} → ${after.n} 条)，还在最下面: ${JSON.stringify(after)}`);
  // 切到第一个标签：对话已经在了 (排队读过了)
  await wait(4000);
  await p.locator('.tab').nth(0).click();
  const t1 = Date.now();
  await waitFor(p, () => /标签1 第 44 轮改好了/.test(document.querySelector('.term.active .chat:not(.hidden) .ch-items')?.textContent || ''), null, 8000).catch(() => {});
  const ms1 = Date.now() - t1;
  ok(ms1 < 800, `切到别的标签：它的对话已经读好了，${ms1}ms 显示`);
  // 关了马上再开：直接画出手里的，不等服务端
  await p.click('#btnMore'); await p.click('#btnChat'); await wait(500);
  ok(!(await drawn()), '关了对话模式：显示终端');
  const b2 = downBytes, t2 = Date.now();
  await p.click('#btnMore'); await p.click('#btnChat');
  await waitFor(p, () => !!document.querySelector('.term.active .chat:not(.hidden) .ch-items .ch-item'), null, 5000).catch(() => {});
  const ms2 = Date.now() - t2;
  await wait(1500);
  ok(ms2 < 400 && downBytes - b2 < 64 * 1024, `关了马上再开：${ms2}ms 就画出来 (手里的)，服务端只补了 ${((downBytes - b2) / 1024) | 0}KB`);
  // Claude Code 退出了 (/exit)，退出事件没送到：屏幕上是它退出时打的那两行、下面是提示符 → 认出退出了，对话模式换回终端，不再一直一个黄框
  exited = true;
  for (const st of shells) draw(st);
  await waitFor(p, () => !document.querySelector('.term.active .chat:not(.hidden)'), null, 10000).catch(() => {});
  const ex = await p.evaluate(() => ({ chat: !!document.querySelector('.term.active .chat:not(.hidden)'), wait: !!document.querySelector('.term.active .ch-wait'), chip: document.querySelector('.term.active .chat-chip')?.textContent || '' }));
  ok(!ex.chat && /看刚才的对话/.test(ex.chip), `Claude Code 退出了 (退出事件没收到)：认出来，换回终端，小条「看刚才的对话」: ${JSON.stringify(ex)}`);
  await waitFor(p, () => Object.values(window.__agent || {}).every((a) => a === ''), null, 6000).catch(() => {});
  const ag = await p.evaluate(() => window.__agent);
  ok(Object.keys(ag || {}).length >= NT && Object.values(ag).every((a) => a === ''), `服务端也不再当它在跑 (钩子报的 Agent 清掉了): ${JSON.stringify(ag)}`);
  ok(!errors.length, '页面没有报错' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await browser.close();
});
