'use strict';
// 会话：读 Agent 钩子报来的事件 (Claude Code / Grok / Codex / Antigravity / OpenCode / pi，钩子见 lib/hooks.js)，
// 按事件给出主机状态、推送具体内容、在通知上直接允许 / 拒绝 (Claude Code)。
// 方法挂到 Session 上 (见 index.js)。
//
// 每台主机只开一个通道读 (挑一个连着的标签，执行 tail -F ~/.cache/ssh-web/hook.log)，这个标签断了换另一个接手；
// 没装钩子的主机文件不存在，tail 就一直等着，不创建任何文件。每行事件里带着它属于哪些标签 (LC_SSHWEB)，交给对应的会话

const { CHOICE_RE, screenTail, screenRows, screenLines, claudeExitedOnScreen } = require('../status');
const { AGENT_LIST, agentById } = require('../agents');
const { evName } = require('../agents/util');

const watchers = new Map(); // 主机 → { sess, ch, buf, at }
const installed = new Map(); // 主机 → 装没装钩子 (有没有 ~/.ssh-web/hook.sh，Windows 是 hook.ps1)：装了就只按钩子推送
const hostKey = (s) => s.hostId || s.histHost || s.title;
const allSessions = () => require('./index').sessions; // 运行时再取 (index.js 也引用这个文件)

// 读事件的命令：先报一行装没装钩子 (SSHWEB_HOOKS=1 / 0)，再一直读事件。
// Windows 主机 (默认 shell 是 cmd / PowerShell)：跑装钩子时写的 watch.ps1 (见 lib/hooks.js)；没装就只报一行 0 然后退出
const WATCH_CMD = {
  // 装了钩子的先把事件文件建好：不然第一条事件连文件一起出现，tail -n 0 -F 发现新文件时从末尾读，这一条就丢了
  sh: 'if [ -f "$HOME/.ssh-web/hook.sh" ] || [ -f "$HOME/.ssh-web/hook.ps1" ]; then echo SSHWEB_HOOKS=1; mkdir -p "$HOME/.cache/ssh-web" && : >> "$HOME/.cache/ssh-web/hook.log"; else echo SSHWEB_HOOKS=0; fi; exec tail -n 0 -F "$HOME/.cache/ssh-web/hook.log" 2>/dev/null',
  cmd: 'if exist "%USERPROFILE%\\.ssh-web\\watch.ps1" (powershell -NoProfile -ExecutionPolicy Bypass -File "%USERPROFILE%\\.ssh-web\\watch.ps1") else (echo SSHWEB_HOOKS=0)',
  powershell: 'if (Test-Path "$env:USERPROFILE\\.ssh-web\\watch.ps1") { powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\\.ssh-web\\watch.ps1" } else { \'SSHWEB_HOOKS=0\' }',
};

const pluginsChecked = new Set(); // 看过插件是不是旧版的主机 (见 startWatch)
function startWatch(s) {
  const key = hostKey(s);
  if (watchers.has(key) || s.status !== 'connected' || !s.ssh) return;
  const w = { sess: s, ch: null, buf: '', at: Date.now(), win: false };
  watchers.set(key, w);
  const gone = () => watchers.get(key) !== w || s.status !== 'connected';
  s.shellBase(s.ssh).catch(() => 'sh').then((base) => {
    if (gone()) { if (watchers.get(key) === w) watchers.delete(key); return; }
    w.win = base !== 'sh';
    // Windows：主机上的 watch.ps1 是旧版就先换掉 (旧版 SSH 断开后不退出，见 lib/hooks.js 的 WATCH_PS1)；换不了照样读
    return (w.win ? require('../hooks').refreshWatch(s).catch(() => {}) : Promise.resolve()).then(() => {
    if (gone()) { if (watchers.get(key) === w) watchers.delete(key); return; }
    s.ssh.exec(WATCH_CMD[base] || WATCH_CMD.sh, (err, ch) => {
      if (err || gone()) {
        try { ch && ch.close(); } catch {}
        if (watchers.get(key) === w) watchers.delete(key);
        return;
      }
      w.ch = ch;
      ch.stderr.resume();
      ch.on('data', (d) => {
        w.buf += d;
        let i;
        while ((i = w.buf.indexOf('\n')) >= 0) {
          const line = w.buf.slice(0, i).replace(/^\uFEFF/, '').replace(/\r$/, ''); // Windows 的行尾 \r\n、开头可能有 BOM
          w.buf = w.buf.slice(i + 1);
          const m = /^SSHWEB_HOOKS=([01])$/.exec(line.trim());
          if (m) {
            installed.set(key, m[1] === '1'); w.hooks = m[1] === '1';
            // 装了钩子：SSH-WEB 自己的插件、钩子脚本和设置里的钩子命令是旧版就顺手换掉
            // (每台主机每次启动服务只看一次 —— SSH-WEB 更新后重启了服务，连上时就换，见 lib/hooks.js 的 refreshPlugins / refreshHooks)
            if (w.hooks && !pluginsChecked.has(key)) {
              pluginsChecked.add(key);
              const H = require('../hooks');
              H.refreshPlugins(s).catch(() => {}).then(() => H.refreshHooks(s)).then((done) => {
                if (done?.length) console.log(`[hooks] ${key} 的钩子是旧版本，自动换成了 v${H.HOOK_VERSION}：${done.join('、')}`);
              }, () => {});
            }
          } else routeHookLine(line, key, w.win);
        }
        if (w.buf.length > 1 << 20) w.buf = '';
      });
      ch.on('close', () => {
        if (watchers.get(key) !== w) return;
        watchers.delete(key);
        if (w.win && w.hooks === false) return; // Windows 没装钩子：不用等着读 (装的时候会重开，见 rewatch)
        // tail 一开就退出 (目标主机上用不了)：过一会儿再试，不来回重开
        if (Date.now() - w.at < 5000) setTimeout(() => handoff(key), 60000).unref();
        else handoff(key);
      });
    });
    });
  });
}

// 重开这台主机读事件的通道 (Windows 主机刚装上钩子：之前没有 watch.ps1)
function rewatch(s) {
  const key = hostKey(s), w = watchers.get(key);
  if (w) { watchers.delete(key); try { w.ch && w.ch.close(); } catch {} }
  startWatch(s);
}

function handoff(key) {
  if (watchers.has(key)) return;
  const next = [...allSessions().values()].find((x) => x.status === 'connected' && x.ssh && hostKey(x) === key);
  if (next) startWatch(next);
}

function stopWatch(s) {
  for (const [key, w] of watchers) {
    if (w.sess !== s) continue;
    watchers.delete(key);
    try { w.ch && w.ch.close(); } catch {}
    handoff(key);
  }
}

