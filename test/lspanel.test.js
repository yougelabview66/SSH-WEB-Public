'use strict';
// 历史画面 (历史视图 .lscroll) 开着时打开各个面板：都在最上面看得见 (项目负责人手机上「在进入历史画面之后，点开文件面板不显示，
// 点击右下角的回到实时画面才出现文件面板」：手机上文件面板、性能监控铺满终端区，层级 6，历史视图是 20，压在它底下)。
// 关掉面板回到刚才翻到的历史位置 (历史视图留在底下，同电脑上)。
// 断了线：右下角的连接状态不被历史视图盖住，也不和「回到实时画面」(历史视图里的、终端往上翻着时的) 叠在一起。
// 手机：安卓 (Chromium，手指往下滑打开历史画面) + iPhone (WebKit，用「搜索历史」打开)；电脑：Chromium
const { webkit } = require('playwright-core');
const { Server, utils: { sftp: { STATUS_CODE } } } = require('ssh2');
const { BASE, ok, wait, run, launch, hostKey, addHost, devices, waitFor } = require('./helpers');

const HIST = Array.from({ length: 1500 }, (_, i) => `line ${i + 1} 普通输出 abc`);

// tmux 里的主机 (全屏 + 开了鼠标 + tmux 状态行)：抓历史的脚本 (capture-pane) 回 HIST，别的脚本都当失败；SFTP 有个主目录
function tmuxHost(port) {
  new Server({ hostKeys: [hostKey()] }, (c) => {
    c.on('authentication', (ctx) => ctx.accept());
    c.on('ready', () => c.on('session', (acc) => {
      const s = acc();
      s.on('pty', (a) => a()); s.on('window-change', (a) => a && a()); s.on('env', (a) => a && a());
      s.on('shell', (a) => { const st = a(); st.write('\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[H\x1b[2J' + HIST.slice(-60).join('\r\n') + '\x1b[999;1H\x1b[42m[main] 0:bash*\x1b[K\x1b[0m'); });
      s.on('exec', (a, r, info) => {
        const ch = a();
        if (info.command.includes('hook.log')) return;
        if (info.command === 'sh') {
          let buf = '';
          ch.on('data', (d) => {
            buf += d; let m;
            while ((m = /printf '\\n%s %s\\n' '(\w+)' "\$\?"\n/.exec(buf))) {
              const script = buf.slice(0, m.index);
              buf = buf.slice(m.index + m[0].length);
              ch.write(script.includes('capture-pane') ? HIST.join('\n') + `\n\n${m[1]} 0\n` : `\n${m[1]} 1\n`);
            }
          });
          return;
        }
        if (info.command.includes('capture-pane')) ch.write(HIST.join('\n') + '\n');
        ch.exit(info.command.includes('capture-pane') ? 0 : 1); ch.end();
      });
      s.on('sftp', (accept) => sftpHome(accept()));
    }));
  }).listen(port, '127.0.0.1');
}

// 普通 shell (不在 tmux 里)：输出 300 行，终端自己能往上翻
function plainHost(port) {
  new Server({ hostKeys: [hostKey()] }, (c) => {
    c.on('authentication', (ctx) => ctx.accept());
    c.on('ready', () => c.on('session', (acc) => {
      const s = acc();
      s.on('pty', (a) => a()); s.on('window-change', (a) => a && a()); s.on('env', (a) => a && a());
      s.on('shell', (a) => { const st = a(); st.write(Array.from({ length: 300 }, (_, i) => `out ${i + 1}`).join('\r\n') + '\r\n$ '); });
      s.on('exec', (a, r, info) => {
        const ch = a();
        if (info.command.includes('hook.log')) return;
        if (info.command === 'sh') {
          let buf = '';
          ch.on('data', (d) => { buf += d; let m; while ((m = /printf '\\n%s %s\\n' '(\w+)' "\$\?"\n/.exec(buf))) { buf = buf.slice(m.index + m[0].length); ch.write(`\n${m[1]} 1\n`); } });
          return;
        }
        ch.exit(1); ch.end();
      });
    }));
  }).listen(port, '127.0.0.1');
}

