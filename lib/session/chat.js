'use strict';
// 对话模式 (v1.86.0)：网页上把这个标签里 Agent 的对话画成聊天 (public/app/67-chat.js)，Agent 照样在终端里跑。
// 服务端跟读它的会话文件：哪个 Agent、哪个对话按钩子报的 (hookAgent、对话号；没装钩子时屏幕上是 Claude Code 就当它，按目录找最近写过的)，
// 文件在哪、一行怎么解析在 lib/agents/<agent>.js 的 chat 一节 (file + parse；OpenCode 存在数据库里，是 poll：每次给全部条目)。
// SFTP 读：第一次先读最后 256KB、马上发给网页，接着在后台往前读到一共 1MB (v1.86.13)；之后只读新加的 (按字节记读到哪了，最后一行没写完的下次再读)；
// 网页往上翻到头了再往前读 1MB。
// 有网页开着对话模式才读 (ws.chatOn)；Agent 在跑时 0.7 秒看一次文件变没变，闲着 2.5 秒，钩子事件到了马上看 (hooks.js 的 chatKick)。
// 发给网页的消息 { type: 'chat', … }：
//   conv：在看哪个对话 { agent, sid, title, live (Agent 还在跑) }；reset：换了对话，网页清掉原来的；items：新的 / 更新了的条目 (同一个 id 是更新)；
//   more：前面还有；older：往前翻拿到的更早的条目；none：没有对话可看 (no-agent 没有 Agent 在跑 / no-file 找不到会话文件 / offline 没连上)
const { posix } = require('path');
const { sftpOf } = require('../sftp');
const { agentById } = require('../agents');
const { pr, readBuf } = require('../agents/util');
const { screenTail, claudeExitedOnScreen, CLAUDE_RUN_RE, CLAUDE_DONE_RE } = require('../status');
const store = require('../store');

const CHUNK = 1 << 20; // 往前翻一次读这么多
// 打开时先读最后这么多就发给网页，发完再在后台往前读到一共 PREFETCH (项目负责人「从 cli 模式切换到对话模式要好久」：
// 以前读满 1MB 才发。真的会话文件里大半是工具的结果、读过的文件全文，1MB 只有一百来条；慢的线路上每秒 400KB、开着 4 个标签时
// 一起读 4MB，测出来要 11 秒才显示)
const FIRST_READ = 256 << 10, PREFETCH = 1 << 20;
const OVERLAP = 256 << 10; // 往前翻时多读已经读过的开头这么多 (更早的工具的结果多半紧跟在后面)
const MAX_ITEMS = 8000; // 内存里最多这么多条，再往前不翻了
const FIRST = 300; // 网页打开时先给最近这么多条
const PAGE = 300; // 往前翻一次给这么多条 (内存里有的)
const POLL_RUN = 700, POLL_IDLE = 2500, POLL_NONE = 4000, POLL_DB_RUN = 2500, POLL_DB_IDLE = 6000;
// 没有网页在看时读到的对话留多久 (见 chatPark)。以前 10 分钟：等长任务做完、点推送回来时多半已经扔了，要从头去主机读一遍、整份重发，
// 手机上整份重画好一阵 (项目负责人 2026-11-28「点击推送的消息进页面的时候，对话模式的界面要很久才能刷新新的消息」)。留着的只有解析好的条目
const PARK_MS = parseInt(process.env.SSHWEB_CHAT_PARK_MS || String(60 * 60e3), 10);
const POLL_TAIL = 5000; // 主机上 tail -F 跟着读的时候，多久看一次文件换没换、被没被重写 (见 chatTail)
// 没装钩子时认 Claude Code：屏幕上有它的状态行 / 输入框下面的提示
const CLAUDE_SCREEN = /shift\+tab to cycle|\? for shortcuts|esc to interrupt|⏸ manual mode|⏵⏵ /;