function routeHookLine(line, key, win) {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  if (!ev || typeof ev !== 'object' || typeof ev.hook_event_name !== 'string') return;
  const sessions = allSessions();
  // 常驻会话里的事件 (daemon = 会话编号)：交给这台主机上现在接着这个会话的标签 (tabs 是第一次开它的那个标签，换了标签接上就对不上)
  const daemons = String(ev.daemon || '').split(/\s+/).filter(Boolean);
  let hit = daemons.length ? [...sessions.values()].filter((x) => x.daemonId && daemons.includes(String(x.daemonId)) && hostKey(x) === key) : [];
  if (!hit.length) hit = String(ev.tabs || '').split(/\s+/).filter(Boolean).map((id) => sessions.get(id)).filter(Boolean);
  // Windows 的 SSH 不传 LC_SSHWEB (没开常驻会话时)：从 SSH 连进来的终端里开的 Agent (钩子脚本标了 ssh) 交给这台主机连着的标签
  // (几个的话给最近有人操作的那个)；主机上自己开的终端里的 Agent 不是网页上的标签，不交给谁 (不推送)。
  // 旧版钩子脚本 (v2) 分不出来，照旧交给标签 (重新安装钩子后就分得出了)
  // 常驻会话的标签不算：它里面开的 Agent 一定带着 SSHWEBD_SESSION，没带的不是它的
  if (!hit.length && win && (ev.ssh === true || !(ev.v >= 3))) {
    const mine = [...sessions.values()].filter((x) => x.status === 'connected' && hostKey(x) === key && !x.daemonId)
      .sort((a, b) => (b.tracker?.dataAt || 0) - (a.tracker?.dataAt || 0));
    if (mine[0]) hit.push(mine[0]);
  }
  for (const x of hit) x.onHook(ev);
}