const DIRS = { '/home/u': ['a.txt', 'docs'], '/home/u/docs': ['b.txt'] };
function sftpHome(sf) {
  const hs = new Map(); let next = 1;
  const norm = (p) => (p === '.' || p === '' ? '/home/u' : p.replace(/\/+$/, '') || '/');
  const attrs = (dir) => ({ mode: dir ? 0o040755 : 0o100644, size: 3, uid: 0, gid: 0, atime: 0, mtime: 1700000000 });
  sf.on('REALPATH', (id, p) => { const r = norm(p); if (!DIRS[r]) return sf.status(id, STATUS_CODE.NO_SUCH_FILE); sf.name(id, [{ filename: r, longname: r, attrs: {} }]); });
  sf.on('STAT', (id, p) => { const r = norm(p); if (!DIRS[r]) return sf.status(id, STATUS_CODE.NO_SUCH_FILE); sf.attrs(id, attrs(true)); });
  sf.on('LSTAT', (id, p) => { const r = norm(p); if (!DIRS[r]) return sf.status(id, STATUS_CODE.NO_SUCH_FILE); sf.attrs(id, attrs(true)); });
  sf.on('OPENDIR', (id, p) => {
    const r = norm(p);
    if (!DIRS[r]) return sf.status(id, STATUS_CODE.NO_SUCH_FILE);
    const h = Buffer.alloc(4); h.writeUInt32BE(next); hs.set(next++, { names: DIRS[r], done: false }); sf.handle(id, h);
  });
  sf.on('READDIR', (id, h) => {
    const d = hs.get(h.readUInt32BE());
    if (!d || d.done) return sf.status(id, STATUS_CODE.EOF);
    d.done = true;
    sf.name(id, d.names.map((n) => ({ filename: n, longname: n, attrs: attrs(!n.includes('.')) })));
  });
  sf.on('CLOSE', (id, h) => { hs.delete(h.readUInt32BE()); sf.status(id, STATUS_CODE.OK); });
}

tmuxHost(2392); tmuxHost(2394); tmuxHost(2395); plainHost(2393);

// 页面里的 WebSocket 换成能「断网」的：__fail 时新连接马上断开 (同没网)，drop 关掉现有的连接
// (连到没人听的端口不行：WebKit 直接抛 The operation is insecure)
const wsHook = () => {
  const W = window.WebSocket; window.__ws = [];
  window.WebSocket = class extends W {
    constructor(u, pr) { super(u, pr); window.__ws.push(this); if (window.__fail) this.close(); }
  };
};

// 页面上的检查
function checks(p) {
  // sel 的元素在不在最上面：在它 (有 .card 的看 .card) 上取三个点，最上面的元素都得在它里面
  const top = (sel) => p.evaluate((sel) => {
    const el = [...document.querySelectorAll(sel)].find((e) => e.getClientRects().length);
    if (!el) return '没找到 ' + sel;
    const box = el.querySelector(':scope > .card') || el;
    const r = box.getBoundingClientRect();
    if (!r.width || !r.height) return '大小是 0';
    for (const [fx, fy] of [[0.5, 0.5], [0.2, 0.25], [0.8, 0.75]]) {
      const x = Math.min(innerWidth - 2, Math.max(1, r.left + r.width * fx)), y = Math.min(innerHeight - 2, Math.max(1, r.top + r.height * fy));
      const hit = document.elementFromPoint(x, y);
      if (!hit || !el.contains(hit)) {
        const name = hit ? hit.tagName.toLowerCase() + [...hit.classList].map((c) => '.' + c).join('') + (hit.closest('.lscroll') ? ' (历史画面)' : '') : '空';
        return `(${x | 0}, ${y | 0}) 最上面是 ${name}`;
      }
    }
    return 'ok';
  }, sel);
  const overlap = (a, b) => p.evaluate(([a, b]) => {
    const A = document.querySelector(a)?.getBoundingClientRect(), B = document.querySelector(b)?.getBoundingClientRect();
    if (!A || !B) return null;
    return !(A.right <= B.left || B.right <= A.left || A.bottom <= B.top || B.bottom <= A.top);
  }, [a, b]);
  const histPos = () => p.evaluate(() => { const pre = document.querySelector('.term.active .ls-body'); return pre ? Math.round(pre.scrollTop) : null; });
  const drop = () => p.evaluate(() => { window.__fail = true; for (const w of window.__ws) if (w.readyState <= 1) w.close(); });
  const restore = () => p.evaluate(() => { window.__fail = false; });
  // 断线：连接状态在最上面、不和右下角的「回到实时画面」(btn) 叠在一起，那个按钮也照样点得到；网络回来后连上、按钮收起
  const connCheck = async (who, btn) => {
    await drop();
    await p.waitForSelector('.term.active .reconnect', { state: 'visible', timeout: 15000 }).catch(() => {});
    const t = await top('.term.active .reconnect'), o = await overlap('.term.active .reconnect', btn), tb = await top(btn);
    ok(t === 'ok' && o === false && tb === 'ok', `${who}：断了线，右下角的连接状态在最上面看得见 (${t})，不和「回到实时画面」叠在一起 (叠着: ${o})，那个按钮也露着 (${tb})`);
    await restore();
    const gone = await waitFor(p, () => !document.querySelector('.term.active .reconnect'), null, 15000).then(() => true, () => false);
    ok(gone, `${who}：网络回来后重新连上，连接状态收起`);
  };
  return { top, overlap, histPos, connCheck };
}