// 对话模式的开关记在各台设备上 (v1.86.32 起，项目负责人 2026-11-29「对话模式记忆还是保存在设备端，这样我可以不同设备使用不同的模式」；
// v1.86.21 ~ 1.86.31 存在这里、所有设备共用)。settings.json 的 chatMode 只是最近哪台设备选的 (true / false，没设过是 null)，
// 给从没选过的设备当一开始的样子 (见 public/app/67-chat.js 的 chatServerMode)；要不要接着读看 chatWanted
let chatAll;
function chatModeAll() {
  if (chatAll === undefined) { try { const v = store.settings.read().chatMode; chatAll = typeof v === 'boolean' ? v : null; } catch { chatAll = null; } }
  return chatAll;
}
function setChatModeAll(on) { chatAll = !!on; }

// 一份对话的编号 (换了对话 / 服务重启就变) 和版本号：每条新加、改过时 seq 加一，vers 记这条是第几版 (见 chatWatch)
const chatIds = () => ({ id: require('crypto').randomBytes(6).toString('hex'), seq: 0, vers: new Map() });

// 服务端终端最后 n 行的字 (含滚出去的)
function termText(term, n) {
  const b = term?.buffer?.active;
  if (!b) return '';
  const out = [];
  for (let y = Math.max(0, b.length - n); y < b.length; y++) out.push(b.getLine(y)?.translateToString(true) || '');
  return out.join('\n');
}

class SessionChat {
  // 网页开 / 关对话模式 (ws.js 的 chat)。fk / v：网页手里已经有的 (断线重连、手机切回前台)：还是这一份 (f.id)，
  // 只补它之后新加的、改过的 (每条改过时记一个递增的版本号 f.vers)，网页不用整个重画、看到哪里还停在哪里，也省流量
  chatWatch(ws, on, fk, v) {
    ws.chatOn = !!on;
    if (!on) { if (!this.chatWatchers().length) { this.chatSeenAt = 0; this.chatPark(); } return; } // 关了对话模式：没别人在看就不接着读
    clearTimeout(this.chatDropT); this.chatDropT = null;
    const f = this.chatFeed;
    if (f && !f.fresh && fk && fk === f.id && Number.isInteger(v) && v >= 0 && v <= f.seq) {
      this.sendTo(ws, { type: 'chat', conv: f.conv, items: f.items.filter((it) => (f.vers.get(it.id) || 0) > v), v: f.seq });
    } else if (f && !f.fresh && (f.items.length || f.conv)) this.sendTo(ws, this.chatSnapshot(f));
    else if (this.chatNoneWhy) this.sendTo(ws, { type: 'chat', none: this.chatNoneWhy });
    this.chatKick(0);
  }
  // 网页连上 (attached) 时先告诉它这个标签里有没有 Agent 在跑 (对话模式里马上显示对话、等对话读来，不先显示一下终端、
  // 别的设备在用时闪一下占用提示；见 public/app/67-chat.js 的 chatAttached)：读着的对话在跑，或者钩子报着一个能看对话的 Agent
  chatHint() {
    const cv = this.chatFeed?.conv;
    if (cv?.live) return cv;
    const a = this.hookAgent;
    return a && agentById(a)?.chat ? { agent: a, sid: this.agentSid(a) || '', live: true, hint: true } : null;
  }
  chatWatchers() { return [...this.clients].filter((c) => c.chatOn && c.readyState === c.OPEN); }
  // 要不要接着读：有网页在看，或者最近 PARK_MS (1 小时) 里有网页用对话模式看过这个标签 —— 手机切后台、锁屏、断网时没人看也接着读，
  // 点推送 / 回到前台时服务端手里就是最新的，网页连上只补没收到的 (v1.86.21 ~ 1.86.31 是「开关开着就一直读」，开关现在记在各台设备上，
  // 服务端不知道谁开着，按最近有没有人看算)。服务重启后没人看过的不读，等有网页用对话模式看了再读
  chatWanted() {
    if (this.chatWatchers().length) { this.chatSeenAt = Date.now(); return true; }
    return !!this.chatSeenAt && Date.now() - this.chatSeenAt < PARK_MS;
  }
  chatSend(obj) { for (const ws of this.chatWatchers()) this.sendTo(ws, obj); }
  // 马上 (或 ms 毫秒后) 看一次；正在看就看完再来一次
  chatKick(ms = 30) {
    if (!this.chatWanted()) return;
    if (this.chatBusy) { this.chatAgain = true; return; }
    clearTimeout(this.chatTimer);
    this.chatTimer = setTimeout(() => this.chatPoll(), ms);
    this.chatTimer.unref?.();
  }
  chatStop() {
    this.chatTailStop(this.chatFeed);
    clearTimeout(this.chatTimer);
    clearTimeout(this.chatDropT);
    this.chatTimer = this.chatDropT = null;
    this.chatFeed = null;
    this.chatNoneWhy = '';
  }
  // 没有网页在看了 (手机切后台、断线、关了对话模式)：先不读了，读到的留 10 分钟 —— 回来时只补缺的 (见 chatWatch)，
  // 以前马上扔掉，回来要从头读一遍、整份重发
  chatPark() {
    clearTimeout(this.chatTimer);
    this.chatTimer = null;
    this.chatTailStop(this.chatFeed); // 回来时 chatStep 再开
    if (this.chatDropT) return;
    this.chatDropT = setTimeout(() => { this.chatDropT = null; if (!this.chatWanted()) this.chatStop(); }, PARK_MS);
    this.chatDropT.unref?.();
  }
  chatSnapshot(f) {
    const items = f.items.slice(-FIRST);
    return { type: 'chat', reset: true, conv: f.conv, items, more: f.items.length > items.length || f.begin > 0, fk: f.id, v: f.seq };
  }
  chatNone(why) {
    if (this.chatNoneWhy === why && !this.chatFeed?.conv?.live) return;
    this.chatNoneWhy = why;
    if (this.chatFeed?.conv?.live) { // Agent 退出了：留着刚才的对话 (网页上还看得到)，标成不在跑
      this.chatFeed.conv = { ...this.chatFeed.conv, live: false };
      this.chatSend({ type: 'chat', conv: this.chatFeed.conv, none: why });
      return;
    }
    this.chatSend({ type: 'chat', none: why });
  }

