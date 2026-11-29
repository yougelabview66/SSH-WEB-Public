'use strict';
/**
 * 后台会话：SSH 连接由服务端持有，浏览器只是「挂载」上来查看和操作。
 * 关闭浏览器 / 断网后会话继续在后台运行；重新打开时用无界面终端 (@xterm/headless) 的序列化结果还原画面。
 *
 * 这个文件是核心 (挂载 / 输出转发 / 流控 / 主机状态 / 通知)，其余按职责拆在同目录下，方法都挂到 Session 上：
 *   input.js  —— 写入按键 / 文字 (输入栏发送时回车等回显)
 *   size.js   —— 终端尺寸听正在用的设备
 *   ssh.js    —— 建立 / 断开 SSH 连接 (直连 / Cloudflare 隧道、指纹校验、验证码)
 *   remote.js —— 在目标主机上测延迟、抓 tmux 历史
 *   daemon.js —— 常驻会话 (Windows) (sshwebd)
 */
const crypto = require('crypto');
const { Terminal: HeadlessTerminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');
const { useCellWidth } = require('../../public/cellwidth');
const CliInput = require('../cli-input');
const { StatusTracker } = require('../status');
const { SCROLLBACK, DAEMON_AUTO_RECONNECT, MAX_SESSIONS } = require('../config');
const { clampSize } = require('./util');
const { saveTabName, saveDaemonInfo, tabNameRec, openTabs } = require('../store');
const { hostKey } = require('./hooks');

// 终端输出流控: 几毫秒内的零碎输出合并成一帧发送；
// 浏览器积压超过 HIGH (网速慢 + 大量输出) 时暂停读取 SSH，降到 LOW 以下再继续，避免数据堆在服务端内存
const OUTPUT_FLUSH_MS = 4;
const WS_HIGH = 1024 * 1024;
const WS_LOW = 256 * 1024;
const TERM_HIGH = 4 * 1024 * 1024; // 无界面终端来不及解析的数据上限
const STUCK_MS = 15000; // 积压一直不减少 (网络已断但还没检测到)，断开这个浏览器，它会自动重连并拿到最新画面
// 弱网 (v1.85.15)：网页隔一会儿报一次收到了多少 (ack，见 public/app/10-session.js 的 ackRx)，服务端算出每个浏览器「发了还没收到」的量。
// 网速跟不上输出 (LAG_MS 以前发的到现在还没收到、在路上的超过 LAG_MIN，或者在路上的超过 LAG_MAX)：中间的输出不再发给它，
// 等它收到只剩 LAG_LOW 再发一份现在的画面 (缺的部分或整屏快照，哪个小发哪个) —— 画面一跳一跳的，但总是新的。
// 按时间算，网速多慢都一样：在路上的最多一两秒的量。网络正常 (来回零点几秒) 时不会落后。
// 以前全都排队：旧画面越积越多 (几 MB 堵在路上，服务端只看得到自己发不出去的那部分)，打的字的回显、心跳都排在后面，
// 看着卡死，心跳超时、积压不动就被断开；积压到 WS_HIGH 还暂停读 SSH，主机上的程序跟着停，别的设备也停。
// 报收到多少的浏览器不算进 WS_HIGH / STUCK_MS (它自己限住了)；老版本网页 (不报) 照旧。
// 页面在后台被冻住 (iPhone 上切走就停 JS)：也不报了，服务端很快就不发，回来时报一下收到哪儿，补一份现在的画面
const LAG_MS = 1000;
const LAG_MIN = 32 * 1024;
const LAG_MAX = 1024 * 1024;
const LAG_LOW = 16 * 1024;
// 落后了补的快照只带最近这么多行历史 (整个有最多 5000 行，慢网络上一份要下好几秒，补完又落后了)。
// 网页的终端里再往前的就没了；手机 / 电脑上看 Agent 的历史走历史画面 (服务端取)，不靠这些
const CATCHUP_LINES = 300;
// 每个会话保留最近这么多原始输出：浏览器断线重连时只补发断开期间的输出，不用重发整个画面快照
const REPLAY_MAX = 1024 * 1024;
const REPLAY_SMALL = 64 * 1024; // 补发量小于此值直接补发，不再序列化快照比较大小

// 所有后台会话 id -> Session；SFTP / 监控复用已连接会话的 SSH 连接
const sessions = new Map();
// 最近关掉的会话 id：别的设备断线期间 (手机锁屏) 标签被关掉了，它重连时告诉它「已关闭」，直接关掉标签，
// 不显示「后台会话已不存在 (服务可能重启过)」+「重新连接」(点了会把别人关掉的会话又开起来)
const closedIds = new Set();
const CLOSED_MAX = 500;
// 完成通知 (Web Push)，启动时由 server.js 设置 (见 lib/push.js)
let push = { send: async () => {} };
const setPush = (p) => { push = p; };

// 服务重启后恢复的标签 (见 restoreTabs) 输出字节数从一个随机的大数开始：重启期间一直开着的网页带着旧的字节数来接，
// 落不到补发的范围里，服务端给整屏快照 (从 0 开始的话，新补发的输出正好够长时会按旧位置补一段对不上的进去)
const restoredBase = () => 2 ** 50 + crypto.randomInt(2 ** 47);

class Session {
  constructor(cfg, meta) {
    // 服务重启后恢复的标签用原来的 id (见 restoreTabs)
    this.id = typeof meta.id === 'string' && /^[0-9a-f-]{36}$/.test(meta.id) ? meta.id : crypto.randomUUID();
    this.cfg = cfg; // 含凭据，只保存在内存中，用于重新连接
    this.title = String(meta.title || `${cfg.username}@${cfg.host}`).slice(0, 100);
    this.n = Math.min(Math.max(parseInt(meta.n, 10) || 1, 1), 999); // 标签序号
    this.suffix = typeof meta.suffix === 'string' && meta.suffix.trim() ? meta.suffix.replace(/\s+/g, ' ').trim().slice(0, 100) : ''; // 「主机名-」后面自定义显示的部分 (见 rename)
    // 网页带着刚改、还没送到的名字连上 (服务重启期间改的名等，清掉的也算)：接上常驻会话时记到会话上 (见 daemon.js)。
    // 只是恢复标签带着的名字不记：那可能是以前还原出来的旧名字，记了会盖掉别处后来改的
    this.nameUnsaved = !!meta.suffixNew;
    // 现在显示的名字是什么时候命的 (0 = 不知道：恢复的标签带着的)。恢复会话时和记着的比，谁新用谁 (见 newestName)
    this.nameAt = meta.suffixNew ? Date.now() : 0;
    this.histHost = String(meta.histHost || '').slice(0, 300);
    this.hostId = meta.hostId || null;
    this.daemonId = typeof meta.daemonId === 'string' ? meta.daemonId.slice(0, 64) : null; // 接着的常驻会话 (见 daemon.js)；服务重启后标签照原样接回去
    this.daemonOff = null; // 常驻会话的输出收到第几个字节了
    this.daemonCreated = Number(meta.daemonAt) || 0; // 常驻会话的创建时间 (会话号会重复用，按它认是不是原来那个)
    this.clientIp = meta.clientIp;
    this.cols = clampSize(meta.cols, 80);
    this.rows = clampSize(meta.rows, 24);
    this.created = Date.now();
    this.detachedAt = Date.now();
    this.order = Date.now();
    this.status = 'closed';
    this.clients = new Set();
    this.term = new HeadlessTerminal({ cols: this.cols, rows: this.rows, scrollback: SCROLLBACK, allowProposedApi: true });
    useCellWidth(this.term); // 和网页里的终端按同一份规则算字宽，快照 / 历史才对得上
    this.serializer = new SerializeAddon();
    this.term.loadAddon(this.serializer);
    this.ssh = this.stream = this.tunnel = null;
    this.pending = null;
    this.timer = null;
    this.sftpPromise = null;
    this.monPrev = null;
    this.attempt = 0;
    this.lastAlert = 0;
    this.flushTimer = null;
    this.flowTimer = null; // 暂停读取 SSH 期间轮询积压
    this.termPending = 0;
    this.outBytes = this.id === meta.id ? restoredBase() : 0; // 累计输出字节数，浏览器用它告诉服务端自己收到了哪里
    this.replay = []; // 最近的输出块
    this.replayLen = 0;
    // 主机状态 (运行中 / 完成 / 待选择 / 报错 / 空闲)，见 lib/status.js
    this.tracker = new StatusTracker();
    this.cli = CliInput.create(); // 终端输入框里的内容 (所有设备的输入都算)，网页据此决定点终端时光标去哪
    this.state = { label: '空闲', cls: 'idle' };
    this.hook = null; // Claude Code 钩子报来的状态 (见 hooks.js)，比看屏幕准
    this.hookSeq = 0; // 每次要确认 / 问问题加一：通知上的「允许 / 拒绝」要对得上是哪一次
    this.hookSeenAt = 0; // 最近一次收到钩子事件 (收到过就只按钩子推送，见 usingHooks)
    this.hookTask = ''; // 最近一次让 Agent 做的事 (状态卡片上的「在做：…」)
    this.hookAgent = null; // 钩子报的这个标签里在跑的 Agent：claude / codex / …，退出了是 ''，没收到过事件是 null (见 hooks.js 的 setHookAgent)
    this.stateTimer = null;
    this.statePushAt = 0;
    // 通知 (标签上的 🔔)：seq 第几条新通知，ack 看过了第几条 (任何设备正在看这个标签就算看过，见 ackNotice)。
    // 只有两种算一条：Agent 的状态变成完成 / 待选择 / 报错 (同推送)；终端提示音，而且上一条之后在这个标签里按过回车
    // (命令跑完了)。看过以后什么都没发生又响的提示音 (Claude Code 做完一阵子没人理会再提醒一次) 不算
    this.notice = { seq: 0, ack: 0 };
    this.noticeAt = 0;
    this.noticeFrom = '';
    this.sentAt = 0; // 最近一次在这个标签里按回车 (发命令 / 发消息，见 input.js)
    // 提示音 / 通知序列 → 完成通知 (Claude Code、printf '\a' 等)
    this.term.onBell(() => this.alert('终端提示音'));
    this.term.parser.registerOscHandler(9, (d) => {
      if (d.startsWith('9;')) {
        this.noteTermCwd(d.slice(2).replace(/^"|"$/g, '')); // OSC 9;9：shell 报的当前目录 (Windows Terminal 的写法)
        // sshwebd 给 PowerShell / cmd 配的提示符先报目录再显示提示符：记下这时光标在哪一行，光标还在这一行 = 停在 shell 提示符上
        // (Windows 上的 OpenCode 不进备用画面、底部的字手机上也显示不全，认不出来；见 agent-sessions.js 的 atShellPrompt)
        // 用 xterm 的标记跟着那一行走 (见 promptRow)
        this.promptMarker?.dispose();
        this.promptMarker = this.term.buffer.active.type === 'normal' ? this.term.registerMarker(0) : null;
        this.onShellPrompt?.(); // Agent 退出时没报事件的 (Windows 上的 pi) 也认得出退出了 (见 hooks.js)
        this.promptAt = Date.now(); // shell 回到提示符的时间：ConPTY 先转出这段、过一会儿才重画屏幕 (退出全屏程序时光标还在旧位置)，「继续」退出 Agent 时看这个 (见 agent-sessions.js 的 shellReady)
      }
      else if (!/^\d+;/.test(d)) this.alert(d); // OSC 9;4;… 是进度条，不是通知
      return true;
    });
    // OSC 7501：程序报的状态 (OpenCode 2 报干活 / 等你 / 做完 / 退出，Claude Code 问过终端以后也报，见 hooks.js 的 onProgramStatus)；
    // 「? 」开头的是程序在问终端支不支持 (Claude Code 2.1.3xx 启动时问)，服务端替网页回答 (见 hooks.js 的 answerProgramStatusProbe)
    this.term.parser.registerOscHandler(7501, (d) => { try { if (d.startsWith('?')) this.answerProgramStatusProbe(); else this.onProgramStatus(d); } catch {} return true; });
    // OSC 7 file://主机/路径：shell 报的当前目录 (Windows 的 /D:/x 写成 D:\x)
    this.term.parser.registerOscHandler(7, (d) => {
      try {
        const p = decodeURIComponent(new URL(d).pathname);
        this.noteTermCwd(/^\/[A-Za-z]:/.test(p) ? p.slice(1).replace(/\//g, '\\') : p);
      } catch {}
      return true;
    });
    this.term.parser.registerOscHandler(777, (d) => {
      const [kind, title, ...body] = d.split(';');
      if (kind === 'notify') this.alert(body.join(';') || title, body.length ? title : '');
      return true;
    });
  }

  // 有设备的网页在前台 (没最小化、浏览器是当前窗口) 时不推送；同一会话 10 秒内最多推送一次；
  // 2 分钟内已经按主机状态推送过 (完成 / 待选择 / 报错) 就不再重复推送提示音；
  // 这台主机装了钩子 / 这个标签收到过钩子事件 (见 hooks.js)：只按钩子推送，提示音不再推 (Claude Code 做完 / 要权限时也会响铃，不然推两次)
  alert(message, title) {
    const now = Date.now();
    // 提示音算不算一条新通知：上一条之后按过回车才算 (命令跑完了)；否则是同一件事的提醒，不挂铃铛
    if (this.sentAt > this.noticeAt) this.newNotice(now, 'bell', message);
    this.tracker.onBell(now);
    this.scheduleState();
    if (this.usingHooks()) return;
    // 刚按状态推送过、而且之后还没人操作过：提示音多半是同一件事，不重复推送
    if (now - this.lastAlert < 10000 || (now - this.statePushAt < 120000 && this.tracker.dataAt < this.statePushAt)) return;
    if (this.someoneFront()) return;
    this.lastAlert = now;
    const name = this.tabName();
    push.send({
      title: title ? `${name} · ${title}` : name,
      body: String(message || '终端提示音').slice(0, 200),
      tag: this.id,
      sessionId: this.id,
    }).catch(() => {});
  }

  // 输出 / 输入之后稍等一下再判断 (无界面终端解析是异步的)，另外每秒整体判断一次 (见下面的定时器)
  scheduleState() {
    if (!this.stateTimer) this.stateTimer = setTimeout(() => { this.stateTimer = null; this.updateState(); }, 300);
  }

  updateState() {
    if (this.status !== 'connected') return;
    const now = Date.now();
    let st = this.hookState(now); // 装了 Claude Code 钩子：以钩子为准 (见 hooks.js)
    if (!st) {
      st = this.tracker.evaluate(this.term, now);
      // 只按输出节奏算出来的运行中 (屏幕上没有转圈那一行)，屏幕上却是这个标签里的 Agent 闲着的输入框：是斜杠命令做完以后整屏重画
      // (/compact、/clear、打错的命令；不报钩子)，不算在跑。以前对话里多转一两秒「运行中」(项目负责人 2026-11-29 要去掉)
      if (st.cls === 'run' && !st.agent && this.agentQuiet()) { this.tracker.quiet(); st = this.tracker.evaluate(this.term, now); }
    }
    const detail = st.detail || '';
    // 运行中的是哪个 Agent (网页在标签上画它的标志，见 public/app/17-tabs.js 的 paintTabAgent)：钩子报的 / 屏幕上 Claude Code 在转圈；
    // 只按输出节奏判断的运行中，这个标签里有钩子报着还没退出的 Agent 就算它的，没有就不算哪个 Agent (普通命令在输出)
    st.agent = st.cls === 'run' ? st.agent || this.hookAgent || '' : '';
    if (st.label === this.state.label && st.seq === this.state.seq) {
      // 状态没变，只是「在做什么」变了 (又用了个工具)、换了个 Agent：更新显示，不推送
      if (detail !== (this.state.detail || '') || st.agent !== (this.state.agent || '')) { this.state = st; this.broadcast({ type: 'state', label: st.label, cls: st.cls, detail, agent: st.agent }); }
      return;
    }
    const prev = this.state;
    this.state = st;
    this.broadcast({ type: 'state', label: st.label, cls: st.cls, detail, agent: st.agent });
    // 事情已经处理掉了：Agent 接着干活了、从「完成」「待选择」变成别的 (在别的设备上看过 / 回答过)，之前的通知算看过
    if (st.cls === 'run' || ((prev.cls === 'done' || prev.cls === 'bad') && st.cls !== prev.cls)) this.ackNotice();
    // 推送：刚进入待选择 / 报错；或者 Claude Code 从运行中变成完成 (why 只有这几种情况才有)。
    // 用钩子推送的标签只推钩子给的状态，看屏幕判断出来的只显示不推 (同上面的提示音)
    if (st.why && (st.cls === 'bad' || prev.cls === 'run') && (st.hook || !this.usingHooks())) {
      // 刚因为提示音记过一条：同一件事 (Claude Code 做完 / 要权限时提示音和钩子各来一次)
      if (!(this.noticeFrom === 'bell' && now - this.noticeAt < 3000)) this.newNotice(now, 'state', `${st.label}：${st.why}`);
      this.notifyState(st);
    }
  }

  // 一条新通知：有设备正在看这个标签就直接算看过 (不挂铃铛)。日志里记下原因，铃铛不对时 docker logs 能查
  newNotice(now, from, why) {
    this.notice.seq++;
    this.noticeAt = now;
    this.noticeFrom = from;
    const seen = [...this.clients].some((ws) => ws.watching);
    if (seen) this.notice.ack = this.notice.seq;
    console.log(`[${new Date(now).toISOString()}] 通知 ${this.tabName()} #${this.notice.seq} ${from === 'bell' ? '提示音' : '状态'}：${String(why || '').slice(0, 80)}${seen ? ' (正在看，不挂铃铛)' : ''}`);
    this.broadcast({ type: 'notice', ...this.notice });
  }

  // 有设备看了这个标签 (切过去 / 回到前台 / 点开通知)：之前的通知都算看过，所有设备的铃铛一起去掉
  ackNotice() {
    if (this.notice.ack >= this.notice.seq) return;
    this.notice.ack = this.notice.seq;
    this.broadcast({ type: 'notice', ...this.notice });
  }

  // 有设备的网页正在前台 (看得到右上角的主机状态)：不用推送；老版本网页没有 front，按正在看这个标签算
  someoneFront() {
    return [...this.clients].some((ws) => (ws.front ?? ws.watching));
  }

  // Claude Code 要权限 (钩子报的)：通知上带「允许 / 拒绝」(安卓 Chrome 支持，点了见 answerPerm)
  notifyState(st) {
    const now = Date.now();
    if (this.someoneFront()) return;
    // 同一种状态 10 秒内只推一次；换了状态 (刚要过权限、接着做完了) 和新的一次确认 / 提问照推
    if (now - this.lastAlert < 10000 && st.label === this.lastPushLabel && !st.seq) return;
    this.lastAlert = this.statePushAt = now;
    this.lastPushLabel = st.label;
    push.send({
      title: `${this.tabName()} · ${st.label}`, body: st.why, tag: this.id, sessionId: this.id,
      ...(st.perm && { seq: st.seq, actions: [{ action: 'allow', title: '允许' }, { action: 'deny', title: '拒绝' }] }),
    }).catch(() => {});
  }

  info() {
    const c = this.cfg;
    return {
      id: this.id, title: this.title, n: this.n, histHost: this.histHost, status: this.status,
      ...(this.suffix && { suffix: this.suffix }),
      connType: c.connType, created: this.created, order: this.order, clients: this.clients.size,
      // 服务器重启后用于重新创建会话 (不含凭据)
      params: {
        ...(this.hostId ? { hostId: this.hostId } : { host: c.rawHost, port: c.port, username: c.username, connType: c.connType, cfClientId: c.cfClientId, winDaemon: !!c.winDaemon }),
        ...(this.daemonId && { daemonId: this.daemonId, ...(this.daemonCreated && { daemonAt: this.daemonCreated }) }),
      },
    };
  }

  // 标签显示的名字：改过是「主机名-自定义」，没改是「主机名-序号」
  tabName() {
    return `${this.title}-${this.suffix || this.n}`;
  }

  // 给标签命名 (网页「⋯ 更多 → 命名标签」)：只改「主机名-」后面显示的部分 (空 = 恢复按序号)，主机名称不动。
  // 所有设备上接着的标签跟着改，刷新 / 重新打开网页也用新名字。
  // 顺手记下来：接着常驻会话的按会话记 (重开主机接上这个会话时还原，见 daemon.js)，
  // 里面 Agent 正在聊的对话按对话记 (会话历史里「继续」时还原，见 agent-sessions.js)。
  // persist=false：只改显示、不记 (继续失败时把名字还回去、别的标签改了同一个会话的名字)。
  // persist='daemon'：接上 / 继续时自动还原记着的名字 —— 只记到这个标签现在接着的常驻会话上 (选择框里显示的跟标签一致)，
  // 对话上的不再记一遍 (名字就是从那儿来的)。at：这个名字是什么时候命的 (还原的是记着的时间)
  rename(suffix, persist = true, at = Date.now()) {
    const t = String(suffix || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    this.nameAt = at;
    if (t !== this.suffix) {
      this.suffix = t;
      this.broadcast({ type: 'renamed', suffix: t });
      this.noteConvTab();
      this.saveTabs();
    }
    if (!persist) return;
    const dKey = this.daemonId && this.daemonCreated ? this.daemonKey(this.daemonId, this.daemonCreated) : '';
    // 还没接上常驻会话 (选会话的弹窗开着、正在重连)：接上时再记到真正接上的那个会话上 (见 daemon.js)
    this.nameUnsaved = !dKey || this.status !== 'connected';
    const sid = this.saveName(t, dKey, persist !== 'daemon', at);
    if (persist === true) this.spreadName(t, at, sid);
  }

  // 同一个常驻会话 (还有 sid：同一个对话) 在别的标签里开着的，也马上换成这个名字 (只改显示，记录由这个标签记)。
  // 你命的名 (见 rename)、会话历史「继续」换的名 (见 agent-sessions.js) 都要
  spreadName(t, at, sid = '') {
    const dKey = this.daemonId && this.daemonCreated ? this.daemonKey(this.daemonId, this.daemonCreated) : '';
    for (const x of sessions.values()) {
      if (x === this || x.status === 'closed') continue;
      const same = (dKey && x.daemonId && x.daemonCreated && x.daemonKey(x.daemonId, x.daemonCreated) === dKey) || (sid && x.hookSid?.id === sid && hostKey(x) === hostKey(this));
      if (same) x.rename(t, false, at);
    }
  }

  // 标签换到对话 sid 上 (会话历史「继续」、终端里自己 --resume / /resume)：标签名换成这个对话的 ——
  // 聊它时标签命过名的用那个名字；resumed (确定是恢复的旧对话) 而对话没名字：清掉，按「主机名-序号」显示。
  // 不确定是恢复还是新开 (别的 Agent 的钩子不说) 而对话没名字：不动 (新开的对话接着用标签的名字，见 noteConvTab)。
  // 接着常驻会话的也记到会话上，同一个会话开在别的标签里的也跟着换。返回换名的时间 (没换返回 null)。
  // sure=false：不确定是换到了这个对话 (服务重启后头一次收到事件，可能一直在聊它)：谁最后命的用谁 ——
  // 对话的名字新就换成它；标签上的新 (重启后改的名，那时还不知道在聊哪个对话、没记上) 就补记到对话上
  adoptConvName(sid, resumed, sure = true) {
    const key = `${hostKey(this)}|${sid}`, rec = tabNameRec('conv', key);
    if (!sure && !resumed && rec && !(rec.at > this.nameAt)) {
      if (rec.title !== this.suffix && (this.suffix || this.nameAt)) saveTabName('conv', key, this.suffix, this.nameAt);
      return null;
    }
    if (!rec?.title && !resumed) return null;
    const at = Date.now();
    this.rename(rec?.title || '', 'daemon', at);
    this.spreadName(this.suffix, at);
    return at;
  }

  // 里面 Agent 在聊的对话还没有名字的，记下这个标签的名字 (连同命名时间，同 rename 记的)：在命过名的标签里开的新对话也有名字 ——
  // 会话历史里显示成「主机名-名字」胶囊，「继续」时还原成它 (见 agent-sessions.js)。
  // 对话已经有名字的不动 (在终端里自己 --resume / /resume 一个命过名的对话，不该被这个标签的名字盖掉；
  // 你在聊的时候改名照样记，见 saveName)。没命过名的标签不记。钩子事件一来就调，名字没变不重复读写
  noteConvTab() {
    const sid = this.hookSid?.id || this.daemonAgentSid?.();
    if (!sid || (!this.suffix && !this.nameAt)) return;
    const key = `${hostKey(this)}|${sid}`, memo = `${key}\n${this.suffix}\n${this.nameAt}`;
    if (this.convTabNoted === memo) return;
    this.convTabNoted = memo;
    if (!tabNameRec('conv', key)) saveTabName('conv', key, this.suffix, this.nameAt);
  }

  // 恢复会话时用哪个名字：现在标签上的、记着的几个 ({ title, at }，没记过是 null) 里最后命的那个。
  // 返回比标签上的新的那条，标签上的最新就返回 null
  newestName(...recs) {
    let best = null;
    for (const r of recs) if (r && r.at > (best ? best.at : this.nameAt)) best = r;
    return best;
  }

  // 把命的名记到常驻会话 (dKey) 和里面 Agent 正在聊的对话上。对话：钩子报过的；标签刚接上常驻会话、Agent 还没再报事件时
  // 用会话记着的 (见 daemon.js 的 daemonAgentSid) —— 以前这时改的名没记到对话上，「继续」时还原成改之前的名字
  // 返回记到的对话 id。清掉 (改回按序号显示) 也记：空名字 + 时间，恢复时不会被更早的名字还原回来
  saveName(t, dKey, conv = true, at = Date.now()) {
    const sid = conv && (this.hookSid?.id || this.daemonAgentSid?.());
    if (dKey) saveDaemonInfo(dKey, { title: t, titleAt: at }); // 常驻会话的信息卡：记命名的后缀 (目录等由 noteDaemonAgent 记)
    if (sid) saveTabName('conv', `${hostKey(this)}|${sid}`, t, at);
    return sid || '';
  }

  // 先发出排队中的终端输出，保证控制消息和输出的先后顺序不变
  sendTo(ws, obj) {
    this.flushWs(ws);
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
  }

  // 发终端输出 (二进制) 给一个浏览器，记下发了多少 (tx，和网页报的收到多少比，见 ack)
  sendOut(ws, buf) {
    if (ws.readyState !== ws.OPEN) return;
    this.sentMark(ws, buf.length);
    ws.send(buf, { binary: true });
  }
  // 记下什么时候发到了第几个字 (marks：[发到哪, 时间]，收到的报上来就去掉)：算最早没收到的是多久以前发的
  sentMark(ws, n) {
    ws.tx = (ws.tx || 0) + n;
    if (!ws.acks) return;
    const m = (ws.marks ||= []), t = Date.now(), last = m[m.length - 1];
    if (last && t - last[1] < 50) last[0] = ws.tx; else m.push([ws.tx, t]);
  }
  // 这个浏览器跟不上了没有 (见 LAG_MS)
  lagging(ws) {
    const inFlight = ws.tx - (ws.rxAck || 0);
    return inFlight > LAG_MAX || (inFlight > LAG_MIN && !!ws.marks?.length && Date.now() - ws.marks[0][1] > LAG_MS);
  }

  // shell 报目录 (OSC 9;9) 时光标所在的那一行 (缓冲区里的行号)，没有返回 null。用 xterm 的标记记：滚动记录满了以后
  // (服务端的终端最多 SCROLLBACK 行，长时间开着的会话、补发了 1MB 的都会满) 最上面的行被挤掉，内容往上挪、行号 (baseY + cursorY) 却不再变，
  // 以前直接记数字，满了之后光标停在哪一行都和它相等，在跑的 Agent 也被当成停在提示符上；标记跟着行走，那一行被挤掉了就作废
  get promptRow() {
    const m = this.promptMarker;
    return m && !m.isDisposed && m.line >= 0 ? m.line : null;
  }

  // shell 报了当前目录 (OSC 9;9 / OSC 7)。目录变了、项目目录正在按它算 (这次连接里钩子没报过 Agent 的目录) 时告诉网页，
  // 右边栏开着就重新读 (见 66-right-bar.js 的 rbAgentCwd)：以前 Windows 主机上在终端里 cd 到别处，要关掉右边栏再开才跟过去。
  // 刚接上常驻会话时补发的输出里的不算 (旧的；右边栏这时来问会等补发处理完，见 git-changes.js 的 termDir)
  noteTermCwd(dir) {
    if (dir === this.termCwd) return;
    this.termCwd = dir;
    if (this.agentCwd || this.daemonReplay || this.replayParsing || this.status !== 'connected') return;
    clearTimeout(this.termCwdTimer);
    this.termCwdTimer = setTimeout(() => { if (!this.agentCwd) this.broadcast({ type: 'agent-cwd' }); }, 300);
    this.termCwdTimer.unref?.();
  }

  // 网页报收到了多少 (rx：这条连接上收到的终端输出字节数 + 快照字数，同 tx 的算法)。落后的浏览器收得差不多了：发现在的画面
  ack(ws, rx) {
    if (!Number.isSafeInteger(rx) || rx < (ws.rxAck || 0) || rx > (ws.tx || 0)) return;
    ws.rxAck = rx;
    const m = ws.marks;
    while (m?.length && m[0][0] <= rx) m.shift();
    if (ws.behind && ws.tx - rx <= LAG_LOW && !ws.syncBuf) this.sendScreen(ws, ws.sent, false, true);
  }

  broadcast(obj) {
    for (const ws of this.clients) this.sendTo(ws, obj);
  }

  // 终端输出：写入无界面终端 (用于还原) 并转发给所有挂载的浏览器
  output(buf) {
    const len = buf.length;
    this.outAt = Date.now(); // 最近一次有输出 (会话历史「继续」等 Agent 退干净再发命令，见 agent-sessions.js)
    this.outBytes += len;
    this.replay.push(buf);
    this.replayLen += len;
    while (this.replayLen - this.replay[0].length >= REPLAY_MAX) this.replayLen -= this.replay.shift().length;
    this.termPending += len;
    this.term.write(buf, () => { this.termPending -= len; if (this.echoWait && this.writeQueue) this.checkEcho(); });
    this.watchAgentGone?.(); // 退出时不报事件的 Agent：输出停下来后看是不是回到了 shell (见 hooks.js)
    // 连接过程中的提示、远端欢迎信息、tmux 首次重画不算「运行中」
    if (this.status === 'connected' && Date.now() - this.connectedAt > 1500) {
      this.tracker.onOutput(Date.now());
      this.scheduleState();
    }
    for (const ws of this.clients) {
      if (ws.lite) continue; // 还没看过的后台标签：不收画面 (见 attach)
      if (ws.syncBuf) ws.syncBuf.push(buf);
      else (ws.outQ ||= []).push(buf);
    }
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), OUTPUT_FLUSH_MS);
    if (!this.flowTimer && this.overHigh()) this.pause();
  }

  flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    for (const ws of this.clients) this.flushWs(ws);
  }

  flushWs(ws) {
    const q = ws.outQ;
    if (!q || !q.length) return;
    ws.outQ = null;
    if (ws.readyState !== ws.OPEN) return;
    // 报收到多少的浏览器：在路上的太多了 (网速跟不上)，这些不发了，收得差不多了再发一份现在的画面 (见 ack)
    if (ws.acks && (ws.behind || this.lagging(ws))) { ws.behind = true; return; }
    this.sendOut(ws, q.length === 1 ? q[0] : Buffer.concat(q));
    ws.sent = this.outBytes; // 这个浏览器的终端画到了第几字节 (落后了从这里补，见 ack)
  }

  overHigh() {
    if (this.termPending > TERM_HIGH) return true;
    for (const ws of this.clients) if (!ws.acks && ws.bufferedAmount > WS_HIGH) return true;
    return false;
  }

  // 暂停读取 SSH (远端程序会被阻塞，和真实终端的流控一样)，积压消化后恢复
  pause() {
    if (!this.stream) return;
    this.stream.pause();
    this.stream.stderr.pause();
    const now = Date.now();
    this.flowTimer = setInterval(() => {
      const t = Date.now();
      let low = this.termPending < TERM_HIGH / 4;
      for (const ws of this.clients) {
        const b = ws.bufferedAmount;
        if (b <= WS_LOW || ws.acks) continue; // 报收到多少的浏览器自己限住了，不等它、也不因为它慢断开 (见 LAG_MAX)
        if (ws.lastBuf === undefined || b < ws.lastBuf) ws.lastProgress = t;
        ws.lastBuf = b;
        if (t - (ws.lastProgress || now) > STUCK_MS) {
          ws.terminate(); // close 事件里会 detach
          continue;
        }
        low = false;
      }
      if (low) this.resume();
    }, 50);
  }

  resume() {
    clearInterval(this.flowTimer);
    this.flowTimer = null;
    for (const ws of this.clients) ws.lastBuf = ws.lastProgress = undefined;
    if (this.stream) {
      this.stream.resume();
      this.stream.stderr.resume();
    }
  }

  line(text) {
    if (this.quiet) return this.quietLine(text); // 常驻会话断开、在重连：只写在最下面一行 (见 ssh.js 的 goQuiet)
    this.output(Buffer.from(text + '\r\n'));
  }

  // 从第 from 字节到当前的输出；已经不在保留范围内返回 null
  since(from) {
    if (!Number.isSafeInteger(from) || from > this.outBytes || from < this.outBytes - this.replayLen) return null;
    let skip = from - (this.outBytes - this.replayLen);
    const parts = [];
    for (const b of this.replay) {
      if (skip >= b.length) { skip -= b.length; continue; }
      parts.push(skip ? b.subarray(skip) : b);
      skip = 0;
    }
    return Buffer.concat(parts);
  }

  // from: 浏览器已收到的字节数 (断线重连时)，能补发就只补发缺的部分，否则发整个画面快照。
  // lite：打开页面时在后台、还没看过的标签 —— 先只发状态 (主机状态、提示音、谁在用…)，不发画面和之后的输出，
  // 切过去时网页再要 (sync，见 sendScreen)。以前打开页面每个标签都马上收一份快照 (最多 5000 行)，标签多时又慢又费流量
  attach(ws, from, lite = false) {
    this.clients.add(ws);
    ws.session = this;
    this.probeSsh(); // 网页刚挂上来 (断网后重连、刷新)：看一眼 SSH 还通不通，不通就别显示一个看着恢复了、其实连不上的终端
    // 常驻会话断着、也没在等下一轮重试 (自动重试用完了)：用户回来打开了，立即再试一次，连不上右下角再点按钮
    // 服务重启后恢复的标签还没连上过 (restoring，主机当时连不上、自动重试用完了) 也一样
    if (this.status === 'closed' && ((this.daemonId && DAEMON_AUTO_RECONNECT) || this.restoring) && !this.autoReTimer) this.autoReconnect(0);
    // 挂上来时还在连接中 (弹窗选会话、正在连)：连上以后再探测一次 —— 网络半开时连接看着建立成功了、
    // 其实已经死了，没人再查它就一直挂着 (画面停住、打字没反应，也没有按钮，只能刷新页面)
    if (this.status !== 'connected' && !this.probeWhenUp) {
      this.probeWhenUp = setInterval(() => {
        if (this.status === 'connected') { this.stopProbeWhenUp(); this.probeSsh(); }
        else if (this.status === 'closed' || !this.clients.size) this.stopProbeWhenUp();
      }, 5000);
      this.probeWhenUp.unref?.();
    }
    const chatConv = this.chatHint(); // 对话模式：Agent 在跑就先说 (见 chat.js)；chatMode：最近哪台设备选的开关 (只给没选过的设备当默认)
    this.sendTo(ws, { type: 'attached', session: this.info(), chatMode: require('./chat').chatModeAll(), ...(chatConv && { chatConv }) });
    if (lite) {
      ws.lite = true;
      this.sendMeta(ws);
      return;
    }
    // 先发状态 (连上了没有、谁在用…)，再发画面 (v1.85.15)：慢网络上画面 (缺的输出或最多 5000 行的快照) 要下好一阵，
    // 以前状态排在画面后面，这期间网页一直「正在连接…」、输入栏打的字发不出去。打的字的回显排在画面后面，不会乱
    this.sendMeta(ws);
    this.sendScreen(ws, from);
  }

  // 发画面：能补发就只补发缺的部分 (from 之后的输出)，否则发快照；meta：接着发状态 (刚挂上来时)；
  // catchup：落后的浏览器收得差不多了补的 (见 ack)。网页这时正好在等自己要的画面 (sync) 就不要这份，免得两份叠在一起
  sendScreen(ws, from, meta = false, catchup = false) {
    ws.lite = false;
    ws.behind = false; // 发的是现在的画面：落后的这就补上了
    ws.outQ = null; // 还没发的输出包含在这次的画面里
    // 先缓存这期间的新输出，等快照发出后再补发，保证不丢不重
    ws.syncBuf = [];
    const offset = this.outBytes;
    const delta = from === undefined ? null : this.since(from);
    this.term.write('', () => {
      const snap = delta && delta.length <= REPLAY_SMALL ? null : this.serializer.serialize(catchup ? { scrollback: CATCHUP_LINES } : undefined) + this.extraModes();
      if (delta && (snap === null || delta.length < Buffer.byteLength(snap))) {
        this.sendTo(ws, { type: 'resume', bytes: delta.length, ...(catchup && { catchup: true }) });
        if (delta.length) this.sendOut(ws, delta);
      } else {
        // 大快照先说一声：慢网络上一整条要下好一阵，下完之前网页收不到别的，查连接时心跳没回话不能算断了 (见网页的 checkAlive)
        if (snap.length > 16 * 1024) this.sendTo(ws, { type: 'big' });
        // 带上这份画面的行列 (这时服务端终端的大小，和主机一样)：对话模式下网页藏着的终端照它排，不然按别的行列画进来会叠乱 (见网页 applySnapshot)
        this.sendTo(ws, { type: 'snapshot', data: snap, offset, cols: this.term.cols, rows: this.term.rows, ...(catchup && { catchup: true }) });
        this.sentMark(ws, snap.length); // 快照也算在路上的 (网页收到后按字数算进收到的，见 ack)
      }
      const buf = ws.syncBuf || [];
      ws.syncBuf = null;
      for (const b of buf) this.sendOut(ws, b);
      ws.sent = this.outBytes;
      if (meta) this.sendMeta(ws);
    });
  }

  // 状态：连接状态、延迟、主机状态、终端输入框内容、谁在用、等着回答的问题
  sendMeta(ws) {
    this.sendTo(ws, { type: 'status', status: this.status, sid: this.status === 'connected' ? this.id : null });
    if (this.sshRtt !== undefined) this.sendTo(ws, { type: 'lat', ssh: this.sshRtt });
    this.sendTo(ws, { type: 'state', label: this.state.label, cls: this.state.cls, detail: this.state.detail || '', agent: this.state.agent || '' });
    this.sendTo(ws, { type: 'notice', ...this.notice });
    this.sendTo(ws, { type: 'cli', ...this.cli.get() });
    if (this.hookAgent != null) this.sendTo(ws, this.agentMsg());
    if (this.owner) this.sendTo(ws, this.ownerMsg(ws));
    if (this.pending) this.sendTo(ws, { type: this.pending.type, ...this.pending.payload });
    if (this.winPty) this.sendTo(ws, { type: 'winpty', on: true });
  }

  // SerializeAddon 不保存鼠标编码 (SGR 等) 和光标隐藏状态，这里补上：
  // 否则恢复后 tmux / Claude Code 的滚轮事件会用旧编码发送，程序收不到
  extraModes() {
    let out = '';
    try {
      const core = this.term._core;
      const enc = { SGR: '\x1b[?1006h', SGR_PIXELS: '\x1b[?1016h', URXVT: '\x1b[?1015h', UTF8: '\x1b[?1005h' };
      out += enc[core.coreMouseService.activeEncoding] || '';
      if (core.coreService.isCursorHidden) out += '\x1b[?25l';
    } catch {}
    return out;
  }

  detach(ws) {
    if (!this.clients.delete(ws)) return;
    if (!this.clients.size) this.detachedAt = Date.now();
    if (this.owner !== ws) return;
    // 同一个页面还连着另一条 (网页换了新连接，旧的这条关了，见 public/app/10-session.js 的 connect)：还是那个页面在用。
    // 不交回去的话，使用者成了已经关掉的这条，留下的那条收到「不是你在用」，这台设备就被锁住了
    const same = ws.pageId && [...this.clients].find((c) => c.pageId === ws.pageId);
    if (same) this.owner = same;
    // 使用者关掉页面 / 断线了：还是它 (见 size.js)，其他设备上弹窗改成「xx 已断开」，点了才接管
    this.sendOwner();
  }

  // 网页换了新连接 (ws)，断开同一个页面上编号为 cid 的旧连接：它多半已经死了 (手机在后台时被系统掐掉、换了网络)，
  // 服务端要等心跳 (30~60 秒) 才发现，这期间还算「有人在看」(不推送通知)，输出也一直往里积压 (积压超过 1MB 会停读 SSH，里面的程序跟着卡住)。
  // 只认同一个页面的：别的页面 / 设备的连接不受影响
  dropClient(ws, cid) {
    if (!cid || !ws.pageId) return;
    for (const c of this.clients) if (c !== ws && c.cid === cid && c.pageId === ws.pageId) c.terminate(); // close 事件里会 detach
  }

  // Windows 主机 (SSH 默认的 shell 是 cmd / PowerShell)：终端在 Windows 那边隔着 ConPTY，缩放时 ConPTY 自己重排、整屏重画，
  // 浏览器里的终端再按自己的方式重新折行就对不上 (文字错乱，再缩放一次才好)。开 xterm 的 windowsPty：不自己重新折行、
  // 行数变多时按 ConPTY 的习惯处理 (VS Code 连 Windows 终端也是这样)；服务端的后台终端和浏览器都开
  async detectWinPty() {
    const ssh = this.ssh;
    if (!ssh || this.winPty) return;
    const base = await this.shellBase(ssh).catch(() => 'sh');
    if (base === 'sh' || this.ssh !== ssh) return;
    this.winPty = true;
    try { this.term.options.windowsPty = { backend: 'conpty' }; } catch {}
    this.broadcast({ type: 'winpty', on: true });
  }

  setStatus(status) {
    this.status = status;
    if (status === 'connected') { this.autoRe = 0; clearTimeout(this.autoReTimer); this.restoring = false; }
    if (status === 'connected') { this.connectedAt = Date.now(); this.tracker = new StatusTracker(); this.hook = null; this.cli.clear(); this.broadcast({ type: 'cli', ...this.cli.get() }); this.watchHooks(); }
    if (status === 'connected') this.detectWinPty();
    this.broadcast({ type: 'status', status, sid: status === 'connected' ? this.id : null });
    if (status === 'connected') this.chatKick(500); // 对话模式开着：连上了就去读 (见 chat.js)
  }

  // 开着的标签有变化 (新开、关掉、改名、换了常驻会话)：记下来，服务重启后恢复 (见 saveTabs)
  saveTabs() {
    saveTabs();
  }

  // 用户关闭标签：彻底结束
  terminate() {
    this.status = 'closed';
    this.chatStop(); // 对话模式不再读 (见 chat.js)
    clearTimeout(this.autoReTimer);
    this.closeConn();
    sessions.delete(this.id);
    saveTabs();
    closedIds.add(this.id);
    if (closedIds.size > CLOSED_MAX) closedIds.delete(closedIds.values().next().value);
    this.broadcast({ type: 'terminated' });
    for (const ws of this.clients) ws.session = null;
    this.clients.clear();
    clearTimeout(this.flushTimer);
    // 排着队的回车、等回显的计时：不然到点了还去读已经释放的无界面终端
    clearTimeout(this.queueTimer); clearTimeout(this.echoWait?.timer); clearTimeout(this.cliTimer);
    this.writeQueue = null; this.echoWait = null;
    this.replay = [];
    this.term.dispose();
  }
}

// 其余方法按职责拆在别的文件里，挂到 Session 上
for (const part of [require('./input'), require('./size'), require('./ssh'), require('./remote'), require('./hooks'), require('./daemon'), require('./chat')]) {
  for (const name of Object.getOwnPropertyNames(part.prototype)) {
    if (name !== 'constructor') Object.defineProperty(Session.prototype, name, Object.getOwnPropertyDescriptor(part.prototype, name));
  }
}

// ------------------------------------------------------------ 服务重启后恢复标签
// 开着的标签记在数据目录的 open-tabs.json (见 store.js)：NAS 每天定时关机再开机、更新容器、服务崩溃重启后，
// 标签照原样回来 (以前标签只在内存里，重启后全没了)。只记保存过凭据的主机：凭据从 hosts.json 读；
// 快速连接、主机没存密码时弹窗临时输入密码开的不记 (密码只在内存里，不写硬盘；恢复了也连不上)。
// 标签一有变化 (新开、关掉、改名、排序、接上 / 换了常驻会话) 就记，1 秒内的合成一次；服务停止时 (server.js 的 shutdown) 马上记一次
let saveTimer = null, tabsDirty = false;
function saveTabs() {
  tabsDirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(writeTabs, 1000);
  saveTimer.unref?.();
}
function writeTabs() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!tabsDirty) return; // 没变化不写 (服务停止时也调这里)
  tabsDirty = false;
  const now = Date.now();
  const list = [...sessions.values()].filter((s) => s.hostId && !s.typedSecret).sort((a, b) => a.order - b.order).map((s) => ({
    id: s.id, hostId: s.hostId, title: s.title, n: s.n, ...(s.suffix && { suffix: s.suffix }), histHost: s.histHost,
    order: s.order, cols: s.cols, rows: s.rows, created: s.created,
    idle: s.clients.size ? now : s.detachedAt, // 从什么时候起没人打开 (没人打开太久的照旧清掉，见 server.js；不然每天重启一次就永远清不掉)
    ...(s.daemonId && { daemonId: s.daemonId, ...(s.daemonCreated && { daemonAt: s.daemonCreated }) }),
  }));
  try { openTabs.write(list); } catch (e) { console.error('[恢复标签] 记不下开着的标签：', e.message); }
}