run(async () => {
  await addHost('LSP-PC', 2392); await addHost('LSP-AND', 2394); await addHost('LSP-IOS', 2395); await addHost('PLAIN', 2393);
  const errors = [];

  // ---- 电脑
  const browser = await launch();
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript(wsHook);
    const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push('电脑: ' + e.message));
    const { top, connCheck } = checks(p);
    await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
    // 普通 shell 往上翻着 (右下角是终端自己的「回到实时画面」) 时断线
    await p.locator('.host', { hasText: 'PLAIN' }).first().click();
    await waitFor(p, () => !!document.querySelector('.tab.active .dot.ok'), null, 10000); await wait(800);
    const tb = await p.locator('.term.active .term-box').boundingBox();
    await p.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
    await p.mouse.wheel(0, -400); await wait(800);
    ok(await p.isVisible('.term.active .tmux-exit'), '电脑：普通 shell 往上翻，右下角出「回到实时画面」');
    await connCheck('电脑 (终端往上翻着)', '.term.active .tmux-exit');
    // tmux 里打开历史画面：文件面板在旁边 (不重叠)；断线时连接状态在「回到实时画面」上面
    await p.locator('.host', { hasText: 'LSP-PC' }).first().click();
    await waitFor(p, () => !!document.querySelector('.tab.active .dot.ok'), null, 10000); await wait(1500);
    const tb2 = await p.locator('.term.active .term-box').boundingBox();
    await p.mouse.move(tb2.x + tb2.width / 2, tb2.y + tb2.height / 2);
    await p.mouse.wheel(0, -100);
    await p.waitForSelector('.term.active .lscroll', { timeout: 8000 }).catch(() => {});
    ok(await p.isVisible('.term.active .lscroll'), '电脑：tmux 里往上滚，打开历史画面');
    await p.click('#btnSftp'); await p.waitForSelector('.term.active .sftp .frow', { timeout: 8000 }).catch(() => {});
    const ts = await top('.term.active .sftp'), tl = await top('.term.active .lscroll');
    ok(ts === 'ok' && tl === 'ok', `电脑：历史画面开着打开文件面板，两个都看得见 (文件面板: ${ts}；历史画面: ${tl})`);
    await p.click('.term.active .sftp [data-a=close]'); await wait(300);
    await connCheck('电脑 (历史画面)', '.term.active .lscroll > .ls-close');
    await ctx.close();
  }

  // ---- 手机：安卓 (Chromium) 手指往下滑打开历史画面；iPhone (WebKit) 用「搜索历史」打开 (WebKit 模拟不了触屏滑动)
  const wk = await webkit.launch();
  for (const [who, br, dev, host] of [['安卓', browser, 'Pixel 7', 'LSP-AND'], ['iPhone', wk, 'iPhone 13', 'LSP-IOS']]) {
    const ctx = await br.newContext({ ...devices[dev] });
    await ctx.addInitScript(wsHook);
    const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push(who + ': ' + e.message));
    const { top, overlap, histPos, connCheck } = checks(p);
    await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
    await p.tap('#btnToggle'); await p.locator('.host', { hasText: host }).first().tap();
    await waitFor(p, () => !!document.querySelector('.tab.active .dot.ok'), null, 10000); await wait(1500);
    const cdp = who === '安卓' ? await ctx.newCDPSession(p) : null;
    const openHist = async () => {
      if (cdp) {
        const box = await p.locator('.term.active .term-box').boundingBox();
        const x = box.x + box.width / 2, y0 = box.y + 150;
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
        for (let i = 1; i <= 15; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 + i * 20 }] }); await wait(30); }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        await p.tap('#btnMore'); await p.tap('#btnSearch');
        await p.waitForSelector('.term.active .tsearch input', { timeout: 5000 }).catch(() => {});
        await waitFor(p, () => !!document.querySelector('.term.active .ls-body')?.textContent.includes('line 1 '), null, 8000).catch(() => {});
        await p.press('.term.active .tsearch input', 'Escape');
      }
      await waitFor(p, () => !!document.querySelector('.term.active .ls-body')?.textContent.includes('line 1 '), null, 8000).catch(() => {});
      await wait(800);
      // 翻到中间某个位置，关掉面板后看是不是还在这里
      await p.evaluate(() => { const pre = document.querySelector('.term.active .ls-body'); if (pre) pre.scrollTop = Math.round((pre.scrollHeight - pre.clientHeight) / 2); });
      await wait(300);
    };
    await openHist();
    ok(await top('.term.active .lscroll') === 'ok', `${who}：打开历史画面`);

    const more = (id) => async () => { await p.tap('#btnMore'); await p.waitForSelector('#morePop:not(.hidden)'); await p.tap(id); };
    // 点面板里的按钮：被盖住点不到 (修之前文件面板压在历史画面底下) 时直接点，接着测别的
    const tapIn = (sel) => p.tap(sel, { timeout: 3000 }).catch(() => p.evaluate((s) => document.querySelector(s)?.click(), sel));
    const esc = () => p.keyboard.press('Escape');
    const rbClose = () => p.tap('#rightBar [data-a=collapse]');
    // [名字, 按钮, 怎么打开, 面板, 怎么关]
    const PANELS = [
      ['📁 文件面板', '#btnSftp', () => p.tap('#btnSftp'), '.term.active .sftp', () => tapIn('.term.active .sftp [data-a=close]')],
      ['📊 性能监控', '#btnMon', more('#btnMon'), '.term.active .mon', more('#btnMon')],
      ['🕘 历史命令', '#btnHistory', () => p.tap('#btnHistory'), '#history:not(.hidden)', esc],
      ['💬 会话历史', '#btnSessions', more('#btnSessions'), '.agentsp:not(.hidden)', esc],
      ['🌐 端口预览', '#btnFwd', more('#btnFwd'), '.fwd:not(.hidden)', esc],
      ['🔔 钩子通知', '#btnHooks', more('#btnHooks'), '.hooksp:not(.hidden)', esc],
      ['✏️ 命名标签', '#btnRename', more('#btnRename'), '#dialog:not(.hidden)', esc],
      ['项目文件', '#btnProj', more('#btnProj'), '#rightBar:not(.hidden)', rbClose],
      ['代码改动', '#btnGit', more('#btnGit'), '#rightBar:not(.hidden)', rbClose],
      ['🔍 搜索历史', '#btnSearch', more('#btnSearch'), '.term.active .tsearch', () => p.press('.term.active .tsearch input', 'Escape')],
      ['🖥️ 状态卡片', '#btnFloatM', more('#btnFloatM'), '#hostFloat:not(.hidden)', more('#btnFloatM')],
    ];
    for (const [name, btn, open, sel, close] of PANELS) {
      if (!(await p.locator('.term.active .ls-body').count())) await openHist();
      // 按钮在「⋯ 更多」里的看菜单里有没有；不在这台设备上显示的跳过
      const shown = await p.evaluate((b) => { const e = document.querySelector(b); return !!e && !e.classList.contains('hidden'); }, btn);
      if (!shown) { ok(true, `${who}：${name} 这里没有这个按钮，跳过`); continue; }
      const pos = await histPos();
      await open();
      await p.waitForSelector(sel, { state: 'visible', timeout: 8000 }).catch(() => {});
      await wait(400);
      const t = await top(sel);
      ok(t === 'ok', `${who}：历史画面开着打开「${name}」，面板在最上面看得见: ${t}`);
      await close();
      await p.waitForSelector(sel, { state: 'hidden', timeout: 5000 }).catch(() => {});
      await wait(400);
      const still = await top('.term.active .lscroll'), pos2 = await histPos();
      ok(still === 'ok' && Math.abs(pos2 - pos) <= 2, `${who}：关掉「${name}」回到刚才的历史画面、位置没变 (${still}；${pos} → ${pos2})`);
    }
    // 历史画面上开着文件面板时断线：连接状态在面板上面也看得见
    await p.tap('#btnSftp'); await p.waitForSelector('.term.active .sftp', { state: 'visible', timeout: 5000 }).catch(() => {});
    await p.evaluate(() => { window.__fail = true; for (const w of window.__ws) if (w.readyState <= 1) w.close(); });
    await p.waitForSelector('.term.active .reconnect', { state: 'visible', timeout: 15000 }).catch(() => {});
    const tr = await top('.term.active .reconnect');
    ok(tr === 'ok', `${who}：历史画面上开着文件面板时断线，连接状态照样在最上面: ${tr}`);
    await p.evaluate(() => { window.__fail = false; });
    await waitFor(p, () => !document.querySelector('.term.active .reconnect'), null, 15000).catch(() => {});
    await tapIn('.term.active .sftp [data-a=close]'); await wait(300);
    ok(await overlap('.term.active .lscroll', '.term.active .term-box') !== null, `${who}：关掉文件面板后历史画面还在`);
    await connCheck(`${who} (历史画面)`, '.term.active .lscroll > .ls-close');
    await ctx.close();
  }
  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await wk.close();
  await browser.close();
});