  async chatPoll() {
    this.chatTimer = null;
    if (!this.chatWanted()) return this.chatPark();
    this.chatBusy = true;
    let next = POLL_NONE;
    try { next = await this.chatStep(); } catch (e) { next = POLL_NONE; this.chatErr = e.message; }
    this.chatBusy = false;
    if (this.chatAgain) { this.chatAgain = false; next = 30; }
    if (this.status === 'closed' && !this.clients.size) return;
    if (!this.chatWanted()) return this.chatPark(); // 好久没人看了：先不读了 (读到的再留一阵，见 chatPark)
    if (!this.chatWatchers().length) next = Math.max(next, 3000); // 没人看着：慢一点读 (主机上 tail -F 跟着的照样马上收到)
    this.chatTimer = setTimeout(() => this.chatPoll(), next);
    this.chatTimer.unref?.();
  }

  // 这个标签里在跑哪个 Agent、哪个对话、在哪个目录 (找会话文件用)
  chatTarget() {
    let agent = this.hookAgent || '';
    // 看屏幕认只给没装钩子的标签 (没收到过钩子事件)：装了钩子就信钩子 (退出了屏幕上可能还留着它的界面)
    if (!agent && this.term && !this.hookSeenAt) {
      const t = screenTail(this.term);
      if (CLAUDE_RUN_RE.test(t) || CLAUDE_DONE_RE.test(t) || CLAUDE_SCREEN.test(t)) agent = 'claude';
    }
    // Claude Code 退出了 (屏幕上是它退出时打的那两行、下面是提示符)：钩子报的退出没送到、看屏幕又认得出它留下的字时，以前一直当它在跑
    if (agent === 'claude' && claudeExitedOnScreen(this.term)) agent = '';
    if (!agent) return null;
    const cwds = [...new Set([this.agentCwd, this.termCwd, this.chatFeed?.agent === agent && this.chatFeed.cwd].filter(Boolean))];
    return { agent, sid: this.agentSid(agent) || '', cwds };
  }

