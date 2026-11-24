'use strict';
// 钩子自动更新 (lib/hooks.js 的 refreshHooks)：主机上装的钩子是旧版本的 SSH-WEB 装的，连上时自动换成现在的，不用手动点「重新安装」。
// 换钩子脚本 (开头带 SSH-WEB 标记的)、全装上了但命令不一样的 Agent 设置 (你自己的钩子、别的设置留着)；只装了一部分的不动；
// 主机上的钩子是更新版本的 SSH-WEB 装的 (钩子脚本里写着版本) 就什么都不动
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Server, utils: { sftp: { OPEN_MODE, STATUS_CODE } } } = require('ssh2');
const WebSocket = require('ws');
const { BASE, ok, wait, run, hostKey, addHost } = require('./helpers');
const { HOOK_SH, HOOK_VERSION, AGENTS, addHooks } = require('../lib/hooks');

const agent = (id) => AGENTS.find((a) => a.id === id);
const OLD_SH = '#!/bin/sh\n# SSH-WEB 的 Agent 钩子 (由 SSH-WEB 安装；卸载请在 SSH-WEB 里点「⋯ 更多 → 钩子通知 → 卸载」)\n# 旧版本，没写版本号\nexit 0\n';
const NEWER_SH = '#!/bin/sh\n# SSH-WEB 的 Agent 钩子 (由 SSH-WEB 安装)\n# SSH-WEB 钩子版本 99.0.0 (更新版本的 SSH-WEB 装的)\nexit 0\n';
const oldCmd = (id) => (ev) => `sh "$HOME/.ssh-web/hook.sh" ${id}-old ${ev}`; // 旧版本写的命令 (SSH-WEB 的，但和现在该写的不一样)
const MINE = { type: 'command', command: 'echo my-own-hook' };

// 主机上的文件：A = 旧版本装的 (Claude 全装上了、Codex 只装了一部分)，B = 更新版本装的
function makeHome(sh) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-hu-')));
  fs.mkdirSync(path.join(home, '.ssh-web'));
  fs.writeFileSync(path.join(home, '.ssh-web/hook.sh'), sh, { mode: 0o755 });
  fs.mkdirSync(path.join(home, '.claude'));
  const claude = addHooks({ model: 'opus', hooks: { Stop: [{ hooks: [MINE] }] } }, agent('claude'), undefined, oldCmd('claude'));
  fs.writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify(claude, null, 2) + '\n');
  fs.mkdirSync(path.join(home, '.codex'));
  const codex = addHooks({}, agent('codex'), undefined, oldCmd('codex'));
  for (const k of Object.keys(codex.hooks)) if (k !== 'Stop') delete codex.hooks[k]; // 只剩一个事件 = 只装了一部分
  fs.writeFileSync(path.join(home, '.codex/hooks.json'), JSON.stringify(codex, null, 2) + '\n');
  return home;
}
const homeA = makeHome(OLD_SH), homeB = makeHome(NEWER_SH);
const read = (home, f) => fs.readFileSync(path.join(home, f), 'utf8');
const snap = (home) => ['.ssh-web/hook.sh', '.claude/settings.json', '.codex/hooks.json'].map((f) => read(home, f));
const beforeA = snap(homeA), beforeB = snap(homeB);

