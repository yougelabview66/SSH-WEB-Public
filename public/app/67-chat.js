  // ------------------------------------------------------------ 对话模式 (v1.86.0)
  // Agent 照样在终端里跑，这个标签的终端换成聊天界面 (服务端读 Agent 的会话文件，见 lib/session/chat.js)：
  // 你说的话、回复 (Markdown)、思考、用的工具 (命令、输出、改动)、斜杠命令、压缩、打断……，往上翻整段对话 (不限行数)。
  // 输入照样用下方输入栏 (手机的按键栏 + 输入框、电脑的输入框，和 CLI 模式一模一样，v1.86.1 起；项目负责人 2026-11-28
  // 「输入框到上方的按钮这些都参考 Cli 模式，不要变动」)，发出去的话先显示一条「已发送」(chatSent)；空输入框打 / 进命令模式时
  // 终端藏着看不到 Agent 的命令列表，对话最下面跟着显示终端画面。要你选的时候从终端屏幕上读出选项做成按钮，
  // 读不出来的显示终端画面 + 方向键 / 回车 / Esc。往上翻着 = 历史画面：下方输入栏藏起来、右下角「回到实时画面」(同 CLI 模式，见 chatHistOn)。
  // 没有顶上那条 (v1.86.2 起去掉，项目负责人「对话模式的顶部栏去掉」)：看原样的终端用「⇄ CLI」/ 连按两下 Alt，模式用 Shift+Tab (同 CLI 模式)。
  // 对话模式下终端藏在后面、尺寸不动 (10-session.js 的 fit 外面那层)：手机弹 / 收输入法只是网页变矮，终端不改行数、Agent 不重画。
  // 开关：「⋯ 更多 → 对话模式」，这台设备上所有标签一起开 / 关，每台设备自己记 (sshweb.chatMode；v1.86.2 起，项目负责人「对话模式的启用由设备端自己记忆」，
  // 去掉了 v1.86.0 的主机参数「对话模式」和按标签记的 sshweb.chatModes)。
  // 没有 Agent 在跑 (还没启动、退出了) 时显示终端，左上角一个小条；Agent 起来了自动换成对话
  const CHAT_KEY = 'sshweb.chatMode';
  let chatOn = (() => {
    try {
      const v = localStorage.getItem(CHAT_KEY);
      if (v != null) return v === '1';
      // v1.86.0 ~ 1.86.1 按标签记的：这台设备上开过的就当开着
      const old = JSON.parse(localStorage.getItem('sshweb.chatModes') || '{}');
      localStorage.removeItem('sshweb.chatModes');
      const on = Object.values(old).some((x) => x === true);
      if (on) localStorage.setItem(CHAT_KEY, '1');
      return on;
    } catch { return false; }
  })();
  const CHAT_FIRST = 300; // 一次最多画这么多条 (更早的往上翻再画)

  function chatApply(s) {
    s.chatMode = chatOn;
    s.chatPeek = false;
    if (chatOn) send(s, { type: 'chat', on: true });
    else { send(s, { type: 'chat', on: false }); s.chat = null; s.chatEl?.remove(); s.chatEl = null; s.chatHist = false; }
    chatSync(s);
  }
  function setChatMode(on) {
    chatOn = on;
    try { localStorage.setItem(CHAT_KEY, on ? '1' : '0'); } catch {}
    for (const s of sessions) if (!s.closed && s.sid && !!s.chatMode !== on) chatApply(s);
    updateChatMenu();
  }
  // 「⋯ 更多 → 对话模式」：开着时打勾 (同菜单里别的开关：.on 的 ::after 画 ✓，见 style.css)
  function updateChatMenu() {
    const b = $('#btnChat');
    if (!b) return;
    b.classList.toggle('on', chatOn);
  }
  $('#btnChat')?.addEventListener('click', () => setChatMode(!chatOn));

  // 连上 (attached) 了：开着对话模式就告诉服务端 (断线重连后也要再说一次)
  function chatAttached(s) {
    s.chatMode = chatOn;
    if (s.chatMode) send(s, { type: 'chat', on: true });
    chatSync(s);
    if (s === active) updateChatMenu();
  }

  // ---- 服务端的消息 (格式见 lib/session/chat.js)
  function chatOnMsg(s, m) {
    if (!s.chatMode) return;
    const c = s.chat ||= { items: [], byId: new Map(), queue: new Map(), conv: null, more: false, none: '', pending: [], open: new Set() };
    if (m.reset) {
      const same = c.conv && m.conv && c.conv.sid === m.conv.sid && c.conv.agent === m.conv.agent && c.conv.file === m.conv.file;
      c.items = []; c.byId = new Map(); c.queue = new Map(); c.more = !!m.more; c.loadingOlder = false;
      if (!same) { s.chatKeep = false; c.open = new Set(); }
      c.conv = m.conv; c.none = '';
      for (const it of m.items || []) chatPut(c, it);
      if (s.chatEl) chatRenderAll(s);
    }
    if (m.conv && !m.reset) { const was = c.conv?.live; c.conv = m.conv; if (m.conv.live && !was) s.chatKeep = false; }
    if ('none' in m) c.none = m.none || '';
    if (m.items && !m.reset) {
      const atEnd = !s.chatHist;
      for (const it of m.items) {
        if (it.k === 'queue') { if (!it.gone && !c.queue.has(it.id)) chatDropPending(s, it.t); chatPut(c, it); continue; } // 排队的：画在最下面 (chatRefreshLive)
        const isNew = !c.byId.has(it.id); chatPut(c, it); if (s.chatEl) chatRenderItem(s, it, isNew); if (isNew && it.k === 'user') chatDropPending(s, it.t);
      }
      if (s.chatEl) { chatRefreshLive(s); if (atEnd) chatToBottom(s); }
    }
    if (m.older) {
      c.loadingOlder = false;
      c.more = !!m.more;
      const fresh = m.older.filter((it) => !c.byId.has(it.id) && it.k !== 'queue');
      for (const it of fresh) c.byId.set(it.id, it);
      c.items = [...fresh, ...c.items];
      if (s.chatEl) chatPrepend(s, fresh);
    }
    if (s.chatEl) chatRefreshLive(s);
    chatSync(s);
  }
  function chatPut(c, it) {
    // 排队的话 (Claude Code 的 queue-operation，见 lib/agents/claude.js)：不进列表，还在排的记在 c.queue，发出去了 (gone) 去掉
    if (it.k === 'queue') { if (it.gone) c.queue.delete(it.id); else c.queue.set(it.id, { ...c.queue.get(it.id), ...it }); return; }
    if (c.byId.has(it.id)) { const i = c.items.findIndex((x) => x.id === it.id); if (i >= 0) c.items[i] = it; }
    else c.items.push(it);
    c.byId.set(it.id, it);
  }
  // Agent 的状态变了 (运行中 / 待选择 / 完成)
  function chatOnState(s) {
    // 排队中的那几条 (发的时候 Agent 在干活)：它停下来了还没进对话记录，按平常的算
    if (s.srvState?.cls !== 'run') for (const p of s.chat?.pending || []) if (p.queued) chatPendingTimer(s, p);
    if (s.chatView) { chatRefreshLive(s); chatScanSoon(s); }
  }

  // ---- 显示对话还是终端
  const chatWanted = (s) => !!(s.chatMode && s.chat?.conv && !s.chatPeek && (s.chat.conv.live || s.chatKeep));
  function chatSync(s) {
    const want = chatWanted(s);
    if (want === !!s.chatView) return chatChip(s);
    s.chatView = want;
    chatChip(s);
    // 对话放在终端框旁边 (不放进去：终端框上挂着滑动、长按、滚轮开历史画面、点一下弹键盘这些)，显示对话时终端框整个藏起来
    // (display: none：xterm 自己停下不画，输出照样收)；右下角的连接状态挪到对话里
    const wasFocus = s.box.contains(document.activeElement);
    if (want) {
      chatBuild(s);
      s.chatEl.classList.remove('hidden');
      s.box.classList.add('chat-hide');
      if (s.reconnectBtn) $('.ch-main', s.chatEl).appendChild(s.reconnectBtn);
      chatRenderAll(s);
      if (active === s && wasFocus) chatFocus(s); // 光标在终端里 (连按两下 Alt 切过去的)：终端藏起来了，回到下方输入框
    } else {
      s.chatEl?.classList.add('hidden');
      s.box.classList.remove('chat-hide');
      if (s.reconnectBtn && s.reconnectBtn.parentNode !== s.box) s.box.appendChild(s.reconnectBtn);
      // 回到终端：按现在的大小排一次 (对话模式下没改过行数)
      if (active === s) requestAnimationFrame(() => { if (!s.chatView && active === s && !s.scrollView) { s.fit.fit(); s.term.refresh(0, s.term.rows - 1); } });
    }
    if (active === s) chatAppClass();
  }
  function chatAppClass() {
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
  //  - 往上翻着 (下方输入框藏着)：Esc / End 回到实时画面，光标回到下方输入框；直接打字也回去，这个字照常打进下方输入框
  //  - 关了下方输入框 (在终端里直接打字)：换成终端，这个键照常发出去
  window.addEventListener('keydown', (e) => {
    const s = active;
    if (isTouch || !s?.chatView || e.metaKey || e.isComposing) return;
    if (document.querySelector('.overlay:not(.hidden):not(.tab-away)') || e.target.closest?.('input, textarea, [contenteditable]')) return;
    if (s.chatHist && (e.key === 'Escape' || (e.key === 'End' && !e.shiftKey))) { e.preventDefault(); chatGoLive(s); focusTerm(s); return; }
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
  // 终端左上角的小条：对话模式开着、现在显示的是终端时
  function chatChip(s) {
    const c = s.chat;
    let text = '', act = '';
    if (s.chatMode && !s.chatView) {
      if (s.chatPeek && c?.conv) { text = '💬 回到对话'; act = 'back'; }
      else if (c?.conv && !c.conv.live) { text = '💬 看刚才的对话'; act = 'keep'; }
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
        <button type="button" class="ls-close ch-bottom hidden" data-a="bottom" title="滚到最新的对话">回到实时画面 ✕</button></div>`;
    s.box.after(el);
    const scroll = s.chatScroll = $('.ch-scroll', el);
    s.chatHist = false; s.chatTop = 0;
    scroll.addEventListener('scroll', () => {
      if (scroll.scrollTop < 300) chatLoadOlder(s);
      chatOnScroll(s);
    }, { passive: true });
    // 对话区变矮 (手机弹输入法、输入框变高、窗口变小)：在实时画面 (最下面) 的还在最下面
    new ResizeObserver(() => { if (!s.chatHist && s.chatView) chatToBottom(s); }).observe(scroll);
    // 是不是自己在滑、往哪边 (见 chatOnScroll)：手指按着、刚松开 (惯性)、刚用过滚轮 / 按键 / 鼠标拖滚动条。
    // 往哪边 (chatIntent)：'older' = 往前看 (手指往下拖、滚轮往上、PageUp / ↑ / Home)，'newer' = 往新的看，'any' = 鼠标拖滚动条 / 搜索跳过去
    const touched = () => { s.chatUserAt = performance.now(); };
    scroll.addEventListener('pointerdown', (e) => { touched(); if (e.pointerType === 'mouse') s.chatIntent = 'any'; }, { passive: true });
    scroll.addEventListener('wheel', (e) => { touched(); if (e.deltaY) s.chatIntent = e.deltaY < 0 ? 'older' : 'newer'; }, { passive: true });
    scroll.addEventListener('keydown', (e) => {
      touched();
      if (/^(PageUp|ArrowUp|Home)$/.test(e.key)) s.chatIntent = 'older'; else if (/^(PageDown|ArrowDown|End| )$/.test(e.key)) s.chatIntent = 'newer';
    }, { passive: true });
    scroll.addEventListener('touchstart', (e) => { s.chatTouchOn = true; s.chatIntent = null; s.chatTy = e.touches[0]?.clientY; touched(); }, { passive: true });
    scroll.addEventListener('touchmove', (e) => { // 手指最近一段往哪边挪 (中途换方向跟着换)
      const y = e.touches[0]?.clientY;
      if (y == null || s.chatTy == null) return;
      if (Math.abs(y - s.chatTy) > 6) { s.chatIntent = y > s.chatTy ? 'older' : 'newer'; s.chatTy = y; }
    }, { passive: true });
    for (const t of ['touchend', 'touchcancel']) scroll.addEventListener(t, () => { s.chatTouchOn = false; touched(); }, { passive: true });
    el.addEventListener('mousedown', (e) => { if (e.target.closest('.ch-bottom')) e.preventDefault(); }); // 不抢下方输入框的焦点
    el.addEventListener('click', (e) => chatClick(s, e));
    $('.ch-find input', el).addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); chatFindGo(s, e.shiftKey ? -1 : 1); }
      if (e.key === 'Escape') { e.preventDefault(); chatFindClose(s); }
    });
    $('.ch-find input', el).addEventListener('input', () => { s.chatFind = null; $('.ch-find-n', el).textContent = ''; $('.ch-find', el).classList.remove('none'); });
    s.term.onWriteParsed(() => { if (s.chatView) chatScanSoon(s); });
  }

  // 整个列表重画 (换了对话、刚打开)：最后 CHAT_FIRST 条
  function chatRenderAll(s) {
    const c = s.chat, box = $('.ch-items', s.chatEl);
    box.textContent = '';
    if (!c) return;
    const list = c.items.slice(-CHAT_FIRST);
    s.chatShownFrom = c.items.length - list.length;
    const frag = document.createDocumentFragment();
    for (const it of list) frag.appendChild(chatItemEl(s, it));
    box.appendChild(frag);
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
  }
  // 往上翻拿到 / 内存里更早的：插到最上面，看着的那条不动
  function chatPrepend(s, list) {
    const box = $('.ch-items', s.chatEl), sc = s.chatScroll;
    const h0 = sc.scrollHeight, t0 = sc.scrollTop;
    const frag = document.createDocumentFragment();
    for (const it of list) frag.appendChild(chatItemEl(s, it));
    box.prepend(frag);
    sc.scrollTop = t0 + (sc.scrollHeight - h0);
    $('.ch-more', s.chatEl).classList.toggle('hidden', !(s.chat.more || s.chatShownFrom > 0));
  }
  function chatLoadOlder(s) {
    const c = s.chat;
    if (!c || c.loadingOlder) return;
    if (s.chatShownFrom > 0) { // 内存里有、还没画的
      const from = Math.max(0, s.chatShownFrom - CHAT_FIRST);
      const list = c.items.slice(from, s.chatShownFrom);
      s.chatShownFrom = from;
      chatPrepend(s, list);
      return;
    }
    if (!c.more || !c.items.length) return;
    c.loadingOlder = true;
    send(s, { type: 'chat-more', before: c.items[0].id });
  }

  // 一条 → 页面元素
  const DONE_ICON = { run: '<span class="ch-spin"></span>', ok: '✓', err: '✕' };
  function chatItemEl(s, it) {
    const el = document.createElement('div');
    el.dataset.id = it.id;
    el.className = `ch-item ch-${it.k}`;
    const open = s.chat?.open.has(it.id);
    if (it.k === 'user') {
      el.innerHTML = `<div class="ch-bubble">${esc(it.t)}${it.img ? `<div class="ch-img">🖼 ${it.img} 张图片</div>` : ''}</div>`;
    } else if (it.k === 'text') {
      el.classList.add('fp-md');
      el.innerHTML = renderMarkdown(it.t);
      chatCodeButtons(el);
    } else if (it.k === 'think') {
      el.innerHTML = `<button type="button" class="ch-fold" data-a="fold">💭 思考 <span class="ch-chev">›</span></button><div class="ch-body">${esc(it.t)}</div>`;
      el.classList.toggle('open', !!open);
    } else if (it.k === 'tool') {
      el.classList.add('st-' + (it.st || 'run'));
      const sum = it.sum || it.cmd || it.path || '';
      const count = it.diff ? chatDiffCount(it.diff) : '';
      el.innerHTML = `<button type="button" class="ch-row" data-a="fold"><span class="ch-st">${DONE_ICON[it.st] || DONE_ICON.run}</span><span class="ch-name">${esc(it.name || it.tool)}</span>`
        + `<span class="ch-sum${!it.sum && it.cmd ? ' mono' : ''}">${esc(sum)}</span>${count}<span class="ch-chev">›</span></button>`;
      if (it.todos?.length) el.insertAdjacentHTML('beforeend', chatTodos(it.todos)); // 待办直接显示
      el.classList.toggle('open', !!open);
      if (open) el.appendChild(chatToolBody(it));
    } else if (it.k === 'sys') {
      el.classList.add('sub-' + (it.sub || ''));
      if (it.sub === 'cmd') el.innerHTML = `<span class="ch-cmd-chip">${esc(it.t)}</span>`;
      else if (it.sub === 'compact') el.innerHTML = it.t ? `<button type="button" class="ch-fold" data-a="fold">— 上下文已压缩 <span class="ch-chev">›</span> —</button><div class="ch-body">${esc(it.t)}</div>` : '<span>— 上下文已压缩 —</span>';
      else if (it.sub === 'out') el.innerHTML = `<pre class="ch-out">${esc(it.t)}</pre>`;
      else el.innerHTML = `<span>${esc(it.t || '')}</span>`;
      el.classList.toggle('open', !!open);
    } else if (it.k === 'done') {
      el.innerHTML = `<span>✻ ${it.ms ? `用时 ${chatDur(it.ms)}` : '完成'}</span>`;
    }
    return el;
  }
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
    if (!h) h = `<div class="ch-path">${it.st === 'run' ? '还没有结果' : '没有输出'}</div>`;
    b.innerHTML = h;
    if (it.plan) chatCodeButtons(b);
    return b;
  }
  // 回复里的代码块：右上角「复制」(复制的是原文，不是屏幕上折过的)
  function chatCodeButtons(el) {
    for (const pre of el.querySelectorAll('pre')) {
      if (pre.closest('.ch-diff')) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ch-copy';
      btn.dataset.a = 'copy';
      btn.textContent = '复制';
      pre.appendChild(btn);
    }
  }

  // 列表最下面：还没进对话记录的、刚发的话；正在干活；命令模式的终端画面；要你选的
  function chatRefreshLive(s) {
    const live = s.chatEl && $('.ch-live', s.chatEl);
    if (!live) return;
    const c = s.chat, st = s.srvState;
    let h = '';
    for (const p of c?.pending || []) h += `<div class="ch-item ch-user pending"><div class="ch-bubble">${esc(p.t)}<div class="ch-img">${p.queued ? '排队中' : p.slow ? '还没进对话记录' : '已发送'}</div></div></div>`;
    // 排队的话 (Agent 在干活时又发的，这轮做完才发给它)：和刚发的话一样的气泡，下面写「排队中」，气泡右边一个立即发送的小图标
    // (Claude Code 的 Ctrl+X Ctrl+S：打断这一轮，排队的马上发出去；项目负责人「发送的消息的时候可以点击立即发送，队列中的话也要显示出来」
    // 「排队的消息在气泡右侧加一个立即发送的图标就好了」「统一用发送消息的气泡就行」)
    for (const q of c?.conv?.live ? c.queue.values() : []) {
      h += `<div class="ch-item ch-user pending queued"><div class="ch-bubble">${esc(q.t)}<div class="ch-img">${q.sending ? '正在发送…' : '排队中'}</div></div>`
        + `<button type="button" class="ch-sendnow" data-a="sendnow"${q.sending ? ' disabled' : ''} title="立即发送：不等这一轮做完，排队的话马上发出去 (打断这一轮，同按键栏「立即发送」、Ctrl+X Ctrl+S)" aria-label="立即发送">`
        + '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button></div>';
    }
    const busy = c?.conv?.live && st?.cls === 'run';
    if (busy) h += `<div class="ch-busy"><span class="ch-spin"></span><span>${esc(s.chatBusyText || st.detail || '运行中')}</span></div>`;
    // 命令模式 (下方输入框空着时打 /，字直接进终端，见 35-desk-input.js)：Agent 的命令列表画在终端里，这里跟着显示光标那一行往下的终端画面
    if (cmdMode?.s === s && c?.conv?.live) h += `<div class="ch-wait ch-cmdview"><div class="ch-wait-q">命令模式 · 终端画面</div><pre class="ch-snap">${esc(chatCmdRows(s))}</pre></div>`;
    const w = s.chatWait;
    if (w && c?.conv?.live) {
      h += `<div class="ch-wait"><div class="ch-wait-q">${esc(w.q || '需要你选择')}</div>`;
      if (w.opts.length) h += `<div class="ch-opts">${w.opts.map((o, i) => `<button type="button" data-a="opt" data-i="${i}" class="${i === w.cur ? 'cur' : ''}">${esc(o.t)}${o.d ? `<small>${esc(o.d)}</small>` : ''}</button>`).join('')}</div>`;
      h += `<div class="ch-wait-keys"><button type="button" data-a="wkey" data-k="up">↑</button><button type="button" data-a="wkey" data-k="down">↓</button>`
        + `<button type="button" data-a="wkey" data-k="enter">回车</button><button type="button" data-a="wkey" data-k="esc">Esc</button>`
        + `<span class="sp"></span><button type="button" data-a="snap">${s.chatSnapOpen ? '收起终端画面' : '看终端画面'}</button></div>`;
      if (s.chatSnapOpen) h += `<pre class="ch-snap">${esc(w.snap)}</pre>`;
      h += '</div>';
    }
    if (c?.conv && !c.conv.live) h += '<div class="ch-item ch-sys"><span>— Agent 已退出 —</span></div>';
    if (live.innerHTML !== h) {
      live.innerHTML = h;
      if (!s.chatHist) chatToBottom(s);
    }
  }
  function chatCmdRows(s) {
    const rows = chatScreen(s), y = s.term.buffer.active.cursorY;
    const out = rows.slice(Math.max(0, y - 1), y + 16);
    while (out.length && !out.at(-1).trim()) out.pop();
    return out.join('\n');
  }
  function chatDropPending(s, t) {
    const c = s.chat;
    const i = c.pending.findIndex((p) => p.t.trim() === String(t || '').trim());
    if (i < 0) return;
    clearTimeout(c.pending[i].timer);
    c.pending.splice(i, 1);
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
    if (!s.chatView) return;
    const A = chatAgent(s.chat?.conv?.agent), rows = chatScreen(s), tail = rows.slice(-15).join('\n');
    const bm = A.busy?.exec(tail);
    s.chatBusyText = bm ? bm[1].trim() : '';
    const w = chatChoice(rows, s.term.cols);
    const waiting = s.srvState?.label === '待选择';
    s.chatWait = w || (waiting ? { q: s.srvState.detail || '需要你在终端里操作', opts: [], cur: -1, snap: rows.filter((r, i, a) => r.trim() || a[i - 1]?.trim()).slice(-24).join('\n') } : null);
    if (s.chatWait && !w) s.chatSnapOpen = true;
    chatRefreshLive(s);
    if ((s.chatWait || cmdMode?.s === s) && chatAtBottom(s, 200)) chatToBottom(s);
  }
  // 屏幕最下面的选择框：「❯」(Codex 是「›」) 指着的那一项 + 同样缩进的几项；更深的缩进是上一项的说明 / 续行。
  // 输入框那一行 (上下都是横线) 不算；下面要有「Enter to select / ↑↓ to navigate / Esc to cancel」这类提示
  function chatChoice(rows, cols = 80) {
    const n = rows.length, from = Math.max(0, n - 30);
    let at = -1, m = null;
    for (let i = n - 1; i >= from; i--) {
      const x = /^(\s*)[❯›]\s+(\S.*)$/.exec(rows[i]);
      if (!x) continue;
      const sep = (r) => /^\s*[─━╌—-]{6,}/.test(r || '');
      if (sep(rows[i - 1]) && sep(rows[i + 1])) continue; // 输入框
      at = i; m = x; break;
    }
    if (at < 0) return null;
    const ind = m[1].length, col = ind + 2;
    const isOpt = (r) => { const x = /^(\s*)(\S.*)$/.exec(r || ''); return x && (x[1].length === col || x[1].length === ind) && !/^[─━╌—-]{6,}/.test(x[2]) && !/^[❯›]/.test(x[2]) ? x[2] : null; };
    const deeper = (r) => { const x = /^(\s*)(\S.*)$/.exec(r || ''); return x && x[1].length > col ? x[2] : null; };
    const opts = [];
    let top = at;
    for (let i = at - 1; i >= from; i--) { // 往上找同一组的
      if (!rows[i].trim()) break;
      if (deeper(rows[i]) != null) continue;
      const t = isOpt(rows[i]);
      if (t == null || /\?$|？$/.test(t)) break;
      top = i;
    }
    let cur = -1;
    for (let i = top; i < n; i++) {
      const r = rows[i];
      if (/^\s*[─━╌—-]{6,}/.test(r)) continue; // 中间的分隔线 (Claude 的「Chat about this」上面)
      if (!r.trim()) { if (opts.length && !/^\s+\S/.test(rows[i + 1] || '')) break; continue; }
      const sel = /^(\s*)[❯›]\s+(\S.*)$/.exec(r);
      if (sel && sel[1].length === ind) { cur = opts.length; opts.push({ t: sel[2].trim(), d: '' }); continue; }
      // 更深的缩进：上一行写满了一行 (终端宽度) 是这一项折过来的，接回去；不然是说明 (选择题选项下面的那行)
      if (deeper(r) != null && opts.length) {
        const o = opts[opts.length - 1], t = deeper(r).trim();
        if (rows[i - 1].trimEnd().length >= cols - 8 && !o.d) o.t += ' ' + t;
        else o.d = (o.d ? o.d + ' ' : '') + t;
        continue;
      }
      const t = isOpt(r);
      if (t == null || /^(Enter|Esc|↑|Tab)\b|to (select|navigate|cancel|confirm)/i.test(t)) break;
      opts.push({ t: t.trim(), d: '' });
    }
    const hint = rows.slice(at, Math.min(n, at + 14)).some((r) => /enter to (select|confirm)|to navigate|esc to (cancel|exit)|tab to amend/i.test(r));
    // 一定要有提示：对话区里以前说的话也画成「❯ …」，回答里也常有「1. 2.」的列表，光看编号会认错
    if (opts.length < 2 || !hint) return null;
    // 问题：选项上面最近一行有字的 (不是分隔线)
    let q = '';
    for (let i = top - 1; i >= Math.max(0, top - 6); i--) { const t = rows[i].trim(); if (t && !/^[─━╌—-]{6,}/.test(t)) { q = t.replace(/^[☐☒■□◆●]\s*/, ''); break; } }
    const snap = rows.slice(Math.max(0, top - 12)).filter((r, i, a) => r.trim() || a[i - 1]?.trim()).join('\n');
    return { q, opts, cur, snap };
  }
  // 点了第 i 项：从现在指着的那项按 ↑ / ↓ 挪过去，再回车
  function chatPick(s, i) {
    const w = s.chatWait;
    if (!w || inputLocked(s)) return;
    const d = i - (w.cur < 0 ? 0 : w.cur);
    const arrow = d > 0 ? keySeq('down', {}) : keySeq('up', {});
    if (d) send(s, { type: 'data', data: arrow.repeat(Math.abs(d)) });
    setTimeout(() => send(s, { type: 'data', data: '\r' }), d ? 80 : 0);
    s.chatWait = null; s.chatSnapOpen = false;
    chatRefreshLive(s);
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
      if (it) item.replaceWith(chatItemEl(s, it));
    } else if (a === 'copy') {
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
    else if (a === 'wkey') { if (!inputLocked(s)) send(s, { type: 'data', data: keySeq(b.dataset.k, {}) }); chatScanSoon(s); }
    else if (a === 'snap') { s.chatSnapOpen = !s.chatSnapOpen; chatRefreshLive(s); }
  }

  // ---- 下方输入栏发出去的话 (submitText，见 35-desk-input.js)：进对话记录之前先显示一条「已发送」
  function chatSent(s, text) {
    s.chatRecall = null;
    if (!s.chatView || !s.chat) return;
    if (!text.startsWith('/')) {
      // Agent 在干活时发的：先写「排队中」(Claude Code 记了排队以后换成上面的排队那条)，等它停下来再按平常的算多久没进对话记录
      const p = { t: text, queued: s.srvState?.cls === 'run' };
      if (!p.queued) chatPendingTimer(s, p);
      s.chat.pending.push(p);
    }
    chatRefreshLive(s);
    chatToBottom(s);
    if (text.startsWith('/')) chatScanSoon(s); // 斜杠命令可能弹出选择框 (/model、/resume…)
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
  // 下方输入栏 (按键栏、输入框) 藏起来，右下角「回到实时画面 ✕」(同 CLI 模式的 .ls-close)。回去：点它、电脑上 Esc / End / 直接打字、
  // 往下滑到最底 (输入栏藏起来让出的那段空白也滑过去，同 CLI 历史画面最下面那段空白)
  const chatGap = (sc) => sc.scrollHeight - sc.scrollTop - sc.clientHeight;
  const chatAtBottom = (s, slack = 60) => { const sc = s.chatScroll; return !sc || chatGap(sc) < slack; };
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
      // 而且要是往前看的 (手指往下拖 / 滚轮往上)：手指往上滑 (往新的看) 不进 (项目负责人「有时候往上滑也会触发进入历史会话模式，正常往下滑才对」)
      const user = s.chatTouchOn || (performance.now() - (s.chatUserAt || -1e9) < 1500 && (s.chatUserAt || 0) > (s.chatLiveAt || -1));
      if (gap > 60 && user && !down && (s.chatIntent === 'older' || s.chatIntent === 'any')) chatHistOn(s);
      else if (gap > 4 && !user) { sc.scrollTop = sc.scrollHeight; s.chatTop = sc.scrollTop; }
      return;
    }
    // 往下滑到底才回去：输入栏藏起来、对话区变高时浏览器把滚动位置往上收 (不是往下)，不算。
    // 回去时同点按钮一样先停住惯性、之后不是再碰的滚动不算 (chatGoLive)：以前快速往下滑回来，惯性 / 回弹又把它带回历史画面
    // (项目负责人「快速从历史画面往上滑退出历史会话界面，他会变回历史画面，当时 agent 是在干活的」)
    if (gap < 4 && down) chatGoLive(s);
  }
  function chatHistOn(s) {
    s.chatHist = true;
    $('.ch-bottom', s.chatEl).classList.remove('hidden');
    if (active !== s) return;
    // 输入栏藏起来、对话区变高：最下面补一段一样高的空白，看着的不动，离最底下还是那么远 (不然浏览器把滚动位置往上收、又碰到底)
    const sc = s.chatScroll, top = sc.scrollTop, h0 = sc.clientHeight;
    chatAppClass();
    const grow = sc.clientHeight - h0;
    if (grow > 0) { $('.ch-pad', s.chatEl).style.height = grow + 'px'; sc.scrollTop = top; s.chatTop = sc.scrollTop; }
  }
  function chatHistOff(s) {
    s.chatHist = false;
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
  function chatToBottom(s) {
    const sc = s.chatScroll;
    if (!sc) return;
    if (s.chatHist) return chatHistOff(s);
    sc.scrollTop = sc.scrollHeight; s.chatTop = sc.scrollTop;
  }

  // ---- 在对话里找 (Ctrl+Shift+F、「⋯ 更多 → 搜索历史」在对话模式下到这里，见 58-term-search.js)
  function chatSearch(s) {
    const f = $('.ch-find', s.chatEl);
    f.classList.remove('hidden');
    const input = $('input', f);
    input.focus(); input.select();
  }
  function chatFindClose(s) {
    $('.ch-find', s.chatEl).classList.add('hidden');
    s.chatFind = null;
    s.chatEl.querySelectorAll('.ch-hit').forEach((x) => x.classList.remove('ch-hit'));
    chatFocus(s);
  }
  // 按条找：先把内存里还没画的也画出来，再找有这个词的条目，一条条跳
  function chatFindGo(s, dir) {
    const q = $('.ch-find input', s.chatEl).value.trim().toLowerCase();
    if (!q) return;
    if (!s.chatFind || s.chatFind.q !== q) {
      if (s.chatShownFrom > 0) { const list = s.chat.items.slice(0, s.chatShownFrom); s.chatShownFrom = 0; chatPrepend(s, list); }
      const hits = s.chat.items.filter((it) => [it.t, it.sum, it.cmd, it.out, it.path].some((v) => (v || '').toLowerCase().includes(q))).map((it) => it.id);
      s.chatFind = { q, hits, i: hits.length };
    }
    const f = s.chatFind;
    $('.ch-find-n', s.chatEl).textContent = f.hits.length ? '' : '没找到';
    $('.ch-find', s.chatEl).classList.toggle('none', !f.hits.length);
    if (!f.hits.length) return;
    f.i = (f.i + (dir < 0 ? -1 : 1) + f.hits.length) % f.hits.length;
    if (dir < 0 && f.i === f.hits.length - 1 && !f.started) f.i = f.hits.length - 1;
    f.started = true;
    s.chatEl.querySelectorAll('.ch-hit').forEach((x) => x.classList.remove('ch-hit'));
    const el = s.chatEl.querySelector(`.ch-items [data-id="${CSS.escape(f.hits[f.i])}"]`);
    if (!el) return;
    const it = s.chat.byId.get(f.hits[f.i]);
    s.chatUserAt = performance.now(); s.chatIntent = 'any'; // 跳过去算自己滑的 (进历史画面)
    if (it?.k === 'tool' || it?.k === 'think') { s.chat.open.add(it.id); const n = chatItemEl(s, it); el.replaceWith(n); n.classList.add('ch-hit'); n.scrollIntoView({ block: 'center' }); }
    else { el.classList.add('ch-hit'); el.scrollIntoView({ block: 'center' }); }
    $('.ch-find-n', s.chatEl).textContent = `${f.i + 1}/${f.hits.length}`;
  }
