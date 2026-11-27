'use strict';
// 触屏上所有按钮都是手指抬起就算点了，不等浏览器的 click (同按键栏，见 30-mobile-input.js 的 pressOnRelease / tapAnyButton)。
// 项目负责人 2026-11-28「历史会话界面点击关闭按钮第一次没有反应，但是选中了按钮，第二次点击才关闭」「所有的按钮过一遍」：
// 另一根手指搭在屏幕上 (拿手机时拇指、手掌碰着) 时浏览器不发 click，按钮亮了却没反应。
// 也不能多点：正常点一下只算一次 (开关类的按钮不会开了又关)；按键栏、↵ 自己处理过的不再点一次；从按钮上开始滑的不算点。
// v1.85.93 还修了「🕘 历史」面板和「⋯ 更多 → 会话历史」弹窗叠着开；v1.86.0 起那个弹窗去掉了，只查菜单里没有它。
// 安卓手机、安卓平板 (Chromium，能模拟两根手指)，iPhone (WebKit，正常点)，电脑 (鼠标点，不受影响)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { webkit } = require('playwright-core');
const { Server } = require('ssh2');
const { BASE, ok, wait, run, launch, hostKey, addHost, devices, waitFor } = require('./helpers');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sshweb-bt-')));
const J = (o) => JSON.stringify(o);
const put = (f, text) => { const p = path.join(home, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
for (let i = 0; i < 6; i++) {
  put(`.claude/projects/-srv-p${i}/1111111${i}-1111-1111-1111-111111111111.jsonl`, [
    J({ type: 'user', message: { role: 'user', content: `第 ${i} 个会话的第一句话` }, cwd: `/srv/p${i}` }),
    J({ type: 'ai-title', aiTitle: `标题 ${i}` }),
  ].join('\n') + '\n');
}

let got = '';
new Server({ hostKeys: [hostKey()] }, (c) => {
  c.on('authentication', (ctx) => ctx.accept());
  c.on('ready', () => c.on('session', (acc) => {
    const s = acc();
    s.on('pty', (a) => a()); s.on('window-change', (a) => a && a());
    s.on('shell', (a) => { const st = a(); st.write('$ '); st.on('data', (d) => { got += d; st.write(String(d).replace(/\x1b/g, '^[').replace(/\r/g, '\r\n')); }); });
    s.on('exec', (a, r, info) => {
      const ch = a();
      if (info.command.includes('hook.log') || info.command === 'sh') return;
      const p = execFile('sh', ['-c', info.command], { env: { HOME: home, PATH: process.env.PATH }, encoding: 'buffer', maxBuffer: 1 << 26 }, () => {});
      p.stdout.on('data', (d) => ch.write(d));
      p.on('close', (code) => { ch.exit(code || 0); ch.end(); });
    });
  }));
}).listen(2401, '127.0.0.1');

run(async () => {
  await addHost('BT', 2401);
  const browser = await launch();
  const wk = await webkit.launch();
  const errors = [];
  const seen = (p, sel) => p.evaluate((s) => [...document.querySelectorAll(s)].some((e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden'), sel);
  const openPage = async (who, b, dev) => {
    const ctx = await b.newContext(dev);
    if (b === wk) await ctx.addInitScript(() => { const g = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (t, ...a) { return /webgl/.test(t) ? null : g.call(this, t, ...a); }; });
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(`${who}: ${e.message}`));
    await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)');
    await wait(1500);
    // 每台设备自己新开一个标签 (前面设备开的标签恢复出来是别的设备在用的，锁着打不了字，见 42-owner.js)
    const n0 = await p.locator('.tab').count();
    await p.evaluate(() => [...document.querySelectorAll('.host')].find((h) => h.textContent.includes('BT'))?.click());
    await waitFor(p, (n) => document.querySelectorAll('.tab').length > n && !!document.querySelector('.tab.active .dot.ok'), n0, 10000);
    await wait(800);
    return { ctx, p };
  };
  // 会话历史只在「🕘 历史」面板里 (v1.86.0 起「⋯ 更多」里的弹窗去掉了，v1.85.93 那种两个叠着开的情况没有了)
  const stackCheck = async (who, p) => {
    ok(!(await p.locator('#btnSessions').count()) && !(await p.locator('.agentsp').count()), `${who}：「⋯ 更多」里没有「会话历史」`);
  };

  // ---- 安卓手机、安卓平板：另一根手指搭在屏幕上时点各个按钮
  for (const [who, dev] of [['安卓手机', devices['Pixel 7']], ['安卓平板', devices['Galaxy Tab S4 landscape']]]) {
    const { ctx, p } = await openPage(who, browser, dev);
    const cdp = await ctx.newCDPSession(p);
    const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts });
    const center = async (sel) => {
      const r = await p.evaluate((s) => { const e = [...document.querySelectorAll(s)].find((x) => x.getClientRects().length); if (!e) return null; const b = e.getBoundingClientRect(); return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) }; }, sel);
      if (!r) throw new Error('找不到 ' + sel);
      return r;
    };
    // 搭着的那根手指：标签栏右边没有标签的地方 (不碰任何按钮)
    const rest = await p.evaluate(() => { const b = document.querySelector('#tabs').getBoundingClientRect(); return { x: Math.round(b.right - 6), y: Math.round(b.y + b.height / 2) }; });
    ok(!(await p.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('button, .tab'), rest)), `${who}：搭着的手指放在标签栏空的地方`);
    // 搭着的手指先放上去、一直按着，另一根手指依次点 sels 里的按钮 (先点「⋯ 更多」再点菜单里的：搭着的手指要在打开菜单之前就放着，
    // 不然它按下时就算点了菜单外面，菜单收起来)
    let fid = 10;
    const twoFinger = async (...sels) => {
      await touch('touchStart', [{ ...rest, id: 1 }]);
      for (const sel of sels) {
        const at = await center(sel), id = ++fid;
        await touch('touchStart', [{ ...rest, id: 1 }, { ...at, id }]);
        await wait(80);
        await touch('touchEnd', [{ ...at, id }]); // 点按钮的手指抬起 (touchEnd 里写的是抬起的那根)，搭着的那根还在
        await wait(400);
      }
      await touch('touchEnd', [{ ...rest, id: 1 }]);
      await wait(300);
    };
    // [按钮, 点了以后应该是什么样, 说明]
    const STEPS = [
      ['#btnHistory', () => seen(p, '#history'), '「🕘 历史」打开历史面板'],
      ['#history .htabs [data-tab=agents]', () => p.evaluate(() => document.querySelector('#history [data-tab=agents]').classList.contains('on')), '历史面板的「💬 会话历史」选项卡'],
      ['#histAgents .as-tabs [data-agent=codex]', () => p.evaluate(() => document.querySelector('#histAgents [data-agent=codex]')?.classList.contains('on')), '会话历史里换到 Codex'],
      ['#histAgents .as-tabs [data-agent=claude]', () => p.evaluate(() => document.querySelector('#histAgents [data-agent=claude]')?.classList.contains('on')), '会话历史里换回 Claude'],
      ['#histClose', async () => !(await seen(p, '#history')), '历史面板的 × (项目负责人遇到的)'],
      ['#btnMore', () => seen(p, '#morePop'), '「⋯ 更多」打开菜单'],
      [['#btnMore', '#btnMon'], () => seen(p, '.term.active .mon'), '「⋯ 更多」→「📊 性能监控」'],
      ['.term.active .mon [data-a=close]', async () => !(await seen(p, '.term.active .mon')), '性能监控的 ×'],
      ['#btnSftp', () => seen(p, '.term.active .sftp'), '「📁 文件」'],
      ['.term.active .sftp [data-a=close]', async () => !(await seen(p, '.term.active .sftp')), '文件面板的 ×'],
      [['#btnMore', '#btnHooks'], () => seen(p, '.hooksp'), '「⋯ 更多」→「🔔 钩子通知」'],
      ['.hooksp [data-a=close]', async () => !(await seen(p, '.hooksp')), '钩子通知的 ×'],
      [['#btnMore', '#btnRename'], () => seen(p, '#dialog'), '「⋯ 更多」→「✏️ 命名标签」'],
      ['#dialogActions button', async () => !(await seen(p, '#dialog')), '对话框的「取消」'],
    ];
    for (const [sel, check, name] of STEPS) {
      await twoFinger(...[sel].flat());
      ok(await check(), `${who}：另一根手指搭在屏幕上时点${name}，点一下就有反应`);
    }
    const sideOpen = () => p.evaluate(() => { const a = document.querySelector('#app'); return a.classList.contains('side-open') || (!a.classList.contains('side-closed') && innerWidth > 760); });
    const side0 = await sideOpen();
    await twoFinger('#btnToggle');
    ok(await sideOpen() !== side0, `${who}：另一根手指搭着时点「☰」，主机列表开 / 关了`);
    await twoFinger('#btnToggle');
    ok(await sideOpen() === side0, `${who}：再点一下「☰」，又回去了`);

    // 按键栏自己处理了 (抬手发一次)：不会再被统一的那份点一次
    got = ''; await twoFinger('#mobileBar .mkeys [data-k="esc"]');
    ok(got === '\x1b', `${who}：另一根手指搭着时点按键栏的 Esc，只发一个: ${J(got)}`);
    got = ''; await p.tap('#mobileBar .mkeys [data-k="esc"]'); await wait(400);
    ok(got === '\x1b', `${who}：正常点一下 Esc，只发一个: ${J(got)}`);
    // 正常点一下：开关类的按钮只切一次 (抬手点了一次，浏览器不会再补一个 click)
    await p.tap('#btnMore'); await wait(300);
    ok(await seen(p, '#morePop'), `${who}：正常点一下「⋯ 更多」，菜单打开 (没有开了又关)`);
    await p.tap('#btnMore'); await wait(300);
    ok(!(await seen(p, '#morePop')), `${who}：再点一下，菜单收起`);
    // 从按钮上开始滑：不算点
    const from = await center('#btnHistory');
    await touch('touchStart', [{ ...from, id: 3 }]);
    for (let i = 1; i <= 6; i++) { await touch('touchMove', [{ x: from.x - i * 8, y: from.y + i * 6, id: 3 }]); await wait(16); }
    await touch('touchEnd', []); await wait(400);
    ok(!(await seen(p, '#history')), `${who}：手指从「🕘 历史」上开始滑走，不算点`);

    await stackCheck(who, p);
    await ctx.close();
  }

  // ---- iPhone (WebKit)：正常点，只算一次
  {
    const who = 'iPhone';
    const { ctx, p } = await openPage(who, wk, devices['iPhone 13']);
    await p.tap('#btnHistory'); await wait(400);
    ok(await seen(p, '#history'), `${who}：点「🕘 历史」打开`);
    await p.tap('#histClose'); await wait(400);
    ok(!(await seen(p, '#history')), `${who}：点一下 × 就关掉`);
    await p.tap('#btnMore'); await wait(300);
    ok(await seen(p, '#morePop'), `${who}：点一下「⋯ 更多」，菜单打开 (没有开了又关)`);
    await p.tap('#btnMore'); await wait(300);
    ok(!(await seen(p, '#morePop')), `${who}：再点一下，菜单收起`);
    got = ''; await p.tap('#mobileBar .mkeys [data-k="esc"]'); await wait(400);
    ok(got === '\x1b', `${who}：点一下 Esc，只发一个: ${J(got)}`);
    await stackCheck(who, p);
    await ctx.close();
  }

  // ---- 电脑：鼠标点照旧
  {
    const who = '电脑';
    const { ctx, p } = await openPage(who, browser, { viewport: { width: 1280, height: 800 } });
    await p.click('#btnHistory'); await wait(300);
    ok(await seen(p, '#history'), `${who}：点「🕘 历史」打开`);
    await p.click('#histClose'); await wait(300);
    ok(!(await seen(p, '#history')), `${who}：点一下 × 就关掉`);
    await p.click('#btnMore'); await wait(300);
    ok(await seen(p, '#morePop'), `${who}：点一下「⋯ 更多」，菜单打开`);
    await p.click('#btnMore'); await wait(300);
    ok(!(await seen(p, '#morePop')), `${who}：再点一下，菜单收起`);
    await ctx.close();
  }
  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await wk.close();
  await browser.close();
});