  async chatStep() {
    // 和主机的连接断了 (在重连)：不当成 Agent 退出了 —— 常驻会话里它还在跑，连回来接着读。以前标成不在跑，对话模式换成终端、
    // 别的设备在用时弹出占用提示，连回来又换回对话 (项目负责人 2026-11-28「断联之后重连，还是会先跳 cli 出现主机占用的弹窗以后又迅速变回对话模式」)。
    // 普通 SSH 断了里面的程序也没了：连回来以后认不出 Agent，照常标成不在跑
    if (this.status !== 'connected' || !this.ssh) { if (!this.chatFeed?.conv?.live) this.chatNone('offline'); return POLL_NONE; }
    const tgt = this.chatTarget();
    if (!tgt) { this.chatNone('no-agent'); return POLL_NONE; }
    const A = agentById(tgt.agent);
    if (!A?.chat) { this.chatNone('unsupported'); return POLL_NONE; }
    const sftp = await sftpOf(this);
    if (sftp.sshwebHome == null) sftp.sshwebHome = await pr((cb) => sftp.realpath('.', cb));
    const run = (script) => new Promise((resolve, reject) => this.rawExec(this.ssh, `sh -c '${script.replace(/'/g, `'\\''`)}'`, ({ code, out }) => (code === 0 ? resolve(out) : reject(new Error('exit ' + code))), 20000));
    const exec = (cmd) => new Promise((resolve, reject) => this.rawExec(this.ssh, cmd, ({ code, out }) => (code === 0 ? resolve(out) : reject(new Error('exit ' + code))), 20000));
    const win = (await this.shellBase(this.ssh)) !== 'sh';
    const term = this.term;
    const x = { sftp, home: sftp.sshwebHome, sid: tgt.sid, cwds: tgt.cwds, win, run, exec, readHead: async (f, n) => (await readBuf(sftp, f, 0, n)).toString('utf8'),
      get screen() { return tgt.sid ? '' : termText(term, 400); } }; // 没有对话号时认是哪个文件用 (见 lib/agents/claude.js 的 chatFile)
    // 没有对话号、也不知道目录 (没装钩子)：问一下主机 Agent 在哪个目录 (Linux 读 /proc)，30 秒最多一次
    if (!tgt.sid && !tgt.cwds.length && Date.now() - (this.chatDirAt || 0) > 30000) {
      this.chatDirAt = Date.now();
      try {
        const d = await require('../git-changes').projectDir(this, win ? 'win' : 'sh');
        if (d) { x.cwds = [d]; this.chatDir = d; }
      } catch {}
    } else if (!tgt.cwds.length && this.chatDir) x.cwds = [this.chatDir];
    const busy = this.state?.cls === 'run' || this.state?.label === '待选择';
    if (A.chat.poll) return this.chatStepDb(A, tgt, x, busy);
    const key = `${tgt.agent}|${tgt.sid}`;
    let f = this.chatFeed;
    if (!f || f.key !== key || !f.file || f.recheck) {
      const file = await A.chat.file(x).catch(() => null);
      if (!file) { this.chatNone('no-file'); return POLL_NONE; }
      // 重新找到的还是这个文件：接着读，不从头来 (以前没装钩子时每 15 秒整份重发一次，网页上在历史画面里会跳回最底下)
      if (!f || f.key !== key || f.file !== file) f = this.chatReset(key, tgt, file, x.cwds[0]);
      else f.recheck = false;
    }
    if (!f.conv.live) { f.conv = { ...f.conv, live: true }; this.chatNoneWhy = ''; if (!f.fresh) this.chatSend({ type: 'chat', conv: f.conv }); }
    const st = await pr((cb) => sftp.stat(f.file, cb)).catch(() => null);
    if (!st) { f.file = null; return POLL_NONE; }
    if (st.size < f.end) f = this.chatReset(key, tgt, f.file, f.cwd); // 文件被重写了 (Antigravity 的检查点会整个重写)：从头读
    if (f.tail) return POLL_TAIL; // 主机上 tail -F 在跟着读 (新的它送来)：这里只看文件换没换、被没被重写
    if (st.size > f.end) await this.chatRead(A, f, st.size);
    if (!win && !f.fresh && !f.tailDead && this.chatFeed === f) this.chatTail(A, f);
    if (f.fresh && this.chatFeed === f) {
      f.fresh = false;
      this.chatSend(this.chatSnapshot(f));
      if (f.begin > 0 && f.end - f.begin < PREFETCH) this.chatOlder(f, PREFETCH - (f.end - f.begin)).catch(() => {}); // 后台接着往前读 (到了发 older)
    }
    // 没装钩子时按目录找的「最近写过的」：一直在跑却不再变，可能换了对话 (/clear)，隔一会儿重新找一次
    if (!tgt.sid && Date.now() - f.foundAt > 15000 && st.size === f.end) { f.recheck = true; f.foundAt = Date.now(); }
    return busy ? POLL_RUN : POLL_IDLE;
  }

  // 主机上 tail -c +位置 -F 跟着读 (Linux / macOS)：文件一有新加的马上送来，不用每 0.7 秒去问一次 (项目负责人 2026-11-28 让把分析里的
  // 「每 0.7 秒去主机查一次，开着的标签多了查得也多 → 改成主机推过来」也做了)。开不起来 / 刚开就断了 (没有 tail 之类) 就一直照旧问；
  // 用着断了 (SSH 断线) 下一次 chatStep 再开。Windows 主机照旧问
  chatTail(A, f) {
    if (f.tail || !this.ssh) return;
    const q = `'${f.file.replace(/'/g, "'\\''")}'`;
    // parts：最后一行还没写完的那几块。一块块攒着，来了带换行的那块才拼起来：带截图的一行有好几 MB、分几百块送来，
    // 以前每来一块就把攒的整个拼一遍、从头找换行，一行 5MB 要来回拷几百 MB (v1.87.1)
    const t = f.tail = { ch: null, parts: [], at: f.end, started: Date.now() };
    const dead = (quick) => { if (f.tail !== t) return; f.tail = null; if (quick) f.tailDead = true; this.chatKick(0); };
    try {
      this.ssh.exec(`exec tail -c +${f.end + 1} -F -- ${q} 2>/dev/null`, (err, ch) => {
        if (err || f.tail !== t || this.chatFeed !== f) { try { ch?.close(); } catch {} return dead(true); }
        t.ch = ch;
        ch.stderr?.resume?.();
        ch.on('data', (d) => {
          if (f.tail !== t || this.chatFeed !== f) return;
          const j = d.lastIndexOf(10);
          if (j < 0) { t.parts.push(d); return; } // 这一行还没完
          const whole = t.parts.length ? Buffer.concat([...t.parts, d.subarray(0, j + 1)]) : d.subarray(0, j + 1);
          t.parts = j + 1 < d.length ? [d.subarray(j + 1)] : [];
          const text = whole.toString('utf8');
          f.st.off = t.at;
          t.at += whole.length;
          f.end = t.at;
          try { this.chatMerge(f, agentById(f.agent).chat.parse(text, f.st)); } catch {}
        });
        ch.on('close', () => dead(Date.now() - t.started < 3000));
      });
    } catch { dead(true); }
  }
  chatTailStop(f) {
    const t = f?.tail;
    if (!t) return;
    f.tail = null;
    try { t.ch?.close(); } catch {}
  }