// 推送里写的内容
const short = (s, n = 120) => {
  const t = String(s || '').split('\n').map((x) => x.trim()).find(Boolean) || '';
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
// 各家的工具名 → 做什么 (Claude 的 Bash / Edit…，Antigravity 的 run_command…，Codex 的 exec_command…，OpenCode、pi 的 bash / edit…)
const TOOL_VERB = {
  Bash: '执行', Edit: '修改', MultiEdit: '修改', Write: '写入', NotebookEdit: '修改', Read: '读取', WebFetch: '访问', WebSearch: '搜索',
  bash: '执行', shell: '执行', run_shell_command: '执行', run_command: '执行', exec_command: '执行', shell_command: '执行', execute: '执行', Execute: '执行',
  edit: '修改', edit_file: '修改', replace: '修改', apply_patch: '修改', write: '写入', write_file: '写入', Create: '写入', create: '写入',
  read: '读取', read_file: '读取', web_fetch: '访问', webfetch: '访问', FetchUrl: '访问', web_search: '搜索', google_web_search: '搜索', websearch: '搜索',
};
function permText(ev) {
  const what = short(ev.command || ev.file_path || ev.url || '', 100);
  const verb = TOOL_VERB[ev.tool_name];
  if (verb && what) return `要${verb}${verb === '执行' && ev.command ? '命令' : ''}：${what}`;
  return `要使用 ${ev.tool_name || '工具'}${what ? '：' + what : ''}`;
}
// 各 Agent 的简称 (状态卡片、推送里「Grok · …」)；各自的事件规矩在 lib/agents/ 里各自的 events 一节
const AGENT_NAME = Object.fromEntries(AGENT_LIST.map((a) => [a.id, a.short]));
const eventsOf = (agent) => agentById(agent || 'claude')?.events || {};
// 问你问题的工具 (各家名字不一样)；Antigravity 的 ask_permission 算要权限
const isAskTool = (n) => ['askuserquestion', 'requestuserinput', 'askquestion'].includes(String(n || '').replace(/[^a-z0-9]/gi, '').toLowerCase());

// Grok (实测 Windows 上的 1.0.73) 除了自己的钩子，还会跑 Claude Code 配置 (~/.claude/settings.json) 里的钩子：同一个事件报两遍，
// 一遍是 grok、一遍是 claude (晚一点到)，标签就被认成了 Claude Code (11-03 真机)。Grok 报过的对话号，之后标成 claude 的同号事件当它的重复，不要。
// 真的 Claude Code 对话号不会和 Grok 的一样，不影响 Claude Code
const grokSids = new Map(); // 对话号 → 最近一次 Grok 报的时间
function grokDup(ev) {
  const sid = typeof ev?.session_id === 'string' ? ev.session_id : '';
  if (!sid) return false;
  if (ev.agent === 'grok') {
    grokSids.delete(sid); grokSids.set(sid, Date.now());
    if (grokSids.size > 500) grokSids.delete(grokSids.keys().next().value);
    return false;
  }
  return (!ev.agent || ev.agent === 'claude') && grokSids.has(sid);
}
const AGENT_GRACE = 10000; // 会话历史刚切过去的目录先信它这么久 (新的 Agent 还没起来)
// Agent 退出了，但说不准是不是你自己退出的：Claude Code 的 SessionEnd 带 reason=other (被系统结束：关机、kill、终端被关；
// 自己 /exit、Ctrl+C、Ctrl+D 退出是 prompt_input_exit)，别的 Agent 报退出不带原因 (pi、OpenCode)，或者根本不报、看屏幕回到提示符
// 才算退出 (Codex 等，见 checkAgentGone / onShellPrompt)。常驻会话里记着的「在跑」先留着，连接这么久都没断才清：
// 关机时 Agent 先被结束、退出事件还送到了服务端，接着主机 (和服务) 才停 —— 以前马上清掉，重启后恢复的会话里就不再继续它的对话
// (项目负责人 2026-11-22 重启 NAS 时遇到，见 daemon.js 的 resumeRestored)。代价：自己退出以后 2 分钟内电脑就重启了，也会继续它。
// 断网要心跳 30 ~ 40 秒才发现 (config.js 的 SSH_KEEPALIVE)，留 2 分钟。SSHWEB_KILLED_KEEP 是给测试改短用的
const KILLED_KEEP = parseInt(process.env.SSHWEB_KILLED_KEEP || '120000', 10);
// d 在 root 里面 (或者就是它)；Windows 的路径不分大小写、\ 和 / 一样
const insideDir = (d, root) => {
  if (!root) return false;
  const n = (x) => (/^[A-Za-z]:|\\/.test(x) ? x.replace(/\\/g, '/').toLowerCase() : x).replace(/\/+$/, '');
  const a = n(d), b = n(root);
  return a === b || a.startsWith(b + '/');
};
const HOOK_RUN_STALE = 10 * 60 * 1000; // 「运行中」这么久没有新事件、屏幕上也不像在跑：不再信钩子
const INTERRUPT_GRACE = 4000; // 对话模式下屏幕认不出是不是真被打断时，先等钩子的 Stop 事件这么久再定「已中断」 (正常答完一定报 Stop)
const HOOK_MAX = 6 * 3600 * 1000;

class SessionHooks {
  // Agent 干活的目录变了：记下，右边栏 (项目文件 / 代码改动) 开着就重新读 (见 66-right-bar.js 的 rbAgentCwd)
  // fresh：会话历史刚切过去 (新的 Agent 还没起来)，先信它一会儿，主机上暂时找不到 / 对不上 Agent 也不清掉 (见 git-changes.js 的 projectDir)
  setAgentCwd(cwd, quiet, fresh) {
    this.agentCwdAt = Date.now(); // 最后一次报的时间 (每个钩子事件都报一次)：比主机上的 Agent 启动得早，说明是上一个 Agent 报的
    this.agentFresh = fresh ? this.agentCwdAt : 0;
    if ((this.agentCwd || '') === cwd) return;
    this.agentCwd = cwd;
    if (!quiet) this.broadcast({ type: 'agent-cwd' });
  }
  // 会话历史刚切过去还没多久 (新的 Agent 还没报事件)
  freshAgentCwd() { return !!this.agentFresh && Date.now() - this.agentFresh < AGENT_GRACE; }

  watchHooks() { startWatch(this); }

  // 这个标签里在跑的 Agent 告诉网页：按键栏的「立即发送」(Claude Code 的 Ctrl+X Ctrl+S) 只在 Claude Code 里发 ——
  // 别的 Agent 里 Ctrl+X / Ctrl+S 另有用处；Agent 退出后的普通终端里 Ctrl+S 让画面卡住 (见 30-mobile-input.js)
  // keep (退出时)：常驻会话里记着的「在跑」先不清 —— 'killed' = 说不准是不是自己退出的 (可能是关机时被结束的)，连接一直没断才清 (见 KILLED_KEEP)；
  // true = 不动 (电脑重启后恢复的会话，等继续起来的 Agent 自己再报，见 daemon.js 的 resumeRestored)。
  // why：为什么清 (记进会话信息，电脑重启后不继续时在终端里说一句，见 resumeRestored)
  setHookAgent(agent, keep, why = '') {
    if (this.hookAgent === agent) return;
    this.hookAgent = agent;
    this.broadcast(this.agentMsg());
    clearTimeout(this.killedTimer);
    this.killedTimer = null;
    if (!agent && keep) {
      const s = this.stream; // 还是这条连接 (断过、重连过的不算：断开多半是主机在关机)
      if (keep === 'killed' && s) {
        this.killedTimer = setTimeout(() => {
          this.killedTimer = null;
          const wait = KILLED_KEEP >= 60000 ? `${Math.round(KILLED_KEEP / 60000)} 分钟` : `${Math.round(KILLED_KEEP / 1000)} 秒`;
          if (this.stream === s && this.status === 'connected' && !this.hookAgent) this.noteDaemonAgent?.({ run: '', why: `${why}，之后连接 ${wait}都没断` });
        }, KILLED_KEEP);
        this.killedTimer.unref?.();
      }
      return;
    }
    this.noteDaemonAgent?.({ run: agent, why }); // 常驻会话也记下 (服务重启后、新标签接上时还原，见 daemon.js 的 restoreAgent)
  }
  // 这个标签里某个 Agent 在聊的对话号 (历史视图读它的完整对话用，见 remote.js 的 captureTmux)：只给同一个 Agent 的 ——
  // 在一个标签里换着开 Agent 时，新开的还没报事件，hookSid 还是上一个 Agent 的，拿去读新 Agent 的记录一定读不到
  // (OpenCode 按这个对话号查不到就算失败，网页把滚轮交回给它，看着就是进不了历史画面)。不知道是谁的 (旧记录) 照旧用
  agentSid(agent) {
    const h = this.hookSid;
    if (h?.id) return !agent || !h.agent || h.agent === agent ? h.id : '';
    return this.daemonAgentSid?.(agent) || '';
  }

  // 退出时不报事件的 Agent (Codex、Antigravity、OpenCode，各自模块里的 noEndEvent)：输出停下来 1.5 秒后，
  // 终端在普通屏幕上、光标那行是 shell 提示符、没有 Agent 的界面，就当它退出了，照 SessionEnd 处理 ——
  // 以前一直当它还在跑：会话历史打开时先切到它的选项卡 (见 64-agent-sessions.js)、改名记到它的对话上
  // Claude Code 自己报退出 (SessionEnd)，但报的没送到时 (Windows 上退出太快) 也一直当它在跑：输出停下来 1.5 秒后屏幕上是它退出时打的
  // 「Resume this session with: claude --resume …」、光标在下面的提示符上，就当它退出了 (见 status.js 的 claudeExitedOnScreen)
  watchAgentGone() {
    if (!this.hookAgent || (!agentById(this.hookAgent)?.noEndEvent && this.hookAgent !== 'claude')) return;
    clearTimeout(this.goneTimer);
    this.goneTimer = setTimeout(() => this.checkAgentGone(), 1500);
  }

  checkAgentGone() {
    if (this.hookAgent === 'claude') {
      if (!this.termPending && claudeExitedOnScreen(this.term)) this.agentGone('', '看屏幕认出 Claude Code 退出了 (退出事件没收到)');
      return;
    }
    if (!this.hookAgent || !agentById(this.hookAgent)?.noEndEvent || this.termPending || this.freshAgentCwd()) return;
    // 「继续」刚发出恢复命令：Agent 还没画出界面 (Windows 上的 OpenCode 要好几秒)，光标那行还是带着命令的提示符，不算退出
    if (Date.now() - (this.agentStartAt || 0) < 20000) return;
    if (this.term?.buffer?.active?.type !== 'normal') return;
    const { agentAtCursor, atShellPrompt } = require('../agent-sessions'); // 那边也引用这里，用到时再取
    if (agentAtCursor(this) || !atShellPrompt(this)) return;
    this.agentGone('killed', `看屏幕认出 ${AGENT_NAME[this.hookAgent] || this.hookAgent} 退出了`); // 分不出是自己退出的还是关机时被结束的 (见 KILLED_KEEP)
  }
  // 当它退出了：不再算它在跑、在用哪个对话 (照 SessionEnd 处理)。keep：见 setHookAgent
  agentGone(keep, why) {
    // OpenCode 2：还没报的「做完」先报掉，它报的程序状态清掉 (Ctrl+C 退出时它不一定清，留着会让「继续」以为它还开着，见 agent-sessions.js)
    this.ocFlush?.();
    clearTimeout(this.ocPromptTimer);
    this.pstat = null; this.ocRound = null;
    this.hook = null;
    this.hookSid = null;
    this.noteDaemonAgent?.({ ended: true });
    this.setAgentCwd('');
    this.setHookAgent('', keep, why);
    this.updateState();
  }
  // Windows 常驻会话的 shell 报了回到提示符 (OSC 9;9，见 index.js)：1.5 秒后光标那行是看得见的 PS C:\x> / C:\x>、没有 Agent 的界面，
  // 就当在跑的 Agent 退出了 —— pi 在 Windows 上退出得快，扩展发的 SessionEnd 还没送出去进程就没了，以前一直当它还在跑 (11-03 真机)。
  // 只认看得见的提示符：开 Agent 的命令 (cd x; pi) 也会先报一次目录，那时光标停在命令下面的空行上，不算。Claude Code 自己报退出，不管它
  onShellPrompt() {
    if (!this.hookAgent || this.hookAgent === 'claude') return;
    clearTimeout(this.promptGoneTimer);
    this.promptGoneTimer = setTimeout(() => {
      if (!this.hookAgent || this.hookAgent === 'claude' || this.termPending || this.freshAgentCwd()) return;
      if (Date.now() - (this.agentStartAt || 0) < 20000) return; // 「继续」刚发出恢复命令 (见 checkAgentGone)
      if (this.term?.buffer?.active?.type !== 'normal' || this.promptShell?.() == null) return;
      const { agentAtCursor } = require('../agent-sessions');
      if (!agentAtCursor(this)) this.agentGone('killed', `回到了 shell 提示符，认出 ${AGENT_NAME[this.hookAgent] || this.hookAgent} 退出了`); // 同 checkAgentGone
    }, 1500);
    this.promptGoneTimer.unref?.();
  }

  // 程序问终端支不支持 OSC 7501 (Claude Code 2.1.332 启动时写「ESC ] 7501 ; ? ST」，回一条以 ? 开头的 7501 就算支持，见它程序里的 PROGRAM_STATUS 探测)：
  // 服务端替网页回答，之后它自己往终端报状态 (working / blocked / done / idle / error；子 Agent 带 id)。测试机上 2.1.332 实测：正常答完报 done，
  // 还没回答 / 回答到一半按 Esc 都是马上报 idle —— 按 Esc 停了没有钩子事件，以前只能看屏幕认 (项目负责人「靠认字会不会不准？」)。
  // 补发的旧输出里的询问不答 (程序早就不等了，答了会当成打的字)。Windows 主机隔着 ConPTY，回答不一定送得到，送不到它就不报，照旧看屏幕
  answerProgramStatusProbe() {
    if (this.replayParsing || this.daemonReplay || !this.stream || this.status !== 'connected') return;
    try { this.stream.write('\x1b]7501;?\x1b\\'); } catch {}
  }

  // OSC 7501 程序状态报告 (Program Status Protocol：ESC ] 7501 ; state=…:app=…:id=…:title=base64:msg=base64 ST)。
  // OpenCode 2 自己往终端报 (插件改跑在共用的后台服务里，旧插件不再加载、也分不出是哪个标签开的)：换成和别的 Agent 一样的钩子事件，
  // 不用装什么，每个标签认自己终端里的。只认 app=opencode 的程序；根记录 (没有 id) 是总状态，带 id 的是各个在忙 / 等你的对话 (id = 对话号)。
  // working → 开始干活；blocked + permission / question → 要你确认 / 问你；idle / done → 做完；error → 出错；退出时清掉根记录 (state=clear 没有 id) → 退出
  onProgramStatus(body) {
    const kv = {};
    for (const pair of String(body).split(':')) {
      const i = pair.indexOf('=');
      if (i > 0) kv[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
    }
    const b64 = (v) => { try { return v ? Buffer.from(v, 'base64').toString('utf8') : ''; } catch { return ''; } };
    const st = kv.state, ps = this.pstat || (this.pstat = { app: '', state: '', sid: '' });
    if (!st) return;
    if (kv.id) { // 某个对话的记录：记下对话号 (历史视图按它读)
      if (ps.app === 'opencode' && /^ses_[\w.+-]+$/.test(kv.id) && st !== 'clear') ps.sid = kv.id;
      return;
    }
    // Claude Code (app=claude-code，回答过它的询问才报)：记下它自己说的状态和时间，钩子说在跑 / 等你的时候拿来比 (见 hookState)
    if (kv.app === 'claude-code') { this.ccStat = { state: st, at: Date.now() }; if (st === 'idle' || st === 'done') this.scheduleState(); return; }
    if (st !== ps.state) this.ocFlush(); // 状态变了：还没报的「做完」先按现在的屏幕报掉，事件顺序不乱 (见 ocFinish；重复报同一个状态不算)
    if (st === 'clear') { // 根记录清掉 = 程序退出了
      if (ps.app !== 'opencode') return;
      const sid = ps.sid || this.ocSid();
      this.pstat = null;
      this.onHook({ v: 3, agent: 'opencode', hook_event_name: 'SessionEnd', ...(sid && { session_id: sid }) });
      return;
    }
    if (kv.app !== 'opencode') return;
    const first = ps.app !== 'opencode';
    ps.app = 'opencode';
    const prev = ps.state;
    ps.state = st;
    const sid = ps.sid || this.ocSid();
    const ev = (name, extra = {}) => this.onHook({ v: 3, agent: 'opencode', hook_event_name: name, ...(sid && { session_id: sid }), ...extra });
    if (first) ev('SessionStart');
    const msg = b64(kv.msg), title = b64(kv.title);
    if (st === 'working') {
      if (prev !== 'working' && prev !== 'blocked') {
        // 先用对话标题 (第一句话时还是「New session - 日期」，不用)；你说的话等对话区画出来再补 (见 ocPromptLater)
        ev('UserPromptSubmit', { prompt: /^New session - \d{4}-/.test(title) ? '' : title });
        this.ocPromptLater(sid);
      }
      else if (prev === 'blocked') ev('PostToolUse');
    } else if (st === 'blocked') {
      if (kv.kind === 'question') ev('Notification', { notification_type: 'elicitation_dialog', message: msg || title });
      else ev('Notification', { notification_type: 'permission_prompt', message: msg || title });
    } else if (st === 'idle' || st === 'done') { if (prev === 'working' || prev === 'blocked') this.ocFinish(ev); }
    else if (st === 'error') ev('StopFailure', { error: msg });
  }
  // 记下你让 Agent 做什么 (状态卡片上的「在做：…」、常驻会话选择框里的名称 / 最新消息)，不改状态
  noteTask(text, agent, sid) {
    const prompt = String(text || '').replace(/^\s*<user_query>([\s\S]*?)(<\/user_query>)?\s*$/, '$1'); // Grok 把你的话包在 <user_query> 里
    // 系统消息 (后台任务通知、<system-reminder> 之类) 不是你让它做的事：不当成任务、也不参与名称和「最新消息」
    const sysMsg = /^\s*<(task-notification|system-reminder|local-command|command-name|command-message)\b/.test(prompt);
    this.hookTask = sysMsg ? '' : short(prompt, 80);
    this.hookPrompt = sysMsg ? '' : prompt; // 原样 (Claude Code 还没回答就被 Esc 打断时把它放回输入框，见 agents/claude.js 的 errorScreen)
    // 常驻会话：选择框里只更新「最新发送的消息」。
    // 名称不跟着每一句话改 —— 以前这里每来一句话就把 name 换成「Claude：这句话」，会话名称看着就是
    // 你刚打的最后一句 (还会被 <task-notification> 这类系统消息顶掉)。名称优先从主机的会话文件里读
    // (见 agent-sessions.js 的 claudePeek)，读不到才用这里的兜底：只在还没有名称时记第一次说的话。
    // 换了对话 (会话号变了) 就重新记一次 —— 以前这个标记一旦设上就再也不重置，/clear 后开新对话兜底名还停在旧的那句
    if (this.hookTask && (!this.hookNameSet || this.hookNameSid !== sid)) {
      this.hookNameSet = true;
      this.hookNameSid = sid;
      this.noteDaemonAgent?.({ name: `${AGENT_NAME[agent] || 'Claude'}：${this.hookTask}`, last: this.hookTask });
    } else if (this.hookTask) this.noteDaemonAgent?.({ last: this.hookTask });
  }
  // OpenCode 2：你说的话。信号到的时候对话区里还是上一轮 (先画的是输入框里打的字)，你说的话要过一阵才画进对话区
  // (慢的机器上好几秒，实测)：这一轮干活期间一直留意，出现一条和上一轮不同的话就补进「在做：…」(不改状态)；
  // 到做完还没补上，就用那时屏幕上最新的一条 (做完时最新的一定是这一轮的，见 ocFinish)
  ocPromptLater(sid) {
    if (!this.term) return;
    clearTimeout(this.ocPromptTimer);
    const round = this.ocRound = { sid, last: this.ocLastPrompt || '', noted: false, t0: Date.now() };
    const look = () => {
      if (this.ocRound !== round || round.noted) return;
      const p = this.ocScreen()?.prompt || '';
      if (p && p !== round.last) { this.ocNotePrompt(round, p); return; }
      if (Date.now() - round.t0 < 60000) this.ocPromptTimer = setTimeout(look, 300);
    };
    this.ocPromptTimer = setTimeout(look, 150);
  }
  ocNotePrompt(round, p) {
    round.noted = true;
    this.ocLastPrompt = p;
    if (!this.hook || this.hook.agent === 'opencode') { this.noteTask(p, 'opencode', round.sid); this.updateState?.(); }
  }
  // OpenCode 2 的屏幕 (你说的话、回复、页脚，见 lib/agents/opencode.js 的 oscScreen)；没有屏幕 / 认不出返回 null
  ocScreen() {
    try { return this.term ? eventsOf('opencode').oscScreen?.(screenLines(this.term)) || null : null; } catch { return null; }
  }
  // 做完 / 被打断：两种发的信号一样 (working → clear → idle)，只有屏幕上这条回复的页脚不同：被打断的末尾写着「· interrupted」。
  // 信号比页脚先到 (实测晚几百毫秒才画)：等页脚画出来 (最多 2 秒) 再报，顺带把回复写进「做完了」；中途来了新状态就马上按现在的屏幕报掉
  ocFinish(ev) {
    if (!this.term) { ev('Stop', { last_assistant_message: '' }); return; }
    const t0 = Date.now();
    const look = (force) => {
      const sc = this.ocScreen(), dt = Date.now() - t0;
      // 页脚还没画出来 (最多等 2 秒)；页脚出来了、回复的字还没画出来 (慢的机器上回复比页脚还晚，实测；最多再等到 4 秒)
      if (!force && ((!sc?.footer && dt < 2000) || (sc?.footer && !sc.interrupted && !sc.reply && dt < 4000))) { pend.timer = setTimeout(() => look(false), 150); return; }
      clearTimeout(pend.timer);
      if (this.ocPending === pend) this.ocPending = null;
      const round = this.ocRound;
      if (round && !round.noted && sc?.prompt) this.ocNotePrompt(round, sc.prompt); // 这一轮你说的话还没补上：做完时屏幕上最新的就是
      if (sc?.interrupted) ev('Interrupt'); else ev('Stop', { last_assistant_message: sc?.reply || '' });
    };
    const pend = { timer: setTimeout(() => look(false), 150), flush: () => look(true) };
    this.ocPending = pend;
  }
  ocFlush() { const p = this.ocPending; if (p) { this.ocPending = null; p.flush(); } }
  // OpenCode 在聊的对话号：「继续」时记下的 (状态报告里只有在忙的对话才带对话号)
  ocSid() { const h = this.hookSid; return h?.agent === 'opencode' && h.id ? h.id : ''; }

  agentMsg() { return { type: 'agent', agent: this.hookAgent, name: AGENT_NAME[this.hookAgent] || '' }; }
  seenStopSince(at) { return typeof this.lastStopAt === 'number' && this.lastStopAt > at; }
  unwatchHooks() { stopWatch(this); }

  // 这个标签用钩子推送：这台主机装了钩子，或者收到过钩子事件。是的话终端响铃、看屏幕判断的状态都不再推送
  // (Claude Code 做完 / 要权限时自己也会响铃，不然一件事推两次)
  usingHooks() { return !!this.hookSeenAt || installed.get(hostKey(this)) === true; }

  // 这个标签里钩子报着的 Agent 正闲着 (屏幕上是它空闲的输入框，各自 events.quietScreen)：见 index.js 的 updateState
  // 再加上 Claude Code 自己报的 (OSC 7501，2.1.319 / 2.1.332 报，2.1.277 不报)：最近一次按键之后它说做完了 / 闲着 —— 斜杠命令做完那一下屏幕上还是中间样子
  // (输入框下面还写着 esc to interrupt) 时也算闲着
  agentQuiet() {
    const cs = this.ccStat;
    if (this.hookAgent === 'claude' && cs && /^(idle|done)$/.test(cs.state) && cs.at > this.tracker.dataAt) return true;
    const q = this.hookAgent && eventsOf(this.hookAgent).quietScreen; return !!(q && this.term && q(screenRows(this.term)));
  }

  // 这个标签最近聊过的几个对话 (最近的在前；Agent 退出了也留着)：复制面板从它们的会话文件里读回复的代码块原文，
  // 屏幕上还留着退出前、/clear 之前的回复 (见 lib/code-blocks.js)。proj：项目目录 (会话文件按它放)
  rememberConv(id, agent, proj) {
    const old = (this.recentConvs || []).find((c) => c.id === id);
    this.recentConvs = [{ id, agent, cwd: proj || old?.cwd || '' }, ...(this.recentConvs || []).filter((c) => c.id !== id)].slice(0, 3);
  }

  // 收到这个标签的一条钩子事件。各家 Agent 的事件先换成同一套：开始干活 / 在用工具 / 要权限 / 问问题 / 做完 / 出错 / 退出
  onHook(ev) {
    if (grokDup(ev)) return; // Grok 跑了 Claude Code 配置里的钩子：重复的一遍 (见 grokDup)
    const now = Date.now();
    const agent = AGENT_NAME[ev.agent] ? ev.agent : 'claude';
    if (ev.child) return; // 子 Agent 的事件不算主会话的状态
    const firstHook = !this.hookSeenAt; // 头一次收到这个标签的事件 (新开的标签，或者服务重启后)
    this.hookSeenAt = now; // 这个标签有 Agent 装了钩子：以后只按钩子推送 (见 index.js 的 alert / updateState)
    // Agent 干活的目录 (右边栏的项目 / 改动默认看这个仓库，见 lib/git-changes.js)：先用项目目录 (Agent 启动时的目录)，
    // 没有才用事件里的 cwd (Agent 在里面 cd 到别处会跟着变)。会话历史刚切过去时，退出的旧 Agent 晚到的事件 (旧目录) 不算
    const dir = (typeof ev.proj === 'string' && ev.proj) || (typeof ev.cwd === 'string' && ev.cwd) || '';
    // 会话历史刚「继续」了别的对话 (见 agent-sessions.js)：退出的旧 Agent 晚到的事件带着旧对话号，不算 ——
    // 不然标签又算回在聊旧对话 (或者「Agent 已退出」)，这时改的名记不到新对话上，新 Agent 报事件时还会被改回对话的旧名字
    // 新 Agent 报了事件 (对话号对上了) 就不用再防：之后换到别的对话是真的换了
    const g = this.resumeGuard, stale = !!g && now - g.at < AGENT_GRACE && ev.session_id !== g.id;
    if (g && ev.session_id === g.id) this.resumeGuard = null;
    if (!stale) { // 刚「继续」时退出的旧 Agent 的不算
      const end = evName(ev.hook_event_name) === 'session_end';
      // 退出：只有 Agent 说了是你自己退出的 (Claude Code 的 prompt_input_exit 等) 马上清记着的「在跑」，别的见 KILLED_KEEP
      const sure = typeof ev.reason === 'string' && ev.reason && ev.reason !== 'other';
      const why = end ? `${AGENT_NAME[agent] || agent} 报了退出${typeof ev.reason === 'string' && ev.reason ? `，原因 ${short(ev.reason, 40)}` : '，没说原因'}` : '';
      this.setHookAgent(end ? '' : agent, end && !sure && 'killed', why);
    }
    if (typeof ev.session_id === 'string' && ev.session_id && !stale) {
      const prev = this.hookSid?.id || this.daemonAgentSid?.() || ''; // 之前在聊的对话 (Agent 退出了是空)
      this.hookSid = { id: ev.session_id, at: now, agent }; // 这个标签里 Agent 在用的对话 (删除会话历史前查，见 agent-sessions.js)；agent：是哪个 Agent 的
      this.rememberConv(ev.session_id, agent, (typeof ev.proj === 'string' && ev.proj) || '');
      this.noteDaemonAgent?.({ sid: ev.session_id, ended: false, agent }); // 常驻会话：接上这个会话时按它里面的对话还原标签改过的名字 (见 daemon.js)
      // 在终端里自己恢复了对话 (--resume、/resume)：同会话历史「继续」，标签名换成这个对话的 (见 session/index.js 的 adoptConvName)。
      // 只看开始 / 开始干活的事件：退出的旧 Agent 晚到的 Stop、SessionEnd 带着旧对话号，不能把名字换回去。
      // Claude 的 SessionStart 说了是恢复的 (source=resume)：对话没名字也清掉标签名；别的 Agent 分不出恢复和新开，只换有名字的
      const en = evName(ev.hook_event_name), resumed = en === 'session_start' && evName(ev.source) === 'resume';
      // 头一次收到事件、又不知道之前在聊什么 (服务重启后普通标签就这样)：分不清是刚换的对话还是一直在聊的，按谁最后命的算 (sure=false)
      if (resumed || (ev.session_id !== prev && ['session_start', 'user_prompt_submit', 'pre_invocation'].includes(en))) this.adoptConvName?.(ev.session_id, resumed, !(firstHook && !prev));
      this.noteConvTab?.(); // 新开的对话记下这个标签命的名 (会话历史的胶囊、「继续」时还原，见 session/index.js)
    }
    if (dir && !(this.freshAgentCwd() && !insideDir(dir, this.agentCwd))) {
      this.setAgentCwd(dir);
      this.noteDaemonAgent?.({ cwd: dir }); // 常驻会话：接会话的选择框里显示它 (见 daemon.js)
    }
    // 不是 Claude 的在说明前面写上是谁 (「Codex · 做完了：…」)
    const who = (t) => (agent === 'claude' || !t ? t : `${AGENT_NAME[agent]} · ${t}`);
    const set = (kind, extra = {}) => {
      if (extra.why) extra.why = who(extra.why);
      this.hook = { kind, at: now, agent, pane: String(ev.pane || ''), ...extra };
      // 常驻会话也记下它是不是正在干活：电脑重启后恢复时，关机前正在干活的，继续起来以后自动发一句接着做 (见 daemon.js 的 autoContinue)。
      // 退出事件不改它 (关机时被结束前在干活，记着的就还是在干活)
      this.noteDaemonAgent?.({ busy: kind === 'run' });
    };
    const tool = () => ({ tool: short(ev.command || ev.file_path || ev.url || '', 60), toolName: ev.tool_name || '' });
    const done = () => {
      const msg = short(ev.last_assistant_message, 100);
      if (msg) this.noteDaemonAgent?.({ last: msg }); // 常驻会话：选择框里显示最新一次对话内容 (Agent 的回复)
      set('done', { why: msg ? `做完了：${msg}` : '做完了' });
    };
    switch (evName(ev.hook_event_name)) {
      case 'user_prompt_submit': case 'pre_invocation': // 开始干活：记下你让它做什么 (状态卡片上显示「在做：…」)
        this.noteTask(ev.prompt, agent, ev.session_id);
        set('run');
        break;
      case 'pre_tool_use':
        if (isAskTool(ev.tool_name)) set('ask', { why: ev.question ? `问你：${short(ev.question, 100)}` : '有问题要你回答', seq: ++this.hookSeq });
        else if (eventsOf(agent).permTool && ev.tool_name === eventsOf(agent).permTool) set('perm', { why: '需要你确认', seq: ++this.hookSeq }); // Antigravity 的 ask_permission
        else if (!eventsOf(agent).preToolUseOnlyAsk) set('run', tool()); // Claude 的 PreToolUse 只装了问问题的
        else return;
        break;
      case 'post_tool_use': case 'post_tool_use_failure':
        set('run', tool());
        break;
      case 'post_invocation':
        set('run');
        break;
      case 'permission_request':
        set('perm', { why: permText(ev), seq: ++this.hookSeq });
        break;
      case 'notification': {
        const type = evName(ev.notification_type);
        const own = eventsOf(agent).notification?.(ev); // 它自己判断 (Grok)：skip 不算，perm 要你确认
        if (own === 'skip') return;
        if (own === 'perm') {
          set('perm', { why: short(ev.message) || '需要你确认', seq: ++this.hookSeq });
        } else if (type === 'permission_prompt' || type === 'tool_permission') { // 要权限：一般 PermissionRequest 刚报过 (写得更具体)，那就不用它的
          if (this.hook?.kind === 'perm' && now - this.hook.at < 5000) return;
          set('perm', { why: short(ev.message) || '需要你确认', seq: ++this.hookSeq });
        } else if (type === 'elicitation_dialog') {
          set('ask', { why: short(ev.message) || '有问题要你回答', seq: ++this.hookSeq });
        } else return;
        break;
      }
      case 'stop': {
        this.lastStopAt = now; // 正常答完一定报 Stop (打断时不报)：屏幕认不出真假中断时拿它区分 (见 hookState 的 INTERRUPT_GRACE)
        if (ev.busy) { set('run'); break; } // Antigravity 步骤之间的 Stop：还没做完
        const as = eventsOf(agent).stopAs?.(ev); // 它自己说是被打断 / 出错结束的 (Antigravity 的 terminationReason)
        if (as === 'interrupt') set('done', { why: '已中断' });
        else if (as === 'error') set('error', { why: short(ev.error_details || ev.error, 160) || '出错了' });
        else done();
        break;
      }
      case 'stop_cancelled': case 'interrupt':
        set('done', { why: '已中断' });
        break;
      case 'stop_failure':
        set('error', { why: short(ev.error_details || ev.error, 160) || 'API 出错' });
        break;
      case 'session_end':
        this.hook = null;
        if (!stale) { // 刚「继续」时退出的旧 Agent 的：不算 (见上面)
          if (!ev.session_id || this.hookSid?.id === ev.session_id) this.hookSid = null; // Agent 退出了：不再算它在用这个对话
          this.noteDaemonAgent?.({ ended: true }); // 常驻会话也记下：之后改名不再记到这个对话上 (见 daemon.js 的 daemonAgentSid)
        }
        // Agent 退出了：它的目录不再算项目目录 (切到别的对话时右边栏不再停在旧目录)。
        // 会话历史切过去时退出的那个旧 Agent 的 SessionEnd 会晚到，不能清掉刚切过去的目录
        if (!this.freshAgentCwd()) this.setAgentCwd('');
        break;
      default:
        return;
    }
    this.updateState();
    this.chatKick?.(); // 对话模式开着：马上读一次会话文件，不等下一轮 (见 chat.js)
  }

  // 钩子给出的状态；没有 / 过期了返回 null (改看屏幕)。待选择 / 完成 / 报错在有人往这个标签发过内容后就算处理了
  hookState(now) {
    const h = this.hook;
    if (!h) return null;
    const answered = this.tracker.dataAt > h.at;
    if ((h.kind !== 'run' && answered) || now - h.at > HOOK_MAX
      || (h.kind === 'run' && now - h.at > HOOK_RUN_STALE && this.tracker.evaluate(this.term, now).cls !== 'run')) {
      this.hook = null;
      // 交还给看屏幕判断：钩子管着的这段时间屏幕判断没在跑，它记着的「刚才在运行」是很早以前的，
      // 不清掉会一接手就当成刚跑完、又显示「完成」
      this.tracker.running = false;
      this.tracker.doneAt = 0;
      return null;
    }
    // Claude Code 自己报 (OSC 7501) 闲下来了、而且是在钩子最近一个事件之后报的：它停了 —— 按 Esc 打断 (正常答完报 done，有 Stop 事件)。
    // 比看屏幕准、马上 (不用等 1.5 秒)。钩子事件晚到 (它报 idle 之后才到) 的不算，照旧看屏幕 (errorScreen)。
    // 但它报 idle 时正常答完的 Stop 事件可能还在路上 (经 sshwebd 转发晚到几百毫秒以上)：对话模式下先等一下 (同下面 errorScreen 的
    // INTERRUPT_GRACE)，Stop 到了按事件算 (完成)；没等到才定已中断。等待期间照旧显示运行中
    const cs = this.ccStat;
    if (h.agent === 'claude' && cs?.state === 'idle' && cs.at > h.at && /^(run|perm|ask)$/.test(h.kind)) {
      if (!this.seenStopSince?.(h.at)) {
        const deadline = Math.max(h.at + INTERRUPT_GRACE, now + 1500);
        if (now < deadline) {
          clearTimeout(this.idleCheck);
          this.idleCheck = setTimeout(() => { this.idleCheck = null; this.scheduleState?.(); }, deadline - now + 200);
          return { label: '运行中', cls: 'run', detail: '', hook: true, agent: h.agent };
        }
      }
      const why = 'Claude Code · 已中断';
      this.hook = { kind: 'done', at: now, agent: h.agent, pane: h.pane, why };
      return { label: '完成', cls: 'done', why, detail: why, hook: true };
    }
    // detail：状态卡片上那一行「在做什么」
    switch (h.kind) {
      case 'run': {
        // 没有「要权限」事件的 Agent (Antigravity)：钩子说在跑、屏幕上又是它的确认框 → 待选择 (各自 events.permScreen)。
        // 记一个序号：同一个确认框只算一次；点了允许 / 拒绝、确认框没了，又回到运行中
        const ps = eventsOf(h.agent).permScreen;
        if (ps && ps.test(screenTail(this.term))) {
          h.permSeq ||= ++this.hookSeq;
          const why = `${AGENT_NAME[h.agent] || 'Agent'} · ${h.tool ? permText({ tool_name: h.toolName, command: h.tool }) : '需要你确认'}`;
          return { label: '待选择', cls: 'bad', why, detail: why, seq: h.permSeq, hook: true };
        }
        h.permSeq = 0;
        // 被打断时不报事件的 Agent (Antigravity 按 Esc)：钩子说在跑、屏幕最下面回到它空闲的样子 (各自 events.idleScreen) → 已中断。
        // 刚来的事件先等 1.5 秒 (屏幕可能还没换过来)，到时候再看一次
        const idle = eventsOf(h.agent).idleScreen;
        if (idle && idle.test(screenTail(this.term, 3))) {
          if (now - h.at >= 1500) {
            const why = `${AGENT_NAME[h.agent] || 'Agent'} · 已中断`;
            this.hook = { kind: 'done', at: now, agent: h.agent, pane: h.pane, why };
            return { label: '完成', cls: 'done', why, detail: why, hook: true };
          }
          clearTimeout(this.idleCheck);
          this.idleCheck = setTimeout(() => this.scheduleState?.(), 1600);
        }
        // 出错结束时不报事件的 Agent (Codex 额度用完等)：钩子说在跑、屏幕上最新的是它的出错行 (各自 events.errorScreen) → 报错 / 已中断。
        // 同样先等 1.5 秒
        const es = eventsOf(h.agent).errorScreen;
        const se = es && es(screenRows(this.term), { prompt: this.hookPrompt });
        if (se) {
          if (now - h.at >= 1500) {
            const name = AGENT_NAME[h.agent] || 'Agent';
            if (se.interrupt) {
              // 对话模式下屏幕认不出中断的确切证据 (⎿ Interrupted 没画、输入框又被 chatTakeBack 拿走了：se.assume) 时，
              // 正常答完和被打断的屏幕是一样的 —— 停一下等钩子的 Stop 事件 (正常答完一定报，晚到几百毫秒；
              // 打断时没有事件)，等到了按事件算 (完成)，没等到才定已中断。等待的期限从 h.at 起算但至少从现在再等
              // 1.5 秒：复查可能来得很晚，光看 now - h.at 会直接越过宽限期 (v1.86.59 第一版漏了这，实测还会误报)。
              // CLI 模式输入回显还在屏幕上 (assume=false)，不需要等
              if (se.assume && !this.seenStopSince?.(h.at)) {
                const deadline = Math.max(h.at + INTERRUPT_GRACE, now + 1500);
                if (now < deadline) {
                  clearTimeout(this.idleCheck);
                  this.idleCheck = setTimeout(() => { this.idleCheck = null; this.scheduleState?.(); }, deadline - now + 200);
                  return { label: '运行中', cls: 'run', detail: '', hook: true, agent: h.agent };
                }
              }
              const why = `${name} · 已中断`;
              this.hook = { kind: 'done', at: now, agent: h.agent, pane: h.pane, why };
              return { label: '完成', cls: 'done', why, detail: why, hook: true };
            }
            const why = `${name} · ${short(se.error, 160) || '出错了'}`;
            this.hook = { kind: 'error', at: now, agent: h.agent, pane: h.pane, why };
            return { label: '报错', cls: 'bad', why, detail: why, hook: true };
          }
          clearTimeout(this.idleCheck);
          this.idleCheck = setTimeout(() => this.scheduleState?.(), 1600);
        }
        const detail = this.hookTask ? `在做：${this.hookTask}` : h.tool ? `刚用了 ${h.toolName}：${h.tool}` : '';
        return { label: '运行中', cls: 'run', detail, hook: true, agent: h.agent };
      }
      // 通知上的「允许 / 拒绝」只给 events 里写了 answerPerm 的 (Claude Code；别家的确认框按键不一样，没法确认按了是什么)
      case 'perm': return { label: '待选择', cls: 'bad', why: h.why, detail: h.why, perm: !!eventsOf(h.agent).answerPerm, seq: h.seq, hook: true };
      case 'ask': return { label: '待选择', cls: 'bad', why: h.why, detail: h.why, seq: h.seq, hook: true };
      case 'done': return { label: '完成', cls: 'done', why: h.why, detail: h.why, hook: true };
      case 'error': return { label: '报错', cls: 'bad', why: h.why, detail: h.why, hook: true };
      default: return null;
    }
  }

  // 通知上点了「允许 / 拒绝」：确认框还在 (还是那一次、没人处理过、屏幕上还看得到) 才发 回车 (选中的「1. Yes」) / Esc (No)。
  // 在 tmux 里直接发给事件所在的 pane (不管这个标签现在显示的是不是它)
  answerPerm(choice, seq, cb) {
    const h = this.hook;
    if (!h || h.kind !== 'perm' || h.seq !== seq || this.tracker.dataAt > h.at) return cb('这个确认已经处理过了');
    if (!eventsOf(h.agent).answerPerm) return cb('只有 Claude Code 的确认能在通知上直接回答');
    const done = () => {
      this.tracker.onInput(Date.now(), true);
      this.hook = choice === 'allow' ? { kind: 'run', at: Date.now(), pane: h.pane } : null;
      this.updateState();
      cb(null);
    };
    const pane = /^%\d+$/.test(h.pane) ? h.pane : '';
    if (pane) {
      const key = choice === 'allow' ? 'Enter' : 'Escape';
      const script = `p='${pane}'; tmux capture-pane -p -t "$p" | tail -n 30 | grep -qE 'Do you want|❯ *[0-9]+\\.' || exit 7; tmux send-keys -t "$p" ${key}`;
      return this.runScript(script, (r) => {
        if (!r) return cb('在目标主机上执行命令失败');
        if (r.code === 7) return cb('目标主机上已经看不到这个确认框 (可能已经处理过了)');
        if (r.code !== 0) return cb('发送按键失败');
        done();
      });
    }
    if (!CHOICE_RE.test(screenTail(this.term))) return cb('终端上已经看不到这个确认框 (可能已经处理过了)');
    this.writeNow(choice === 'allow' ? '\r' : '\x1b', null, null);
    done();
  }
}

module.exports = SessionHooks;
// 网页上安装 / 卸载了钩子 (见 lib/hooks.js)：马上按新的来，不用等重新连接
module.exports.setInstalled = (s, on) => installed.set(hostKey(s), !!on);
module.exports.rewatch = rewatch;
module.exports.hostKey = hostKey;
module.exports.grokDup = grokDup;
