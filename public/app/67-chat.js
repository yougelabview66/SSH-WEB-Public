  // ------------------------------------------------------------ 对话模式 (v1.86.0)
  // Agent 照样在终端里跑，这个标签的终端换成聊天界面 (服务端读 Agent 的会话文件，见 lib/session/chat.js)：
  // 你说的话、回复 (Markdown)、思考、用的工具 (命令、输出、改动)、斜杠命令、压缩、打断……，往上翻整段对话 (不限行数)。
  // 输入照样用下方输入栏 (手机的按键栏 + 输入框、电脑的输入框，和 CLI 模式一模一样，v1.86.1 起；项目负责人 2026-11-28
  // 「输入框到上方的按钮这些都参考 Cli 模式，不要变动」)，发出去的话先显示一条「已发送」(chatSent)；空输入框打 / 进命令模式时
  // 终端藏着看不到 Agent 的命令列表，对话最下面跟着显示终端画面。要你选的时候从终端屏幕上读出选项做成按钮，
  // 读不出来的显示终端画面 + 方向键 / 回车 / Esc。往上翻着 = 历史画面：下方输入栏藏起来、右下角「回到实时画面」(同 CLI 模式，见 chatHistOn)。
  // 没有顶上那条 (v1.86.2 起去掉，项目负责人「对话模式的顶部栏去掉」)：看原样的终端用「⇄ CLI」/ 连按两下 Alt，模式用 Shift+Tab (同 CLI 模式)。
  // 对话模式下终端藏在后面、尺寸不动 (10-session.js 的 fit 外面那层)：手机弹 / 收输入法只是网页变矮，终端不改行数、Agent 不重画。
  // 开关：「⋯ 更多 → 对话模式」，这台设备上所有标签一起开 / 关，记在这台设备的浏览器里 (sshweb.chatMode)，各台设备各用各的
  // (v1.86.32 起，项目负责人 2026-11-29「对话模式记忆还是保存在设备端，这样我可以不同设备使用不同的模式」；v1.86.21 ~ 1.86.31 记在服务端、
  // 所有设备共用，v1.86.2 ~ 1.86.20 也是各记各的)。服务端记一份最近选的，只给从没选过的设备 (新的浏览器、清过数据) 当一开始的样子 (chatServerMode)。
  // 有设备用对话模式看过的标签，没人看以后服务端还接着读一阵 (见 lib/session/chat.js 的 chatWanted)：点推送 / 回到前台时只补没收到的
  // 没有 Agent 在跑 (还没启动、退出了) 时显示终端，左下角一个小条；Agent 起来了自动换成对话
  const CHAT_KEY = 'sshweb.chatMode';
  let chatLocal = false; // 这台设备选过 (浏览器里记着)：服务端记的不管
  let chatSwapAt = 0; // 自己切模式 (Alt+Z、菜单) 的时间：换上来的那边淡入 (见 chatSync)
  let chatOn = (() => {
    try {
      const v = localStorage.getItem(CHAT_KEY);
      if (v != null) { chatLocal = true; return v === '1'; }
      // v1.86.0 ~ 1.86.1 按标签记的：这台设备上开过的就当开着
      const old = JSON.parse(localStorage.getItem('sshweb.chatModes') || '{}');
      localStorage.removeItem('sshweb.chatModes');
      const on = Object.values(old).some((x) => x === true);
      if (on) { localStorage.setItem(CHAT_KEY, '1'); chatLocal = true; }
      return on;
    } catch { return false; }
  })();
  const CHAT_FIRST = 300; // 一次最多画这么多条 (更早的往上翻再画)
  // 你说的话气泡左边的复制按钮 (项目负责人 2026-11-28「气泡左边快速复制按钮，像其他 agent 一样」)：两个叠起来的方框，复制了换成 ✓
  const CH_ICON_COPY = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';
  const CH_ICON_OK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  const CH_UCOPY = `<button type="button" class="ch-ucopy" data-a="ucopy" title="复制这句话" aria-label="复制">${CH_ICON_COPY}</button>`;

  function chatApply(s) {
    s.chatMode = chatOn;
    s.chatPeek = false;
    if (chatOn) chatAsk(s);
    else {
      chatQDrop(s);
      send(s, { type: 'chat', on: false });
      // 手里的对话留着 (界面拆掉)：10 分钟内再打开直接画出来，服务端只补这之间新加的 (见 chatAsk；以前扔掉了，再打开要等服务端整份重发)
      s.chatOffAt = Date.now(); s.chatLoading = 0;
      s.chatEl?.remove(); s.chatEl = null; s.chatHist = false;
      s.chatImgs = null; // 点开看过的图片不留 (再打开变回「点开看」)
    }
    chatSync(s);
  }
  // 叫服务端开始读这个标签的对话 (项目负责人「从 cli 模式切换到对话模式要好久」，v1.86.13)：现在看着的标签马上叫，别的排队一个个叫
  // (前一个有了回话、或等了 5 秒，再叫下一个)，排着的切过去了马上叫。以前所有标签一起叫，服务端一起去主机读会话文件，
  // 慢的线路上大家抢，看着的这个也要等别的读完 (每秒 400KB 的线路、4 个标签测出来 11 秒)
  const chatQ = [];
  let chatQT = 0;
  function chatAsk(s) {
    if (s.chatOffAt && Date.now() - s.chatOffAt > 10 * 60e3) s.chat = null; // 关了很久：手里的旧了 (服务端也扔了，见 lib/session/chat.js 的 chatPark)，从头要
    s.chatOffAt = 0;
    if (!chatQ.includes(s)) chatQ.push(s);
    if (s === active) chatAskNow(s); else chatQNext();
  }
  function chatAskNow(s) {
    chatQDrop(s);
    if (!s.chatMode || s.closed || s.ws?.readyState !== WebSocket.OPEN) return false; // 没连上：连上时 (chatAttached) 再叫
    s.chatLoading = Date.now();
    send(s, { type: 'chat', on: true, ...(s.chat?.fk && { fk: s.chat.fk, v: s.chat.v || 0 }) });
    chatChip(s);
    return true;
  }
  function chatQNext() {
    clearTimeout(chatQT); chatQT = 0;
    if (!chatQ.length) return;
    const waiting = () => sessions.find((x) => x.chatLoading && Date.now() - x.chatLoading < 5000);
    if (!waiting()) while (chatQ.length && !chatAskNow(chatQ[0]));
    const w = waiting(); // 还有排着的：等着的那个一直没回话，5 秒后也叫下一个
    if (chatQ.length && w) chatQT = setTimeout(chatQNext, 5020 - (Date.now() - w.chatLoading));
  }
  function chatQDrop(s) { const i = chatQ.indexOf(s); if (i >= 0) chatQ.splice(i, 1); }
  // 切到这个标签 (17-tabs.js 的 activate)：还排着就马上叫
  function chatOnActive(s) { if (s.chatMode && chatQ.includes(s)) chatAskNow(s); for (const x of sessions) chatFocusReport(x); if (chatAt && chatAt.s !== s) chatAtSync(); }
  // ---- 焦点 (项目负责人 2026-11-29「cli 有出现文字，输入框没有自动出文字」)：Claude Code 2.1.332 开着焦点上报 (?1004)，终端报了「失去焦点」
  // 就不猜下一句 (程序里 terminalFocus === 'blurred' 时 prompt suggestion 直接不做)。CLI 模式下焦点在终端上，所以有；对话模式下网页里的终端藏着、
  // 焦点在下方输入框，xterm 报了失去焦点，对话模式里就一直没有预测。显示着对话时终端自己的焦点进出不发 (10-session.js 的 onData)，
  // 改成按这个标签算：显示着对话、是看着的标签、页面在前台 = 获得焦点，不是 = 失去焦点 (和终端窗口一样：切到别的程序 / 别的标签就算离开)。
  // 只在程序开着焦点上报时发；Windows 主机不发 (ConPTY 把它当成按键，见 10-session.js)；终端显示着时 xterm 自己报
  let chatPageFocus = document.visibilityState === 'visible';
  function chatFocusReport(s) {
    if (!s || s.closed) return;
    if (!s.chatView || !s.term?.modes?.sendFocusMode || s.winHost || agentDoes(s, 'noFocusReport')) { s.chatFocus = undefined; return; }
    const want = s === active && chatPageFocus;
    if (s.chatFocus === want) return;
    s.chatFocus = want;
    send(s, { type: 'data', data: want ? '\x1b[I' : '\x1b[O', auto: true });
  }
  const chatPageFocusSet = (on) => { if (chatPageFocus === on) return; chatPageFocus = on; for (const x of sessions) chatFocusReport(x); };
  window.addEventListener('focus', () => chatPageFocusSet(document.visibilityState === 'visible'));
  window.addEventListener('blur', () => chatPageFocusSet(false));
  document.addEventListener('visibilitychange', () => chatPageFocusSet(document.visibilityState === 'visible'));
  // 回到前台、点推送切过来 (10-session.js 的 wakeTab)：连接看着还在就再说一次在看哪份、收到第几版 —— 服务端马上去主机读新的、只补之后的
  // (不等下一次定时去读；连接其实断了的话这句丢了也没关系，换上新连接时 chatAttached 会再说)
  function chatWake(s) {
    if (s?.chatMode && s.chat?.fk && !chatQ.includes(s) && s.ws?.readyState === WebSocket.OPEN) send(s, { type: 'chat', on: true, fk: s.chat.fk, v: s.chat.v || 0 });
  }
  // 记在这台设备上。自己点的也告诉服务端 (只给没选过的新设备当默认，别的设备不跟着变)；fromServer：没选过时照服务端记的，不用再报回去
  function setChatMode(on, fromServer) {
    chatOn = on; chatLocal = true;
    try { localStorage.setItem(CHAT_KEY, on ? '1' : '0'); } catch {}
    if (!fromServer) api('PUT', '/api/settings/chat', { on }).catch(() => {});
    // 看着的标签先 (先叫服务端读它，别的排在后面，见 chatAsk)
    for (const s of [active, ...sessions.filter((x) => x !== active)]) if (s && !s.closed && s.sid && !!s.chatMode !== on) chatApply(s);
    updateChatMenu();
  }
  // 「⋯ 更多 → 对话模式」：开着时打勾 (同菜单里别的开关：.on 的 ::after 画 ✓，见 style.css)
  function updateChatMenu() {
    const b = $('#btnChat');
    if (!b) return;
    b.classList.toggle('on', chatOn);
  }
  $('#btnChat')?.addEventListener('click', () => { chatSwapAt = performance.now(); setChatMode(!chatOn); });
  // Alt+Z (见 70-tabs-shortcuts.js)：换模式，在看着的标签中间提示一下现在是哪个
  function chatToggleMode() {
    chatSwapAt = performance.now();
    setChatMode(!chatOn);
    setTimeout(() => { if (active) fontToast(active, chatOn ? '对话模式 · Alt+Z 切回 CLI' : 'CLI 模式 · Alt+Z 切回对话', 1200); }, 60); // 换好了再写 (写在显示着的那边)
  }
  // 服务端记的开关 (/api/settings、连上时 attached 带的，最近哪台设备选的)：这台设备从没选过才照它 (然后记在这台设备上)，选过的不管
  function chatServerMode(v) {
    if (chatLocal || typeof v !== 'boolean') return;
    setChatMode(v, true);
  }

  // 连上 (attached) 了：开着对话模式就告诉服务端 (断线重连后也要再说一次)。手里已经有对话 (重连、切回前台)：带上是哪一份 (fk)、
  // 收到第几版 (v)，服务端只补之后新加 / 改过的，不整个重发、重画 (以前每次重连都重发最近 300 条、跳回最底下，往上翻读进来的更早的也没了)
  // hint：服务端说这个标签里有 Agent 在跑 (见 lib/session/chat.js 的 chatHint)。手里还没有对话 (刚打开 / 刷新页面、关了很久再开) 时先记下，
  // 马上显示对话的样子、等对话读来；以前先显示终端，别的设备在用时还闪一下「正在…上使用」，对话读来了才换过去
  // (项目负责人 2026-11-28「断联之后重连，还是会先跳 cli 出现主机占用的弹窗以后又迅速变回对话模式」)
  function chatAttached(s, hint) {
    s.chatMode = chatOn;
    // 往上翻要了更早的 (chat-more) 还没回话就断了：回话不会再来了，连回来再要一次 (服务端回过话以后，见 chatOnMsg)。
    // 以前「正在读」一直记着，往上翻再也不读，要刷新页面 (v1.87.1)
    if (s.chat?.loadingOlder) { s.chat.loadingOlder = false; s.chat.olderRetry = true; }
    if (s.chatMode && hint?.live && !s.chat?.conv) (s.chat ||= { items: [], byId: new Map(), queue: new Map(), conv: null, more: false, none: '', pending: [], open: new Set() }).conv = { ...hint, hint: true };
    if (s.chatMode) chatAsk(s); // 排队叫 (见上面)
    chatSync(s);
    if (s === active) updateChatMenu();
  }

  // ---- 服务端的消息 (格式见 lib/session/chat.js)
  function chatOnMsg(s, m) {
    if (!s.chatMode) return;
    if (s.chatLoading) { s.chatLoading = 0; chatQNext(); } // 服务端回话了：叫下一个
    const c = s.chat ||= { items: [], byId: new Map(), queue: new Map(), conv: null, more: false, none: '', pending: [], open: new Set() };
    if (m.reset) {
      const same = c.conv && m.conv && c.conv.sid === m.conv.sid && c.conv.agent === m.conv.agent && c.conv.file === m.conv.file;
      // 还是同一个对话 (服务端重读了一遍：服务重启、读的那份扔掉了)：当成补来的，不整个重画 —— 看到哪里还停在哪里、往上翻读进来的还在
      // (项目负责人「在历史画面滑动手，有时候会自动跳回到实时画面」)
      if (same && c.items.length) { c.queue = new Map(); m = { ...m, reset: false, more: undefined }; }
    }
    if (m.reset) {
      const same = c.conv && m.conv && c.conv.sid === m.conv.sid && c.conv.agent === m.conv.agent && c.conv.file === m.conv.file;
      c.items = []; c.byId = new Map(); c.queue = new Map(); c.more = !!m.more; c.loadingOlder = false;
      if (!same) { s.chatKeep = false; c.open = new Set(); c.found = null; c.olderRetry = false; s.chatImgs = null; } // 换了对话：点开看过的图片也不留
      c.conv = m.conv; c.none = '';
      for (const it of m.items || []) chatPut(c, it);
      if (s.chatEl) chatRenderAll(s);
    }
    if (m.fk) c.fk = m.fk;
    if (Number.isInteger(m.v)) c.v = m.v;
    if (m.conv && !m.reset) { const was = c.conv?.live; c.conv = m.conv; if (m.conv.live && !was) s.chatKeep = false; }
    if ('none' in m) c.none = m.none || '';
    if (m.none && c.conv?.hint) c.conv = null; // 连上时说的 Agent 在跑 (chatAttached) 对不上：没有对话可看，换回终端
    if (m.items && !m.reset) {
      const atEnd = !s.chatHist;
      for (const it of m.items) {
        if (it.k === 'queue') { if (!it.gone && !c.queue.has(it.id)) chatDropPending(s, it.t); chatPut(c, it); continue; } // 排队的：画在最下面 (chatRefreshLive)
        const old = c.byId.get(it.id), isNew = !old;
        if (old && JSON.stringify(old) === JSON.stringify(it)) continue; // 没变 (服务端整份重发的)：不重画 —— 手机上几百条重画一遍要好一阵
        chatPut(c, it); if (s.chatEl) chatRenderItem(s, it, isNew); if (isNew && it.k === 'user') chatDropPending(s, it.t); if (isNew && it.mine) chatDropPending(s, '!' + (it.cmd || '')); // 你执行的命令 (「!」开头发的)
      }
      if (s.chatStream && s.chatView) chatScan(s); // 正在写的那段记进来了：马上再看一次 (对上了就不显示了，不和正式的那条同时显示)
      if (s.chatEl) { if (atEnd) chatTrim(s); chatRefreshLive(s); if (atEnd) chatKeepBottom(s); }
    }
    if (m.older) {
      c.loadingOlder = false; c.olderRetry = false;
      c.more = !!m.more;
      const fresh = m.older.filter((it) => !c.byId.has(it.id) && it.k !== 'queue');
      for (const it of fresh) c.byId.set(it.id, it);
      c.items = [...fresh, ...c.items];
      if (s.chatEl) {
        // 前面还有没画的 (只画了最近的、或者收过，见 chatTrim)：接在没画的那段前面，往上翻时再画。别的网页要的也会送来 (服务端读完发给所有在看的)，
        // 以前照样画在最上面，和没画的那段次序乱了、往上翻时还会再画一遍
        if (s.chatShownFrom > 0) s.chatShownFrom += fresh.length;
        else chatPrepend(s, fresh, s.chatFind?.wait != null);
        chatFindOlder(s, fresh); // 在找的时候读的：马上接上接着找
      }
    }
    // 断线前要的更早的没回话：服务端回话了，还在往上翻 / 在找就再要一次 (见 chatAttached)；回到实时画面了不要，往上翻时再要
    if (c.olderRetry && !c.loadingOlder && s.ws?.readyState === WebSocket.OPEN) {
      c.olderRetry = false;
      if (c.more && s.chatEl && s.chatFind?.wait != null) chatAskOlder(s); // 在找 (找的时候全都画出来了)
      else if (c.more && s.chatEl && s.chatHist) chatLoadOlder(s); // 往上翻着：内存里还有没画的先画
    }
    if (s.chatEl) chatRefreshLive(s);
    chatSync(s);
  }
  function chatPut(c, it) {
    // 排队的话 (Claude Code 的 queue-operation，见 lib/agents/claude.js)：不进列表，还在排的记在 c.queue，发出去了 (gone) 去掉
    if (it.k === 'queue') {
      if (it.gone) c.queue.delete(it.id); else c.queue.set(it.id, { ...c.queue.get(it.id), ...it });
      if (!(c.qhist ||= []).includes(it.t)) { c.qhist.push(it.t); if (c.qhist.length > 10) c.qhist.shift(); } // 排过队的 (按 Esc 拿回输入框时认，见 chatTakeBack)
      return;
    }
    if (c.byId.has(it.id)) { const i = c.items.findIndex((x) => x.id === it.id); if (i >= 0) c.items[i] = it; }
    else c.items.push(it);
    c.byId.set(it.id, it);
  }
  // Agent 的状态变了 (运行中 / 待选择 / 完成)
  function chatOnState(s) {
    // 排队中的那几条 (发的时候 Agent 在干活)：它停下来了还没进对话记录，按平常的算
    if (s.srvState?.cls !== 'run') for (const p of s.chat?.pending || []) if (p.queued) chatPendingTimer(s, p);
    if (s.chatView) { chatRefreshLive(s); chatScanSoon(s); const last = $('.ch-items', s.chatEl)?.lastElementChild; if (last) chatFoldTurn(s, last); }
  }

  // ---- 显示对话还是终端
  const chatWanted = (s) => !!(s.chatMode && s.chat?.conv && !s.chatPeek && (s.chat.conv.live || s.chatKeep));
  function chatSync(s) {
    const want = chatWanted(s);
    if (want === !!s.chatView) return chatChip(s);
    s.chatView = want;
    chatChip(s);
    setTimeout(() => chatFocusReport(s), 0); // 换完了 (焦点挪到下方输入框 / 终端) 再报
    // 对话放在终端框旁边 (不放进去：终端框上挂着滑动、长按、滚轮开历史画面、点一下弹键盘这些)，显示对话时终端框整个藏起来
    // (display: none：xterm 自己停下不画，输出照样收)；右下角的连接状态挪到对话里
    const wasFocus = s.box.contains(document.activeElement);
    if (want) {
      // 终端里开着 / 正在取历史视图 (CLI 历史画面)：关掉。终端要藏起来，历史视图留着也看不到，下方输入栏却一直藏着
      // (项目负责人 2026-11-29「进入历史画面再返回，出现输入框都不见」)
      cancelHistoryWait(s);
      if (s.scrollView) closeLocalScroll(s);
      chatBuild(s);
      s.chatEl.classList.remove('hidden');
      s.box.classList.add('chat-hide');
      chatSyncSize(s); // 别的设备在用：藏着的终端照它的行列排 (见 42-owner.js)
      if (s.reconnectBtn) $('.ch-main', s.chatEl).appendChild(s.reconnectBtn);
      chatRenderAll(s);
      // 状态栏马上画上 (手里记着的 / 现在读到的)：以前要等 Agent 下一次往终端里写东西才读，它闲着时关了再开对话模式就一直没有
      chatStatusSync(s, chatAgent(s.chat?.conv?.agent)); chatScanSoon(s);
      if (active === s && wasFocus) chatFocus(s); // 光标在终端里 (连按两下 Alt 切过去的)：终端藏起来了，回到下方输入框
    } else {
      s.chatEl?.classList.add('hidden');
      s.box.classList.remove('chat-hide');
      if (s.reconnectBtn && s.reconnectBtn.parentNode !== s.box) s.box.appendChild(s.reconnectBtn);
      // 回到终端：按现在的大小排一次 (对话模式下没改过行数)
      if (active === s) requestAnimationFrame(() => { if (!s.chatView && active === s && !s.scrollView) { s.fit.fit(); s.term.refresh(0, s.term.rows - 1); } });
    }
    // 自己切的 (Alt+Z、菜单「对话模式」，1.5 秒内)：换上来的那边淡入一下 (v1.86.49，项目负责人「alt+z 切换的时候能加上动画效果吗？」)。
    // 只动看着的标签；切到对话时对话还没读来，等读来了换上去也算 (1.5 秒内)
    if (active === s && performance.now() - (chatSwapAt || -1e9) < 1500) {
      const el = want ? s.chatEl : s.box;
      el.classList.remove('ch-swapin'); void el.offsetWidth; el.classList.add('ch-swapin');
      clearTimeout(el._swapT); el._swapT = setTimeout(() => el.classList.remove('ch-swapin'), 300);
    }
    if (active === s) chatAppClass();
  }
  // ---- 消息预测 (项目负责人 2026-11-28「对话模式的输入框增加消息预测功能，cli 输入框是有显示的」)：Claude Code 在它的输入框里用淡色字写着
  // 猜你下一句要说的 (见 09-agents.js 的 suggest)，终端藏着看不到 —— 下方输入框空着时提示字换成它 (后面写「Tab 填入」)，
  // 空着时按 Tab (电脑上 → 也行，同 Claude Code；手机按键栏的 Tab) 填进下方输入框，改了再发 (不发给终端)
  function chatSuggestFor(s) { return s?.chatView && !s.chatPeek && !s.chatHist && !s.chatWait ? s.chatSuggest || '' : ''; }
  function chatSuggestSync() {
    const sg = chatSuggestFor(active);
    mInput.dataset.ph0 ??= mInput.dataset.placeholder; // 原来的提示字
    const ph = sg ? `${sg} · Tab 填入` : mInput.dataset.ph0;
    if (mInput.dataset.placeholder !== ph) mInput.dataset.placeholder = ph;
    fitPlaceholder();
  }
  // 输入框空着、有预测：返回它 (填进去)
  function chatSuggestTake(s) {
    const sg = chatSuggestFor(s);
    if (!sg || inputLocked(s)) return '';
    s.chatSuggest = '';
    chatSuggestSync();
    return sg;
  }
  // ---- @ 文件 (项目负责人 2026-11-29 要做：CLI 里打 @ 会列出文件，对话模式里打 @ 什么都没有 —— 下方输入框的字回车才发给它，它的列表出不来)：
  // 下方输入框里光标前面是「@几个字」(前面是开头或空格) 时，对话最下面列出项目里名字对得上的文件 (项目目录和右边栏一样，见 66-right-bar.js 的 projInfo；
  // 全部文件 git ls-files / find，服务端记 2 分钟)，点一个填成「@路径 」(相对它干活的目录，不在里面就写全路径；有空格的加引号)，回车发出去它照样认。
  // 电脑上 ↑ ↓ 挪、回车 / Tab 填、Esc 收起 (见 35-desk-input.js 的 keydown)
  let chatAt = null; // { s, q, from, to, list: [{ p, name, dir }], cur }
  const chatAtFiles = new Map(); // sid → { at, dir, root, files, loading, err }
  async function chatAtLoad(s) {
    let f = chatAtFiles.get(s.sid);
    if (f && (f.loading || Date.now() - f.at < 120000)) return;
    f = { at: Date.now(), loading: true, files: [], dir: '', root: '' };
    chatAtFiles.set(s.sid, f);
    try {
      const info = await projInfo(s);
      const r = await api('POST', '/api/project/files', { sid: s.sid, root: info.root, isGit: info.isGit });
      Object.assign(f, { dir: String(info.dir || ''), root: String(info.root || ''), files: r.files || [] });
    } catch (e) { f.err = e.message || String(e); }
    f.loading = false; f.at = Date.now();
    if (chatAt?.s === s) chatAtSync();
  }
  // 现在的输入框和光标前面的字
  function chatAtInput() {
    if (isTouch) { const v = mText(); return { el: 'mob', text: v, caret: Math.max(0, (mInput.selectionStart ?? v.length + 1) - 1) }; }
    return { el: 'desk', text: dInput.value, caret: dInput.selectionStart ?? dInput.value.length };
  }
  function chatAtSync() {
    const s = active;
    const close = () => { if (chatAt) { const o = chatAt.s; chatAt = null; if (o) chatRefreshLive(o); } };
    if (!s?.chatView || !s.chat?.conv?.live || cmdMode || s.chatWait || inputLocked(s)) return close();
    const { el, text, caret } = chatAtInput();
    const m = /(?:^|\s)@("?)([^\s@"]*)$/.exec(text.slice(0, caret));
    if (!m) return close();
    const q = m[2].toLowerCase(), from = caret - m[2].length - m[1].length - 1;
    const f = chatAtFiles.get(s.sid);
    if (!f || (!f.loading && Date.now() - f.at >= 120000)) chatAtLoad(s);
    const files = f?.files || [];
    // 名字里有 > 路径里有；名字开头对上的、路径短的排前面；最多 30 个
    const hit = [];
    for (const p of files) {
      const lp = p.toLowerCase(), name = lp.slice(lp.lastIndexOf('/') + 1);
      const sc = !q ? (p.split('/').length * 100 + p.length) : name.startsWith(q) ? p.length : name.includes(q) ? 1000 + p.length : lp.includes(q) ? 2000 + p.length : -1;
      if (sc >= 0) hit.push([sc, p]);
    }
    hit.sort((a, b) => a[0] - b[0]);
    const list = hit.slice(0, 30).map(([, p]) => { const i = p.lastIndexOf('/'); return { p, name: p.slice(i + 1), dir: i >= 0 ? p.slice(0, i + 1) : '' }; });
    const keep = chatAt?.s === s && chatAt.q === q ? chatAt.cur : 0;
    chatAt = { s, el, q, from, to: caret, list, cur: Math.min(keep, Math.max(0, list.length - 1)), loading: !!f?.loading || !f, err: f?.err || '', total: hit.length };
    chatRefreshLive(s);
  }
  // 路径怎么写：相对它干活的目录 (项目目录就是它的目录时就是 git ls-files 列出来的)，不在里面就写全路径
  function chatAtPath(s, p) {
    const f = chatAtFiles.get(s.sid) || {};
    const root = String(f.root || '').replace(/\/+$/, ''), dir = String(f.dir || '').replace(/\/+$/, '');
    const abs = root ? `${root}/${p}` : p;
    let out = p;
    if (dir && dir !== '.' && dir !== root) out = abs.startsWith(dir + '/') ? abs.slice(dir.length + 1) : abs.replace(/^\/([A-Za-z]:)/, '$1');
    return /\s/.test(out) ? `"${out}"` : out;
  }
  function chatAtPick(i) {
    const a = chatAt, it = a?.list[i];
    if (!it) return;
    const ins = '@' + chatAtPath(a.s, it.p) + ' ';
    const { text } = chatAtInput();
    const next = text.slice(0, a.from) + ins + text.slice(a.to), at = a.from + ins.length;
    chatAt = null;
    if (a.el === 'mob') { setMobileText(next, at); mInput.focus(); }
    else { dInput.value = next; dInput.setSelectionRange(at, at); if (active) active.draft = next; autosizeDesk(); dInput.focus(); }
    chatRefreshLive(a.s);
  }
  // 电脑上：列表开着时 ↑ ↓ 挪、回车 / Tab 填、Esc 收起；返回 true = 处理了
  function chatAtKey(e) {
    if (!chatAt || chatAt.s !== active || !chatAt.list.length || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { chatAt.cur = (chatAt.cur + (e.key === 'ArrowDown' ? 1 : -1) + chatAt.list.length) % chatAt.list.length; chatRefreshLive(active); return true; }
    if (e.key === 'Enter' || e.key === 'Tab') { chatAtPick(chatAt.cur); return true; }
    if (e.key === 'Escape') { const o = chatAt.s; chatAt = null; chatRefreshLive(o); return true; }
    return false;
  }
  function chatAppClass() {
    chatSuggestSync();
    $('#app').classList.toggle('chat-on', !!active?.chatView);
    $('#app').classList.toggle('chat-hist', !!(active?.chatView && active.chatHist)); // 往上翻着：下方输入栏藏起来 (同 CLI 模式的历史画面，style.css)
    updateMobileBar();
  }
  // 连接状态按钮放哪 (10-session.js 的 showReconnect)：对话显示着时放在对话里
  const chatMainEl = (s) => (s.chatView && s.chatEl ? $('.ch-main', s.chatEl) : null);
  // 光标切到终端里直接打字 (手机「⇄ CLI」、电脑连按两下 Alt，见 30-mobile-input.js / 70-tabs-shortcuts.js)：对话显示着时先换成终端
  // (终端藏着打不进去)；光标回到下方输入框时换回对话 (同 CLI 模式切回下方输入框)
  function chatPeekTerm(s) {
    if (!s?.chatView) return;
    s.chatPeek = 'direct';
    chatSync(s);
  }
  for (const el of [dInput, mInput]) el.addEventListener('focus', () => { if (active?.chatPeek === 'direct') { active.chatPeek = false; chatSync(active); } });
  // 电脑上焦点不在输入框里时按键 (同 CLI 模式历史画面里的，见 55-local-scroll.js)：
  //  - 往上翻着 (下方输入框藏着)：Esc / End (已经在最底下再按 PageDown 也是) 回到实时画面，光标回到下方输入框；直接打字也回去，这个字照常打进下方输入框
  //  - 关了下方输入框 (在终端里直接打字)：换成终端，这个键照常发出去
  window.addEventListener('keydown', (e) => {
    const s = active;
    if (isTouch || !s?.chatView || e.metaKey || e.isComposing) return;
    if (document.querySelector('.overlay:not(.hidden):not(.tab-away)') || e.target.closest?.('input, textarea, [contenteditable]')) return;
    if (s.chatHist && (e.key === 'Escape' || (e.key === 'End' && !e.shiftKey) || (e.key === 'PageDown' && !e.shiftKey && chatGap(s.chatScroll) < 4))) { e.preventDefault(); chatGoLive(s); focusTerm(s); return; } // PageDown：已经在最底下 (同 CLI)
    // 实时画面里按 Esc (焦点不在输入框里，比如刚点过对话)：照样打断 Agent (以前下方输入框开着时什么都不做)
    if (e.key === 'Escape' && deskOn && !e.ctrlKey && !e.altKey) { e.preventDefault(); if (!chatEsc(s) && !inputLocked(s)) send(s, { type: 'data', data: '\x1b' }); return; }
    if (e.ctrlKey || e.altKey || ((e.key === 'Enter' || e.key === ' ') && e.target.closest?.('button'))) return; // 焦点在按钮上按回车 / 空格是点它
    const seq = e.key.length === 1 ? e.key : { Enter: '\r', Backspace: '\x7f', Escape: '\x1b' }[e.key];
    if (!seq) return;
    if (deskOn) {
      if (!s.chatHist || !(e.key.length === 1 || e.key === 'Backspace')) return;
      chatGoLive(s);
      dInput.focus({ preventScroll: true }); // 焦点换过去了，这个字由浏览器打进下方输入框
      return;
    }
    if (s.chatHist) chatGoLive(s);
    e.preventDefault();
    chatPeekTerm(s);
    s.term.focus();
    if (!inputLocked(s)) send(s, { type: 'data', data: seq });
  }, true);
  // 终端左下角的小条：对话模式开着、现在显示的是终端时
  function chatChip(s) {
    const c = s.chat;
    let text = '', act = '';
    if (s.chatMode && !s.chatView) {
      if (s.chatPeek && c?.conv) { text = '💬 回到对话'; act = 'back'; }
      else if (c?.conv && !c.conv.live) { text = '💬 看刚才的对话'; act = 'keep'; }
      else if (s.chatLoading && !c?.conv) { text = '💬 正在读对话…'; act = 'wait'; } // 叫了服务端还没回话 (以前写「Agent 启动后显示对话」，看着像没认出来)
      else if (c?.none === 'no-file') { text = '💬 对话模式 · 没找到对话记录'; act = 'nofile'; }
      else if (c?.none !== 'offline') { text = '💬 对话模式 · Agent 启动后显示对话'; act = 'wait'; }
    }
    if (!text) { s.chatChipEl?.remove(); s.chatChipEl = null; return; }
    if (!s.chatChipEl) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chat-chip';
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true }); // 不当成滑动终端
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        const a = b.dataset.a;
        if (a === 'back') { s.chatPeek = false; chatSync(s); }
        else if (a === 'keep') { s.chatKeep = true; chatSync(s); }
        else if (a === 'nofile') fontToast(s, '没找到这个 Agent 的对话记录：装上钩子 (⋯ 更多 → 🔔 钩子通知) 后按钩子报的对话找，更准', 3500);
        else fontToast(s, '在终端里启动 Claude Code 等 Agent，就会换成对话界面', 2500);
      });
      s.box.appendChild(b);
      s.chatChipEl = b;
    }
    s.chatChipEl.textContent = text;
    s.chatChipEl.dataset.a = act;
  }

  // ---- 界面
  function chatBuild(s) {
    if (s.chatEl) return;
    const el = s.chatEl = document.createElement('div');
    el.className = 'chat hidden';
    // 没有顶上那条、没有自己的输入框：输入用下方输入栏 (同 CLI 模式)；搜索框打开时在最上面。
    // 别的设备在用也不提示、不锁 (v1.86.4，见 42-owner.js 的 isLocked)
    // 搜索框和 CLI 模式的 (.tsearch，见 58-term-search.js) 一个样子、一个位置：浮在上面正中间 (电脑上主机状态卡片在右上角，
    // 以前占满一整行，右边的按钮被卡片挡住；项目负责人「对话模式下点击搜索历史，出现的搜索框又被状态卡片挡住了，cli 模式下没有问题」)，手机上开着时卡片藏起来
    el.innerHTML = `<div class="ch-find tsearch hidden"><input type="search" placeholder="在对话里找…" enterkeyhint="search" spellcheck="false" autocomplete="off" autocapitalize="off"><span class="ch-find-n ts-info"></span>
        <button type="button" data-a="fprev" title="上一个">↑</button><button type="button" data-a="fnext" title="下一个">↓</button><button type="button" data-a="fclose" title="关闭" aria-label="关闭">×</button></div>
      <div class="ch-main"><div class="ch-scroll"><div class="ch-list"><div class="ch-more hidden">加载更早的…</div><div class="ch-items"></div><div class="ch-live"></div><div class="ch-pad"></div></div></div>
        <button type="button" class="ls-close ch-bottom hidden" data-a="bottom" title="滚到最新的对话">回到实时画面 ✕</button></div>
      <div class="ch-status hidden" data-a="stfold" title="Agent 的状态栏 (终端里它输入框下面那几行)：点一下只留第一行 / 全部显示"></div>`;
    s.box.after(el);
    const scroll = s.chatScroll = $('.ch-scroll', el);
    s.chatHist = false; s.chatTop = 0;
    scroll.addEventListener('scroll', () => {
      if (scroll.scrollTop !== s.chatSetTop) s.chatScrollAt = performance.now(); // 不是自己设的 (手指、惯性、回弹在动)，见 chatKeepBottom
      s.chatSetTop = -1;
      if (chatNearTop(scroll)) chatLoadOlder(s);
      chatOnScroll(s);
    }, { passive: true });
    // 对话区变矮 (手机弹输入法、输入框变高、窗口变小)：在实时画面 (最下面) 的还在最下面
    new ResizeObserver(() => { if (!s.chatHist && s.chatView) chatKeepBottom(s); }).observe(scroll);
    // 是不是自己在滑、往哪边 (见 chatOnScroll)：手指按着、刚松开 (惯性)、刚用过滚轮 / 按键 / 鼠标拖滚动条。
    // 往哪边 (chatIntent)：'older' = 往前看 (手指往下拖、滚轮往上、PageUp / ↑ / Home)，'newer' = 往新的看，'any' = 鼠标拖滚动条 / 搜索跳过去
    const touched = () => { s.chatUserAt = performance.now(); };
    // 鼠标只算按在滚动条上 (或两边空白处，都是滚动区自己)：点对话里的按钮、选项、折叠行不算 —— 以前点了列表界面的选项 (/release-notes 打开一个版本)，
    // 1.5 秒内打出一大段，对话区变高、浏览器挪了滚动位置，当成自己往上拖了，误进历史画面、下方输入栏藏起来 (v1.86.36)
    scroll.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse') { if (e.target !== scroll) return; s.chatIntent = 'any'; } touched(); }, { passive: true });
    scroll.addEventListener('wheel', (e) => { touched(); if (e.deltaY) s.chatIntent = e.deltaY < 0 ? 'older' : 'newer'; }, { passive: true });
    // 历史画面里在最底下还往下滚 = 回到实时画面 (见 chatWheelLive)：只在历史画面开着时挂上 (chatHistOn / chatHistOff)，要不是被动的 ——
    // 被动的监听浏览器不等网页先滚了，网页收到时已经滚到底，到底的那一下就当成了再滚的一下。实时画面里照旧都是被动的，不让滚动等网页
    s.chatWheelHist = (e) => chatWheelLive(s, e);
    // 在状态栏上滚滚轮：和在对话上滚一样 (往上滚进历史画面，往下滚回最新)；Shift + 滚轮 / 左右滚的照旧左右滚太长的状态栏
    // (v1.86.57，项目负责人「在状态栏滚动鼠标滚轮，也要能像在会话模式上面滑动滚轮一样能够进入历史画面」)
    $('.ch-status', el).addEventListener('wheel', (e) => {
      if (!e.deltaY || e.shiftKey || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      touched(); s.chatIntent = e.deltaY < 0 ? 'older' : 'newer';
      if (chatWheelLive(s, e)) return;
      scroll.scrollTop += e.deltaY * (e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? scroll.clientHeight : 1);
    }, { passive: false });
    scroll.addEventListener('keydown', (e) => {
      touched();
      if (/^(PageUp|ArrowUp|Home)$/.test(e.key)) s.chatIntent = 'older'; else if (/^(PageDown|ArrowDown|End| )$/.test(e.key)) s.chatIntent = 'newer';
    }, { passive: true });
    // 手指松开：松开后 1.5 秒内的惯性算自己滑的 —— 只算「回到实时画面」以后才按下的那一下 (按下得更早的，惯性剩下的那点不算，见 chatOnScroll)
    const released = () => { s.chatTouchOn = false; if ((s.chatTouchAt || 0) > (s.chatLiveAt || -1)) touched(); };
    scroll.addEventListener('touchstart', (e) => {
      s.chatTouchOn = true; s.chatTouchAt = performance.now(); s.chatIntent = null; s.chatTy = s.chatTy0 = e.touches[0]?.clientY; touched();
      // 按着的那条在手指松开前被换掉了 (Agent 干活时「执行过程」那一行、最下面在干活的那块一直在重画)：松开的事件只到它自己 (已经不在页面上，
      // 传不到这里)，以前一直当手指还按着 —— 新消息不再跟到底、点「回到实时画面」以后惯性又把它带回历史画面，看着像没反应
      // (项目负责人 2026-12-05 iPhone 上「有时候点回到实时画面又出现没响应的 bug，按钮有框选中，但是就是没有触发回到实时画面」)。在它自己身上也听着
      const tg = e.target;
      if (tg === scroll) return;
      const end = () => { tg.removeEventListener('touchend', end); tg.removeEventListener('touchcancel', end); if (!scroll.contains(tg)) released(); };
      tg.addEventListener('touchend', end, { passive: true }); tg.addEventListener('touchcancel', end, { passive: true });
    }, { passive: true });
    // (v1.86.82 ~ 98 手机长按气泡弹一个小「复制」，v1.86.99 去掉了：手机上气泡旁边的复制按钮一直显示，项目负责人「不用再做长按出现复制的功能」)
    scroll.addEventListener('touchmove', (e) => { // 手指最近一段往哪边挪 (中途换方向跟着换)
      const y = e.touches[0]?.clientY;
      if (y == null || s.chatTy == null) return;
      if (Math.abs(y - s.chatTy) > 6) { s.chatIntent = y > s.chatTy ? 'older' : 'newer'; s.chatTy = y; }
    }, { passive: true });
    for (const t of ['touchend', 'touchcancel']) scroll.addEventListener(t, released, { passive: true });
    // 历史画面滑到最底下先停着，已经在最底下再往上推一下才回到实时画面 (同 CLI 模式的历史画面，见 55-local-scroll.js；v1.87.0，
    // 项目负责人「cli 从历史画面一直往上滑，滑到底再滑一下才是实时画面……对话模式直接滑到底部就直接到实时画面了」)。
    // 同 CLI：看松手时还在不在最底下 (不看按下那一刻：惯性还在滚、差几像素时推多少都不认)
    scroll.addEventListener('touchend', (e) => {
      const y = e.changedTouches[0]?.clientY;
      if (s.chatHist && y != null && s.chatTy0 != null && y - s.chatTy0 < -40 && chatGap(scroll) < 4) chatGoLive(s);
    }, { passive: true });
    el.addEventListener('mousedown', (e) => { if (e.target.closest('.ch-bottom, .ch-status')) e.preventDefault(); }); // 不抢下方输入框的焦点
    // 「回到实时画面」手指 / 触控笔：同 CLI，按着外框变亮、抬起才回去 (惯性中兜底)，见下面的 chatBackHit (在整个页面最先看落点)。鼠标、键盘照旧走 click (chatClick)
    // 电脑：在对话里用鼠标选中文字 (拖动、双击选词、三击选一段)，松开就自动复制 (同 CLI 模式终端里、历史画面的选中即复制；
    // v1.86.48，项目负责人「鼠标选择文字自动复制功能在对话模式失效了」：以前对话里没接上)。在对话外面松开也算 (拖出去了)；
    // 只认选字的动作 (拖着选、双击选词、三击选一段)：单纯点一下不复制 (选完以后点折叠、按钮不会又复制一遍)；再选同一段照样复制
    // (v1.86.58；v1.86.48 ~ 1.86.57 是按下时已经选着的那段不复制，重新选同一段想再复制一次不行)。按钮上的字 (复制、展开全部…) 选不进来 (style.css 的 user-select)
    if (!isTouch) {
      let pressed = false, downX = 0, downY = 0, clicks = 0;
      el.addEventListener('mousedown', (e) => { if (e.button === 0) { pressed = true; downX = e.clientX; downY = e.clientY; clicks = e.detail; } }, true);
      const onUp = (e) => {
        if (!el.isConnected && s.chatEl !== el) return window.removeEventListener('mouseup', onUp, true); // 对话那块换掉了 (换了 Agent)：摘掉
        if (!pressed || e.button !== 0) return;
        pressed = false;
        if (clicks < 2 && Math.hypot(e.clientX - downX, e.clientY - downY) < 4) return; // 单纯点一下
        setTimeout(async () => { // 等浏览器把选区定下来
          const sel = getSelection(), node = (n) => (n?.nodeType === 3 ? n.parentElement : n);
          if (s.closed || !sel?.rangeCount || sel.isCollapsed || !el.contains(sel.anchorNode) || !el.contains(sel.focusNode) || node(sel.anchorNode)?.closest('.ch-find, input, textarea')) return;
          const text = sel.toString();
          if (!text.trim()) return;
          const range = sel.getRangeAt(0).cloneRange();
          const ok = await copyText(text);
          if (!sel.rangeCount || sel.isCollapsed) { sel.removeAllRanges(); sel.addRange(range); } // HTTP 下借临时文本框复制会清掉选区：选回来
          fontToast(s, ok ? `已复制 ${text.length} 个字符` : '复制失败，请按 Ctrl+C 复制', 1200);
        }, 0);
      };
      window.addEventListener('mouseup', onUp, true);
      (s.offs ||= []).push(() => window.removeEventListener('mouseup', onUp, true));
    }
    $('.ch-status', el).classList.toggle('fold', chatStatusFold());
    el.addEventListener('click', (e) => chatClick(s, e));
    $('.ch-find input', el).addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); chatFindGo(s, e.shiftKey ? 1 : -1); } // 回车往旧的找、Shift+回车往新的 (同 CLI 模式的搜索)
      if (e.key === 'Escape') { e.preventDefault(); chatFindClose(s); }
    });
    $('.ch-find input', el).addEventListener('input', () => { s.chatFind = null; $('.ch-find-n', el).textContent = ''; $('.ch-find', el).classList.remove('none'); });
    s.term.onWriteParsed(() => { if (s.chatView) chatScanSoon(s); });
  }

  // 整个列表重画 (换了对话、刚打开)：最后 CHAT_FIRST 条
  function chatRenderAll(s) {
    const c = s.chat, box = $('.ch-items', s.chatEl);
    box.textContent = '';
    s.chatPreQ = null; clearTimeout(s.chatPreT); // 等着接上的作废 (整个重画了)
    if (!c) return;
    const list = c.items.slice(-CHAT_FIRST);
    s.chatShownFrom = c.items.length - list.length;
    const frag = document.createDocumentFragment();
    for (const it of list) frag.appendChild(chatItemEl(s, it));
    box.appendChild(frag);
    chatFoldAll(s);
    $('.ch-more', s.chatEl).classList.toggle('hidden', !(c.more || s.chatShownFrom > 0));
    chatRefreshLive(s);
    requestAnimationFrame(() => chatToBottom(s));
  }
  function chatRenderItem(s, it, isNew) {
    const box = $('.ch-items', s.chatEl);
    const old = box.querySelector(`[data-id="${CSS.escape(it.id)}"]`);
    const el = chatItemEl(s, it);
    if (old) old.replaceWith(el);
    else if (isNew) box.appendChild(el);
    else return;
    if (it.k === 'done') chatFoldTurn(s, el); else chatFold(s, el); // 这一轮做完了 (用时)：中途插话分出来的前面几段也重新折
    // 你说的话 (干活中途插进来的也是)：前面那一段到这里就结束了，重新折一次 (插话的见 chatFold 的 turnLive)
    if (chatBound(it) && el.previousElementSibling) chatFoldTurn(s, el.previousElementSibling);
  }
  // ---- 执行过程折起来 (项目负责人「agent 执行过程的消息默认搞个大折叠，最后的回复就全部显示」)：
  // 一轮 = 你说的一句话 (或一条斜杠命令) 之后、下一句之前，一轮做完的「用时」也算结束。这一轮最后连着的几段回复照常显示 (最后的回复)，后面的用时 / 提示也照常；
  // 前面的工具、思考、中间说的话 (两条以上) 折成一行「执行过程 · N 个工具…」，点开看 (每轮各自记开没开)。还在干活的那一轮折着，那一行写现在在干什么。
  // 还在干活的那一轮整个折着 (说明也在里面，一条也折)：以前最后的说明先显示在折叠下面，接着用工具时又收进去，界面一会上移一会下移
  // (项目负责人「执行过程过程显示下方会突然出文字，之后又消失」)；做完了 (用时 / 不在运行了) 再把最后的回复放出来
  const chatIt = (s, el) => (el?.dataset?.id ? s.chat?.byId.get(el.dataset.id) : null);
  // 一轮从这些开始：你说的话、斜杠命令、你自己执行的命令 (bash 模式「!」，见 lib/agents/claude.js)
  const chatBound = (it) => !!it && (it.k === 'user' || (it.k === 'sys' && it.sub === 'cmd') || (it.k === 'tool' && it.mine));
  function chatFold(s, el) {
    if (!el?.parentElement || !s.chat) return;
    let a = el;
    if (chatBound(chatIt(s, a))) { a = a.nextElementSibling; if (!a) return; } // 是你说的话：管它后面那一轮
    else while (a.previousElementSibling && !chatBound(chatIt(s, a.previousElementSibling)) && chatIt(s, a.previousElementSibling)?.k !== 'done') a = a.previousElementSibling;
    const els = [];
    let end = null;
    for (let x = a; x; x = x.nextElementSibling) {
      if (chatBound(chatIt(s, x))) { end = x; break; }
      els.push(x);
      if (chatIt(s, x)?.k === 'done') { end = x; break; } // 一轮做完了
    }
    for (const x of els) if (x.classList.contains('ch-proc')) x.remove();
    const items = els.filter((x) => !x.classList.contains('ch-proc'));
    const live = !end && !!s.chat.conv?.live && chatBusy(s); // 还在干活的这一轮
    // 干活中途你插了一句 (steer，见 lib/agents/claude.js)：这一轮在那句话那里分成前后两段。插话后面接着干的还没做完时，
    // 前面那段也照样折成一行 (✓，能点开) 留着；整轮做完了 (后面有用时、有你新说的一句、不在运行了) 再跟做完的一轮一样不显示
    // (v1.86.69 ~ 98 一插话前面那段就整行不显示了，可这一轮还在干活：项目负责人「执行过程中显示就好了」)
    const endIt = chatIt(s, end), steerEnd = endIt?.k === 'user' && !!endIt.steer;
    let turnLive = !live && steerEnd && !!s.chat.conv?.live && chatBusy(s);
    for (let x = turnLive ? end.nextElementSibling : null; x; x = x.nextElementSibling) {
      const t = chatIt(s, x);
      if (t?.k === 'done' || (chatBound(t) && !t.steer)) { turnLive = false; break; }
    }
    const going = live || turnLive;
    let j = items.length, k = j;
    if (!going) {
      while (j > 0 && /^(done|sys)$/.test(chatIt(s, items[j - 1])?.k || '')) j--; // 最后的用时、提示
      k = j;
      while (j > 0 && chatIt(s, items[j - 1])?.k === 'text') j--; // 最后连着的几段回复
    }
    const proc = items.slice(0, j);
    for (const x of items) { x.classList.remove('in-proc', 'proc-hide', 'proc-gone', 'proc-keep'); delete x.dataset.pid; }
    // 这一轮不在干活了 (做完、按 Esc 打断了)：还没结果的工具 (被打断时会话文件里可能不写结果) 不再转圈，画成停了 (■)；在后台跑的子 Agent 照旧
    // (项目负责人「点击 esc agent 停止了，但是对话模式还是显示转圈」)
    let stopped = false;
    for (const x of items) {
      const it = chatIt(s, x);
      if (it?.k === 'tool') { const st = !going && it.st === 'run' && !it.bg; x.classList.toggle('stopped', st); stopped ||= st; }
      else if (it?.k === 'sys' && it.sub === 'stop') stopped = true; // 「已打断」
    }
    // 干活中：一轮整个折成一行「执行过程 · …」(说明也在里面，一条也折)；做完了：执行过程整行消失，只留最后的回复和用时
    // (v1.86.69，项目负责人 2026-12-02「你最终回复给我的消息就不要显示那个框，执行过程中显示就好了」，选了「做完后整行消失」；
    // 以前做完折成一行留在那里，点开看里面的工具、命令框 —— 截图反馈「最终回复不显示那个框」就是点开后的命令框)。
    // 只是藏起来 (proc-gone)，不从页面上删：v1.86.69 ~ 97 是删掉的，状态一时不是「运行中」(刷新页面、重连时状态还没到，
    // 服务重启后先报空闲) 时折一下，还在干活那一轮的工具就再也回不来了 (之后再折只数得到剩下的)；搜索跳到做完那一轮里的工具也找不到它
    // (chatFindGo 里按页面元素找)。单独露出来的：搜到的那条 (c.found，见 chatFindGo)；还在后台跑的子 Agent (这一轮做完了它还在干活，
    // 藏起来就看不到、点不开它在做什么了；它做完了 (✓) 再折一次时跟着藏)。
    // 没做完就停了的一轮 (按 Esc 打断了、出错停了) 不藏，照旧折成一行 (打断的 ■、出错的 ✕，能点开看停在哪)：
    // 「做完后整行消失」说的是做完的；v1.86.69 ~ 98 这种也整轮不显示，对话里只剩一句「已打断」，看不到它干到哪了。
    // 正常做完、只是最后一条不是说的话 (比如派了后台子 Agent 就完了) 照旧不显示。中途插话分出来的前面那段不算 (它后面接着干)
    const errEnd = items.slice(k).some((x) => { const it = chatIt(s, x); return it?.k === 'sys' && it.sub === 'error'; });
    const keep = turnLive || (!going && !steerEnd && (stopped || errEnd));
    const reveal = (x) => { const it = chatIt(s, x); return !live && (s.chat.found?.has(x.dataset.id) || (it?.k === 'tool' && it.bg && it.st === 'run')); };
    if (!live && !keep) {
      for (const x of proc) { const f = reveal(x); x.classList.toggle('proc-gone', !f); x.classList.toggle('in-proc', f); }
      return;
    }
    if (proc.length < 1) return;
    const pid = 'p:' + proc[0].dataset.id, open = s.chat.open.has(pid);
    const its = proc.map((x) => chatIt(s, x)).filter(Boolean);
    const n = (k) => its.filter((x) => x.k === k).length;
    const err = its.filter((x) => x.k === 'tool' && x.st === 'err').length;
    const last = its.at(-1);
    const parts = [n('tool') && `${n('tool')} 个工具`, n('think') && `思考 ${n('think')} 段`, n('text') && `${n('text')} 段说明`, err && `${err} 个出错`].filter(Boolean);
    const now = !live || !last ? '' : last.k === 'tool' ? `正在：${last.name || last.tool}${last.sum || last.cmd || last.path ? ' ' + (last.sum || last.cmd || last.path) : ''}`
      : last.k === 'think' ? '正在思考' : last.k === 'text' ? `说明：${String(last.t || '').replace(/\s+/g, ' ').trim()}` : '';
    const h = document.createElement('div');
    const bad = err || errEnd, halt = !going && stopped && !bad;
    h.className = 'ch-item ch-proc' + (open ? ' open' : '') + (live ? ' live' : '') + (bad ? ' err' : '') + (halt ? ' stopped' : '');
    h.dataset.pid = pid;
    h.dataset.now = now;
    h.innerHTML = `<button type="button" class="ch-fold" data-a="proc"><span class="ch-st">${live ? '<span class="ch-spin"></span>' : bad ? '✕' : halt ? '■' : '✓'}</span>`
      + `<span class="ch-proc-t">执行过程 · ${parts.join('、') || '开始'}</span>${live ? '<span class="ch-proc-now"></span>' : ''}<span class="ch-chev">›</span></button>`;
    proc[0].before(h);
    // 停了的一轮折着时，搜到的那条、还在后台跑的子 Agent 照样露在外面 (proc-keep，同做完那一轮)
    for (const x of proc) { const f = reveal(x); x.classList.add('in-proc'); x.classList.toggle('proc-keep', f); x.classList.toggle('proc-hide', !open && !f); x.dataset.pid = pid; }
    if (live) chatProcNow(s, h);
  }
  // Agent 在干活 (运行中 / 等你选)
  const chatBusy = (s) => s.srvState?.cls === 'run' || s.srvState?.label === '待选择';
  // 干活中那一轮折叠那一行的「现在在干什么」：正在写回复时写正在写的最后那几个字 (终端里的，还没记进会话文件，见 chatScan)，
  // 不然写最后一条 (工具 / 思考 / 说明)。只占一行 (以前正在写的回复整段显示在下面，写完、接着用工具时又没了，界面跟着跳)
  function chatProcNow(s, h) {
    const el = h && $('.ch-proc-now', h);
    if (!el) return;
    let t = h.dataset.now || '';
    if (s.chatStream) {
      const flat = s.chatStream.replace(/\s+/g, ' ').trim();
      const fit = Math.max(12, Math.floor((el.clientWidth || h.clientWidth * 0.4 || 240) / (parseFloat(getComputedStyle(el).fontSize) || 13)));
      t = '正在写：' + (flat.length > fit ? '…' + flat.slice(-fit) : flat); // 最新写的那几个字
    }
    if (el.textContent !== t) el.textContent = t;
  }
  function chatFoldAll(s) {
    const box = s.chatEl && $('.ch-items', s.chatEl);
    if (!box?.firstElementChild) return;
    chatFold(s, box.firstElementChild);
    for (const x of [...box.children]) {
      if (chatBound(chatIt(s, x))) chatFold(s, x);
      else if (chatIt(s, x)?.k === 'done' && x.nextElementSibling) chatFold(s, x.nextElementSibling);
    }
  }
  // 这一轮重新折一次，连同中途插话分出来的前面几段 (它们留不留一行要看整轮还在不在干活，见 chatFold 的 turnLive)：
  // 状态变了、这一轮的用时来了、你又说了一句的时候
  function chatFoldTurn(s, el) {
    for (let x = el, n = 0; x && n < 50; n++) {
      chatFold(s, x);
      let b = chatIt(s, x)?.k === 'done' ? x.previousElementSibling : x; // 从用时那一行来的：它属于前面这一段
      while (b && !chatBound(chatIt(s, b)) && chatIt(s, b)?.k !== 'done') b = b.previousElementSibling;
      if (!b || !chatIt(s, b)?.steer) break; // 这一段的开头不是中途插的话：到头了
      x = b.previousElementSibling;
    }
  }
  function chatProcToggle(s, h, open) {
    if (!h) return;
    const pid = h.dataset.pid;
    open ??= !s.chat.open.has(pid);
    if (open) s.chat.open.add(pid); else s.chat.open.delete(pid);
    h.classList.toggle('open', open);
    for (const x of s.chatEl.querySelectorAll(`.ch-items [data-pid="${CSS.escape(pid)}"].in-proc`)) x.classList.toggle('proc-hide', !open && !x.classList.contains('proc-keep'));
  }
  // 终端状态行 (Claude Code「Spinning… (12s · ↓ 1.2k tokens · esc to interrupt)」、Codex「Working (12s • esc to interrupt)」) 写成中文：运行中 / 思考中 · 用时 · token
  function chatBusyZh(raw) {
    const t = /(?:(\d+)h\s*)?(?:(\d+)m\s*)?(\d+)s\b/.exec(raw);
    const time = t ? `${t[1] ? t[1] + ' 小时 ' : ''}${t[2] ? t[2] + ' 分 ' : ''}${t[3]} 秒` : '';
    const k = /([↓↑])\s*([\d.,]+\s*[kKmM]?)\s*tokens?/.exec(raw);
    return [/^compact/i.test(raw) ? '正在压缩上下文' : /thinking|thought/i.test(raw) ? '思考中' : '运行中', time, k && `${k[1]} ${k[2].replace(/\s+/g, '')} tokens`].filter(Boolean).join(' · ');
  }

  // 往上翻到离顶上不到一屏 (至少 300px) 就去读：多半还没翻到顶就接上了，不用停在「加载更早的…」那等
  const chatNearTop = (sc) => sc.scrollTop < Math.max(300, sc.clientHeight);
  // 往上翻拿到 / 内存里更早的：插到最上面，看着的那条不动 (滚动位置加上多出来的高度)。
  // 项目负责人 2026-11-29「历史画面滑到最顶，加载出来的时候画面出现闪烁」：以前一到就接上、马上改滚动位置，手指还按着 / 惯性、回弹还在动
  // (iPhone 上改滚动位置会和手势抢：先跳一下再被手势拉回去、惯性也断了)。现在等手停下来 (没按着、0.16 秒没滚动，同 chatKeepBottom)
  // 再一次接上、改好位置；搜索要马上找 (now)。等的时候又来了更早的：排在等着的前面 (新来的总是更早的)。
  // 「加载更早的…」那一行先收起再量高度，不然接上以后它没了、画面又往上跳一下
  function chatPrepend(s, list, now) {
    s.chatPreQ = [...list, ...(s.chatPreQ || [])];
    clearTimeout(s.chatPreT); s.chatPreT = 0;
    // 到点了在下一帧里再看：滚动事件在一帧开头才发，主线程忙的时候 (正在排一大段) 到点时还有没发出来的滚动，以前当成停了
    if (!now && (s.chatTouchOn || performance.now() - (s.chatScrollAt || -1e9) < 160)) { s.chatPreT = setTimeout(() => requestAnimationFrame(() => chatPrepend(s, [])), 160); return; }
    list = s.chatPreQ; s.chatPreQ = null;
    const box = $('.ch-items', s.chatEl), sc = s.chatScroll;
    if (!list.length || !box) return;
    const h0 = sc.scrollHeight, t0 = sc.scrollTop;
    const frag = document.createDocumentFragment();
    for (const it of list) frag.appendChild(chatItemEl(s, it));
    box.prepend(frag);
    chatFoldAll(s);
    $('.ch-more', s.chatEl).classList.toggle('hidden', !(s.chat.more || s.chatShownFrom > 0));
    sc.scrollTop = t0 + (sc.scrollHeight - h0);
    s.chatTop = s.chatSetTop = sc.scrollTop; // 自己改的，不算手在滑 (见 chatOnScroll / chatKeepBottom)
    if (s.chatHist && chatNearTop(sc)) chatLoadOlder(s); // 接上的这段不到一屏、还停在顶上附近：接着读 (停着不滑就没有滚动事件来叫)
  }
  function chatLoadOlder(s) {
    const c = s.chat;
    if (!c || c.loadingOlder || s.chatPreQ) return; // 正在读 / 读到了在等手停下来接上
    if (s.chatShownFrom > 0) { // 内存里有、还没画的
      const from = Math.max(0, s.chatShownFrom - CHAT_FIRST);
      const list = c.items.slice(from, s.chatShownFrom);
      s.chatShownFrom = from;
      chatPrepend(s, list);
      return;
    }
    if (!c.more || !c.items.length) return;
    chatAskOlder(s);
  }
  // 问服务端要更早的 (chat-more，回话见 chatOnMsg 的 older)。连接断着发不出去：不记「正在读」，记下连回来再要 (见 chatAttached)；
  // 以前照样记上，回话永远不来，往上翻再也不读，要刷新页面 (v1.87.1)
  function chatAskOlder(s) {
    const c = s.chat;
    if (!c?.items.length) return;
    if (s.ws?.readyState !== WebSocket.OPEN) { c.olderRetry = true; return; }
    c.loadingOlder = true;
    send(s, { type: 'chat-more', before: c.items[0].id });
  }
  // 开着不关、Agent 一直在干活：新的一条条往下加，以前页面上一直留着 (只有刚打开时画最近 CHAT_FIRST 条)，连着干一整天手机上越来越卡 (v1.87.1)。
  // 页面上超过 CHAT_DOM_MAX 个就从最前面整轮整轮地拆掉，留最近 CHAT_FIRST 个左右 (还在内存里，往上翻时再画，同刚打开时)；
  // 内存里超过 CHAT_ITEMS_MAX 条丢掉最早的 (同服务端，丢了不再往前翻)。只在实时画面、手没在滑、没在找的时候收 (历史画面里收会挪动正在看的地方)
  const CHAT_DOM_MAX = 600, CHAT_ITEMS_MAX = 8000;
  function chatTrim(s) {
    const c = s.chat, box = s.chatEl && $('.ch-items', s.chatEl);
    if (!c || !box || s.chatHist || s.chatFind || s.chatPreQ || s.chatTouchOn || performance.now() - (s.chatScrollAt || -1e9) < 160) return;
    if (box.childElementCount > CHAT_DOM_MAX) {
      // 从该留下的那一截的开头往前找一轮的开头 (你说的话，不是中途插的)，它前面的拆掉；一轮里的工具几百个、找不到开头就先不拆
      let cut = box.children[box.childElementCount - CHAT_FIRST];
      while (cut && !(chatBound(chatIt(s, cut)) && !chatIt(s, cut).steer)) cut = cut.previousElementSibling;
      const i = cut && cut !== box.firstElementChild ? c.items.findIndex((x) => x.id === cut.dataset.id) : -1;
      if (i > 0) {
        while (box.firstElementChild && box.firstElementChild !== cut) box.firstElementChild.remove();
        s.chatShownFrom = i;
        $('.ch-more', s.chatEl).classList.remove('hidden');
      }
    }
    const n = Math.min(c.items.length - CHAT_ITEMS_MAX, s.chatShownFrom || 0); // 只丢没画的
    if (c.items.length > CHAT_ITEMS_MAX + 500 && n > 0) {
      for (const it of c.items.slice(0, n)) { c.byId.delete(it.id); s.chatImgs?.delete(it.id); }
      c.items = c.items.slice(n);
      s.chatShownFrom -= n;
      c.more = false;
    }
  }

  // 一条 → 页面元素
  const DONE_ICON = { run: '<span class="ch-spin"></span>', ok: '✓', err: '✕' };
  function chatItemEl(s, it) {
    const el = document.createElement('div');
    el.dataset.id = it.id;
    el.className = `ch-item ch-${it.k}`;
    const open = s.chat?.open.has(it.id);
    if (it.k === 'user') {
      const imgs = chatImgHtml(s, it);
      // 复制按钮回到气泡左边 (v1.86.83，项目负责人「发送消息气泡的复制按钮还是放在左边」；v1.86.79 挪到过下面)，
      // 行布局：按钮 + 气泡 (气泡靠右)
      el.innerHTML = `${CH_UCOPY}<div class="ch-bubble">${esc(it.t)}${imgs}${s.chatBack?.has(it.id) ? '<div class="ch-img">已打断 · 放回了输入框</div>' : ''}</div>`;
    } else if (it.k === 'text') {
      // 回复放在左边的气泡里 (项目负责人 2026-11-29「agent 回复的消息也加上气泡」；以前不加框)。执行过程里的说明 (in-proc) 不画成气泡 (见 style.css)
      el.innerHTML = `<div class="ch-abubble fp-md">${renderMarkdown(it.t)}</div>`;
      chatCodeButtons(el.firstElementChild, it.t);
      // 回复下面一个复制按钮 (同你说的话左边那个)：复制这段回复的原文 (Markdown)
      el.insertAdjacentHTML('beforeend', `<div class="ch-tact"><button type="button" class="ch-ucopy ch-tcopy" data-a="tcopy" title="复制这段回复" aria-label="复制">${CH_ICON_COPY}</button></div>`);
    } else if (it.k === 'think') {
      el.innerHTML = `<button type="button" class="ch-fold" data-a="fold">💭 思考 <span class="ch-chev">›</span></button><div class="ch-body">${esc(it.t)}</div>`;
      el.classList.toggle('open', !!open);
    } else if (it.k === 'tool') {
      el.classList.add('st-' + (it.st || 'run'));
      const sum = it.sum || it.cmd || it.path || '';
      const count = it.diff ? chatDiffCount(it.diff) : '';
      el.innerHTML = `<button type="button" class="ch-row" data-a="fold"><span class="ch-st">${DONE_ICON[it.st] || DONE_ICON.run}</span><span class="ch-name">${esc(it.name || it.tool)}${it.bg ? ` · ${esc(it.bg)}` : ''}</span>`
        + `<span class="ch-sum${!it.sum && it.cmd ? ' mono' : ''}">${esc(sum)}</span>${count}<span class="ch-chev">›</span></button>`;
      if (it.todos?.length) el.insertAdjacentHTML('beforeend', chatTodos(it.todos)); // 待办直接显示
      // 结果里带图片 (读图片文件、浏览器截图)：工具那一行下面「🖼 N 张图片 · 点开看」，点了才从主机读 (同你说的话里的图片；v1.86.46，借鉴 OpenMausBot 的截图折进对话)
      if (it.img) el.insertAdjacentHTML('beforeend', `<div class="ch-timg">${chatImgHtml(s, it)}</div>`);
      el.classList.toggle('open', !!open);
      if (open) el.appendChild(chatToolBody(it));
    } else if (it.k === 'sys') {
      el.classList.add('sub-' + (it.sub || ''));
      if (it.sub === 'cmd') el.innerHTML = `<span class="ch-cmd-chip">${esc(it.t)}</span>`;
      else if (it.sub === 'compact') el.innerHTML = it.t ? `<button type="button" class="ch-fold" data-a="fold">— 上下文已压缩 <span class="ch-chev">›</span> —</button><div class="ch-body">${esc(it.t)}</div>` : '<span>— 上下文已压缩 —</span>';
      else if (it.sub === 'out') el.innerHTML = `<pre class="ch-out">${esc(it.t)}</pre>`;
      // /context 的结果 (Claude Code 记的 Markdown：总用量、各项占多少的表，见 lib/agents/claude.js)：同回复的排版，框起来、太长在框里滑
      else if (it.sub === 'md') el.innerHTML = `<div class="ch-sysmd fp-md">${renderMarkdown(String(it.t || ''))}</div>`;
      else el.innerHTML = `<span>${esc(it.t || '')}</span>`;
      el.classList.toggle('open', !!open);
    } else if (it.k === 'done') {
      // 这一轮的用量 (v1.86.46，借鉴 OpenMausBot 每次运行写用时、花费)：输出多少 token (同 CLI 干活时的「↓」)、做完时上下文多大；不算钱
      const use = it.tok != null ? ` · ↓ ${chatTok(it.tok)} tokens${it.ctx ? ` · 上下文 ${chatTok(it.ctx)}` : ''}` : '';
      el.innerHTML = `<span>✻ ${it.ms ? `用时 ${chatDur(it.ms)}` : '完成'}${use}</span>`;
    }
    return el;
  }
  // 你说的话 / 工具结果里的图片：读过了直接显示，没读过写「🖼 N 张图片 · 点开看」(点了问服务端要，见 lib/session/chat.js 的 chatImg)
  function chatImgHtml(s, it) {
    const im = s.chatImgs?.get(it.id);
    return Array.isArray(im) ? `<div class="ch-imgs">${im.map((u) => `<img src="${esc(u)}" alt="" data-a="imgbig">`).join('')}</div>`
      : it.img ? (it.ref ? `<button type="button" class="ch-img ch-imgbtn" data-a="img">🖼 ${it.img} 张图片 · ${im === 'loading' ? '正在读…' : im === 'error' ? '读不出来，再点一下' : '点开看'}</button>` : `<div class="ch-img">🖼 ${it.img} 张图片</div>`) : '';
  }
  // 1.0k ~ 99.9k 带一位小数，100k ~ 999k 整数，再大 1.0M …；按四舍五入以后的看 (以前 99,999 写成「100.0k」、999,999 写成「1000k」，v1.86.58)
  const chatTok = (n) => (n < 1000 ? String(n) : n < 99950 ? `${(n / 1000).toFixed(1)}k` : n < 999500 ? `${Math.round(n / 1000)}k` : `${(n / 1e6).toFixed(1)}M`);
  const chatDur = (ms) => (ms < 60000 ? `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} 秒` : `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`);
  function chatDiffCount(diff) {
    let a = 0, d = 0;
    for (const h of diff) for (const l of h.l) { if (l[0] === '+') a++; else if (l[0] === '-') d++; }
    return `<span class="ch-count">${a ? `<i class="add">+${a}</i>` : ''}${d ? `<i class="del">−${d}</i>` : ''}</span>`;
  }
  const chatTodos = (todos) => `<ul class="ch-todos">${todos.map((x) => `<li class="${x.s === 'completed' ? 'done' : x.s === 'in_progress' ? 'doing' : ''}">${x.s === 'completed' ? '✓' : x.s === 'in_progress' ? '◐' : '○'} ${esc(x.t)}</li>`).join('')}</ul>`;
  // 工具点开以后：命令、改动、问题、计划、输出
  function chatToolBody(it) {
    const b = document.createElement('div');
    b.className = 'ch-body';
    let h = '';
    if (it.cmd) h += `<pre class="ch-cmd"><code>${esc(it.cmd)}</code></pre>`;
    if (it.path && !it.cmd) h += `<div class="ch-path">${esc(it.path)}</div>`;
    if (it.diff?.length) {
      h += '<div class="ch-diff">';
      for (const d of it.diff) {
        let o = d.os, n = d.ns;
        h += '<div class="dh">⋯</div>';
        for (const l of d.l) {
          const t = l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : 'ctx';
          const num = t === 'add' ? n++ : t === 'del' ? o++ : (o++, n++);
          h += `<div class="dl ${t}"><span class="ln">${num}</span><span class="mk">${t === 'add' ? '+' : t === 'del' ? '−' : ' '}</span><span class="tx">${esc(l.slice(1))}</span></div>`;
        }
      }
      h += '</div>';
    }
    if (it.ask?.length) h += it.ask.map((q) => `<div class="ch-ask"><b>${esc(q.q)}</b>${q.o.map((o) => `<span>${esc(o)}</span>`).join('')}</div>`).join('');
    if (it.plan) h += `<div class="fp-md ch-plan">${renderMarkdown(it.plan)}</div>`;
    if (it.out) h += `<pre class="ch-out${it.err ? ' err' : ''}">${esc(it.out)}</pre>`;
    if (it.agent) h += `<div class="ch-sub" data-agent="${esc(it.agent)}">${chatSubHtml(chatSubs.get(it.agent))}</div>`; // 子 Agent 做了什么 (点开时去读)
    if (!h) h = `<div class="ch-path">${it.st === 'run' ? '还没有结果' : '没有输出'}</div>`;
    b.innerHTML = h;
    if (it.plan) chatCodeButtons(b, it.plan);
    return b;
  }
  // 回复里的代码块：右上角「复制」(复制的是原文，不是屏幕上折过的)
  // 回复里的代码块：右上角「复制」(复制的是原文，不是屏幕上折过的)；按 ``` 后面写的语言上色 (注释、字符串、数字、关键字)；
  // 超过 24 行的先显示 18 行，下面「展开全部」(项目负责人 2026-11-28 让把分析里的「代码块没有语法颜色，很长的代码块也不能折叠」也做了)
  const CHAT_LONG = 24;
  function chatCodeButtons(el, src) {
    const langs = [...String(src || '').matchAll(/^\s*(?:```|~~~)\s*([\w+#.-]*)/gm)].map((m) => m[1].toLowerCase()).filter((_, i) => i % 2 === 0); // 开头那个 (结尾的 ``` 跳过)
    let k = 0;
    for (const pre of el.querySelectorAll('pre')) {
      if (pre.closest('.ch-diff')) continue;
      const code = pre.querySelector('code');
      if (code) {
        const text = code.textContent;
        code.innerHTML = chatHL(text, langs[k] || '');
        const n = text.split('\n').length;
        if (n > CHAT_LONG) {
          pre.classList.add('ch-long');
          const more = document.createElement('button');
          more.type = 'button'; more.className = 'ch-codemore'; more.dataset.a = 'codemore'; more.dataset.n = n;
          more.textContent = `展开全部 (${n} 行)`;
          pre.after(more);
        }
      }
      k++;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ch-copy';
      btn.dataset.a = 'copy';
      btn.textContent = '复制';
      pre.appendChild(btn);
    }
  }
  // 简单的上色：认注释、字符串、数字、常见语言的关键字 (不认的语言照样认这几样)。一遍正则，原文转义后包 <span>
  const HL_HASH = /^(sh|bash|zsh|shell|console|fish|py|python|rb|ruby|r|perl|pl|yaml|yml|toml|ini|conf|dockerfile|makefile|make|ps1|powershell|nginx)$/;
  const HL_KW = new Set(('if else elif fi for while do done until case esac switch break continue return function func fn def class struct enum interface trait impl type '
    + 'const let var new this self super import export from as package use mod pub mut static async await yield try catch except finally raise throw '
    + 'in of is not and or with lambda pass go defer chan map select match echo then local set unset sudo cd true false null nil none None True False '
    + 'undefined void int long float double char bool boolean string public private protected extends implements where loop when').split(' '));
  function chatHL(text, lang) {
    const hash = HL_HASH.test(lang);
    const comment = hash ? ['#[^\\n]*'] : ['\\/\\/[^\\n]*', '\\/\\*[\\s\\S]*?\\*\\/', '(?:^|(?<=\\n))[ \\t]*#[^\\n]*'];
    const str = '"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|`(?:\\\\.|[^`\\\\])*`';
    const re = new RegExp(`(${comment.join('|')})|(${str})|(\\b\\d+(?:\\.\\d+)?\\b)|(\\b[A-Za-z_]\\w*\\b)`, 'g');
    let out = '', last = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (!m[0]) { re.lastIndex++; continue; }
      const cls = m[1] != null ? 'c' : m[2] != null ? 's' : m[3] != null ? 'n' : HL_KW.has(m[4]) ? 'k' : '';
      if (!cls) continue;
      out += esc(text.slice(last, m.index)) + `<span class="hl-${cls}">${esc(m[0])}</span>`;
      last = m.index + m[0].length;
    }
    return out + esc(text.slice(last));
  }



  // 对话里的字 (按键栏「复制」在显示着对话时打开的复制面板用，见 60-copy-panel.js)：你说的话、回复原文、工具一行、提示，思考不要
  function chatPlainText(s) {
    const out = [];
    for (const it of s.chat?.items || []) {
      if (it.k === 'user') out.push('› ' + String(it.t || '').replace(/\n/g, '\n  '));
      else if (it.k === 'text') out.push(String(it.t || ''));
      else if (it.k === 'tool') out.push(`· ${it.name || it.tool}${it.cmd || it.sum || it.path ? ' ' + (it.cmd || it.sum || it.path) : ''}`);
      else if (it.k === 'sys' && it.t) out.push(`— ${it.t}`);
    }
    return out.join('\n\n');
  }
  // 待办：TodoWrite 最新的那一份整个清单；新版的 TaskCreate / TaskUpdate 一条条记，按建出来的编号 (没有就按建的先后) 改状态 (见 lib/agents/claude.js)
  function chatTodoList(c) {
    let last = null, seq = 0;
    const tasks = new Map();
    for (const it of c?.items || []) {
      if (it.k !== 'tool') continue;
      if (it.todos) last = it.todos;
      else if (it.task) tasks.set(String(it.taskId || ++seq), { t: it.task, s: 'pending' });
      else if (it.taskUpd) { const x = tasks.get(String(it.taskUpd.id)); if (x) { if (it.taskUpd.s) x.s = it.taskUpd.s; if (it.taskUpd.t) x.t = it.taskUpd.t; } }
    }
    const list = tasks.size ? [...tasks.values()].filter((x) => x.s !== 'deleted') : last;
    return list?.length ? list : null;
  }
  // 列表最下面：还没进对话记录的、刚发的话；正在干活；命令模式的终端画面；要你选的
  function chatRefreshLive(s) {
    const live = s.chatEl && $('.ch-live', s.chatEl);
    if (!live) return;
    const c = s.chat, st = s.srvState;
    let h = '';
    for (const p of c?.pending || []) {
      if (p.bash) { h += `<div class="ch-item ch-tool st-run mine pending"><div class="ch-row"><span class="ch-st"><span class="ch-spin"></span></span><span class="ch-name">你执行的命令</span><span class="ch-sum mono">${esc(p.bash)}</span><span class="ch-bt" data-at="${p.at}"></span></div></div>`; continue; }
      // 「已发送」这些小字写在气泡左边、不在气泡里：气泡和进了对话记录后正式那条一样高 (v1.86.44)；复制按钮在气泡下面 (v1.86.79，项目负责人定的)
      h += `<div class="ch-item ch-user pending"><div class="ch-ustaterow"><span class="ch-ustate">${p.queued ? '排队中' : p.slow ? '还没进对话记录' : '已发送'}</span><div class="ch-bubble">${esc(p.t)}</div></div><div class="ch-tact">${CH_UCOPY}</div></div>`;
    }
    const bashP = (c?.pending || []).find((p) => p.bash);
    // 排队的话 (Agent 在干活时又发的，这轮做完才发给它)：和刚发的话一样的气泡，下面写「排队中」，气泡右边一个立即发送的小图标
    // (Claude Code 的 Ctrl+X Ctrl+S：打断这一轮，排队的马上发出去；项目负责人「发送的消息的时候可以点击立即发送，队列中的话也要显示出来」
    // 「排队的消息在气泡右侧加一个立即发送的图标就好了」「统一用发送消息的气泡就行」)
    for (const q of c?.conv?.live ? c.queue.values() : []) {
      // 排队的话：恢复 v1.86.3 的样子 (项目负责人「插队发送的消息修改回之前的，消息靠右，右边有立即发送的按钮」) ——
      // 小字、气泡、立即发送图标一行 (.ch-qrow)，不给它复制按钮 (那是我自作主张加的，v1.86.79)
      h += `<div class="ch-item ch-user pending queued"><div class="ch-qrow"><span class="ch-ustate">${q.sending ? '正在发送…' : '排队中'}</span><div class="ch-bubble">${esc(q.t)}</div>`
        + `<button type="button" class="ch-sendnow" data-a="sendnow"${q.sending ? ' disabled' : ''} title="立即发送：不等这一轮做完，排队的话马上发出去 (打断这一轮，同按键栏「立即发送」、Ctrl+X Ctrl+S)" aria-label="立即发送">`
        + '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button></div></div>';
    }
    // 在干活：服务端说在跑，或者屏幕上转着 /compact 的「Compacting conversation…」(斜杠命令不报钩子，服务端不知道在跑，CLI 里转着
    // 对话里什么都没有 —— 项目负责人 2026-11-29「在执行 / 命令的时候，界面没显示，cli 有显示」)。别的转圈不看屏幕：按 Esc 停了它自己报 idle
    // 时屏幕上可能还画着转圈 (v1.86.27)
    let busy = c?.conv?.live && (st?.cls === 'run' || !!s.chatCompacting || !!bashP);
    // 刚执行的斜杠命令 (见 chatSlashRan)：前 0.8 秒先不转圈，还在跑的到时候再画 (/compact 有自己的「正在压缩上下文」，照常马上显示)
    const sq = s.chatSlashAt ? CHAT_SLASH_QUIET - (Date.now() - s.chatSlashAt) : 0;
    if (busy && sq > 0 && st?.cls === 'run' && !s.chatCompacting && !bashP) {
      busy = false;
      clearTimeout(s.chatSlashT); s.chatSlashT = setTimeout(() => chatRefreshLive(s), sq + 20);
    }
    // 正在写的回复 (还没记进会话文件)：写在干活中那一轮折叠那一行 (chatProcNow)；这一轮还什么都没有时 (刚开始就在写回复)，
    // 最下面一行一样的「执行过程 · 正在写：…」，记进来以后换成真的折叠那一行，高度不变
    const liveProc = [...s.chatEl.querySelectorAll('.ch-items > .ch-proc.live')].at(-1);
    if (s.chatStream && !liveProc) h += '<div class="ch-item ch-proc live ch-streamrow"><div class="ch-fold"><span class="ch-st"><span class="ch-spin"></span></span><span class="ch-proc-t">执行过程</span><span class="ch-proc-now"></span></div></div>';
    // 最下面一行：正在干活 (转圈 + 中文的用时、token) + 右边现在的模式 (顶上那条去掉以后放这里；闲着也写模式)。
    // 字 (每秒都在变) 只换字，不整块重画 (见下面)
    // 待办 (CLI 里干活时一直显示在转圈下面；以前只能点开执行过程里那个工具看)：还在干活、还有没做完的就显示
    const todos = busy ? chatTodoList(c) : null;
    if (todos && todos.some((x) => x.s !== 'completed')) {
      const n = todos.filter((x) => x.s === 'completed').length;
      h += `<div class="ch-todolive"><div class="ch-todolive-h">待办 ${n} / ${todos.length}</div>${todos.map((x) => `<div class="td ${/^(completed|in_progress)$/.test(x.s) ? x.s : 'pending'}"><span class="tdi">${x.s === 'completed' ? '☑' : x.s === 'in_progress' ? '◐' : '☐'}</span>${esc(x.t)}</div>`).join('')}</div>`;
    }
    // Agent 开着就一直有这一行 (闲着、没有模式要写时空着)，高度、上下间距一直一样：以前闲着时间距小一半、没模式时整行没有，
    // 一发消息开始干活这行冒出来 / 变高，下面的往下跳 (项目负责人 2026-11-30「这两个执行状态显示条，高度没有固定，刚发送消息执行之后，高度有变化，造成界面闪烁」，v1.86.44)
    // 右边以前有现在的模式 (小块，状态栏收起 / 没有状态栏时写)，v1.86.51 去掉了 (项目负责人「去掉对话模式右下角的自动模式的按钮，状态栏有显示就行了」)；
    // 切模式点状态栏里模式那一行 / Shift+Tab
    if (c?.conv?.live) h += `<div class="ch-busy${busy ? '' : ' idle'}">${busy ? '<span class="ch-spin"></span>' : ''}<span class="ch-busy-t"></span></div>`;
    // 命令模式 (下方输入框空着时打 /，字直接进终端，见 35-desk-input.js)：Agent 的命令列表画在终端里，这里跟着显示光标那一行往下的终端画面
    // 认得出命令列表就做成按钮 (同 CLI 里 Agent 自己弹的选择框，干活的时候也能用；项目负责人「执行过程中 / 的选择框没有弹出来，cli 是可以同时使用的」)
    if (cmdMode?.s === s && c?.conv?.live) {
      const cm = chatSlashMenu(s);
      h += '<div class="ch-wait ch-cmdview">' + (cm?.opts.length
        ? `<div class="ch-wait-q">命令 · ${cm.walking ? `正在读全部命令… (${cm.opts.length}${cm.total ? ' / ' + cm.total : ''})` : `共 ${cm.opts.length} 个`} · 点了就执行 (Agent 在干活时排队，这一轮做完执行)</div><div class="ch-opts ch-slash-opts${cm.walking ? ' walking' : ''}">${cm.opts.map((o, i) => `<button type="button" data-a="slashpick" data-i="${i}" class="${i === cm.cur ? 'cur' : ''}"${cm.walking ? ' disabled' : ''}><b>${esc(o.c)}</b>${o.d ? `<small>${esc(o.d)}</small>` : ''}</button>`).join('')}</div>`
        : `<div class="ch-wait-q">命令模式 · 终端画面</div><pre class="ch-snap">${esc(cm?.snap || chatCmdRows(s))}</pre>`) + '</div>';
    }
    if (chatAt?.s === s && c?.conv?.live) {
      const A = chatAt, head = A.err ? `文件 · 读不出来：${esc(A.err)}` : A.loading && !A.list.length ? '文件 · 正在读项目里的文件…' : !A.list.length ? `文件 · 没有名字里有「${esc(A.q)}」的` : `文件 · ${A.total > A.list.length ? `前 ${A.list.length} 个 (共 ${A.total} 个)` : `${A.list.length} 个`} · 点了填进输入框`;
      h += `<div class="ch-wait ch-atview"><div class="ch-wait-q">${head}</div>${A.list.length ? `<div class="ch-opts ch-slash-opts">${A.list.map((f, i) => `<button type="button" data-a="atpick" data-i="${i}" class="${i === A.cur ? 'cur' : ''}"><b>${esc(f.name)}</b>${f.dir ? `<small>${esc(f.dir)}</small>` : ''}</button>`).join('')}</div>` : ''}</div>`;
    }
    const w = s.chatWait;
    if (w && c?.conv?.live) {
      h += `<div class="ch-wait"><div class="ch-wait-q">${esc(w.q || '需要你选择')}</div>${w.tabs ? `<div class="ch-wait-tabs">${esc(w.tabs)}</div>` : ''}`;
      // 多选题的「Submit」：画成「提交这一题」(点选项只是勾上 / 去掉，要点它才交)
      // 分组的标题 (/hooks 的事件名，hdr)：只显示，不能点；列表一屏放不下 (more)：最下面写一句，按 ↓ 往下翻
      if (w.opts.length) h += `<div class="ch-opts">${w.opts.map((o, i) => o.hdr ? `<div class="ch-opt-h">${esc(o.t)}</div>` : `<button type="button" data-a="opt" data-i="${i}" class="${i === w.cur ? 'cur' : ''}${o.submit ? ' submit' : ''}"${w.picking ? ' disabled' : ''}>${o.submit ? '✔ 提交这一题 (Submit)' : esc(o.t)}${o.d ? `<small>${esc(o.d)}</small>` : ''}</button>`).join('')}${w.more ? '<div class="ch-opt-more">还有更多 · 按 ↓ 往下翻</div>' : ''}</div>`;
      // ← →：/status、/usage、/help、/permissions 这类界面上面一排页签 (最下面写着「←/→ to switch」)，以前只有 ↑ ↓，手机上切不了 (项目负责人 2026-11-29 要加)
      h += `<div class="ch-wait-keys"><button type="button" data-a="wkey" data-k="up">↑</button><button type="button" data-a="wkey" data-k="down">↓</button>`
        + `<button type="button" data-a="wkey" data-k="left">←</button><button type="button" data-a="wkey" data-k="right">→</button>`
        + `<button type="button" data-a="wkey" data-k="enter">回车</button><button type="button" data-a="wkey" data-k="esc">Esc</button>`
        + `<span class="sp"></span><button type="button" data-a="snap">${s.chatSnapOpen ? '收起终端画面' : '看终端画面'}</button></div>`;
      if (s.chatSnapOpen) h += `<pre class="ch-snap">${esc(w.snap)}</pre>`;
      h += '</div>';
    }
    if (s.chatInpText && c?.conv?.live && !w) {
      h += `<div class="ch-agentinp"><div class="ch-agentinp-t"><span class="lbl">它的输入框里</span>${esc(s.chatInpText)}</div><div class="ch-agentinp-b">`
        + '<button type="button" data-a="ainp" data-k="send">回车发出</button><button type="button" data-a="ainp" data-k="take">拿过来改</button><button type="button" data-a="ainp" data-k="clear">清掉</button></div></div>';
    }
    if (c?.conv && !c.conv.live) h += '<div class="ch-item ch-sys"><span>— Agent 已退出 —</span></div>';
    // 结构变了才整块换；正在干活那一行只换字。高度变了、在实时画面：贴到最底下 (手指 / 惯性 / 回弹还在动时等它停，见 chatKeepBottom)
    const h0 = live.offsetHeight;
    if (live._h !== h) { // 换内容时命令列表 / 选项的滚动位置留着 (不然按 ↓ 挪一下就跳回顶上)
      const keep = [...live.querySelectorAll('.ch-opts')].map((x) => x.scrollTop);
      live._h = h; live.innerHTML = h;
      live.querySelectorAll('.ch-opts').forEach((x, i) => { if (keep[i]) x.scrollTop = keep[i]; });
      // 指着的换了 (按 ↑ ↓、读完全部命令后 Agent 那边挪回第一个) 就滚到能看见它；没换 (别的地方变了重画) 留着自己滑到的位置。
      // 以前只在列表没滚过时才滚：读全部命令时列表跟着滚到了后面，挪回第一个以后还停在中间，指着的 (第一个) 看不到
      const cur = live.querySelector('.ch-slash-opts:not(.walking) button.cur'), ci = cur?.dataset.i ?? null, moved = ci !== live._slashCur;
      live._slashCur = ci;
      if (cur && (moved || !keep.some(Boolean))) { const box = cur.parentElement, r = cur.getBoundingClientRect(), br = box.getBoundingClientRect(); if (r.bottom > br.bottom || r.top < br.top) box.scrollTop += r.top - br.top - (br.height - r.height) / 2; } // 只滚列表自己，不带着对话滚
    }
    const sr = $('.ch-streamrow', live);
    if (sr) { sr.dataset.now = ''; chatProcNow(s, sr); }
    if (liveProc) chatProcNow(s, liveProc);
    const bt = $('.ch-busy-t', live), btxt = busy ? (bashP ? '正在执行你的命令' : s.chatBusyText || st?.detail || '运行中') : '';
    // 你执行的命令跑了几秒：只换字 (每秒变，不整块重画)；还有在跑的就一秒后再来
    for (const e of live.querySelectorAll('.ch-bt')) { const t = `${Math.floor((Date.now() - +e.dataset.at) / 1000)} 秒`; if (e.textContent !== t) e.textContent = t; }
    clearTimeout(s.chatBashT); s.chatBashT = bashP ? setTimeout(() => chatRefreshLive(s), 1000) : 0;
    if (bt && bt.textContent !== btxt) bt.textContent = btxt;
    if (!s.chatHist && live.offsetHeight !== h0) chatKeepBottom(s);
  }
  // 命令模式里 Agent 的输入框和下面弹出的命令列表 (Claude Code：上面一条横线、「❯ /co」那一行，下面「❯ /config   Open settings」
  // 「  /context   Visualize …」，说明太长折到下一行、缩进更深)。按输入框的位置找，不按光标 (在干活时光标常在转圈那一行，以前截错了地方，列表没出来)
  // 命令列表现在画着的这一页：Claude Code 一次只画 20 来个，底下「↑ 15 more  ↓ 46 more」(2.1.332 实测一共 80 多个)。
  // key：它输入框里打的 (「/」「/co」，变了列表就变)；win：这一页的命令；sel：指着的是这一页第几个；up / down：上面 / 下面还有几个
  function chatSlashWindow(s) {
    const rows = chatScreen(s);
    // 输入框那一行：上下都是横线 (列表里选中的那项「❯ /config」也紧挨着输入框下面那条横线，下面却不是横线)；找不到上下都是的，取最上面那个
    const sep = (r) => /^\s*─{8,}/.test(r || '');
    const cand = [];
    for (let i = Math.max(1, rows.length - 40); i < rows.length; i++) if (/^\s*[❯›>]\s*\//.test(rows[i]) && sep(rows[i - 1])) cand.push(i);
    const at = cand.find((i) => sep(rows[i + 1])) ?? cand[0] ?? -1;
    if (at < 0) return null;
    const win = [];
    let sel = -1, up = 0, down = 0, end = at;
    for (let i = at + 1; i < rows.length; i++) {
      const r = rows[i];
      if (/^\s*─{8,}/.test(r) || !r.trim()) { if (win.length) break; continue; }
      end = i;
      // 底下那行「↑ 15 more  ↓ 46 more」(到头了只有一边)
      const ind = /^\s*(?:↑\s*(\d+)\s*more)?\s*(?:↓\s*(\d+)\s*more)?\s*$/.exec(r);
      if (ind && (ind[1] || ind[2])) { up = +(ind[1] || 0); down = +(ind[2] || 0); break; }
      // 命令：终端窄时太长的名字前面截成「…」(「…mission-prompts」= /fewer-permission-prompts，2.1.332 实测)，照样算一个 (点的时候按位置挪过去)
      const m = /^\s*([❯›>]\s+)?((?:\/|…)[\w:.-]+(?: \([^)]*\))?)(?:\s{2,}(\S.*))?$/.exec(r);
      if (m) { if (m[1]) sel = win.length; win.push({ c: m[2], d: (m[3] || '').trim() }); continue; }
      if (win.length && /^\s{8,}\S/.test(r)) { const o = win[win.length - 1]; o.d = (o.d + ' ' + r.trim()).trim(); continue; } // 说明折过来的
      break;
    }
    const key = rows[at].replace(/^\s*[❯›>]\s*/, '').trim();
    const snap = rows.slice(at - 1).filter((r, i, a) => r.trim() || a[i - 1]?.trim()).join('\n');
    // full：列表一直画到屏幕最下面 (下面最多空一行)：可能是放不下截掉了 (2.1.319 截掉的都贴着最下面)；下面还空着好几行的就是全部
    const full = end >= rows.length - 2;
    return { key, win, sel: sel < 0 ? 0 : sel, up, down, snap, full };
  }
  // 全部命令 (项目负责人「/ 触发出来的命令不全，完善 / 相关功能」：以前只把画着的那一页做成按钮)：
  // 读到的每一页按位置记在 s.slash.all (第 up + j 个)，没读全就在后台往下挪一页、等它画出来再读 (chatSlashSync)，读全了挪回原来指着的那个
  function chatSlashMenu(s) {
    const w = chatSlashWindow(s), st = s.slash;
    if (!w) return null;
    if (!st || st.key !== w.key) return { opts: w.win, cur: w.sel, snap: w.snap, walking: w.up + w.down > 0, total: w.win.length + w.up + w.down };
    const opts = [], n = st.scroll ? st.all.length : st.total;
    for (let i = 0; i < n; i++) if (st.all[i]) opts.push({ ...st.all[i], gi: i });
    // 还要读 (等手停、正在挪)：写「正在读」、按钮先不能点 —— 以前等手停的那 0.4 秒里写着「共 21 个」能点，点了以后才开始挪
    const busy = st.walking || (!st.done && (st.scroll || opts.length < st.total));
    // total：滚动式的 (底下没写还有几个) 读完之前不知道一共几个
    return { opts, cur: opts.findIndex((o) => o.gi === (busy ? st.home : st.pos)), snap: w.snap, walking: busy, total: st.scroll && !st.done ? 0 : n };
  }
  // 每次看屏幕 (chatScan) 时：记下这一页，还有没读到的就挪过去 (一次挪一页，挪到了再接着挪)，读全了挪回原来的
  function chatSlashSync(s) {
    if (cmdMode?.s !== s || !s.chatView) { s.slash = null; s.chatHeal = null; return; }
    const w = chatSlashWindow(s);
    if (!w || !w.win.length) return chatSlashHeal(s);
    s.chatHeal = null;
    let st = s.slash;
    // scroll：底下没写「↓ n more」(2.1.319 实测：一屏只画放得下的 9 个左右，指着的停在中间、跟着往下滚，最后一个再按 ↓ 回到第一个，一共 82 个，
    // 从来不写还有几个；以前当成就这几个，「共 10 个」—— 项目负责人一直说的「/ 触发出来的命令不全」，他的 NAS 上就是 2.1.319)
    // 这个标签里见过「↓ n more」(2.1.332 那种，打 / 的全部命令一定写)：没写的就是全部，不用挪着试
    if (w.up + w.down) s.chatSlashInd = true;
    // 要挪着试的：没写还有几个、这个标签里也没见过写的，而且画了 6 个以上 (2.1.319 一屏最多 10 个左右) 或者贴着屏幕最下面 (可能放不下截掉了)
    if (!st || st.key !== w.key) st = s.slash = { key: w.key, all: [], home: 0, walking: false, done: false, steps: 0 };
    // 还没开始挪 (等手停的时候屏幕可能刚画了一半)：按现在这一屏定是哪种、指着的是哪个 (它默认指着的，挪完回到这)
    if (!st.steps && !st.done) {
      const sc = !(w.up + w.down) && !s.chatSlashInd && (w.win.length >= 6 || w.full);
      if (sc !== st.scroll) { st.scroll = sc; st.all = []; }
      st.home = sc ? w.sel : w.up + w.sel;
    }
    if (st.scroll && w.up + w.down) { st.scroll = false; st.all = []; } // 又写了 (2.1.332 那种)
    if (st.scroll) return chatSlashScroll(s, st, w);
    st.total = w.up + w.win.length + w.down;
    w.win.forEach((it, j) => { st.all[w.up + j] = it; });
    st.pos = w.up + w.sel;
    if (st.waitPos != null) {
      // 还没挪到 (还没画出来)：过一会儿再看 (它画完那一下可能正好没看到，之后没有新输出就不会再看)
      if (st.pos !== st.waitPos && Date.now() - st.waitAt < 2500) { clearTimeout(st.t); st.t = setTimeout(() => { if (s.slash === st) chatScan(s); }, 150); return; }
      st.waitPos = null; // 到了 / 等太久了
      if (!st.walking) return;
    }
    if (st.done) return;
    let miss = -1;
    for (let i = 0; i < st.total; i++) if (!st.all[i]) { miss = i; break; }
    const move = (to) => {
      if (st.aborted) return;
      const d = to - st.pos;
      if (d) send(s, { type: 'data', data: keySeq(d > 0 ? 'down' : 'up', {}).repeat(Math.abs(d)) });
      st.waitPos = to; st.waitAt = Date.now();
      clearTimeout(st.t); st.t = setTimeout(() => { if (s.slash === st) chatScan(s); }, 150);
    };
    if (miss >= 0 && !st.walking && chatSlashIdle(s, st)) return;
    if (miss >= 0 && st.steps < 30 && !inputLocked(s)) {
      // 它让指着的那个停在这一页中间 (2.1.332 实测：21 个一页，指着的是第 11 个；到头了才贴边)：
      // 要这一页从没读到的那个开始，就挪到它往后半页 (这一页里指着的那个前面有几个)
      const half = w.up > 0 && w.down > 0 ? w.sel : Math.floor(w.win.length / 2);
      st.walking = true; st.steps++;
      move(Math.min(st.total - 1, Math.max(0, miss + half)));
    } else if (st.walking || miss >= 0) {
      st.walking = false; st.done = true;
      move(st.home); // 读全了：挪回原来指着的那个
    } else st.done = true;
  }
  // 滚动式的列表 (底下没写还有几个，见上面)：读到的这一屏按名字和已经读到的对齐 (第一屏从第一个开始)，接在后面；
  // 还没到底就挪到这一屏最后一个 (一定在，不会挪过头绕回第一个漏掉中间的)，它往下滚、露出后面的，等画出来再读。
  // 到底了 = 指着的就是这一屏最后一个 (下面没有了，它不再往下滚)；读全了挪回原来指着的那个
  function chatSlashScroll(s, st, w) {
    let base = st.all.length ? -1 : 0;
    for (let j = 0; j < w.win.length && base < 0 && st.all.length; j++) { const k = st.all.findIndex((o) => o.c === w.win[j].c); if (k >= 0) base = k - j; }
    if (base === -1 && st.all.length) { if (!st.done) { st.done = true; st.walking = false; } return; } // 对不上 (画乱了)：不读了，用读到的
    if (base < 0) { st.all.unshift(...w.win.slice(0, -base)); st.home -= base; if (st.waitPos != null) st.waitPos -= base; base = 0; }
    w.win.forEach((it, j) => { st.all[base + j] = it; });
    st.pos = base + w.sel;
    const move = (to) => {
      if (st.aborted) return;
      const d = to - st.pos;
      if (d) send(s, { type: 'data', data: keySeq(d > 0 ? 'down' : 'up', {}).repeat(Math.abs(d)) });
      st.waitPos = to; st.waitAt = Date.now();
      clearTimeout(st.t); st.t = setTimeout(() => { if (s.slash === st) chatScan(s); }, 150);
    };
    if (st.waitPos != null) {
      const arrived = st.pos === st.waitPos || (st.probeFrom != null && st.pos !== st.probeFrom);
      if (!arrived && Date.now() - st.waitAt < 2500) { clearTimeout(st.t); st.t = setTimeout(() => { if (s.slash === st) chatScan(s); }, 150); return; }
      st.waitPos = null;
      if (st.probeFrom != null) { // 在这一屏最后一个上又按了一下 ↓
        const from = st.probeFrom;
        st.probeFrom = null;
        if (st.pos <= from) { st.done = true; st.walking = false; move(st.home); return; } // 回到了第一个 (或者没动)：到底了
      } else if (!st.walking) return;
    }
    if (st.done) return;
    if (st.steps >= 60 || inputLocked(s)) { st.done = true; if (st.walking) { st.walking = false; move(st.home); } return; } // 挪太多次了：用读到的
    if (!st.walking && chatSlashIdle(s, st)) return;
    st.walking = true; st.steps++;
    // 指着的就是这一屏最后一个：再按一下 ↓，往下滚了 = 还有，回到第一个 = 到底了 (2.1.319 让指着的停在中间，到底了才贴着最下面；
    // 别的版本要是挪出边才滚，这样也不会误当成到底)
    if (w.sel >= w.win.length - 1) { st.probeFrom = st.pos; move(st.pos + 1); return; }
    move(st.pos + (w.win.length - 1 - w.sel));
  }
  // 开始在后台挪之前等手停下来 (最后一次打字 0.4 秒以后)：还在打「/compact」时挪的 ↓ 会落在过滤后的列表上，挪到别的命令，
  // 接着回车执行的就不是打的那个了 (测试里打「/config」回车成了 /update-config)。返回 true = 还在等
  function chatSlashIdle(s, st) {
    const wait = 400 - (Date.now() - (cmdMode?.typedAt || 0));
    if (wait <= 0) return false;
    clearTimeout(st.t); st.t = setTimeout(() => { if (s.slash === st) chatScan(s); }, wait + 20);
    return true;
  }
  // 命令模式里自己按的键 (打字、↑ ↓、回车、退格，见 28-keys.js 的 sendKeys)：在后台挪着读的马上停 (之后不再发 ↓)。
  // 按的是 ↑ ↓ / 回车 / Tab：它指着的可能被挪走了，先挪回它原来指着的那个 (列表里亮着的就是它) 再按 —— 回车执行的是看到的那个。
  // 打字、退格：它按新打的重新过滤、指着第一个，不用挪
  // 斜杠命令刚执行 (命令模式里回车、点了命令列表里的、输入栏整句发的「/…」)：Claude Code 算一下就好的 (/context、/agents) 自己也只转 0.2 秒左右
  // (CLI 里一闪「esc to interrupt」，服务端照实报运行中)，对话里前 0.8 秒先不转圈 (服务端看到它停了再报空闲还要 0.3 秒左右)，免得最下面闪一下「运行中」
  // (v1.87.4：chatreal 4 次里约 1 次 /context 后闪一下，项目负责人 2026-12-05「都优化一下」)；超过 0.8 秒还在跑的照常显示。
  // 发之前已经在干活 (排着队的) 不管：照常一直转
  const CHAT_SLASH_QUIET = 800;
  function chatSlashRan(s) { if (s?.chatView && s.srvState?.cls !== 'run') s.chatSlashAt = Date.now(); }
  function chatCmdKey(s, data) {
    if (cmdMode?.s !== s) return data;
    if (/\r$/.test(data)) chatSlashRan(s); // 命令模式里回车 = 执行 (电脑 cmdEnter、手机回车都走这里)
    cmdMode.typedAt = Date.now();
    const st = s.slash;
    if (!st || st.aborted) return data;
    let fix = '';
    const at = st.waitPos ?? st.pos;
    if (/^(?:\x1b\[[AB]|\x1bO[AB]|\r|\t)/.test(data) && at != null && at !== st.home) fix = keySeq(st.home > at ? 'down' : 'up', {}).repeat(Math.abs(st.home - at));
    st.aborted = true; st.walking = false; st.done = true; st.waitPos = null; clearTimeout(st.t);
    if (fix) st.pos = st.home;
    return fix + data;
  }
  // 打了 / 却读不出命令列表 (画面不对：项目负责人 2026-11-29 截图里藏着的终端画面叠成一团，「/cd  te-config」「 lear」)：
  // 0.7 秒后还这样，向服务端要一整屏现在的画面 (服务端的终端和主机一样大、按顺序画的，见 10-session.js 的快照带尺寸)，重画后再读。一次命令模式最多要两次
  function chatSlashHeal(s) {
    const h = s.chatHeal ||= { at: Date.now(), n: 0 };
    if (h.n >= 2 || !s.ws || s.ws.readyState !== WebSocket.OPEN) return;
    const wait = 700 - (Date.now() - h.at);
    if (wait > 0) { clearTimeout(h.t); h.t = setTimeout(() => { if (s.chatHeal === h) chatScan(s); }, wait + 20); return; }
    h.n++; h.at = Date.now();
    s.offset = undefined; s.awaitScreen = true; s.screenAt = Date.now();
    send(s, { type: 'sync' });
  }
  // 点了命令列表里的第 i 个：从现在指着的那个按 ↑ / ↓ 挪过去，回车执行 (同 CLI 里选)。还在读全部命令时先不动
  function chatSlashPick(s, i) {
    const cm = chatSlashMenu(s), o = cm?.opts[i];
    if (!o || cm.walking || inputLocked(s)) return;
    chatSlashRan(s);
    const st = s.slash, d = (o.gi ?? i) - (o.gi != null && st ? st.waitPos ?? st.pos : cm.cur); // 还在挪回去的路上：按挪到以后的位置算
    if (d) send(s, { type: 'data', data: keySeq(d > 0 ? 'down' : 'up', {}).repeat(Math.abs(d)) });
    setTimeout(() => send(s, { type: 'data', data: '\r' }), d ? 80 : 0);
    if (cmdMode?.s === s) setCmdMode(false);
    s.slash = null;
    chatScanSoon(s);
  }
  function chatCmdRows(s) {
    const rows = chatScreen(s), y = s.term.buffer.active.cursorY;
    const out = rows.slice(Math.max(0, y - 1), y + 16);
    while (out.length && !out.at(-1).trim()) out.pop();
    return out.join('\n');
  }
  // 发出去的话和对话记录里的对上：Agent 可能改了写法 (Claude Code 把图片路径换成「[Image #1]」、长粘贴写成「[Pasted text #1 …]」、空白)，
  // 去掉这些再比，整句一样或者前 24 个字一样就算 (以前要一字不差，对不上的「已发送」挂一分多钟、和正式那条重复显示)
  const chatNorm = (t) => String(t || '').replace(/\[(Image|Pasted text)[^\]]*\]/gi, ' ').replace(/(^|\s)\S+\.(png|jpe?g|gif|webp|bmp|heic)(?=\s|$)/gi, ' ').replace(/\s+/g, ' ').trim();
  function chatDropPending(s, t) {
    const c = s.chat, b = chatNorm(t);
    const i = c.pending.findIndex((p) => { const a = chatNorm(p.bash != null ? '!' + p.bash : p.t); return a === b || (Math.min(a.length, b.length) >= 8 && a.slice(0, 24) === b.slice(0, 24)); }); // 「! ls」和记下来的「ls」也对得上
    if (i < 0) return;
    clearTimeout(c.pending[i].timer);
    c.pending.splice(i, 1);
  }

  // ---- 状态栏 (项目负责人 2026-11-28「参考 claude code 状态栏，在现在的对话模式快捷键上方显示一个状态栏」)：
  // 终端里 Agent 输入框下面那几行 (Claude Code：settings.json 的 statusLine 配的命令打出来的、「⏵⏵ auto mode on」那一行、右边的提示，
  // 见 09-agents.js 的 status) 照终端里的颜色、粗细画在对话最下面 (手机按键栏、电脑下方输入栏的上面)。
  // 各 Agent 的读法见 09-agents.js 的 status (Claude Code、agy、Codex、pi、OpenCode)，别的用通用的 ruledStatus。
  // 不自己消失 (项目负责人 2026-11-28「nas 中跟 win 主机的状态栏有时候会消失不见，重新优化状态栏这部分，兼容所有的 agent，不同的主机，不能自动消失」)：
  //  - 读不到 (要你选、开着界面、弹着命令列表、它正在重画只画了一半、statusLine 命令还没打出来) 留着上一次的；读到空的也不清 (以前读到空的就藏起来)
  //  - 读到的和显示着的不一样：隔 250ms 再读一次还一样才换 (重画到一半的那一帧不换上去，以前会一会儿少几行)；第一次读到马上显示
  //  - Agent 退出了、连接断了：留着、调淡 (stale)；换了 Agent 才清掉
  // 点一下只留第一行，再点全部显示 (每台设备记住)。v1.86.46 ~ 1.86.54 点模式那一行切模式、点模型 / 思考等级换模型 / 思考等级，v1.86.55 去掉了
  // (项目负责人「去除在状态栏点击模型或者思考等级的功能，去掉在状态栏所有的点击的功能」，接着「点一下收起 / 再点展开这个保留」)
  function chatStatusFold() { try { return localStorage.getItem('sshweb.chatStatusFold') === '1'; } catch { return false; } }
  function chatStatusSync(s, A) {
    const el = s.chatEl && $('.ch-status', s.chatEl);
    if (!el) return;
    const conv = s.chat?.conv, live = !!conv?.live;
    // 换了别的 Agent 才清掉 (对话一会儿对不上、没有对话那一下不算：以前那一下就清了，要等下次读到)
    if (conv?.agent && s.chatStatusAgent !== conv.agent) { if (s.chatStatusAgent) { s.chatStatusHtml = ''; s.chatStatusCand = ''; } s.chatStatusAgent = conv.agent; }
    let h = s.chatStatusHtml || '';
    let ys = null;
    if (live) try { ys = (A.status || ruledStatus)(s.term); } catch { ys = null; }
    const nh = ys?.length ? chatTermRows(s.term, ys) : '';
    if (!nh || nh === h) s.chatStatusCand = '';
    else if (!h || s.chatStatusCand === nh) { h = nh; s.chatStatusCand = ''; }
    else { // 不一样：过一会儿再看一次，还是这样才换
      s.chatStatusCand = nh;
      clearTimeout(s.chatStatusT);
      s.chatStatusT = setTimeout(() => { if (s.chatView) chatScan(s); }, 250);
    }
    s.chatStatusHtml = h;
    el.classList.toggle('stale', !!h && !live);
    if (el._h === h) return;
    el._h = h;
    el.innerHTML = h;
    el.classList.toggle('hidden', !h);
  }
  // 终端第 ys 行 (屏幕上的) → HTML：字的颜色、底色、粗体、淡色、斜体、下划线、反色照终端的；几行共同的缩进去掉
  const ANSI16 = ['#2e3436', '#cc0000', '#4e9a06', '#c4a000', '#3465a4', '#75507b', '#06989a', '#d3d7cf', // xterm.js 默认的
    '#555753', '#ef2929', '#8ae234', '#fce94f', '#729fcf', '#ad7fa8', '#34e2e2', '#eeeeec'];
  function chatAnsiColor(term, i) {
    const c = term._core?._themeService?.colors?.ansi?.[i]?.css; // 终端现在用的色板 (主题里配的)
    if (c) return c;
    if (i < 16) return ANSI16[i];
    if (i >= 232) { const v = (i - 232) * 10 + 8; return `rgb(${v},${v},${v})`; }
    const n = i - 16, f = (x) => (x ? x * 40 + 55 : 0);
    return `rgb(${f(Math.floor(n / 36))},${f(Math.floor(n / 6) % 6)},${f(n % 6)})`;
  }
  function chatTermRows(term, ys) {
    const b = term.buffer.active, cell = b.getNullCell();
    const color = (rgb, pal, v) => (rgb ? '#' + v.toString(16).padStart(6, '0') : pal ? chatAnsiColor(term, v) : '');
    const rows = ys.map((y) => { // 一格一项 (中文、emoji 的后半格跳过)：字、样式、是不是空格
      const line = b.getLine(b.baseY + y), cells = [];
      for (let x = 0; line && x < line.length; x++) {
        line.getCell(x, cell);
        if (!cell.getWidth()) continue;
        const ch = cell.getChars() || ' ';
        let fg = color(cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor()), bg = color(cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor());
        if (cell.isInverse()) [fg, bg] = [bg || 'var(--chat-bg)', fg || 'var(--term-fg)'];
        const st = (fg ? `color:${fg};` : '') + (bg ? `background:${bg};` : '') + (cell.isBold() ? 'font-weight:700;' : '') + (cell.isDim() ? 'opacity:.6;' : '')
          + (cell.isItalic() ? 'font-style:italic;' : '') + (cell.isUnderline() ? 'text-decoration:underline;' : '') + (cell.isInvisible() ? 'visibility:hidden;' : '');
        cells.push({ ch, st, blank: !ch.trim() && !bg });
      }
      const lead = cells.findIndex((c) => !c.blank), end = cells.findLastIndex((c) => !c.blank) + 1;
      return lead < 0 ? null : { cells, lead, end };
    });
    const cut = Math.min(...rows.map((r) => (r ? r.lead : Infinity)));
    return rows.map((r) => {
      let h = '', seg = null;
      const flush = () => { if (seg) h += seg.st ? `<span style="${seg.st}">${esc(seg.t)}</span>` : esc(seg.t); };
      for (const c of r ? r.cells.slice(cut, r.end) : []) {
        if (seg?.st === c.st) seg.t += c.ch; else { flush(); seg = { st: c.st, t: c.ch }; }
      }
      flush();
      return `<div>${h || ' '}</div>`;
    }).join('');
  }

  // ---- 从终端屏幕上读：在干活的那一行、模式、要你选的选项
  function chatScanSoon(s) {
    if (s.chatScanT) return;
    s.chatScanT = setTimeout(() => { s.chatScanT = 0; chatScan(s); }, 120);
  }
  function chatScreen(s) {
    const b = s.term.buffer.active, rows = [];
    for (let y = 0; y < s.term.rows; y++) rows.push(b.getLine(b.baseY + y)?.translateToString(true) || '');
    return rows;
  }
  function chatScan(s) {
    chatFocusReport(s);
    if (!s.chatView) return;
    // tail：最下面有字的 15 行 (对话短时它画在屏幕上半截、下面全是空行，以前取整屏最后 15 行，转圈那一行在上面看不到)
    const A = chatAgent(s.chat?.conv?.agent), rows = chatScreen(s), tail = rows.slice(0, rows.findLastIndex((r) => r.trim()) + 1).slice(-15).join('\n');
    const bm = A.busy?.exec(tail);
    s.chatBusyText = bm ? chatBusyZh(bm[1].trim()) : '';
    s.chatCompacting = !!bm && /^Compacting/i.test(bm[1].trim()); // /compact 在压缩 (不报钩子，服务端不知道在跑，见 chatRefreshLive)
    // 正在写的回复 (还没记进会话文件，Agent 写完一段才记)：先显示终端里那一段，记进来了就换成正式的
    // (项目负责人 2026-11-28 让把分析里的「回复按段出来，长回复要等很久」也做了；真的 Claude Code 一边收一边画在终端里)
    const live = s.srvState?.cls === 'run' && s.chat?.conv?.live && A.stream ? A.stream(rows, s.term.cols) : '';
    const lastText = [...(s.chat?.items || [])].reverse().find((x) => x.k === 'text' || x.k === 'user');
    const flat = (t) => String(t || '').replace(/[\s*_`#>-]+/g, '');
    s.chatStream = live && !(lastText?.k === 'text' && flat(lastText.t).startsWith(flat(live).slice(0, 20))) ? live : '';
    chatStatusSync(s, A);
    const sg = !bm && A.suggest ? A.suggest(s.term) : '';
    if (sg !== (s.chatSuggest || '')) { s.chatSuggest = sg; if (s === active) chatSuggestSync(); }
    const w = chatChoice(rows, s.term.cols, !!s.winHost);
    const waiting = s.srvState?.label === '待选择';
    // 输入框不见了、也不在干活：终端里开着 /config、/model、/resume 这类界面 (斜杠命令打开的，排队的斜杠命令这一轮做完才打开)。
    // 以前对话里什么都不显示，接着发的话都打进了那个界面，看着就是「斜杠命令不成功」(项目负责人「agent 在干活的时候触发 / 命令不成功」)：
    // 显示终端画面 + ↑ ↓ 回车 Esc。连着两次都这样才算 (屏幕正在重画时可能刚好看到一半)
    // Claude Code 退出时打的「Resume this session with: claude --resume …」在最下面：它退出了 (服务端也会认出来，见 lib/status.js 的 claudeExitedOnScreen)，不是界面
    // 打了 /exit (或 /quit)、它回了一句「⎿ Goodbye!」这类正在退出 (Windows 上退出慢，钩子的退出事件到之前有一阵屏幕停在这里；项目负责人 2026-11-28 截图) 也不是界面
    const tail5 = rows.filter((r) => r.trim()).slice(-5);
    const ex = tail5.findLastIndex((r) => /^\s*[❯>]\s*\/(?:exit|quit)\s*$/.test(r));
    const gone = /Resume this session with:?\s*\n\s*claude (?:--resume|-r) [\w-]{8,}/.test(tail5.join('\n'))
      || (ex >= 0 && tail5.length - ex <= 3 && tail5.slice(ex + 1).every((r) => /^\s*⎿/.test(r)));
    // 命令模式 (打了 /) 里弹的是命令列表，做成了按钮 (chatRefreshLive)，不是界面
    // 要看到它界面最下面的「Esc to cancel」这类提示才算 (A.dialog)：以前只看没有输入框，退出 / 重画到一半只剩状态栏时也冒黄框
    const panel = !w && !waiting && !bm && !gone && cmdMode?.s !== s && !!A.dialog && !!s.chat?.conv?.live && A.dialog(rows);
    s.chatPanelN = panel ? (s.chatPanelN || 0) + 1 : 0;
    const snap = () => rows.filter((r, i, a) => r.trim() || a[i - 1]?.trim()).slice(-24).join('\n');
    s.chatWait = chatPickHold(s, w || (waiting ? { q: s.srvState.detail || '需要你在终端里操作', opts: [], cur: -1, snap: snap() }
      : s.chatPanelN >= 2 ? { q: '终端里打开了一个界面 (/config、/model 这类)：用下面的键操作，打的字也会打进去', opts: [], cur: -1, snap: snap() } : null), rows, A);
    if (s.chatPanelN === 1) chatScanSoon(s); // 再看一次
    chatTakeBack(s, rows);
    chatSlashSync(s); // 命令模式：读全部命令 (见上面)
    // 它输入框里有字、对话里看不到 (Ctrl+R 搜到的那句、在终端里直接打的、Esc 放回去没拿走的)：对话最下面写出来，能回车发出 / 拿过来改 / 清掉。
    // 停了 0.8 秒还在才算 (下方输入框发消息时字会先显示在它输入框里一下再回车)；淡色的预测、排队提示、正在发的不算
    let ai = '';
    if (A.inputBox && !cmdMode && !s.chatWait) {
      const inp = chatAgentInput(rows);
      if (inp?.t && inp.t !== s.chatSuggest && !/press up to edit queued/i.test(inp.t) && !(s.chat?.pending || []).some((p) => chatNorm(p.t) === chatNorm(inp.t))) ai = inp.t;
    }
    if (ai !== (s.chatInpRaw || '')) { s.chatInpRaw = ai; s.chatInpAt = Date.now(); clearTimeout(s.chatInpT); if (ai) s.chatInpT = setTimeout(() => { if (s.chatView) chatScan(s); }, 850); }
    s.chatInpText = ai && Date.now() - s.chatInpAt >= 800 ? ai : '';
    // 命令模式里它输入框的「/」没了 (删掉了、在别的设备上删的、选了命令执行了)：退出命令模式，命令列表那块收起
    // (项目负责人「我触发 / 命令之后，删除掉 /，那个黄色框应该自动去掉才对」；以前只靠这台设备上数退格，没数对就一直开着)。
    // 先要看到过它输入框里是 / 开头 (刚打的 / 它还没显示出来时不算)
    if (cmdMode?.s === s && A.inputBox) {
      const inp = chatAgentInput(rows);
      if (inp && inp.t.startsWith('/')) cmdMode.saw = true;
      else if (inp && cmdMode.saw) setCmdMode(false);
    }
    if (s.chatWait && !w) s.chatSnapOpen = true;
    chatRefreshLive(s);
    if ((s.chatWait || cmdMode?.s === s) && !s.chatHist) chatKeepBottom(s);
  }
  // 屏幕最下面的选择框：「❯」(Codex 是「›」) 指着的那一项 + 同样缩进的几项；更深的缩进是上一项的说明 / 续行。
  // 输入框那一行 (上下都是横线) 不算；下面要有「Enter to select / ↑↓ to navigate / Esc to cancel」这类提示。
  // Windows 主机上 Claude Code 指着的是「>」(win，同它的输入框，见 09-agents.js 的 inputBox)
  // 左右挪的滑块 (Claude Code 2.1.332 的 /effort：「Faster … Smarter」、一条线上 ▲ 指着现在的、下面「low  medium  high  xhigh  max」、
  // 最下面「←/→ to adjust · … · Enter to save · Esc to cancel」，测试机上实测)：做成按钮，点哪个用 ← → 挪过去再回车 (slider，见 chatPickGo)。
  // 状态栏里点思考等级发的就是 /effort (v1.86.48，项目负责人「点击思考等级的是应该是切换思考等级才是对的」)
  function chatSlider(rows) {
    // 整屏找：它在终端中间往下画，下面常空着好多行。agy 的 /effort 提示是「Keyboard: ←/→ Effort  enter Select  esc Go Back」
    // (项目负责人 2026-11-30 截图「agy 调整思考等级没有出现选项」：标题「Set Effort」、线上 ●───●───◉───○ (◉ 是现在的)、下面 low medium high xhigh)
    const h = rows.findLastIndex((r) => /←\/→ to adjust/i.test(r) || /Keyboard:.*[←<‹]\s*\/\s*[→>›].*\benter\b/i.test(r));
    if (h < 0) return null;
    // agy 的提示写着有哪些键：带「↑/↓ Navigate」的是列表 (/model 下面也有一条思考等级滑块)，按列表认；不带的是滑块 (/effort)。
    // 不往上找「> 」指着的一项：上面的对话里也可能有「> 」开头的行，以前会把滑块当成列表、按钮上是对话 (v1.86.58)
    if (/^\s*Keyboard:/i.test(rows[h])) {
      if (/[↑↓]\s*\/\s*[↑↓]|\bNavigate\b/i.test(rows[h])) return null;
    } else {
      // Claude Code 的：上面有指着的一项 (❯ / >) 是列表界面，按列表认 (chatChoice)；往上找到长横线为止 (/effort 上面是打的「❯ /effort」和一条横线，那个不算)
      for (let i = h - 1; i >= Math.max(0, h - 24); i--) { if (/^\s*[─━]{20,}\s*$/.test(rows[i])) break; if (/^\s*[❯›>]\s+\S/.test(rows[i])) return null; }
    }
    for (let i = h - 1; i >= Math.max(0, h - 8); i--) {
      // 行首连着的几个等级 (终端宽时后面还有「Tab to toggle」(Ultracode 的开关)，不算)
      const words = [];
      for (const w of rows[i].matchAll(/\S+/g)) { if (!/^(low|medium|high|xhigh|max|auto)$/i.test(w[0])) break; words.push(w); }
      if (words.length < 2) continue;
      const mk = [rows[i - 1], rows[i - 2]].find((r) => /[▲◉]/.test(r || '')), mc = mk ? mk.search(/[▲◉]/) : -1; // Claude 是 ▲，agy 是 ◉
      const mid = (w) => w.index + w[0].length / 2;
      const cur = mc < 0 ? -1 : words.reduce((b, w, j) => (Math.abs(mid(w) - mc) < Math.abs(mid(words[b]) - mc) ? j : b), 0);
      let q = '';
      for (let k = i - 1; k >= Math.max(0, i - 6); k--) { const t = rows[k].trim(); if (/^[A-Za-z][\w ]{0,30}$/.test(t) && !/\b(Faster|Smarter)\b/.test(t)) { q = t; break; } }
      const snap = rows.slice(Math.max(0, i - 6), h + 1).join('\n');
      return { q: q || '选一项', opts: words.map((w) => ({ t: w[0] })), cur, snap, tabs: '', more: false, slider: true };
    }
    return null;
  }
  function chatChoice(rows, cols = 80, win = false) {
    const sl = chatSlider(rows);
    if (sl) return sl;
    // agy 的界面 (最下面「Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back」)：指着的那项前面是「>」(同 Windows 上的 Claude Code)
    // (项目负责人 2026-11-30 截图「agy 选择模型」没出现选项，v1.86.52)
    const agyKb = rows.some((r) => /^\s*Keyboard:.*\benter\b/i.test(r));
    if (agyKb) win = true;
    const n = rows.length, from = Math.max(0, n - 30);
    const PT = win ? /^(\s*)[❯›>]\s+(\S.*)$/ : /^(\s*)[❯›]\s+(\S.*)$/, PC = win ? /^[❯›>]/ : /^[❯›]/;
    let at = -1, m = null;
    for (let i = n - 1; i >= from; i--) {
      const x = PT.exec(rows[i]);
      if (!x) continue;
      const sep = (r) => /^\s*[─━╌—-]{6,}/.test(r || '');
      if (sep(rows[i - 1]) && sep(rows[i + 1])) continue; // 输入框
      at = i; m = x; break;
    }
    if (at < 0) return null;
    const ind = m[1].length, col = ind + 2;
    const indent = (r) => /^\s*/.exec(r || '')[0].length;
    // 不算选项、跳过的：框线 (/permissions、/resume 上面的搜索框「╭─ │ ⌕ Search… ╰─」)、「↓ 4 more」「↑ 3 more」(列表一屏放不下，见 more)
    const skip = (r) => /^\s*[╭╰│┌└├╮╯]/.test(r || '') || /^\s*[↑↓]\s*\d+\s+more\b/.test(r || '') || /[◂▸◉]/.test(r || ''); // ◂ ●──◉──○ ▸：agy 列表下面的思考等级滑块
    const isOpt = (r) => { const x = /^(\s*)(\S.*)$/.exec(r || ''); return x && (x[1].length === col || x[1].length === ind) && !/^[─━╌—-]{6,}/.test(x[2]) && !PC.test(x[2]) && !skip(r) ? x[2] : null; };
    const deeper = (r) => { const x = /^(\s*)(\S.*)$/.exec(r || ''); return x && x[1].length > col ? x[2] : null; };
    // 空行那边接着的还是这个列表：缩进和没选中的项一样 (/rewind、/resume 一项一段，中间空一行；/hooks 按事件分组)，或者是选中的那项。
    // 缩进少的 (「Learn more: …」、最下面的提示、上面的标题) 不是
    const goesOn = (r) => !!r && ((indent(r) === col && /\S/.test(r) && !skip(r) && !PC.test(r.trim())) || (PT.exec(r)?.[1].length === ind));
    const opts = [];
    let top = at, more = false;
    const isSubmit = (r) => /^\s+Submit\s*$/.test(r || ''); // Claude Code 问你问题的多选题：选项下面不带编号的「Submit」(2.1.332 实测，↓ 挪得到)
    for (let i = at - 1; i >= from; i--) { // 往上找同一组的
      if (!rows[i].trim()) { let k = i - 1; while (k >= from && !rows[k].trim()) k--; if (k >= from && goesOn(rows[k]) && isOpt(rows[k]) != null && !/\?$|？$/.test(rows[k].trim())) { i = k + 1; continue; } break; }
      if (skip(rows[i])) { if (/^\s*[↑↓]\s*\d+\s+more\b/.test(rows[i])) { more = true; continue; } break; }
      if ((/^\s*[─━╌—-]{6,}/.test(rows[i]) && (isOpt(rows[i - 1]) != null || isSubmit(rows[i - 1]))) || isSubmit(rows[i])) continue; // 「Chat about this」上面的分隔线、Submit
      if (deeper(rows[i]) != null) continue;
      const t = isOpt(rows[i]);
      if (t == null || /\?$|？$/.test(t)) break;
      top = i;
    }
    let cur = -1, blk = 0, lastBlk = -1;
    const blkOf = []; // 每个选项在第几段 (中间空一行就是下一段)
    for (let i = top; i < n; i++) {
      const r = rows[i];
      if (/^\s*[─━╌—-]{6,}/.test(r)) continue; // 中间的分隔线 (Claude 的「Chat about this」上面)
      if (!r.trim()) { let k = i + 1; while (k < n && !rows[k].trim()) k++; if (opts.length && !goesOn(rows[k])) break; if (opts.length) blk++; i = k - 1; continue; }
      if (skip(r)) { if (/^\s*[↑↓]\s*\d+\s+more\b/.test(r)) more = true; continue; }
      const sel = PT.exec(r);
      if (sel && sel[1].length === ind) { cur = opts.length; blkOf.push(blk); opts.push({ t: sel[2].trim(), d: '', ...(sel[2].trim() === 'Submit' && { submit: true }) }); continue; }
      if (isSubmit(r) && opts.length) { blkOf.push(blk); opts.push({ t: 'Submit', d: '', submit: true }); continue; } // 多选题的「Submit」：一个按钮 (挪过去回车 = 交这一题)
      // 更深的缩进：上一行写满了一行 (终端宽度) 是这一项折过来的，接回去；不然是说明 (选择题选项下面的那行)
      if (deeper(r) != null && opts.length) {
        const o = opts[opts.length - 1], t = deeper(r).trim();
        if (rows[i - 1].trimEnd().length >= cols - 8 && !o.d) o.t += ' ' + t;
        else o.d = (o.d ? o.d + ' ' : '') + t;
        continue;
      }
      const t = isOpt(r);
      if (t == null || /^(Enter|Esc|↑|↓|Tab)\b|to (select|navigate|cancel|confirm)/i.test(t)) break;
      blkOf.push(blk); opts.push({ t: t.trim(), d: '' });
      lastBlk = blk;
    }
    // 一段好几行 (中间空行隔开的列表)：选中的那项是它那段的第一行 = 一段是一项，下面几行是说明 (/resume 的「13 seconds ago · HEAD」、/rewind 的「No code changes」)；
    // 选中的不是第一行 = 每段第一行是分组的标题 (/hooks 的「PreToolUse  before tool execution」)，只显示、不能点 (它的光标跳过标题)
    if (cur >= 0 && blkOf.some((b, k) => k && b === blkOf[k - 1]) && new Set(blkOf).size > 1) {
      const head = blkOf.indexOf(blkOf[cur]) === cur;
      const out = [];
      let ncur = -1;
      opts.forEach((o, k) => {
        const first = blkOf.indexOf(blkOf[k]) === k;
        if (head && !first && !o.submit) { const h = out[out.length - 1]; if (h) h.d = (h.d ? h.d + ' · ' : '') + o.t + (o.d ? ' ' + o.d : ''); return; }
        if (k === cur) ncur = out.length;
        out.push(!head && first && k !== cur && blkOf.filter((b) => b === blkOf[k]).length > 1 ? { ...o, hdr: true } : o);
      });
      opts.splice(0, opts.length, ...out); cur = ncur;
    }
    // 最下面的提示 (找到屏幕最下面：列表长的 /release-notes、/config 提示在二十几行以下，以前只看 14 行，认不出、显示成「终端里打开了一个界面」)
    const hint = rows.slice(at).some((r) => /enter(\/\S+)? to (select|confirm|view|continue|resume|change)|to navigate|esc to (cancel|exit|clear|close|go back)|tab to amend|type to filter|^\s*Keyboard:.*\benter\b/i.test(r));
    // Claude Code 问你问题 (AskUserQuestion)：上面一行「←  ☒ 数据库  ☐ 功能  ✔ Submit  →」(☒ 答过的)
    let tabsRow = -1;
    for (let i = top - 1; i >= Math.max(0, top - 14); i--) if (/^\s*←\s.*→\s*$/.test(rows[i])) { tabsRow = i; break; }
    // 一定要有提示：对话区里以前说的话也画成「❯ …」，回答里也常有「1. 2.」的列表，光看编号会认错。
    // 问你问题的最后一屏「Review your answers」底下没有提示 (2.1.332 实测)，有上面那行也算
    if (opts.filter((o) => !o.hdr).length < 2 || (!hint && tabsRow < 0)) return null;
    // 问题：选项上面最近一行有字的 (不是分隔线、框线，也不是别的「❯」：/memory 上面还有一个「❯ Auto-memory on」)
    let q = '';
    for (let i = top - 1; i >= Math.max(0, top - 8); i--) { const t = rows[i].trim(); if (t && !/^[─━╌—-]{6,}/.test(t) && !skip(rows[i]) && !PC.test(t) && !/^Search:/i.test(t)) { q = t.replace(/^[☐☒■□◆●]\s*/, ''); break; } } // agy 的搜索框「Search: █」不是问题
    // 一次问好几题：那一行写在问题下面，看得到哪几题、答了没有；最后一屏「Review your answers」把答了什么接在后面
    const tabs = tabsRow < 0 ? '' : rows[tabsRow].trim().replace(/^←\s*|\s*→$/g, '').replace(/\s{2,}/g, ' · ');
    if (tabsRow >= 0 && rows.slice(tabsRow, top).some((r) => /Review your answers/.test(r))) {
      q = 'Review your answers：' + rows.slice(tabsRow + 1, top).map((r) => r.trim()).filter((t) => /^[●→]/.test(t)).map((t) => t.replace(/^●\s*/, '')).join(' ');
    }
    const snap = rows.slice(Math.max(0, top - 12)).filter((r, i, a) => r.trim() || a[i - 1]?.trim()).join('\n');
    return { q, opts, cur, snap, tabs, more };
  }
  // 点了第 i 项：从现在指着的那项按 ↑ / ↓ 挪过去，再回车
  function chatPick(s, i) {
    const w = s.chatWait;
    if (!w || inputLocked(s) || w.picking || !w.opts[i] || w.opts[i].hdr) return;
    chatPickGo(s, w.opts[i].t, i, w.cur);
    // 选项那块不先收起 (以前 s.chatWait = null：那块先没了，等它重画完读出来又出现，看着一闪；项目负责人 2026-11-29「点击你封装好的选择项的时候，
    // 画面闪烁再出来已经勾选，优化一下」)：先照点的改好 —— 指着点的那个，多选题的「[ ]」改成「[✔]」(勾着的改回「[ ]」)，按钮先不能点；
    // 屏幕上读出点完以后的样子再换过去 (见 chatScan 的 chatPickHold)，读不出选择框了 (这题答完、回到输入框) 才收起
    const opts = w.opts.map((x, k) => k !== i || x.submit ? x : { ...x, t: x.t.replace(/\[( |✔|✓|x|X)\]/, (m, c) => (c === ' ' ? '[✔]' : '[ ]')) });
    s.chatWait = { ...w, opts, cur: i, picking: Date.now(), from: w, pick: i };
    chatRefreshLive(s);
    setTimeout(() => chatScanSoon(s), 900); // 屏幕一直没变：到时候照屏幕上的
  }
  // 挪到点的那项再回车 (v1.86.33 起)：按 ↑ / ↓ 挪，挪完看屏幕上指着的是不是它，是了才回车。以前按位置算好按几下就回车，
  // 可列表里有它的光标跳过的行 (/config 里「Thinking can't be turned off…」那种说明、/hooks 的分组标题)、一屏放不下往下滚 (「↓ 19 more」)，
  // 按位置算会停在别的项上回车 —— /config 里就是改错了设置。挪不到 (试 10 次) 就不回车。
  // 按了键 0.25 秒列表都没变 (它不重画指着的那个、线路慢)：照以前的，当挪到了，回车
  async function chatPickGo(s, label, i0, cur0) {
    const norm = (t) => String(t || '').replace(/\[( |✔|✓|x|X)\]/g, '[]').replace(/\s+/g, ' ').trim();
    const want = norm(label), read = () => chatChoice(chatScreen(s), s.term.cols, !!s.winHost);
    const sig = (w) => (w ? JSON.stringify([w.cur, w.opts.map((o) => o.t)]) : '');
    const enter = () => { send(s, { type: 'data', data: '\r' }); setTimeout(() => chatScanSoon(s), 60); };
    for (let k = 0; k < 10; k++) {
      const now = read();
      if (!now || s.closed || inputLocked(s)) return;
      const c = now.cur;
      if (c >= 0 && norm(now.opts[c].t) === want) return enter();
      const hits = now.opts.map((o, j) => (!o.hdr && norm(o.t) === want ? j : -1)).filter((j) => j >= 0);
      const to = hits.length ? hits.reduce((a, b) => (Math.abs(b - i0) < Math.abs(a - i0) ? b : a)) : -1;
      const d = to >= 0 ? to - (c < 0 ? 0 : c) : (i0 > cur0 ? 1 : -1); // 不在这一屏 (滚出去了)：往那边挪一下
      if (!d) return enter();
      const [fw, bk] = now.slider ? ['right', 'left'] : ['down', 'up']; // 滑块左右挪 (见 chatSlider)
      send(s, { type: 'data', data: (d > 0 ? keySeq(fw, {}) : keySeq(bk, {})).repeat(Math.abs(d)) });
      const before = sig(now);
      let moved = false;
      for (let t = 0; t < 10 && !moved; t++) { await new Promise((r) => setTimeout(r, 25)); moved = sig(read()) !== before; }
      if (!moved) return enter();
    }
  }
  // 点了选项以后屏幕上读出来的 (next) 换不换上去：还是点之前的样子 (按键还没到)、正在挪 (还没挪到点的那个)、正在重画 (一下子没有选择框
  // 或者只有没选项的兜底框、也还没回到输入框) 时留着照点的改好的，不跟着闪；点完的样子出来了 (题目换了 / 点的那个勾上了)、回到了输入框、过了 0.8 秒就照屏幕上的
  function chatPickHold(s, next, rows, A) {
    const w = s.chatWait;
    if (!w?.picking || Date.now() - w.picking > 800) return next;
    const J = JSON.stringify, f = w.from;
    // 没读出选择框：回到输入框了 = 答完了，收起；清屏重画到一半 (服务端还说待选择时是没有选项的「需要你在终端里操作」那种) 留着
    if (!next?.opts?.length) return !next && A.inputBox?.(rows) ? null : w;
    if (next.q !== f.q || (next.tabs || '') !== (f.tabs || '')) return next;
    return J(next.opts) !== J(f.opts) && next.cur === w.pick ? next : w;
  }

  // ---- 点击 (整个对话界面一个监听)
  async function chatClick(s, e) {
    const b = e.target.closest('[data-a]');
    if (!b || !s.chatEl.contains(b)) return;
    const a = b.dataset.a, item = b.closest('.ch-item');
    if (a === 'fold' && item) {
      const id = item.dataset.id, open = !item.classList.contains('open');
      if (open) s.chat.open.add(id); else s.chat.open.delete(id);
      const it = s.chat.byId.get(id);
      if (it) { const n = chatItemEl(s, it); item.replaceWith(n); chatFold(s, n); }
      if (open && it?.agent) chatSubLoad(s, it.agent);
    } else if (a === 'proc') chatProcToggle(s, b.closest('.ch-proc'));
    else if (a === 'stfold') { // 状态栏：点一下只留第一行，再点全部显示 (哪里都一样，每台设备记住)
      const f = !chatStatusFold();
      try { localStorage.setItem('sshweb.chatStatusFold', f ? '1' : ''); } catch {}
      for (const x of sessions) { if (x.chatEl) $('.ch-status', x.chatEl).classList.toggle('fold', f); }
    }
    else if (a === 'img' && item) { // 点开你说的话里的图片：问服务端要 (见 lib/session/chat.js 的 chatImg)
      (s.chatImgs ||= new Map()).set(item.dataset.id, 'loading');
      send(s, { type: 'chat-img', id: item.dataset.id });
      const it = s.chat.byId.get(item.dataset.id); if (it) chatRenderItem(s, it, false);
    } else if (a === 'imgbig') b.classList.toggle('big'); // 点图片放大 / 缩回
    else if (a === 'codemore') { // 长代码块展开 / 收起
      const pre = b.previousElementSibling, open = !pre?.classList.contains('open');
      pre?.classList.toggle('open', open);
      b.textContent = open ? '收起' : `展开全部 (${b.dataset.n} 行)`;
    }
    else if (a === 'ainp') { // 它输入框里的字：回车发出 / 拿到下方输入框 (清掉它的) / 清掉
      if (inputLocked(s)) return;
      const t = s.chatInpText, k = b.dataset.k, n = (t.match(/\n/g) || []).length;
      if (k === 'send') send(s, { type: 'data', data: '\r' });
      else send(s, { type: 'data', data: '\x15\x7f'.repeat(n) + '\x15' });
      if (k === 'take' && t) { if (isTouch) setMobileText(t); else { setDeskText(t); dInput.focus(); dInput.setSelectionRange(t.length, t.length); } }
      s.chatInpText = ''; s.chatInpRaw = t; chatRefreshLive(s); chatScanSoon(s);
    }
    else if (a === 'tcopy') { // 回复下面的复制：这段回复的原文
      const it = s.chat?.byId.get(b.closest('.ch-item')?.dataset.id || '');
      const ok = !!it?.t && await copyText(it.t);
      b.innerHTML = ok ? CH_ICON_OK : CH_ICON_COPY; b.classList.toggle('done', ok);
      fontToast(s, ok ? '已复制' : '复制失败', 1000);
      clearTimeout(b._t); b._t = setTimeout(() => { b.innerHTML = CH_ICON_COPY; b.classList.remove('done'); }, 1200);
    }
    else if (a === 'ucopy') { // 你说的话的复制：复制这句原话 (不带「已发送」「🖼 图片」这些小字)。按钮可能在条目直接下面
      // (正式那条，气泡左边) 也可能在 .ch-tact 里 (刚发的「已发送」那条，v1.86.83 起)，都从整条里找气泡
      const bub = b.closest('.ch-item')?.querySelector('.ch-bubble');
      const t = bub ? [...bub.childNodes].filter((x) => x.nodeType === 3).map((x) => x.textContent).join('') : '';
      const ok = t && await copyText(t);
      b.innerHTML = ok ? CH_ICON_OK : CH_ICON_COPY; b.classList.toggle('done', !!ok);
      fontToast(s, ok ? '已复制' : '复制失败', 1000);
      clearTimeout(b._t); b._t = setTimeout(() => { b.innerHTML = CH_ICON_COPY; b.classList.remove('done'); }, 1200);
    }
    else if (a === 'copy') {
      const pre = b.closest('pre');
      const code = pre ? [...pre.childNodes].filter((x) => x !== b).map((x) => x.textContent).join('').replace(/\n$/, '') : '';
      const ok = await copyText(code);
      b.textContent = ok ? '已复制' : '复制失败';
      setTimeout(() => { b.textContent = '复制'; }, 1200);
    } else if (a === 'bottom') { shieldBars(); chatGoLive(s); focusTerm(s); } // 输入栏出来后浏览器补的 click 不落到 ↵ / 📎 上 (见 30-mobile-input.js)
    else if (a === 'sendnow') { // 排队的话立即发送 (Claude Code 的 Ctrl+X Ctrl+S，同按键栏「立即发送」，见 28-keys.js)
      if (inputLocked(s)) return;
      send(s, { type: 'data', data: keySeq('sendnow', {}) });
      for (const q of s.chat.queue.values()) q.sending = true;
      chatRefreshLive(s);
      setTimeout(() => { for (const q of s.chat?.queue.values() || []) q.sending = false; chatRefreshLive(s); }, 5000); // 5 秒还没发出去：按钮恢复
    }
    else if (a === 'fprev' || a === 'fnext') chatFindGo(s, a === 'fprev' ? -1 : 1);
    else if (a === 'fclose') chatFindClose(s);
    else if (a === 'opt') chatPick(s, +b.dataset.i);
    else if (a === 'slashpick') chatSlashPick(s, +b.dataset.i);
    else if (a === 'atpick') chatAtPick(+b.dataset.i);
    else if (a === 'wkey') { if (!inputLocked(s)) send(s, { type: 'data', data: keySeq(b.dataset.k, {}) }); chatScanSoon(s); }
    else if (a === 'snap') { s.chatSnapOpen = !s.chatSnapOpen; chatRefreshLive(s); }
  }

  // ---- 按 Esc 打断 (按键栏、电脑的下方输入框、对话上)。在测试机上用真的 Claude Code 2.1.319 看了 (项目负责人「按 esc 停止不了已发送的消息」)：
  //  - 刚发出去、还没回答就按 Esc：停了，但它把这句放回它自己的输入框 —— 终端藏着看不到，对话里这句照旧在，下一句发出去会接在它后面
  //    (「第一句第二句」连成一句发出去)，看着就是没停住
  //  - 有排队的话时按 Esc：停了这一轮，接着马上把排队的发出去，看着也是没停住；先按 ↑ 把排队的拿回输入框 (会话文件记 popAll) 再按 Esc 就都停了
  // 所以：有排队的先发 ↑ 再发 Esc；之后 4 秒内它输入框里出现的字是你发过的 (刚发的那句、排队的) 就拿到下方输入框 (空着时) 里方便改了再发，
  // 它的输入框用 Ctrl+U 清掉 (一行一下，多行的连着退格接上)，刚才那句气泡上写「已打断 · 放回了输入框」。返回 true = 已经发了，调用的地方不用再发 Esc
  function chatEsc(s) {
    if (!s?.chatView || s.chatWait || cmdMode?.s === s || !chatAgent(s.chat?.conv?.agent).inputBox || inputLocked(s)) return false;
    s.chatEscAt = 0; // 上一次按 Esc 的不算了 (不然 ↑ 拿回来、Esc 还没发出去时就被拿走)
    const armed = () => { s.chatEscAt = performance.now(); s.chatTook = ''; chatScanSoon(s); }; // Esc 发出去以后才去它输入框里拿
    const inp = chatAgentInput(chatScreen(s));
    if (!s.chat?.queue.size && !/press up to edit queued/i.test(inp?.t || '')) { armed(); return false; }
    send(s, { type: 'data', data: keySeq('up', {}) }); // 排队的拿回输入框
    setTimeout(() => { send(s, { type: 'data', data: '\x1b' }); armed(); }, 150);
    return true;
  }
  // Agent 输入框里的字 (上下两条横线中间，「❯ 」后面 (Windows 上是「> 」)；多行的接起来)
  // 打 / 进命令模式前：它输入框里还有字 (按 Esc 打断时它放回去的那句、别的设备上打的、没拿走的)，先清掉 ——
  // 不然打的 / 接在后面 (「慢慢说/」)，它不弹命令列表 (项目负责人 2026-11-29 截图前一句就是「已打断」；测试里 iPhone 接着打 / 就是这样)。
  // 淡色的预测不算 (打字就没了)。同「它的输入框里 → 清掉」：每行 Ctrl+U、退格接到上一行
  function chatCmdPrefix(s) {
    if (!s?.chatView || !chatAgent(s.chat?.conv?.agent).inputBox) return '';
    const t = chatAgentInput(chatScreen(s))?.t;
    if (!t || t === s.chatSuggest) return '';
    return '\x15\x7f'.repeat((t.match(/\n/g) || []).length) + '\x15';
  }
  function chatAgentInput(rows) {
    const sep = (r) => /^\s*─{8,}/.test(r || '');
    for (let i = rows.length - 2; i > 0; i--) {
      if (!sep(rows[i])) continue;
      let j = i - 1;
      while (j > 0 && !sep(rows[j])) j--;
      if (j <= 0 || i - j < 2 || !/^\s*[❯>]/.test(rows[j + 1])) continue;
      const lines = rows.slice(j + 1, i).map((r, k) => (k ? r.replace(/^\s{0,2}/, '') : r.replace(/^\s*[❯>]\s?/, '')).replace(/\s+$/, ''));
      return { t: lines.join('\n').trim(), n: lines.length };
    }
    return null;
  }
  function chatTakeBack(s, rows) {
    if (!s.chatEscAt || performance.now() - s.chatEscAt > 4000 || cmdMode?.s === s) return;
    const inp = chatAgentInput(rows);
    if (!inp?.t || /press up to edit queued/i.test(inp.t) || inp.t === s.chatSuggest) return; // 淡色的预测不是它输入框里的字
    const c = s.chat, b = chatNorm(inp.t);
    const users = c.items.filter((x) => x.k === 'user').slice(-3);
    const same = (t) => { const a = chatNorm(t); return a && (a === b || b.startsWith(a.slice(0, 24)) || a.startsWith(b.slice(0, 24))); };
    // 只认已经进了对话记录的 / 排过队的：正在发的那句 (字先显示在它输入框里、回车还没到) 不能拿走 (见 chatSent)
    const known = [...users.map((x) => x.t), ...(c.qhist || [])];
    if (!known.some(same) || s.chatTook === inp.t) return; // 刚拿过这句 (屏幕还没刷新)：不再来一遍
    s.chatTook = inp.t;
    send(s, { type: 'data', data: '\x15\x7f'.repeat(inp.n - 1) + '\x15' }); // 清掉它的输入框
    const mine = isTouch ? mText() : dInput.value;
    if (!mine) { if (isTouch) setMobileText(inp.t); else { setDeskText(inp.t); dInput.setSelectionRange(inp.t.length, inp.t.length); } }
    const last = users.at(-1);
    if (last && same(last.t)) { (s.chatBack ||= new Set()).add(last.id); if (s.chatEl) chatRenderItem(s, last, false); }
    fontToast(s, mine ? '已打断' : '已打断，刚才的话放回了输入框', 1800);
  }

  // ---- 子 Agent (Claude Code 的 Agent 工具)：点开那一行时问服务端要它做了什么 (它自己的会话文件，见 lib/session/chat.js 的 chatSub)；
  // 还在后台跑时开着就每 3 秒再要一次 (项目负责人 2026-11-28 让把分析里的「子 Agent 的过程完全看不到」也做了)
  const chatSubs = new Map(); // 子 Agent 编号 → { items } / 'loading' / { error }
  function chatSubLoad(s, agent) {
    if (!chatSubs.has(agent)) chatSubs.set(agent, 'loading');
    send(s, { type: 'chat-sub', agent });
  }
  function chatSubHtml(v) {
    if (!v || v === 'loading') return '<div class="ch-path">正在读子 Agent 做了什么…</div>';
    if (v.error) return `<div class="ch-path">读不到子 Agent 的记录 (${esc(v.error)})</div>`;
    if (!v.items.length) return '<div class="ch-path">子 Agent 还没开始</div>';
    return v.items.map((x) => (x.k === 'tool'
      ? `<div class="ch-sub-row"><span class="ch-st">${DONE_ICON[x.st] || DONE_ICON.run}</span><span class="ch-name">${esc(x.name || x.tool)}</span> <span class="ch-sum">${esc(x.sum || x.cmd || x.path || '')}</span></div>`
      : `<div class="ch-sub-text">${esc(x.t)}</div>`)).join('');
  }
  function chatOnSub(s, m) {
    chatSubs.set(m.agent, m.error ? { error: m.error } : { items: m.items || [] });
    const box = s.chatEl?.querySelector(`.ch-sub[data-agent="${CSS.escape(m.agent)}"]`);
    if (box) box.innerHTML = chatSubHtml(chatSubs.get(m.agent));
    // 还在跑、开着：过 3 秒再要
    const it = [...(s.chat?.items || [])].find((x) => x.agent === m.agent);
    clearTimeout(s.chatSubT);
    if (box && it?.st === 'run') s.chatSubT = setTimeout(() => { if (s.chatEl?.querySelector(`.ch-sub[data-agent="${CSS.escape(m.agent)}"]`)) chatSubLoad(s, m.agent); }, 3000);
  }

  // 服务端送来的图片 (点开看的，见 chat 的 img)
  function chatOnImg(s, m) {
    const imgs = s.chatImgs ||= new Map();
    imgs.delete(m.id); // 挪到最后 (最近点开的)
    imgs.set(m.id, m.error || !m.imgs?.length ? 'error' : m.imgs);
    const it = s.chat?.byId.get(m.id);
    if (it && s.chatEl) chatRenderItem(s, it, false);
    chatImgsTrim(s, m.id);
  }
  // 点开看过的图片 (data: 网址，一条最多 8MB) 一共超过 CHAT_IMG_KEEP：最早点开的收回去 (那条变回「点开看」，再点再要)，刚点开的那条留着。
  // 以前一直留着、换了对话也留着，手机上主屏幕 App 一直不刷新时越占越多 (v1.87.1)
  const CHAT_IMG_KEEP = 24 << 20;
  function chatImgsTrim(s, keep) {
    const imgs = s.chatImgs;
    if (!imgs) return;
    const size = (v) => (Array.isArray(v) ? v.reduce((n, u) => n + u.length, 0) : 0);
    let total = 0;
    for (const v of imgs.values()) total += size(v);
    for (const [id, v] of imgs) {
      if (total <= CHAT_IMG_KEEP) break;
      if (id === keep || !Array.isArray(v)) continue;
      total -= size(v);
      imgs.delete(id);
      const it = s.chat?.byId.get(id);
      if (it && s.chatEl) chatRenderItem(s, it, false);
    }
  }

  // ---- 下方输入栏发出去的话 (submitText，见 35-desk-input.js)：进对话记录之前先显示一条「已发送」
  function chatSent(s, text) {
    s.chatRecall = null;
    if (chatAt) chatAt = null; // 发出去了：@ 文件列表收起
    s.chatEscAt = 0; // 按过 Esc 之后又发了：不再去它输入框里拿 (那是正在发的这句)
    if (!s.chatView || !s.chat) return;
    if (text.startsWith('!')) {
      // 你执行的命令 (bash 模式)：它跑完了才记进会话文件 (<bash-input> 和输出一起)，以前跑着的时候对话里只有一个「已发送」的气泡、
      // 下面什么都没有 (项目负责人 2026-11-29 要改)。现在马上画成一行在转圈的「你执行的命令」+ 跑了几秒，记进来了换成正式的那行 (chatOnMsg 里 it.mine)；
      // 不按平常的「多久没进对话记录」算 (长命令跑几分钟也一直在)
      const p = { t: text, bash: text.replace(/^!\s*/, ''), at: Date.now() };
      p.timer = setTimeout(() => { chatDropPending(s, '!' + p.bash); chatRefreshLive(s); }, 30 * 60e3); // 半小时都没记进来 (不是 Claude Code、没记)：不挂着了
      s.chat.pending.push(p);
    } else if (!text.startsWith('/')) {
      // Agent 在干活时发的：先写「排队中」(Claude Code 记了排队以后换成上面的排队那条)，等它停下来再按平常的算多久没进对话记录
      const p = { t: text, queued: s.srvState?.cls === 'run' };
      if (!p.queued) chatPendingTimer(s, p);
      s.chat.pending.push(p);
    }
    chatRefreshLive(s);
    chatToBottom(s);
    if (text.startsWith('/')) { chatSlashRan(s); chatScanSoon(s); } // 斜杠命令可能弹出选择框 (/model、/resume…)
  }
  // ↑ / ↓ (按键栏、电脑下方输入框)：对话显示着、没有要你选的、不在命令模式，输入框空着 (或者是刚翻出来的那句) 时，
  // 翻你以前说过的话放进下方输入框，改一改再发 (同 CLI 里 Agent 自己的 ↑ 翻历史；终端藏着，看不到它输入框里翻出来的。
  // 项目负责人「对话模式中，点击快捷按钮的上下方向键，没有触发出发送的历史消息」)。返回 true = 处理了，不发给终端
  function chatRecall(s, dir, cur) {
    if (!s?.chatView || s.chatWait || cmdMode || !s.chat) return false;
    let r = s.chatRecall;
    if (cur && !(r && r.i < r.list.length && cur === r.list[r.i])) return false; // 输入框里是自己打的字：照常
    if (!cur && (!r || r.i >= r.list.length)) {
      const list = [];
      for (const t of [...s.chat.items.filter((x) => x.k === 'user').map((x) => x.t), ...[...s.chat.queue.values()].map((x) => x.t), ...s.chat.pending.map((x) => x.t)]) {
        if (t && t !== list.at(-1)) list.push(t);
      }
      r = s.chatRecall = { list, i: list.length };
    }
    if (dir === 'down' && r.i >= r.list.length) return false;
    r.i = dir === 'up' ? Math.max(0, r.i - 1) : r.i + 1;
    const t = r.i < r.list.length ? r.list[r.i] : '';
    if (isTouch) setMobileText(t);
    else { setDeskText(t); dInput.setSelectionRange(t.length, t.length); }
    return true;
  }
  function chatPendingTimer(s, p) {
    p.queued = false;
    p.timer = setTimeout(() => { p.slow = true; chatRefreshLive(s); p.timer = setTimeout(() => { chatDropPending(s, p.t); chatRefreshLive(s); }, 60000); }, 8000);
  }
  // 光标放哪：电脑上下方输入框 (同 CLI 模式；下方输入框关着时没地方放，打字时换成终端，见上面的 keydown)
  function chatFocus(s) {
    if (isTouch || !deskOn) return;
    dInput.focus({ preventScroll: true });
  }

  // ---- 滚动：在最下面 = 实时画面，新来的跟着到底；往上翻 60px 以上 = 历史画面 (chatHist)：同 CLI 模式的历史画面 (见 55-local-scroll.js)，
  // 下方输入栏 (按键栏、输入框) 藏起来，右下角「回到实时画面 ✕」(同 CLI 模式的 .ls-close)。回去：点它、电脑上 Esc / End / 直接打字；
  // 同 CLI 历史画面：滑到最底 (输入栏藏起来让出的那段空白也滑过去) 先停着，在最底下再往下滚一下滚轮 / 再按 PageDown、手指再往上推一下才回去
  // (v1.87.0 以前一滑到最底就回去)
  const chatGap = (sc) => sc.scrollHeight - sc.scrollTop - sc.clientHeight;
  function chatOnScroll(s) {
    const sc = s.chatScroll, top = sc.scrollTop, down = top > s.chatTop;
    s.chatTop = top;
    if (!s.chatView) return;
    const gap = chatGap(sc);
    if (!s.chatHist) {
      // 自己在滑 (手指按着、松开 1.5 秒内的惯性、滚轮 / 按键)，而且是「回到实时画面」以后又碰过的：往上 60px 以上进历史画面。
      // 不是自己滑的 (弹 / 收输入法、对话区变大小、上面的条目排出来变高，浏览器自己挪了滚动位置；点了「回到实时画面」以后惯性剩下的那点)：
      // 留在实时画面，拉回最底下 —— 以前弹 / 收输入法有时误进历史画面 (项目负责人「正常在界面展开收好输入法，有可能会误触发进入历史画面」)
      // 手指按着一直算 (自己拖的，不跟它抢)；松开后 1.5 秒内的惯性要是回到实时画面以后才碰的。
      // 按着的手指也要是回到实时画面以后才按下的：点按钮时另一根手指还搭在对话上 (拿手机的拇指)、或者松开的事件没收到 (见 chatBuild 的 touchstart)，
      // 以前照样算，回去以后惯性接着往上滚就又进了历史画面 (v1.87.10)。
      // 而且要是往前看的 (手指往下拖 / 滚轮往上)：手指往上滑 (往新的看) 不进 (项目负责人「有时候往上滑也会触发进入历史会话模式，正常往下滑才对」)
      const after = (t) => (t || 0) > (s.chatLiveAt || -1);
      const user = (s.chatTouchOn && after(s.chatTouchAt)) || (performance.now() - (s.chatUserAt || -1e9) < 1500 && after(s.chatUserAt));
      if (gap > 60 && user && !down && (s.chatIntent === 'older' || s.chatIntent === 'any')) chatHistOn(s);
      else if (gap > 4 && !user) { sc.scrollTop = sc.scrollHeight; s.chatTop = sc.scrollTop; }
      return;
    }
    // 历史画面里滑到最底下不回去：在最底下再滚一下 / 再推一下才回去 (见 chatWheelLive、上面的 touchend)。
    // 回去时同点按钮一样先停住惯性、之后不是再碰的滚动不算 (chatGoLive)：以前快速往下滑回来，惯性 / 回弹又把它带回历史画面
    // (项目负责人「快速从历史画面往上滑退出历史会话界面，他会变回历史画面，当时 agent 是在干活的」)
  }
  // 历史画面里已经在最底下还往下滚 (滚轮 / 触摸板)：回到实时画面 (同 CLI，见 55-local-scroll.js)。看这一下滚之前在不在最底下：
  // 一路滚下来时到底的那一下只停在最底下，再滚一下才回去。返回 true = 回去了
  function chatWheelLive(s, e) {
    if (!s.chatHist || !(e.deltaY > 0) || e.shiftKey || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY) || chatGap(s.chatScroll) >= 4) return false;
    if (e.cancelable) e.preventDefault();
    chatGoLive(s);
    return true;
  }
  function chatHistOn(s) {
    s.chatHist = true;
    $('.ch-bottom', s.chatEl).classList.remove('hidden');
    s.chatScroll.addEventListener('wheel', s.chatWheelHist, { passive: false }); // 在最底下再往下滚回去 (见 chatWheelLive)
    if (active !== s) return;
    // 输入栏藏起来、对话区变高：最下面补一段一样高的空白，看着的不动，离最底下还是那么远 (不然浏览器把滚动位置往上收、又碰到底)
    const sc = s.chatScroll, top = sc.scrollTop, h0 = sc.clientHeight;
    chatAppClass();
    const grow = sc.clientHeight - h0;
    if (grow > 0) { $('.ch-pad', s.chatEl).style.height = grow + 'px'; sc.scrollTop = top; s.chatTop = sc.scrollTop; }
  }
  function chatHistOff(s) {
    s.chatHist = false;
    s.chatScroll.removeEventListener('wheel', s.chatWheelHist);
    $('.ch-pad', s.chatEl).style.height = '';
    $('.ch-bottom', s.chatEl).classList.add('hidden');
    if (active === s) chatAppClass();
    const sc = s.chatScroll;
    sc.scrollTop = sc.scrollHeight; s.chatTop = sc.scrollTop;
  }
  // 回到实时画面 (按钮、电脑上 Esc / End / 直接打字)。历史画面的惯性还没停时点按钮 (项目负责人「回到实时画面的按钮在历史画面还没停止时候，点击没反应」)：
  // 按钮浮在滚动区上面、不在它里面，手指按在按钮上停不住滚动区的惯性 (iPhone)，跳到最底下以后惯性接着往上滚、又进了历史画面，看着就是没反应。
  // 先把滚动区设成不能滚两帧 (overflow: hidden，浏览器停下惯性)，再跳到最底下；之后手指 / 滚轮没再碰过它的滚动都当成惯性剩下的，拉回最底下 (chatOnScroll)
  // (CLI 模式的历史画面点了是整个关掉，没有这个问题)
  function chatGoLive(s) {
    const sc = s.chatScroll;
    if (!sc) return;
    s.chatLiveAt = performance.now();
    sc.style.overflowY = 'hidden';
    chatToBottom(s);
    requestAnimationFrame(() => requestAnimationFrame(() => { sc.style.overflowY = ''; if (!s.chatHist) chatToBottom(s); }));
  }
  // 「回到实时画面」(手机)：样子、手感同 CLI 模式的 (项目负责人 2026-12-05「点击的时候没有外部框？cli模式又是有的？回到实时画面的效果要跟CLI一样」，v1.87.12)：
  // 手指按着时外框变亮 (.press，同 CLI 那个 :hover 的亮框)，抬起才回去，抬起时离按下的地方超过 10px 不算、被取消 (touchcancel / pointercancel) 不算，
  // 按着不放不回去 —— 同 CLI 的 .ls-close (v1.87.13，项目负责人问「现在对话模式是不松手也会回到实时画面是吧？跟CLI模式是不一样的是吧？」，我提议只在惯性里兜底，
  // 项目负责人「要」)。只有按下时对话还在滚 (惯性，0.15 秒内滚过) 才兜底 (项目负责人「我要那种百分百响应，只要点击了就能回到实时画面的」，v1.87.11)：
  // iPhone 上这一下先拿去停住滚动，常常等不到抬起 (以前就是「按钮外框是选中又闪没，没回去」)，所以这时挪没挪、被取消都算，0.4 秒还等不到抬起也回去。
  // 在整个页面的捕获阶段最先看：落点在按钮上 (四周多算 6px) 就算，不靠事件落到按钮自己身上 (惯性中这一下可能给了底下的滚动区)；
  // 这一下的事件都拦下 (stopPropagation)：不让滚动区当成手指按着在翻 (回去以后又被带回历史画面)，抬起时不补 click (输入栏刚出来，正好在按钮这个位置)。
  // 鼠标、键盘照旧走 click (chatClick)
  let chatBackGes = null; // 这一下：按在哪、什么时候、手指编号 (id：touch 的，pid：pointer 的)、哪个标签、按钮、按下时在不在滚 (fling)
  function chatBackLive(g) {
    if (g.done) return;
    g.done = true; clearTimeout(g.timer);
    g.b.classList.remove('press');
    if (g.s.chatHist) { shieldBars(); chatGoLive(g.s); focusTerm(g.s); }
  }
  function chatBackOff(g) { // 不算点 (同 CLI：挪开了、被取消)
    if (g.done) return;
    g.done = true; clearTimeout(g.timer);
    g.b.classList.remove('press');
  }
  function chatBackUp(g, cancel, x, y) {
    if (g.fling) return chatBackLive(g);
    if (cancel || Math.hypot(x - g.x, y - g.y) > 10) return chatBackOff(g);
    chatBackLive(g);
  }
  function chatBackHit(e) {
    const touch = !!e.changedTouches, pts = touch ? [...e.changedTouches] : [e], now = performance.now(), g0 = chatBackGes;
    // 同一下的另一个事件 (pointerdown 后面的 touchstart)：那一种还没记上才算 (很快又点一下是新的一下)
    if (g0 && now - g0.t < 400 && (touch ? g0.id == null : g0.pid == null)) {
      const q = pts.find((p) => Math.hypot(p.clientX - g0.x, p.clientY - g0.y) < 24);
      if (q) { if (touch) g0.id = q.identifier; else g0.pid = e.pointerId; e.stopPropagation(); return; }
    }
    const s = active, b = s?.chatHist && s.chatEl && $('.ch-bottom', s.chatEl);
    if (!b || b.classList.contains('hidden')) return;
    const r = b.getBoundingClientRect();
    const p = r.width && pts.find((q) => q.clientX >= r.left - 6 && q.clientX <= r.right + 6 && q.clientY >= r.top - 6 && q.clientY <= r.bottom + 6);
    if (!p) return;
    if (g0) chatBackOff(g0);
    const fling = now - (s.chatScrollAt || -1e9) < 150;
    const g = chatBackGes = { x: p.clientX, y: p.clientY, t: now, id: touch ? p.identifier : null, pid: touch ? null : e.pointerId, s, b, fling };
    b.classList.add('press');
    if (fling) g.timer = setTimeout(() => chatBackLive(g), 400);
    e.stopPropagation();
  }
  document.addEventListener('pointerdown', (e) => { if (e.pointerType !== 'mouse') chatBackHit(e); }, true);
  document.addEventListener('touchstart', chatBackHit, { capture: true, passive: true });
  for (const t of ['pointermove', 'pointerup', 'pointercancel']) {
    document.addEventListener(t, (e) => {
      const g = chatBackGes;
      if (g?.pid == null || e.pointerId !== g.pid) return;
      if (e.type !== 'pointermove') chatBackUp(g, e.type === 'pointercancel', e.clientX, e.clientY);
      e.stopPropagation();
    }, true);
  }
  for (const t of ['touchmove', 'touchend', 'touchcancel']) {
    document.addEventListener(t, (e) => {
      const g = chatBackGes, f = g?.id != null && [...e.changedTouches].find((x) => x.identifier === g.id);
      if (!f) return;
      if (e.type !== 'touchmove') { if (e.type === 'touchend' && e.cancelable) e.preventDefault(); chatBackUp(g, e.type === 'touchcancel', f.clientX, f.clientY); chatBackGes = null; }
      e.stopPropagation();
    }, { capture: true, passive: t !== 'touchend' });
  }
  function chatToBottom(s) {
    const sc = s.chatScroll;
    if (!sc) return;
    if (s.chatHist) return chatHistOff(s);
    sc.scrollTop = sc.scrollHeight; s.chatTop = s.chatSetTop = sc.scrollTop;
  }
  // 在实时画面时跟着到底 (新消息、正在干活那一行变了、对话区变矮)：手指按着、刚滚过 (惯性、回弹还在动) 时先不拉，等停了再贴到底 ——
  // 以前 Agent 干活时那一行每秒都变、每次都拉一下，往上滑到底回弹的时候跟回弹抢，掉帧 (项目负责人「往上滑回弹的时候，画面有点掉帧」)
  function chatKeepBottom(s) {
    if (s.chatHist || !s.chatScroll) return;
    if (s.chatTouchOn || performance.now() - (s.chatScrollAt || -1e9) < 160) {
      if (!s.chatKeepT) s.chatKeepT = setTimeout(() => { s.chatKeepT = 0; chatKeepBottom(s); }, 160);
      return;
    }
    if (chatGap(s.chatScroll) > 1) chatToBottom(s);
  }

  // ---- 在对话里找 (Ctrl+Shift+F、「⋯ 更多 → 搜索历史」在对话模式下到这里，见 58-term-search.js)
  function chatSearch(s) {
    const f = $('.ch-find', s.chatEl);
    f.classList.remove('hidden');
    chatFindPlace(s);
    const input = $('input', f);
    input.focus(); input.select();
  }
  // 搜索框放正中间 (同 CLI 模式)；窗口窄、和右上角的主机状态卡片叠在一起时挪到左边 (卡片挡住右边的 ↑ ↓ ×)
  function chatFindPlace(s) {
    const f = $('.ch-find', s.chatEl), hf = $('#hostFloat');
    f.classList.remove('left', 'cover');
    if (!hf || hf.classList.contains('hidden') || !hf.getClientRects().length) return;
    const over = () => { const a = f.getBoundingClientRect(), b = hf.getBoundingClientRect(); return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom; };
    if (!over()) return;
    f.classList.add('left');
    if (over()) f.classList.add('cover'); // 放左边也叠着 (窗口太窄)：搜索框开着时卡片先藏起来 (同手机上)
  }
  function chatFindClose(s) {
    $('.ch-find', s.chatEl).classList.add('hidden');
    s.chatFind = null;
    s.chatEl.querySelectorAll('.ch-hit').forEach((x) => x.classList.remove('ch-hit'));
    if (window.CSS?.highlights) CSS.highlights.delete('chfind');
    chatFocus(s);
  }
  // 在对话里找 (项目负责人 2026-11-28 让把分析里的「搜索」也做了)：先在读进来的里面找 (一条条跳，回车往旧的、Shift+回车往新的)；
  // 往旧的找到头了 / 一个都没有、前面还有没读进来的：自动往前读一段 (同往上翻) 接着找，最多 40 段 (约 40MB)。
  // 找到的只高亮那几个字 (CSS 高亮，浏览器不支持时框住整条)；在折起来的执行过程、工具里的展开
  const CHAT_FIND_PAGES = 40;
  const chatMatch = (it, q) => [it.t, it.sum, it.cmd, it.out, it.path].some((v) => (v || '').toLowerCase().includes(q));
  function chatFindGo(s, dir) {
    const q = $('.ch-find input', s.chatEl).value.trim().toLowerCase();
    if (!q) return;
    const c = s.chat, info = $('.ch-find-n', s.chatEl);
    if (!s.chatFind || s.chatFind.q !== q) {
      if (s.chatShownFrom > 0 || s.chatPreQ) { const list = c.items.slice(0, s.chatShownFrom); s.chatShownFrom = 0; chatPrepend(s, list, true); }
      const hits = c.items.filter((it) => chatMatch(it, q)).map((it) => it.id);
      s.chatFind = { q, hits, i: hits.length, pages: 0 };
    }
    const f = s.chatFind;
    let ni = f.i + (dir < 0 ? -1 : 1);
    if (ni < 0 || !f.hits.length) {
      if (c.more && f.pages < CHAT_FIND_PAGES) { // 往前读一段再找 (到了在 chatFindOlder 里接着)
        f.pages++; f.wait = dir;
        info.textContent = `在更早的对话里找…`;
        if (!c.loadingOlder) chatAskOlder(s);
        return;
      }
      if (!f.hits.length) { info.textContent = '没找到'; $('.ch-find', s.chatEl).classList.add('none'); return; }
      ni = f.hits.length - 1; // 最旧的也过了：转回最新的
    }
    if (ni >= f.hits.length) ni = 0; // 最新的也过了：转回最旧的
    f.i = ni;
    $('.ch-find', s.chatEl).classList.remove('none');
    s.chatEl.querySelectorAll('.ch-hit').forEach((x) => x.classList.remove('ch-hit'));
    const el = s.chatEl.querySelector(`.ch-items [data-id="${CSS.escape(f.hits[f.i])}"]`);
    if (!el) return;
    const it = c.byId.get(f.hits[f.i]);
    s.chatUserAt = performance.now(); s.chatIntent = 'any'; // 跳过去算自己滑的 (进历史画面)
    let hit = el;
    // 做完的一轮执行过程整行不显示 (v1.86.69，见 chatFold 的 proc-gone)：搜到的这条记进 c.found，chatFold 让它单独露出来
    // (之后点它展开 / 收起重新折也还在)；换了对话清掉
    const gone = el.classList.contains('proc-gone');
    if (gone && it) (c.found ||= new Set()).add(it.id);
    if (it?.k === 'tool' || it?.k === 'think') { c.open.add(it.id); hit = chatItemEl(s, it); el.replaceWith(hit); chatFold(s, hit); }
    else if (gone) chatFold(s, hit);
    if (hit.classList.contains('proc-hide')) chatProcToggle(s, s.chatEl.querySelector(`.ch-proc[data-pid="${CSS.escape(hit.dataset.pid)}"]`), true); // 在折起来的执行过程里：展开
    if (!chatMark(hit, q)) hit.classList.add('ch-hit');
    hit.scrollIntoView({ block: 'center' });
    info.textContent = `${f.i + 1}/${f.hits.length}${c.more ? '+' : ''}`;
  }
  // 往前读的一段到了 (chatOnMsg 的 older)：里面找到的接在前面，接着往旧的找
  function chatFindOlder(s, fresh) {
    const f = s.chatFind;
    if (!f || f.wait == null) return;
    const dir = f.wait;
    f.wait = null;
    const more = fresh.filter((it) => chatMatch(it, f.q)).map((it) => it.id);
    f.hits = [...more, ...f.hits];
    f.i += more.length;
    chatFindGo(s, dir);
  }
  // 只高亮找到的那几个字 (CSS Custom Highlight，不改页面结构)；返回 false = 这条里的字对不上 (跨了格式) 或浏览器不支持
  function chatMark(el, q) {
    if (!window.CSS?.highlights || typeof Highlight === 'undefined') return false;
    const ranges = [];
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const t = n.data.toLowerCase();
      for (let k = t.indexOf(q); k >= 0; k = t.indexOf(q, k + q.length)) { const r = new Range(); r.setStart(n, k); r.setEnd(n, k + q.length); ranges.push(r); }
    }
    if (!ranges.length) { CSS.highlights.delete('chfind'); return false; }
    CSS.highlights.set('chfind', new Highlight(...ranges));
    return true;
  }