  chatReset(key, tgt, file, cwd) {
    this.chatTailStop(this.chatFeed);
    // fresh：第一次读完再整份发给网页 (那时才知道前面还有没有)
    const f = this.chatFeed = { key, agent: tgt.agent, file, cwd: cwd || '', end: 0, begin: -1, items: [], pos: new Map(), st: {}, foundAt: Date.now(), fresh: true,
      conv: { agent: tgt.agent, sid: tgt.sid, title: '', live: true, file: posix.basename(file) }, ...chatIds() };
    this.chatNoneWhy = '';
    return f;
  }

  // 读 [f.end, size) 这一段新加的 (第一次是最后 1MB)，只解析整行
  async chatRead(A, f, size) {
    let from = f.end;
    if (f.begin < 0) from = Math.max(0, size - FIRST_READ);
    let buf = await readBuf(await sftpOf(this), f.file, from, size);
    if (f.begin < 0) {
      if (from > 0) { const i = buf.indexOf(10); if (i < 0) return; from += i + 1; buf = buf.subarray(i + 1); } // 第一行可能只读到一半
      f.begin = from;
      f.end = from;
    }
    const j = buf.lastIndexOf(10);
    if (j < 0) return;
    const text = buf.subarray(0, j + 1).toString('utf8');
    f.end = from + j + 1;
    f.st.off = from;
    const items = A.chat.parse(text, f.st);
    this.chatMerge(f, items);
  }

