  // ------------------------------------------------------------ tmux 本地快速滚动
  // tmux 开了鼠标时，历史在 tmux 手里，每滚一格都要 tmux 重画整屏再传回来，要等一个来回。
  // 改成：往上滚的第一下，服务端在目标主机上 tmux capture-pane 抓出这个 pane 的历史，
  // 网页盖一层可以原生滚动的历史视图，之后滚动全在本地。Esc / 回到实时画面 / 滚到底再往下 / 打字 退出。
  // 没有 tmux、pane 里是 vim 等全屏程序、分屏或抓到的不是这个画面时，照旧把滚轮交给程序
  const LS_LINES = 3000;
  const LS_WHEEL_QUIET = 400; // 滚轮停这么久才算这一下滚动结束
  // 打开历史视图的那一串滚轮：两下之间不超过这么久都算同一串。浏览器把一串滚动锁在开头那一下的位置 (终端) 上，
  // 历史视图盖上来以后剩下的几下照样滚那边、历史视图不动，要停下来再滚才行 (Chrome 停 0.5 秒才算一串结束)。
  // 这一串剩下的由我们自己滚 (见 openLocalScroll 的 wheel)，停下来以后的新一串交给浏览器 (带平滑滚动)
  const LS_WHEEL_SEQ = 700;
  // 还没连上时滑的那一下 (见 localScrollWheel)：这么久之内连上就自动打开历史视图；再晚就不算了 (隔了很久突然弹出历史画面反而吓一跳)
  const LS_WANT_MS = 10000;
  const LS_CHUNK = 100; // 历史视图按块放进页面，每块这么多行
  // 能不能边滑边往上补历史 (见 openLocalScroll 的 fill)：只给电脑 —— 浏览器要会在上面插了内容后自己保持滚动位置 (scroll anchoring，
  // iPhone 的 Safari 不会)，而且不是手机 (手机上惯性滑动中往上插内容、改滚动位置会闪出一大片空白，用户只在手机上遇到，电脑上没有)
  const TOUCH = matchMedia('(pointer: coarse)').matches;
  const FILL_WHILE_SCROLL = !!window.CSS?.supports?.('overflow-anchor', 'auto') && !TOUCH;
  // 平板 (触屏、屏幕短边 600px 以上：安卓平板、iPad，App 和浏览器都算，同 10-session.js 的 deviceName)：
  // 前面的历史分几帧生成、屏幕外的块先不排版 (见 fill)。打开后一次补完几千行要卡 0.3 ~ 1 秒 (屏幕大、每行字多，排版比手机重；
  // App 的 WebView 更慢)，正好卡在打开后的头几帧 (项目负责人 2026-11-27「安卓平板上进入历史画面的前几帧非常卡顿，完全进入之后就非常顺滑」，
  // 让平板统一这样)。手机照旧 (项目负责人要求手机的效果不变)
  const LS_TABLET = TOUCH && Math.min(screen.width, screen.height) >= 600;


  // 常驻会话 (sshwebd)：程序没开鼠标 (比如 Claude Code) 也走历史视图，同 tmux 里的用法
  // (历史取自服务器上这个终端的记录；里面开着 tmux 时走 tmux capture-pane，取 tmux 的历史)。
  // 备用屏幕也照试：里面开着 tmux 时备用屏幕是 tmux 的，抓 tmux 的历史没问题；真正的全屏程序由服务端再查
  // (这个会话的 tmux pane 里是全屏程序 → busy / 没开 tmux → 终端记录自己在备用屏幕上取不了 → busy)，滚轮照旧交给程序
  const daemonHistory = (s) => !!s.params?.daemonId;
  // 历史只能看历史视图的：常驻会话里程序没开鼠标、在普通画面 (Claude Code 普通模式)。终端自己的滚动区只是连上时的那份快照，
  // 不是真正的历史 —— 滚轮 / 滑动交给 xterm 只会把这份旧画面滚上去，之后滑动又都走历史视图、动不了它，就停在半路回不到最新画面
  const historyViewOnly = (s) => daemonHistory(s) && s.term.modes.mouseTrackingMode === 'none' && s.term.buffer.active.type === 'normal';
  // 连着服务器、接上了会话：这时取历史才有回答
  const historyReady = (s) => !!s.sid && s.ws?.readyState === WebSocket.OPEN;

  function localScrollWheel(s, e) {
    if (s.bypassWheel) return true;
    if (s.chatView) return false; // 对话显示着 (终端藏着)：松手后的惯性还在往终端里送滚轮，不开历史视图、也不交给程序
    s.lsWheelAt = performance.now(); // 这一串滚轮最后一下的时间 (见 LS_WHEEL_SEQ)
    if (s.scrollView) { scrollViewWheel(s, e.deltaY); return false; }
    if (e.deltaY > 0) s.lsWantAt = 0; // 又往回滚了：没连上时滑的那一下不算了
    // 刚往下滚回实时画面：这一下滚动剩下的 (滚轮 / 触摸板末尾常带一两格反方向的抖动) 都不算，免得又打开历史视图
    if (s.lsWheelUntil > Date.now()) { s.lsWheelUntil = Date.now() + LS_WHEEL_QUIET; return false; }
    if (s.scrollLoading) { s.heldWheel += e.deltaY < 0 ? 1 : -1; return false; } // 等结果期间的滚动先记下 (往上为正)
    // 程序开了鼠标 (tmux) 才试 (不是 tmux 的话服务端很快回 no-tmux，一段时间内不再试)；常驻会话 (Windows)一直试。
    // Windows 没开常驻会话：不取历史 (不用 psmux 了)，滚轮按终端默认的方式处理
    // 自带完整对话的 Agent (Grok，见 09-agents.js 的 ownHistory)：不管开没开鼠标、是不是 Windows，都去读它的会话文件
    const own = agentDoes(s, 'ownHistory');
    if (e.deltaY >= 0 || (!own && s.term.modes.mouseTrackingMode === 'none' && !daemonHistory(s))) return true;
    if (!own && s.winHost && !daemonHistory(s)) return true;
    // 只能看历史视图的 (见 historyViewOnly)：取不了历史时滚轮吞掉，不交给 xterm
    const viewOnly = historyViewOnly(s);
    // 还没连上 (后台回来、点推送通知进来时正在重连)：以前这时滑动交给了 xterm，把旧画面滚上去就回不来了。
    // 现在只显示右下角的「正在连接… 点击重连」(马上显示，不等 0.8 秒)，记下这一下，连上后自动打开历史视图 (见 historyConnected)。
    // 以前另外提示「还没连上，连上后再滑就能看历史」，和「正在连接…」说的是一回事，还要连上后再滑一次 (项目负责人觉得重复)。
    // 连接失败了 (显示着「重新连接」/「重试」按钮)：不记，按钮已经说了
    if (!historyReady(s)) {
      if (!viewOnly) return true;
      if (syncConnHint(s, true) || s.autoRetry) s.lsWantAt = Date.now();
      return false;
    }
    return requestHistory(s, own, viewOnly);
  }

  // 去服务端取历史 (滚轮 / 手指滑开历史视图，或者没连上时滑过、连上后补上)。返回 false：这一下滚轮吞掉，true：照旧交给程序
  function requestHistory(s, own, viewOnly) {
    // 上次失败后的冷却：换了 Agent (这个标签里退出一个、开了另一个) 不算，马上重试 —— 以前冷却 30 秒到 5 分钟，
    // 期间换了 Agent 也一直不试，在几个 Agent 之间切几次就像是进不了历史画面
    if (s.noTmuxUntil > Date.now() && s.noTmuxAgent === agentIdOf(s)) {
      if (!viewOnly) return true;
      fontToast(s, '历史暂时取不到，过一会儿再滑', 2000);
      return false;
    }
    s.lsReq = (s.lsReq || 0) + 1;
    s.scrollLoading = s.lsReq; // 记下第几次取：等画完再比对期间作废了、又开始了下一次，旧的回答不能算到新的头上
    s.heldWheel = 1;
    s.lsPull = 0;
    s.lsMsg = { type: 'tmux-history', lines: LS_LINES, ...(own && { agent: agentIdOf(s) }) }; // 记下来 (这次取的是什么)
    send(s, s.lsMsg);
    s.lsTimer = setTimeout(() => onTmuxHistory(s, { ok: false, reason: 'timeout' }), 12000); // 慢的主机 (NAS 第一次开通道、扫进程要好几秒) 多等一会儿，服务端那边同样放宽到 10 秒
    return false;
  }

  // 抓到的历史末尾应该就是现在的画面：拿当前屏幕的文字行去对，对上 6 成以上才算同一个 pane。
  // 比对用缓冲区的最后一屏 (baseY)，不看 xterm 视口滚到哪 —— 以前失败处理重发过滚轮的会话，xterm 自己的记录被滚上去过，
  // 视口停在上面，之后抓到的历史永远和视口对不上，一直失败 (打一个字 xterm 回到底部才又好一次)
  function historyMatchesScreen(s, data) {
    let i = data.length; // 只看最后几屏 (整段几千行去颜色要十几毫秒)
    for (let k = 0; k < s.term.rows * 3 && i > 0; k++) i = data.lastIndexOf('\n', i - 1);
    const plain = data.slice(Math.max(0, i)).replace(ANSI_RE, '');
    const b = s.term.buffer.active;
    let total = 0, hit = 0;
    for (let y = b.baseY; y < b.baseY + s.term.rows - 1; y++) { // 最后一行多半是 tmux 状态栏
      const t = b.getLine(y)?.translateToString(true).trim();
      if (!t || t.length < 4) continue;
      total++;
      if (plain.includes(t)) hit++;
    }
    return !total || hit / total >= 0.6;
  }

  function onTmuxHistory(s, m) {
    if (!s.scrollLoading) return;
    // 抓到的是终端画面 (要和屏幕比对)：先等终端把之前收到的输出都画完再比 (term.write('') 的回调在那之后才调)。
    // 刚连上时快照 / 断线期间补发的输出手机上要画好一会儿，以前拿画了一半的屏幕去比，对不上、进 30 秒冷却
    if (m.ok && !m.own && !m.drawn) {
      const req = s.scrollLoading;
      s.term.write('', () => { if (s.scrollLoading === req) onTmuxHistory(s, { ...m, drawn: true }); });
      return;
    }
    s.scrollLoading = false;
    clearTimeout(s.lsTimer);
    // 等的时候换成了对话 (Agent 起来了、重连后对话回来了、点了输入框切回对话)：终端藏着，不打开 —— 以前照样打开在藏着的终端里，
    // 看不到，下方输入栏却跟着藏起来、一直不出来 (项目负责人 2026-11-29「进入历史画面再返回，出现输入框都不见的 bug」)；也不把滚轮补发给程序
    if (s.chatView) return resetPull(s);
    if (m.ok && s.heldWheel <= 0) return resetPull(s); // 等结果期间又滚回来了 (最后是往下的)，不打开
    if (m.ok && (m.own || historyMatchesScreen(s, m.data))) return openLocalScroll(s, m.data, Math.max(1, s.heldWheel), !!m.own); // own：Agent 的会话记录，不是终端画面
    resetPull(s);
    // 用不了：一段时间内不再尝试，把刚才拦下的滚轮补发给程序 (会进入 tmux 自己的复制模式，不弹提示)
    const reason = m.ok ? 'mismatch' : m.reason;
    s.noTmuxUntil = Date.now() + ({ 'no-tmux': 300000, busy: 5000, 'in-mode': 3000, 'no-agent-history': 3000 }[reason] || 30000);
    s.noTmuxAgent = agentIdOf(s);
    s.noTmuxReason = reason; // 连接引起的 (超时 / 服务端还没连上主机)：重新连上就不用冷却了 (见 10-session.js 的 status)
    if (m.win) s.winHost = true;
    // 超时：提示一次原因 (真机上没法看，方便找问题)；Windows 主机没开常驻会话本来就没有历史，不提示
    if (reason === 'timeout' && !s.winHost && !s.winToastDone) {
      s.winToastDone = true;
      fontToast(s, 'tmux 的历史取不到（超时），这次滚轮交给它自己处理', 4000);
    }
    const target = s.term.element.querySelector('.xterm-screen') || s.term.element;
    // 常驻会话、程序没开鼠标：没有程序接滚轮 (tmux 复制模式那套不适用)，重发只会把 xterm 自己的记录滚上去，
    // 视口停在半路，之后抓到的历史和画面永远对不上、一直失败 —— 直接吞掉，等静默期过了再试
    if (s.params?.daemonId && s.term.modes.mouseTrackingMode === 'none') return;
    const r = target.getBoundingClientRect();
    s.bypassWheel = true;
    for (let i = 0; i < Math.min(Math.abs(s.heldWheel), 8); i++) {
      target.dispatchEvent(new WheelEvent('wheel', {
        deltaY: s.heldWheel > 0 ? -1 : 1, deltaMode: WheelEvent.DOM_DELTA_LINE, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
        bubbles: true, cancelable: true,
      }));
    }
    s.bypassWheel = false;
  }

  // 手机：手指在终端上往下滑、正在等历史的时候，画面不动，只记下手指滑了多远；历史来了再用很快的动画补上这段 (见 openLocalScroll)。
  // 试过等的时候把实时画面跟着手指往下拖 (v1.84.24~30)：上面露出来的那块还没有内容，远的主机取历史慢，顶上空一大片，用户不要
  // 等的时候又往上推回去了 (推过了开始等时的位置)：不打开了，同滚轮滚回来 (heldWheel)
  function pullWhileLoading(s, dy) {
    s.lsPull = Math.min(s.box.clientHeight, Math.max(0, (s.lsPull || 0) + dy));
    s.heldWheel = s.lsPull > 0 || dy > 0 ? Math.max(1, s.heldWheel) : 0;
  }
  function resetPull(s) {
    s.lsPull = 0;
  }
  // 连接要换了 / 断了：正在等的历史回答走的是旧连接，不会来了。直接作废，不算失败、不进冷却 (连上后滑一下就能再取)；
  // 以前要等满 12 秒超时，再冷却 30 秒，这段时间里滑动都进不了历史画面
  function cancelHistoryWait(s) {
    if (!s.scrollLoading) return;
    s.scrollLoading = false;
    clearTimeout(s.lsTimer);
    s.heldWheel = 0;
    resetPull(s);
  }
  // 重新连上了：上次是连接问题取不到的，冷却作废；没连上时滑过一下 (见 localScrollWheel)，替你打开历史视图，不用再滑
  function historyConnected(s) {
    if (s.noTmuxReason === 'timeout' || s.noTmuxReason === 'offline') { s.noTmuxUntil = 0; s.noTmuxReason = ''; }
    const want = s.lsWantAt;
    s.lsWantAt = 0;
    // 切到别的标签了、已经开着 / 在取、连上后画面不是能看历史视图的样子 (比如程序开了鼠标、进了全屏)：不打开
    if (!want || Date.now() - want > LS_WANT_MS || s !== active || s.scrollView || s.scrollLoading || s.chatView) return;
    if (historyReady(s) && historyViewOnly(s)) requestHistory(s, agentDoes(s, 'ownHistory'), true);
  }
  // 手机：历史视图是手指在终端上滑开的，这一次滑动 (连同松手后的惯性) 剩下的部分跟着手指一像素一像素地滚
  // (以前换算成滚轮，一下 3 行地跳)；滑到最底再往上推就回到实时画面
  function touchScrollView(s, dy) {
    const pre = s.scrollView.querySelector('.ls-body');
    if (dy < 0 && atBottom(pre)) return closeByWheel(s);
    pre.scrollTop -= dy;
  }

  // 往回滚 dist 像素：约 150ms 先快后慢的动画。按增量滚 —— 前面的历史还在后台往上补，scrollTop 会被整体推大，按绝对值滚会跳；
  // 中途自己滚了、摸了、按了键就停，交给你。keep(e)：这一下滚轮不打断 (打开它的那一串滚轮还在接着滚，是我们自己接着滚的，
  // 打断的话等的时候攒下的那几下就丢了)
  function smoothBack(pre, dist, keep) {
    if (!(dist > 0)) return;
    const t0 = performance.now(), T = 150;
    let done = 0, stop = false;
    const off = () => { stop = true; for (const ev of EVS) pre.removeEventListener(ev, onEv); };
    const onEv = (e) => { if (!(e.type === 'wheel' && keep?.(e))) off(); };
    const EVS = ['wheel', 'touchstart', 'mousedown', 'keydown'];
    for (const ev of EVS) pre.addEventListener(ev, onEv, { passive: true });
    const step = (t) => {
      if (stop || !pre.isConnected) return;
      const p = Math.min(1, Math.max(0, (t - t0) / T)), want = Math.round(dist * (1 - (1 - p) ** 3));
      pre.scrollTop -= want - done;
      done = want;
      if (p < 1) requestAnimationFrame(step); else off();
    };
    requestAnimationFrame(step);
  }

  function openLocalScroll(s, data, up, own) {
    const theme = termTheme();
    const screen = s.box.querySelector('.xterm-screen');
    const lh = (screen && screen.clientHeight / s.term.rows) || 17;
    const v = document.createElement('div');
    v.className = 'lscroll';
    v.innerHTML = '<button class="ls-close" title="Esc / 滚到最底下再往下 / 打字 也可以返回">回到实时画面 ✕</button><pre class="ls-body" tabindex="-1"></pre>';
    const pre = v.querySelector('.ls-body');
    Object.assign(pre.style, {
      fontFamily: s.term.options.fontFamily, fontSize: s.term.options.fontSize + 'px', lineHeight: lh + 'px',
      color: theme.foreground, background: theme.background,
    });
    // 实时画面里最后一行有字的那一行的底边 (屏幕上的高度)：打开后历史的最后一行停在同一个高度 (见下面)
    const sr = screen?.getBoundingClientRect();
    let liveBottom = null;
    if (sr && s.term.rows) {
      const b = s.term.buffer.active;
      let last = s.term.rows - 1;
      while (last > 0 && !b.getLine(b.viewportY + last)?.translateToString(true).trim()) last--;
      liveBottom = sr.top + (last + 1) * (sr.height / s.term.rows);
    }
    // 手机上手指滑着等来的：等的时候手指滑了多远，打开后就往回补多远 (见下面的 smoothBack)。
    // 终端画面的历史 (tmux / 常驻会话)：内容和实时画面一样、位置对齐，直接换上、不淡入；
    // Agent 自己的会话记录 (Grok，own)、锁住时缩小的镜像画面 (mirror，见 42-owner.js)：排版 / 大小和实时画面不一样，接不上，照样淡入
    const pulled = s.lsPull || 0, soft = own || s.mine === false;
    if (pulled && !soft) v.style.animation = 'none';
    s.box.appendChild(v); // 先放进页面才量得出字宽
    resetPull(s);
    const text = data.replace(/\n+$/, '');
    const cw = screen && screen.clientWidth / s.term.cols; // 实时画面一格多宽
    const tc = s.term.cols || 80;
    const { cols, chunks, block } = gridView(pre, text, tc, cw, theme);
    let next = chunks.length - 1;
    // 先放最后几块，够两屏多：按每块实际的行数算 (遇到连在一起的框线行切块会往前挪，最后一块可能只有几行 ——
    // 以前一块当 100 行算，放进去的不够一屏，下面又当成「历史不到一屏」在顶上补了一段空白，等后台补上来才被顶走)
    const lineCount = (c) => (c.n ??= c.t.split('\n').length);
    for (let n = 0; next >= 0 && n < s.term.rows * 2 + up * 3;) { n += lineCount(chunks[next]); pre.prepend(block(chunks[next--])); }
    // 补到上面时正在看的内容不动：浏览器自己会保持 (scroll anchoring)，已经滚到最顶上 / 不支持的浏览器手动补上多出来的高度
    const addAbove = (el) => {
      const ref = pre.firstChild, y0 = ref.getBoundingClientRect().top;
      pre.prepend(el);
      // scrollTop 只认整 (设备) 像素：零头留着下次一起补，补很多次也不会一点点漂开
      const want = pre.scrollTop + ref.getBoundingClientRect().top - y0 + frac;
      if (Math.abs(want - pre.scrollTop) >= 1) pre.scrollTop = want; // 浏览器已经保持住了就别再设 (iPhone 上设一下就打断惯性、画面闪空白)
      frac = want - pre.scrollTop;
      selfTop = pre.scrollTop; // 这是补内容自己挪的 (含浏览器的 scroll anchoring)，不算在滑
    };
    // 往上补一次就要整个重新排版 (手机上一次几十到上百毫秒)：正在滑的时候先不补，停下来 250ms 再补。
    // 「在滑」：电脑上任何滚动 (快滑到已有内容顶上不到一屏时边滑边补，见 FILL_WHILE_SCROLL)；
    // 手机上只算手指在历史视图上滑、连同松手后浏览器自己的惯性 —— 打开时那 150ms 的回滚动画、手指在终端上滑开的那一下
    // 剩下的惯性 (57-touch-scroll.js) 是我们自己改 scrollTop，补的时候一起校正，不用等。
    // 手机上剩下的一次补完 (只排一次版)：以前几块几块地补，每补一次整页重排、卡好几下，还补得慢 ——
    // 打开后马上再快速往回滑，惯性冲到已有内容的顶上，iPhone 回弹露出一截空白，过一会儿才补上 (用户实测)
    let busyUntil = 0, selfTop = -1, frac = 0, touching = false, touchEndAt = -1e9;
    pre.addEventListener('touchstart', () => { touching = true; }, { passive: true });
    const untouch = () => { touching = false; touchEndAt = performance.now(); busyUntil = touchEndAt + 250; };
    pre.addEventListener('touchend', untouch, { passive: true });
    pre.addEventListener('touchcancel', untouch, { passive: true });
    pre.addEventListener('scroll', () => {
      if (pre.scrollTop === selfTop) return; // 补内容自己挪的
      if (!TOUCH || touching || performance.now() - touchEndAt < 3000) busyUntil = performance.now() + 250;
    }, { passive: true });
    // 平板 (LS_TABLET)：每帧生成几毫秒，攒在 built 里，全生成完再一次放进页面 (和手机一样只放一次，看着的那行不动)；
    // 每块 content-visibility: auto，屏幕外的块浏览器先不排版、滑到附近才排。没排之前的高度按行数 × 行高算：
    // 一行一个换行 (切开长行插的也是换行)、行高固定，算出来就是排出来的高度 —— 往上翻到它、真的排出来时不变高变矮，
    // 上面的内容不会把看着的那行挤走 (iPad 的 Safari 不会自己保持滚动位置，估得不准就会跳)
    let built = null;
    const lazyBlock = (c) => {
      const el = block(c);
      el.style.contentVisibility = 'auto';
      el.style.containIntrinsicSize = `auto ${(Math.max(1, el.textContent.split('\n').length - 1) * lh).toFixed(2)}px`;
      return el;
    };
    const fill = () => {
      if (s.scrollView !== v || (next < 0 && !built)) return;
      // 手机 / 平板：输入栏正在往下收 (0.2 秒的动画，见 syncLsBars)，等它收完再补。一次补完要排几千行，
      // 慢的设备上要卡大半秒，正好卡在动画中间，输入栏停在收了一半的地方 (平板上项目负责人反馈)
      if (barAnim) { setTimeout(fill, 40); return; }
      if (LS_TABLET) {
        if (next >= 0) { // 生成不动页面，手指在滑也照样做
          built ??= document.createDocumentFragment();
          for (const t0 = performance.now(); next >= 0 && performance.now() - t0 < 6;) built.prepend(lazyBlock(chunks[next--]));
          if (next >= 0) { requestAnimationFrame(() => setTimeout(fill)); return; }
        }
        if (touching || performance.now() < busyUntil) { setTimeout(fill, 100); return; } // 放进页面同手机：在滑的时候先不放
        const f = built;
        built = null;
        addAbove(f);
        return;
      }
      const near = FILL_WHILE_SCROLL && pre.scrollTop < pre.clientHeight;
      if (!near && (touching || performance.now() < busyUntil)) { setTimeout(fill, 100); return; }
      const f = document.createDocumentFragment(), budget = TOUCH ? Infinity : 8;
      for (const t0 = performance.now(); next >= 0 && performance.now() - t0 < budget;) f.prepend(block(chunks[next--]));
      addAbove(f);
      if (next >= 0) setTimeout(fill, near ? 0 : 30);
    };
    // 复制面板要整段历史：剩下的一次补完
    v.lsRest = () => {
      if (next < 0 && !built) return;
      const f = built || document.createDocumentFragment(); // 平板上已经生成好、还没放进去的 (都比剩下的新，接在后面)
      built = null;
      while (next >= 0) f.prepend(block(chunks[next--]));
      addAbove(f);
    };
    requestAnimationFrame(() => setTimeout(fill)); // 先让最后几块画出来
    s.scrollView = v;
    s.lsLine = lh;
    // 复制面板要的是「原始历史文本」：显示时为了让长行正好在 cols 格断开 (splitByCells) 会插入换行，
    // 直接读 textContent 会多出一堆本不存在的换行。这里把去掉 ANSI 的原文存一份，复制时优先用它
    v.lsText = text.replace(ANSI_RE, '');
    v.lsData = text; // 带颜色的原文 (复制面板照历史视图的样子排，见 60-copy-panel.js 的 renderCopy)
    v.lsCols = cols; // 显示时按几格切的行 (复制面板换算行号要用同一个值，见 60-copy-panel.js 的 domLineToTextLine)
    syncLsBars();
    // 打开时历史的最后一行停在实时画面最后一行有字的那一行的高度，再用很快的动画往回滚 up 下滚轮的距离：
    // 以前直接滚到最底再跳 up 下 —— 底下的留白 (style.css 的 .ls-body) 露出来、手机上输入栏收起，整个画面往上 / 往下跳一截，看着割裂
    const pr = pre.getBoundingClientRect(), lastBlock = pre.lastElementChild;
    // 最后一行的底边 (在历史视图内容里的位置)：量最后一块的底边 —— 不到一屏时 scrollHeight 是画面的高度，不是内容的
    const endAt = () => lastBlock ? lastBlock.getBoundingClientRect().bottom - pr.top - pre.clientTop + pre.scrollTop : pre.scrollHeight;
    const wantAt = () => liveBottom == null ? endAt() - pre.clientHeight : endAt() - (liveBottom - pr.top - pre.clientTop);
    let want = wantAt();
    // 放进去的还不够把那个高度以上填满 (很宽的终端、折行少)：前面还有就先接着放，真的没有了才算历史不到一屏
    while (want < 0 && next >= 0) { pre.prepend(block(chunks[next--])); want = wantAt(); }
    // 历史不到一屏 (滚不到那么下面)：上面补一段空白，最后一行照样停在那个高度
    if (want < 0) pre.style.paddingTop = parseFloat(getComputedStyle(pre).paddingTop) - want + 'px';
    pre.scrollTop = Math.max(0, want);
    // 打开它的那一串滚轮还没停 (见 LS_WHEEL_SEQ)：剩下的几下自己滚
    const inWheelSeq = () => performance.now() - (s.lsWheelAt || -1e9) < LS_WHEEL_SEQ;
    // 和滚轮一样往回看 up 下 (手指滑够 3 行才发出第一下滚轮，正好是这一下的距离) + 等的时候手指又滑的距离：内容回到手指底下
    smoothBack(pre, pulled + up * 3 * lh, inWheelSeq);
    // 输入框藏起来了，焦点放这里：PageUp / PageDown / Home / 方向键直接滚历史。
    // 是搜索打开的 (光标在搜索框里) 就不抢：手机上输入法会弹出来又收起
    if (!document.activeElement?.closest?.('.tsearch')) pre.focus({ preventScroll: true });
    // 回到实时画面：click 给电脑；手机上再加一个 touchend —— 两指同时碰到屏幕时浏览器会把按钮的 click 取消掉
    // (以前就是「偶尔点了没反应」)，touchend 照样会来。preventDefault 掉免得再合成一次 click，两边都触发
    // 按钮用 closeLocalScroll，不用 closeByWheel：点按钮是有意的，没有残留滚轮要挡，
    // 设了静默期反而会让「点完马上往上滚」在 400ms 内没反应
    const closeBtn = v.querySelector('.ls-close');
    closeBtn.addEventListener('click', () => { shieldBars(); closeLocalScroll(s); }); // 输入栏出来后浏览器补的 click 不落到 ↵ 上 (见 30-mobile-input.js)
    // 手指在按钮上按下后滑动 (顺手翻历史) 不算点：松手时离按下的地方超过 10px 就不关
    // 平板：手指按着时外框变亮 (.press，v1.87.20，项目负责人 2026-12-06「CLI 模式下，在平板点击回到实时画面按钮，没有外面的一层白框」)：
    // 手机 (iPhone) 上按着时靠 button:hover 亮，安卓平板的 WebView 按着时不给 :hover，松手按钮就没了；对话模式的 (.ch-bottom) 一直加 .press。
    // 手机照旧 (项目负责人要手机保留原来的样子)
    let btnAt = null;
    closeBtn.addEventListener('touchstart', (e) => { const t = e.touches[0]; btnAt = t && { x: t.clientX, y: t.clientY }; if (LS_TABLET) closeBtn.classList.add('press'); }, { passive: true });
    closeBtn.addEventListener('touchcancel', () => closeBtn.classList.remove('press'), { passive: true });
    closeBtn.addEventListener('touchend', (e) => {
      closeBtn.classList.remove('press');
      const t = e.changedTouches[0];
      if (btnAt && t && Math.hypot(t.clientX - btnAt.x, t.clientY - btnAt.y) > 10) return;
      e.preventDefault(); shieldBars(); closeLocalScroll(s);
    }, { passive: false });
    // 电脑：在最底下还往下滚 = 回到实时画面
    pre.addEventListener('wheel', (e) => {
      if (e.deltaY > 0 && atBottom(pre)) { e.preventDefault(); closeByWheel(s); return; }
      // 打开它的那一串滚轮还在接着滚：浏览器还锁在终端上，交给它历史视图不动，自己滚。
      // 横着滚 (超宽的表格) 、Ctrl + 滚轮 (缩放) 照旧交给浏览器
      if (!inWheelSeq() || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      s.lsWheelAt = performance.now();
      e.preventDefault();
      pre.scrollTop += e.deltaY * (e.deltaMode === 1 ? lh : e.deltaMode === 2 ? pre.clientHeight : 1);
    }, { passive: false });
    // 电脑：选中文字松开鼠标就自动复制 (同终端里 tmux 开鼠标后的选中即复制)
    pre.addEventListener('mouseup', (e) => {
      if (e.button !== 0) return;
      setTimeout(async () => { // 等浏览器把选区定下来 (双击选词、三击选行)
        const sel = getSelection();
        if (!sel?.rangeCount || sel.isCollapsed || !pre.contains(sel.anchorNode) || !pre.contains(sel.focusNode)) return;
        const text = plainSel(sel);
        if (!text.trim()) return;
        const range = sel.getRangeAt(0).cloneRange();
        const ok = await copyText(text);
        // HTTP 下借用临时文本框复制会把选区清掉：选回来，还能接着按 Ctrl+C
        if (!sel.rangeCount || sel.isCollapsed) { sel.removeAllRanges(); sel.addRange(range); }
        fontToast(s, ok ? `已复制 ${text.length} 个字符` : '复制失败，请按 Ctrl+C 复制', 1200, v);
      });
    });
    // Ctrl+C / 右键复制：同上，去掉切长行插进去的换行
    pre.addEventListener('copy', (e) => {
      const sel = getSelection();
      if (!sel?.rangeCount || sel.isCollapsed || !e.clipboardData) return;
      e.clipboardData.setData('text/plain', plainSel(sel));
      e.preventDefault();
    });
    // 手机：已经在最底下时再往上推 = 回到实时画面。
    // 判据用「松手时还在最底下」，不看按下那一刻 —— 以前按下时只要差几像素（惯性还在滚、前面的历史刚补上来）
    // 就不认，推得再多也关不掉，看着就是「偶尔点了/推了没反应」
    let startY = 0;
    pre.addEventListener('touchstart', (e) => { startY = e.touches[0].clientY; }, { passive: true });
    pre.addEventListener('touchend', (e) => {
      const dy = (e.changedTouches[0]?.clientY ?? startY) - startY;
      if (dy < -40 && atBottom(pre)) closeByWheel(s);
    });
  }

  // 手机：「回到实时画面」的高度由 CSS 定 (整条通栏 56px，见 style.css 的 @media (pointer: coarse))。
  // 以前这里按按键栏按钮的高度 (约 32px) 设，手指够不准；高度统一交给 CSS 后不用再量，也不再需要 mkeyH

  // 历史视图打开时把输入栏 (电脑输入框 / 手机输入栏) 藏起来，多出来的地方给历史视图
  // 手机：输入栏不是一下子消失 (以前 display: none，历史视图底下突然长出一截，看着卡一下)，而是 0.2 秒往下滑出屏幕，
  // 历史视图的下边跟着往下伸 (输入栏高度收到 0、里面的东西贴着上边，被屏幕底边挡住 = 看着是整条往下滑走)。
  // 关的时候直接出来：输入栏一点点长回来，终端每一帧都要跟着重排、给远端发改大小
  let barAnim = null;
  function syncLsBars() {
    // 对话显示着时终端 (连同里面的历史视图) 藏着：不算开着，输入栏照常显示
    const app = $('#app'), open = !!(active?.scrollView && !active.chatView), bar = $('#mobileBar');
    if (barAnim) { barAnim.cancel(); barAnim = null; bar.style.overflow = bar.style.boxSizing = ''; }
    if (open && !app.classList.contains('ls-open') && !bar.classList.contains('hidden') && bar.offsetHeight && bar.animate
      && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const cs = getComputedStyle(bar);
      Object.assign(bar.style, { overflow: 'hidden', boxSizing: 'border-box' });
      const a = barAnim = bar.animate([
        { height: bar.offsetHeight + 'px', paddingBottom: cs.paddingBottom, borderTopWidth: cs.borderTopWidth },
        { height: '0px', paddingBottom: '0px', borderTopWidth: '0px' },
      ], { duration: 200, easing: 'cubic-bezier(.2,.6,.3,1)', fill: 'forwards' });
      a.onfinish = () => { if (barAnim !== a) return; barAnim = null; app.classList.add('ls-open'); a.cancel(); bar.style.overflow = bar.style.boxSizing = ''; };
      return;
    }
    app.classList.toggle('ls-open', open);
  }

  const atBottom = (el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 2;

  // 手指一开始是在终端上滑的，这一次滑动剩下的滚轮事件继续滚历史视图
  function scrollViewWheel(s, deltaY) {
    const pre = s.scrollView.querySelector('.ls-body');
    if (deltaY > 0 && atBottom(pre)) return closeByWheel(s);
    pre.scrollTop += Math.sign(deltaY) * 3 * s.lsLine;
  }

  function closeByWheel(s) {
    s.lsWheelUntil = Date.now() + LS_WHEEL_QUIET;
    closeLocalScroll(s);
  }

  function closeLocalScroll(s) {
    if (!s.scrollView) return;
    s.scrollView.remove();
    s.scrollView = null;
    // 回到实时画面：终端自己的滚动区也回到最底下 (历史视图的最后一屏就是它的最底下；滚动区被滚上去过的话，
    // 以前关了历史视图右下角还留着一个「回到实时画面」)
    scrollTermToBottom(s);
    syncLsBars();
    if (s === active) focusTerm(s);
  }

  // 历史视图打开时 Esc 只用来返回，不发给终端 (免得打断 Claude Code)
  window.addEventListener('keydown', (e) => {
    if (!active?.scrollView || document.querySelector('.overlay:not(.hidden):not(.tab-away)')) return;
    if (e.target.closest?.('.tsearch')) return; // 在搜索框里按的 (Esc 关搜索框，见 58-term-search.js)
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeLocalScroll(active);
      return;
    }
    // Ctrl+End / End = 回到实时画面 (以前只把历史视图滚到底，还要再往下滚一下才回去)；已经在最底下再按 PageDown 也是，同滚轮
    const inInput = e.target.closest?.('input, textarea, [contenteditable]');
    const pre = active.scrollView.querySelector('.ls-body');
    if ((e.key === 'End' && !e.shiftKey && (e.ctrlKey || !inInput)) || (e.key === 'PageDown' && !inInput && atBottom(pre))) {
      e.preventDefault();
      e.stopPropagation();
      closeLocalScroll(active);
      return;
    }
    // 输入框藏起来了，焦点不在任何输入框上时直接打字：回到实时画面，焦点回到输入框，这个字照常打进去
    const typing = !e.ctrlKey && !e.metaKey && !e.altKey && (e.key.length === 1 || e.key === 'Enter' || e.key === 'Backspace');
    if (typing && !inInput) closeLocalScroll(active);
  }, true);