function serve(port, home) {
  new Server({ hostKeys: [hostKey()] }, (c) => {
    c.on('authentication', (ctx) => ctx.accept());
    c.on('ready', () => c.on('session', (acc) => {
      const s = acc();
      s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
      s.on('shell', (a) => { a().write('$ '); });
      s.on('exec', (a, r, info) => {
        const ch = a();
        if (info.command.includes('tail -n 0 -F')) { ch.write(fs.existsSync(path.join(home, '.ssh-web/hook.sh')) ? 'SSHWEB_HOOKS=1\n' : 'SSHWEB_HOOKS=0\n'); return; }
        ch.exit(1); ch.end();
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
        sf.on('REALPATH', (id, p) => { const x = abs(p); sf.name(id, [{ filename: x, longname: x, attrs: {} }]); });
        sf.on('STAT', (id, p) => { try { sf.attrs(id, attrs(fs.statSync(abs(p)))); } catch (e) { err(id, e); } });
        sf.on('LSTAT', (id, p) => { try { sf.attrs(id, attrs(fs.lstatSync(abs(p)))); } catch (e) { err(id, e); } });
        sf.on('FSTAT', (id, h) => { try { sf.attrs(id, attrs(fs.fstatSync(get(h).fd))); } catch (e) { err(id, e); } });
        sf.on('MKDIR', (id, p) => { try { fs.mkdirSync(abs(p)); okr(id); } catch (e) { err(id, e); } });
        sf.on('OPEN', (id, p, flags, a) => { try { sf.handle(id, handle({ fd: fs.openSync(abs(p), fsFlags(flags), a && a.mode ? a.mode & 0o777 : 0o644) })); } catch (e) { err(id, e); } });
        sf.on('READ', (id, h, off, len) => { const buf = Buffer.alloc(len); const n = fs.readSync(get(h).fd, buf, 0, len, off); if (!n) return sf.status(id, STATUS_CODE.EOF); sf.data(id, buf.subarray(0, n)); });
        sf.on('WRITE', (id, h, off, data) => { try { fs.writeSync(get(h).fd, data, 0, data.length, off); okr(id); } catch (e) { err(id, e); } });
        sf.on('CLOSE', (id, h) => { const f = get(h); if (f && f.fd != null) fs.closeSync(f.fd); hs.delete(h.readUInt32BE()); okr(id); });
        sf.on('RENAME', (id, a, b) => { if (fs.existsSync(abs(b))) return err(id); try { fs.renameSync(abs(a), abs(b)); okr(id); } catch (e) { err(id, e); } });
        sf.on('EXTENDED', (id, name, data) => { // posix-rename@openssh.com：直接覆盖
          if (name !== 'posix-rename@openssh.com') return sf.status(id, STATUS_CODE.OP_UNSUPPORTED);
          const l1 = data.readUInt32BE(0), a = data.subarray(4, 4 + l1).toString(), l2 = data.readUInt32BE(4 + l1), b = data.subarray(8 + l1, 8 + l1 + l2).toString();
          try { fs.renameSync(abs(a), abs(b)); okr(id); } catch (e) { err(id, e); }
        });
        sf.on('REMOVE', (id, p) => { try { fs.unlinkSync(abs(p)); okr(id); } catch (e) { err(id, e); } });
        sf.on('SETSTAT', (id, p, a) => { try { if (a.mode !== undefined) fs.chmodSync(abs(p), a.mode & 0o777); okr(id); } catch (e) { err(id, e); } });
      });
    }));
  }).listen(port, '127.0.0.1');
}
serve(2394, homeA); serve(2395, homeB);

run(async () => {
  await addHost('HA', 2394); await addHost('HB', 2395);
  const hosts = await (await fetch(BASE + '/api/hosts')).json();
  const ws = new WebSocket(BASE.replace('http', 'ws') + '/ws');
  await new Promise((r) => ws.on('open', r));
  for (const n of ['HA', 'HB']) ws.send(JSON.stringify({ type: 'connect', hostId: hosts.find((h) => h.name === n).id, title: n, cols: 80, rows: 24 }));
  for (let i = 0; i < 60 && read(homeA, '.ssh-web/hook.sh') !== HOOK_SH; i++) await wait(250);
  await wait(1500); // 设置文件在脚本之后换
  const [shA, clA, cxA] = snap(homeA);
  ok(shA === HOOK_SH && shA.includes(`SSH-WEB 钩子版本 ${HOOK_VERSION}`) && (fs.statSync(path.join(homeA, '.ssh-web/hook.sh')).mode & 0o777) === 0o755,
    `旧版本的钩子脚本连上后自动换成现在的 (v${HOOK_VERSION})，还能执行`);
  const st = JSON.parse(clA), cur = addHooks({ model: 'opus', hooks: { Stop: [{ hooks: [MINE] }] } }, agent('claude'));
  const cmds = (o) => Object.values(o.hooks).flat().flatMap((g) => g.hooks || [g]).map((h) => h.command).sort();
  ok(JSON.stringify(cmds(st)) === JSON.stringify(cmds(cur)) && !clA.includes('claude-old'), 'Claude Code 设置里 SSH-WEB 的钩子命令换成了现在该写的 (旧的去掉了)');
  ok(st.model === 'opus' && st.hooks.Stop.some((g) => (g.hooks || []).some((h) => h.command === MINE.command)), '自己加的钩子、别的设置都还在');
  ok(cxA === beforeA[2], 'Codex 只装了一部分：不动 (可能是自己删的)');
  ok(JSON.stringify(snap(homeB)) === JSON.stringify(beforeB), '主机上的钩子是更新版本的 SSH-WEB 装的：什么都不动');
  // 已经是新的：再连一次不再改 (文件修改时间不变)
  const t0 = fs.statSync(path.join(homeA, '.claude/settings.json')).mtimeMs;
  ws.send(JSON.stringify({ type: 'connect', hostId: hosts.find((h) => h.name === 'HA').id, title: 'HA2', cols: 80, rows: 24 }));
  await wait(3000);
  ok(fs.statSync(path.join(homeA, '.claude/settings.json')).mtimeMs === t0 && read(homeA, '.ssh-web/hook.sh') === HOOK_SH, '已经是新的：不再改');
  ws.close();
});