  // 新的接在后面，同一个 id 的换掉；变了的发给网页
  chatMerge(f, items) {
    const changed = [];
    for (const it of items) {
      if (!it?.id) continue;
      const i = f.pos.get(it.id);
      if (i != null) { if (JSON.stringify(f.items[i]) !== JSON.stringify(it)) { f.items[i] = it; changed.push(it); f.vers.set(it.id, ++f.seq); } continue; }
      f.pos.set(it.id, f.items.length);
      f.items.push(it);
      changed.push(it);
      f.vers.set(it.id, ++f.seq);
    }
    this.chatTrim(f);
    if (f.st.title && f.st.title !== f.conv.title) { f.conv = { ...f.conv, title: f.st.title }; if (!f.fresh) this.chatSend({ type: 'chat', conv: f.conv }); }
    if (changed.length && !f.fresh) this.chatSend({ type: 'chat', items: changed, v: f.seq });
  }
  // Agent 一直在干活、一直有人看：新的一直往后加，以前只在往前翻时限 MAX_ITEMS 条，往后加的不限，连着干一整天越占越多 (v1.87.1)。
  // 超过 MAX_ITEMS 条 (多 500 条再收，不每来一条都重建索引) 就丢掉最早的，丢了以后不再往前翻 (begin 记成 0 = 前面没有了，同往前翻最多到 MAX_ITEMS 条)。
  // OpenCode 读数据库 (没有 file) 每次给全部条目，丢了下次又当成新的接在后面，不收
  chatTrim(f) {
    if (!f.file || f.items.length <= MAX_ITEMS + 500) return;
    for (const it of f.items.splice(0, f.items.length - MAX_ITEMS)) f.vers.delete(it.id);
    f.pos = new Map(f.items.map((it, k) => [it.id, k]));
    f.begin = 0;
  }