// 两个恢复的标签开始连接之间隔多久：十几个标签一起连 (每个都要传 / 查 sshwebd、补发最多 1MB 输出)，NAS 刚开机顶不住
const RESTORE_GAP_MS = 500;

// 服务启动时 (server.js 在开始监听之前) 按记下的恢复标签，返回恢复了几个。
// id 用原来的：网页记着的当前标签、推送通知里的链接、重启期间一直开着的网页都接得上；
// 主机上的守护进程按它认标签 (tag)，关机前留下的旧连接是自己的、会被踢掉，不会当成「被别的标签接上了」。
// 然后一个个错开连接 (restoring，见 daemon.js 的 openDaemon)：常驻会话还在就接回去，不在了 (NAS 关过机) 直接新开，不弹选择框；
// 连不上自动重试 (同常驻会话断线，见 ssh.js 的 autoReconnect)。主机删掉了的不恢复
function restoreTabs() {
  const { buildConfig } = require('../ssh-target');
  let list;
  try { list = openTabs.read(); } catch (e) { console.error('[恢复标签] 读不了 open-tabs.json：', e.message); return 0; }
  if (!Array.isArray(list)) return 0;
  const out = [];
  for (const t of list) {
    if (!t || typeof t.id !== 'string' || typeof t.hostId !== 'string' || sessions.has(t.id) || sessions.size >= MAX_SESSIONS) continue;
    let cfg;
    try { cfg = buildConfig({ hostId: t.hostId }); } catch { continue; } // 主机删掉了
    const s = new Session(cfg, {
      id: t.id, title: t.title, n: t.n, suffix: t.suffix, histHost: t.histHost, hostId: t.hostId, cols: t.cols, rows: t.rows,
      clientIp: '(服务重启后恢复)', daemonId: t.daemonId, daemonAt: t.daemonAt,
    });
    if (s.id !== t.id) continue;
    if (Number.isFinite(t.order)) s.order = t.order;
    if (Number.isFinite(t.created)) s.created = t.created;
    if (Number.isFinite(t.idle) && t.idle < s.detachedAt) s.detachedAt = t.idle;
    s.restoring = true;
    sessions.set(s.id, s);
    out.push(s);
  }
  out.forEach((s, i) => {
    const go = () => {
      if (sessions.get(s.id) !== s || s.status !== 'closed' || s.autoReTimer) return; // 关掉了、网页打开它时已经在连了
      s.autoRe = s.autoReLast = 1; // 连不上接着自动重试 (见 ssh.js 的 fail)
      s.connect();
    };
    if (i) setTimeout(go, i * RESTORE_GAP_MS).unref?.();
    else go();
  });
  if (out.length || list.length) console.log(`[${new Date().toISOString()}] 恢复了 ${out.length} 个标签${list.length > out.length ? ` (${list.length - out.length} 个没恢复：主机已经删掉等)` : ''}`);
  if (out.length !== list.length) saveTabs();
  return out.length;
}

// 已连接的会话 (SFTP / 监控 / tmux 鼠标借用它的 SSH 连接)；没连上返回 null
const liveSession = (sid) => {
  const s = sessions.get(sid);
  return s && s.status === 'connected' && s.ssh ? s : null;
};

module.exports = { Session, sessions, closedIds, liveSession, setPush, saveTabs, writeTabs, restoreTabs };
