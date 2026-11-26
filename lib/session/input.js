'use strict';
// 会话：把浏览器发来的按键 / 文字写进 SSH (输入栏发送时回车排队等回显、终端输入框内容同步)。方法挂到 Session 上 (见 index.js)
const echoWait = require('../echo-wait');

// 终端自动应答 (程序问终端型号、光标位置、背景色等，几台设备同时开着时每台都回答)：拆成一个个回答比 (见 writeNow)。
// 一条消息里可能连着几个回答；ESC 开头的控制序列 (CSI / OSC / DCS) 各算一个，中间夹的普通字符一段算一个
const REPLY_RE = /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[\s\S]*?\x1b\\|[^\x1b]+|\x1b/g;
// 按「回答的是什么」比：颜色 (深色 / 浅色主题的设备回答的背景色不一样)、光标位置 (尺寸不一样时) 不看具体的值
const replyKey = (r) => r.replace(/rgba?:[0-9a-f/]+/gi, 'rgb:').replace(/^\x1b\[\d+;\d+R$/, '\x1b[R');
// 别的设备这么久以内回答过同一个问题，就不再转发 (慢的设备 —— 手机、网络差的 —— 回答得晚)
const AUTO_DUP_MS = 2000;

// 输入栏发送的回车：文字显示出来马上写；一直没显示出来时最多等多久 (见 echoCap)
const ECHO_SILENT_MS = 50;
const ECHO_CAP_MIN = 400, ECHO_CAP_MAX = 1500;
// 标签里跑着 Agent (钩子报的)、文字写进去以后它一点输出都没有 (还没开始读：被换到交换区、正卡着)：回车最多等这么久
const AGENT_SILENT_MAX = 5000;

class SessionInput {
  // 网页从输入栏发送：文字 (echo) 和回车 (gap) 分两条发来，回车要和文字分开写进终端 —— 程序一次读到两样会当成粘贴，
  // 回车变成换行、消息发不出去。回车先排队，等程序把文字显示出来 (说明已经读走了) 马上写 (见 lib/echo-wait.js)：
  //   - 显示出来了：马上写 (程序空闲时十几毫秒)
  //   - Agent 标签里它一点输出都没有 (还没开始读)：最多等 5 秒 (AGENT_SILENT_MAX)，见 checkEcho
  //   - 还没显示：接着等，最多 echoCap (0.4 ~ 1.5 秒，按 SSH 延迟) 照写 (输密码这类不显示的)。以前只等 50ms：Claude Code
  //     对话长了、正在输出时读输入要慢几百毫秒，长文字它还要先等一会儿看是不是粘贴，网络抖动时两条也会挤在一起到主机，
  //     回车就和文字一起被读到，变成输入框里的换行、消息发不出去。程序空闲时文字马上就显示了，不会因此变慢
  // 网页那边不计时 (浏览器正忙会把计时拖长，网络抖动也可能把两条挤到一起)。等的期间后面来的内容排在回车后面，顺序不变；
  // 终端尺寸变化也排到回车之后 (见 resize)
  // tmux：给 tmux 的按键 (退出复制模式的 q)，不是打进程序输入框的字，不算进 this.cli
  write(data, autoFrom, fromWs, { gap = 0, echo = false, tmux = false } = {}) {
    // 终端自动应答 (程序问光标位置之类) 不排队：程序可能正等着这个回答才能把文字显示出来
    if (this.writeQueue && !autoFrom) { this.writeQueue.push([data, autoFrom, fromWs, tmux]); return; }
    if (gap > 0 && !autoFrom) {
      const e = this.echoWait;
      const wait = e ? 0 : (this.lastWriteAt || 0) + Math.min(gap, 500) - Date.now();
      if (e || wait > 0) {
        this.writeQueue = [[data, autoFrom, fromWs, tmux]];
        this.enterGap = e ? this.echoCap() : Math.min(gap, 500);
        if (e) this.checkEcho();
        else this.queueTimer = setTimeout(() => this.releaseQueue(), wait);
        return;
      }
    }
    const key = echo && !autoFrom ? echoWait.echoKey(data) : null;
    const base = key ? echoWait.echoMarks(this.term, key) : null;
    if (!autoFrom && !gap && this.echoWait) { clearTimeout(this.echoWait.timer); this.echoWait = null; } // 打了别的：上一段的回显不用等了
    this.writeNow(data, autoFrom, fromWs, !!key, tmux);
    if (gap > 0) this.enterAt = Date.now();
    if (key) {
      clearTimeout(this.echoWait?.timer);
      this.echoWait = { key, base, at: Date.now(), timer: null, out: this.outBytes, outAt: null };
    }
  }

  // 等文字显示出来最多等多久：来回一趟 SSH 的两倍再加一点 (程序读走文字、重画、画面传回来)，0.4 ~ 1.5 秒
  echoCap() {
    return Math.min(ECHO_CAP_MAX, Math.max(ECHO_CAP_MIN, 2 * (this.sshRtt || 150) + 250));
  }

  // 排着队的回车能不能写了 (输出写进无界面终端后、计时到了都会来问)
  // 最多等到：一般是写文字后 gap (echoCap)。标签里跑着 Agent 时 (钩子报的)，写完文字它一点输出都没有 = 还没开始读
  // (项目负责人 2026-11-26「在 sshweb 中点击回车的时候在 cli 中变成了换行，但是没有发出去」：那台主机 952MB 内存、
  // 用着交换区，Claude Code 空闲几分钟后被换出去，文字到了要先换回来，0.4 秒还没显示，回车照写，和文字一起被读到成了换行)：
  // 最多等 AGENT_SILENT_MAX；一有输出 (开始处理了，只是没认出文字，比如长文字折叠成别的样子) 从那时起照常再等 gap。
  // 程序空闲时十几毫秒就显示出来，回车照样马上写；普通 shell (没有 Agent，输密码这类不显示的) 照旧最多 gap
  checkEcho() {
    const e = this.echoWait;
    if (!e || !this.writeQueue) return;
    const now = Date.now();
    const gap = this.enterGap || ECHO_SILENT_MS;
    if (e.outAt == null && this.outBytes !== e.out) e.outAt = now; // 写完文字后第一次看到有输出
    const agent = !!this.hookAgent;
    const until = !agent ? e.at + gap : e.outAt == null ? e.at + AGENT_SILENT_MAX : Math.min(e.outAt + gap, e.at + AGENT_SILENT_MAX + gap);
    if (now >= until || echoWait.echoed(this.term, e.key, e.base)) return this.releaseQueue();
    clearTimeout(e.timer);
    e.timer = setTimeout(() => this.checkEcho(), until - now);
  }

  releaseQueue() {
    clearTimeout(this.queueTimer);
    clearTimeout(this.echoWait?.timer);
    this.echoWait = null;
    const q = this.writeQueue || [];
    this.writeQueue = null;
    for (const [d, a, w, t] of q) this.writeNow(d, a, w, false, t);
    this.enterAt = Date.now();
    this.applyHeldResize();
  }

  // autoFrom：终端自动应答来自哪个浏览器 (不是用户打的字)。几台设备同时开着时每台都会回答同一个询问，只转发先到的那个，
  // 不然程序收到两份回答，多的一份会被当成打的字。自动应答不算输入，不影响主机状态。
  // 一个个回答分开比 (REPLY_RE)：程序一次问几样 (终端型号、光标位置、背景色)，每台设备的几个回答各发一条，
  // 一台的全到了另一台的才到 —— 以前只记最近一条，后到的终端型号和「最近一条」(背景色) 对不上，又转发了一次。
  // 别的设备 2 秒内 (AUTO_DUP_MS) 回答过同一个问题的不转发，并且用掉那一条 (程序连着问两次时，两次的回答都照常转发)；
  // 焦点进出 (ESC [I / ESC [O) 是各台设备自己的事，不算重复
  // holdCli：输入栏发送的文字，回车紧跟着就来 —— 「终端输入框里有字」这个中间状态先不告诉网页
  // (网页据此决定点终端时光标去哪：收到了会以为还在终端里编辑，回车写进去之前点终端光标不回下方输入框)
  writeNow(data, autoFrom, fromWs, holdCli = false, tmux = false) {
    if (!this.stream) return;
    if (autoFrom) {
      const now = Date.now(), recent = (this.recentAuto || []).filter((x) => now - x.t < AUTO_DUP_MS);
      let out = '';
      for (const r of String(data).match(REPLY_RE) || []) {
        if (r === '\x1b[I' || r === '\x1b[O') { out += r; continue; }
        const k = replyKey(r), i = recent.findIndex((x) => x.k === k && x.ws !== autoFrom);
        if (i >= 0) { recent.splice(i, 1); continue; } // 别的设备已经回答过：不转发
        recent.push({ k, ws: autoFrom, t: now });
        out += r;
      }
      this.recentAuto = recent;
      if (out) this.stream.write(out);
      return;
    }
    this.stream.write(data);
    this.lastWriteAt = Date.now();
    // Linux 常驻会话里敲了 tmux：提示一次不用再开 (开着也没问题，见 daemon.js 的 hintTmux)
    if (this.daemonId && this.daemonOs === 'linux' && typeof data === 'string' && /[\r\n]/.test(data)
      && /^\s*tmux(\s|$)/.test(this.cli.get().text + data.split(/[\r\n]/)[0])) this.hintTmux();
    // 二进制 (旧式鼠标点击，见 ws.js) 不是打进输入框的字：以前也拿去分析，报错后主机状态也没更新
    const changed = !tmux && typeof data === 'string' && this.cli.feed(data, { running: this.state.cls === 'run' });
    clearTimeout(this.cliTimer);
    if (holdCli && changed) this.cliHeld = true;
    if (holdCli) this.cliTimer = setTimeout(() => this.syncCli(), 1000); // 回车一直没来 (断线等)：还是要同步
    else if (changed || this.cliHeld) this.syncCli();
    this.tracker.onInput(Date.now(), true); // 有人往这个标签发了内容：回显不算运行中，「完成」算已经看到了
    // 按了回车 (发命令 / 发消息)：铃铛判断「之后有没有新的事」用。鼠标上报 (tmux 里滚轮、点击) 和焦点进出
    // (切标签时 Claude Code 要的 ESC[I / ESC[O) 里没有回车，不会算进来
    if (typeof data === 'string' && /[\r\n]/.test(data.replace(/\x1b\[<[\d;]+[Mm]|\x1b\[M[\s\S]{3}/g, ''))) this.sentAt = Date.now();
    this.scheduleState();
  }

  // 网页给打的字 / 按键编的号 (ni 一个标签一个，n 往上加，见 public/app/10-session.js 的 postInput)：见过的就是换连接时补发的重复
  seenInput(ni, n) {
    const m = this.inputSeq ||= new Map();
    if (n <= (m.get(ni) || 0)) return true;
    m.delete(ni); m.set(ni, n);
    if (m.size > 50) m.delete(m.keys().next().value); // 只记最近 50 个标签 (刷新页面、换设备都会换新的)
    return false;
  }

  syncCli() {
    clearTimeout(this.cliTimer);
    this.cliHeld = false;
    this.broadcast({ type: 'cli', ...this.cli.get() });
  }
}

module.exports = SessionInput;