  // OpenCode：每次读出全部条目，比对哪些变了
  async chatStepDb(A, tgt, x, busy) {
    const key = `${tgt.agent}|${tgt.sid}|${x.cwds[0] || ''}`;
    const items = await A.chat.poll(x).catch(() => null);
    if (!items) { this.chatNone('no-file'); return POLL_NONE; }
    let f = this.chatFeed;
    if (!f || f.key !== key) {
      f = this.chatFeed = { key, agent: tgt.agent, end: 0, begin: 0, items: [], pos: new Map(), st: {}, conv: { agent: tgt.agent, sid: tgt.sid, title: '', live: true }, ...chatIds() };
      this.chatNoneWhy = '';
      items.forEach((it, i) => { f.pos.set(it.id, i); f.items.push(it); });
      this.chatSend(this.chatSnapshot(f));
    } else {
      if (!f.conv.live) { f.conv = { ...f.conv, live: true }; this.chatNoneWhy = ''; this.chatSend({ type: 'chat', conv: f.conv }); }
      this.chatMerge(f, items);
    }
    return busy ? POLL_DB_RUN : POLL_DB_IDLE;
  }

  // 点开子 Agent (Claude Code 的 Agent 工具)：读它自己的会话文件 (<对话号>/subagents/agent-<编号>.jsonl，最后 512KB)，
  // 整理成工具、回复几条给网页 (最多 60 条)
  async chatSub(ws, agent) {
    const f = this.chatFeed;
    if (!f?.file || f.agent !== 'claude' || !/^[\w-]{1,64}$/.test(agent)) return this.sendTo(ws, { type: 'chat-sub', agent, error: '找不到' });
    const file = `${posix.dirname(f.file)}/${posix.basename(f.file, '.jsonl')}/subagents/agent-${agent}.jsonl`;
    try {
      const sftp = await sftpOf(this);
      const st = await pr((cb) => sftp.stat(file, cb));
      const from = Math.max(0, st.size - (512 << 10));
      let text = (await readBuf(sftp, file, from, st.size)).toString('utf8');
      if (from > 0) text = text.slice(text.indexOf('\n') + 1);
      const all = agentById('claude').chat.parse(text, { side: true });
      const byId = new Map();
      for (const it of all) byId.set(it.id, it); // 同一个 id 后来的是更新 (工具有了结果)
      const items = [...byId.values()].filter((it) => it.k === 'tool' || it.k === 'text').slice(-60);
      this.sendTo(ws, { type: 'chat-sub', agent, items });
    } catch (e) { this.sendTo(ws, { type: 'chat-sub', agent, error: e.message }); }
  }

  // 点开你说的话里的图片 (对话里只写「N 张图片」，点了才要)：按记下的位置读那一行，取出 base64 的图片 (一次最多 8MB)。
  // 工具结果里的图片 (读图片文件、截图，v1.86.46) 在 tool_result 的 content 里面一层，也取
  async chatImg(ws, id) {
    const f = this.chatFeed, it = f && f.items[f.pos.get(id)];
    const fail = (why) => this.sendTo(ws, { type: 'chat-img', id, error: why });
    if (!it?.ref || !f.file) return fail('找不到这条');
    const [at, len] = it.ref;
    if (!(len > 0) || len > 40 << 20) return fail('太大了');
    try {
      const buf = await readBuf(await sftpOf(this), f.file, at, at + len);
      const o = JSON.parse(buf.toString('utf8'));
      const imgs = [];
      let total = 0;
      const top = Array.isArray(o.message?.content) ? o.message.content : Array.isArray(o.attachment?.prompt) ? o.attachment.prompt : []; // 插进这一轮的话在 attachment.prompt
      const blocks = top.flatMap((b) => (b?.type === 'tool_result' && Array.isArray(b.content) ? b.content : [b]));
      for (const b of blocks) {
        const src = b?.type === 'image' && b.source;
        if (src?.type !== 'base64' || !/^image\/(png|jpe?g|gif|webp)$/.test(src.media_type || '') || typeof src.data !== 'string') continue;
        if ((total += src.data.length) > 8 << 20) break;
        imgs.push(`data:${src.media_type};base64,${src.data}`);
      }
      this.sendTo(ws, { type: 'chat-img', id, imgs });
    } catch (e) { fail(e.message); }
  }

  // 网页往上翻到它有的最早一条 (before) 了：内存里有更早的就给，没有就往前读 1MB
  async chatMore(ws, before) {
    const f = this.chatFeed;
    if (!f) return this.sendTo(ws, { type: 'chat', older: [], more: false });
    const i = f.pos.get(before);
    if (i > 0) {
      const older = f.items.slice(Math.max(0, i - PAGE), i);
      return this.sendTo(ws, { type: 'chat', older, before, more: i - PAGE > 0 || f.begin > 0 });
    }
    if (!(f.begin > 0) || f.items.length >= MAX_ITEMS || !f.file) return this.sendTo(ws, { type: 'chat', older: [], before, more: false });
    // 正在读 (打开时后台在往前读、别的网页在翻)：读完发给所有在看的网页；读出错了也要回它一声 (见 chatOlder)，不然网页一直等着、往上翻再也不读
    if (f.loadingOlder) { (f.olderWait ||= new Set()).add(ws); return; }
    // 读出错 (SFTP 断了之类)：回「这次没读到、前面还有」，下次往上翻再读。以前回「前面没有了」，网页上就再也翻不出更早的 (v1.87.1)
    const ok = await this.chatOlder(f, CHUNK).catch(() => null);
    if (ok === null) this.sendTo(ws, { type: 'chat', older: [], before, more: true });
    else if (!ok) this.sendTo(ws, { type: 'chat', older: [], before, more: false });
  }
  // 往前读 n 字节 (多读已经读过的开头 OVERLAP，更早的工具的结果多半紧跟在后面)，新读到的接在最前面，发给所有在看的网页 (older)
  async chatOlder(f, n) {
    if (f.loadingOlder || !(f.begin > 0) || !f.file) return false;
    f.loadingOlder = true;
    let sent = false, err = false;
    try {
      const A = agentById(f.agent);
      const sftp = await sftpOf(this);
      let from = Math.max(0, f.begin - n);
      const to = Math.min(f.end, f.begin + OVERLAP);
      let buf = await readBuf(sftp, f.file, from, to);
      if (this.chatFeed !== f || !(f.begin > 0)) return false; // 读的时候换了对话 / 太长了丢掉了前面的 (chatTrim)
      if (from > 0) { const k = buf.indexOf(10); if (k >= 0) { from += k + 1; buf = buf.subarray(k + 1); } }
      const j = buf.lastIndexOf(10);
      const st = { off: from };
      const all = j < 0 ? [] : A.chat.parse(buf.subarray(0, j + 1).toString('utf8'), st);
      const older = [];
      const seen = new Set();
      for (const it of all) {
        if (!it?.id || f.pos.has(it.id) || it.k === 'queue') continue; // 以前排过队的：早就发出去了 (它的 dequeue 在后面那段里)，不给
        if (seen.has(it.id)) { const k = older.findIndex((x) => x.id === it.id); if (k >= 0) older[k] = it; continue; }
        seen.add(it.id);
        older.push(it);
      }
      const before = f.items[0]?.id;
      f.begin = from;
      f.items = [...older, ...f.items];
      f.pos = new Map(f.items.map((it, k) => [it.id, k]));
      for (const w of this.chatWatchers()) this.sendTo(w, { type: 'chat', older, before, more: f.begin > 0 && f.items.length < MAX_ITEMS });
      sent = true;
      return true;
    } catch (e) {
      err = true;
      throw e;
    } finally {
      f.loadingOlder = false;
      // 读的时候来要的网页 (chatMore) 没收到上面那份的：回一声，不然它一直等着、往上翻再也不要。
      // 读出错 =「这次没读到、前面还有」(往上翻再要)；换了对话 / 前面丢掉了 =「前面没有了」
      if (!sent) for (const w of f.olderWait || []) this.sendTo(w, { type: 'chat', older: [], before: f.items[0]?.id, more: err && f.begin > 0 });
      f.olderWait = null;
    }
  }
}

SessionChat.chatModeAll = chatModeAll;
SessionChat.setChatModeAll = setChatModeAll;
module.exports = SessionChat;
