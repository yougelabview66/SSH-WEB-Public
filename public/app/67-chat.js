  // ------------------------------------------------------------ 对话模式 (v1.86.0)
  // Agent 照样在终端里跑，这个标签的终端上面盖一层聊天界面 (服务端读 Agent 的会话文件，见 lib/session/chat.js)：
  // 你说的话、回复 (Markdown)、思考、用的工具 (命令、输出、改动)、斜杠命令、压缩、打断……，往上翻整段对话 (不限行数)。
  // 输入框的字照样打进终端 (submitText：回车等显示出来再写，见 35-desk-input.js)；要你选的时候从终端屏幕上读出选项做成按钮，
  // 读不出来的显示终端画面 + 方向键 / 回车 / Esc；随时点「终端」看原样的终端。
  // 对话模式下终端藏在后面、尺寸不动 (10-session.js 的 fit 外面那层)：手机弹 / 收输入法只是网页变矮，终端不改行数、Agent 不重画。
  // 开关：主机参数「对话模式」= 这台主机新开的标签默认开；「⋯ 更多 → 对话模式」开 / 关当前标签 (每台设备各自记，sshweb.chatModes)。
  // 没有 Agent 在跑 (还没启动、退出了) 时显示终端，左上角一个小条；Agent 起来了自动换成对话
  const CHAT_KEY = 'sshweb.chatModes';
  const chatModes = (() => { try { return JSON.parse(localStorage.getItem(CHAT_KEY)) || {}; } catch { return {}; } })();
  const saveChatModes = () => { try { localStorage.setItem(CHAT_KEY, JSON.stringify(chatModes)); } catch {} };
  const CHAT_FIRST = 300; // 一次最多画这么多条 (更早的往上翻再画)

  // 这个标签开没开对话模式：这台设备上切换过的按切换的，没有就按主机参数 (临时连接按连接时勾的)
  function chatModeOf(s) {
    if (s.remoteId && chatModes[s.remoteId] != null) return !!chatModes[s.remoteId];
    const h = s.params?.hostId ? hosts.find((x) => x.id === s.params.hostId) : null;
    return !!(h ? h.chatMode : s.chatInit);
  }
  function setChatMode(s, on) {
    s.chatMode = on;
    if (s.remoteId) { chatModes[s.remoteId] = on; saveChatModes(); }
    s.chatPeek = false;
    if (on) send(s, { type: 'chat', on: true });
    else { send(s, { type: 'chat', on: false }); s.chat = null; s.chatEl?.remove(); s.chatEl = null; }
    chatSync(s);
    updateChatMenu();
  }
  // 「⋯ 更多 → 对话模式」：显示开着没有
  function updateChatMenu() {
    const b = $('#btnChat');
    if (!b) return;
    b.disabled = !active?.sid;
    b.classList.toggle('on', !!active?.chatMode);
    b.querySelector('.ck').textContent = active?.chatMode ? '✓' : '';
  }
  $('#btnChat')?.addEventListener('click', () => { if (active?.sid) setChatMode(active, !active.chatMode); });

  // 连上 (attached) 了：开着对话模式就告诉服务端 (断线重连后也要再说一次)
  function chatAttached(s) {
    s.chatMode = chatModeOf(s);
    if (s.chatMode) send(s, { type: 'chat', on: true });
    chatSync(s);
    if (s === active) updateChatMenu();
  }

  // ---- 服务端的消息 (格式见 lib/session/chat.js)
  function chatOnMsg(s, m) {
    if (!s.chatMode) return;
    const c = s.chat ||= { items: [], byId: new Map(), conv: null, more: false, none: '', pending: [], open: new Set() };
    if (m.reset) {
      const same = c.conv && m.conv && c.conv.sid === m.conv.sid && c.conv.agent === m.conv.agent && c.conv.file === m.conv.file;
      c.items = []; c.byId = new Map(); c.more = !!m.more; c.loadingOlder = false;
      if (!same) { s.chatKeep = false; c.open = new Set(); }
      c.conv = m.conv; c.none = '';
      for (const it of m.items || []) chatPut(c, it);
      if (s.chatEl) chatRenderAll(s);
    }
    if (m.conv && !m.reset) { const was = c.conv?.live; c.conv = m.conv; if (m.conv.live && !was) s.chatKeep = false; }
    if ('none' in m) c.none = m.none || '';
    if (m.items && !m.reset) {
      const atEnd = chatAtBottom(s);
      for (const it of m.items) { const isNew = !c.byId.has(it.id); chatPut(c, it); if (s.chatEl) chatRenderItem(s, it, isNew); if (isNew && it.k === 'user') chatDropPending(s, it.t); }
      if (s.chatEl) { chatRefreshLive(s); if (atEnd) chatToBottom(s); else chatNewPill(s, true); }
    }
    if (m.older) {
      c.loadingOlder = false;
      c.more = !!m.more;
      const fresh = m.older.filter((it) => !c.byId.has(it.id));
      for (const it of fresh) c.byId.set(it.id, it);
      c.items = [...fresh, ...c.items];
      if (s.chatEl) chatPrepend(s, fresh);
    }
    if (s.chatEl) chatHead(s);
    chatSync(s);
  }
  function chatPut(c, it) {
    if (c.byId.has(it.id)) { const i = c.items.findIndex((x) => x.id === it.id); if (i >= 0) c.items[i] = it; }
    else c.items.push(it);
    c.byId.set(it.id, it);
  }
  // Agent 的状态变了 (运行中 / 待选择 / 完成)
  function chatOnState(s) { if (s.chatView) { chatHead(s); chatRefreshLive(s); chatScanSoon(s); } }

  // ---- 显示对话还是终端
  const chatWanted = (s) => !!(s.chatMode && s.chat?.conv && !s.chatPeek && (s.chat.conv.live || s.chatKeep));
  function chatSync(s) {
    const want = chatWanted(s);
    if (want === !!s.chatView) return chatChip(s);
    s.chatView = want;
    chatChip(s);
    // 对话放在终端框旁边 (不放进去：终端框上挂着滑动、长按、滚轮开历史画面、点一下弹键盘这些)，显示对话时终端框整个藏起来
    // (display: none：xterm 自己停下不画，输出照样收)；右下角的连接状态挪到对话里
    const wasFocus = s.box.contains(document.activeElement) || document.activeElement === dInput;
    if (want) {
      chatBuild(s);
      s.chatEl.classList.remove('hidden');
      s.box.classList.add('chat-hide');
      if (s.reconnectBtn) s.chatEl.appendChild(s.reconnectBtn);
      chatRenderAll(s);
      if (active === s && !isTouch && wasFocus) chatFocus(s);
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
    updateMobileBar();
  }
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
    // 顶上只写信息 (电脑上主机状态卡片浮在右上角，会盖住这里)，按钮都在输入框下面那排
    el.innerHTML = `<div class="ch-head"><span class="ch-agent"></span><span class="ch-title"></span><span class="ch-state"></span></div>
      <div class="ch-find hidden"><input type="search" placeholder="在对话里找…" enterkeyhint="search" spellcheck="false" autocomplete="off" autocapitalize="off"><span class="ch-find-n"></span>
        <button type="button" data-a="fprev" title="上一个">↑</button><button type="button" data-a="fnext" title="下一个">↓</button><button type="button" data-a="fclose" title="关闭" aria-label="关闭">×</button></div>
      <div class="ch-scroll"><div class="ch-list"><div class="ch-more hidden">加载更早的…</div><div class="ch-items"></div><div class="ch-live"></div></div></div>
      <button type="button" class="ch-newpill hidden">↓ 新消息</button>
      <div class="ch-lock hidden"><span class="ch-lock-t"></span><button type="button" class="primary" data-a="claim">在本机继续</button></div>
      <div class="ch-compose">
        <div class="ch-slash hidden"></div>
        <div class="ch-keys hidden"></div>
        <div class="ch-box">
          ${isTouch ? '<div class="ch-input" contenteditable="plaintext-only" role="textbox" aria-multiline="true" aria-label="输入框" enterkeyhint="send" autocorrect="off" autocapitalize="off" spellcheck="false" data-form-type="other" data-1p-ignore data-lpignore="true" data-bwignore></div>'
    : '<textarea class="ch-input" rows="1" autocomplete="off" spellcheck="false"></textarea>'}
          <div class="ch-tools">
            <button type="button" data-a="attach" class="ch-attach native-tap" title="发送图片 / 文件 (传到主机，路径填进来)" aria-label="发送图片 / 文件"><img alt="" draggable="false" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></button>
            <button type="button" data-a="slash" title="斜杠命令">/</button>
            <button type="button" data-a="mode" class="hidden" title="切换模式 (Shift+Tab)"></button>
            <button type="button" data-a="keys" title="按键：Esc、方向键、回车……">按键</button>
            <button type="button" data-a="find" title="在对话里找 (Ctrl+Shift+F)">🔍</button>
            <button type="button" data-a="term" title="看原样的终端 (对话模式不关，点左上角「回到对话」回来)">终端</button>
            <span class="sp"></span>
            <button type="button" data-a="send" class="primary ch-send" title="发送 (Enter)">↑</button>
          </div>
        </div>
      </div>`;
    s.box.after(el);
    const input = s.chatInput = $('.ch-input', el);
    if (isTouch) makeTextbox(input);
    input.placeholder = '';
    const ph = () => { input.dataset.placeholder = `给 ${chatName(s)} 发消息${isTouch ? '' : ' · Enter 发送 · Shift+Enter 换行'}`; if (!isTouch) input.placeholder = input.dataset.placeholder; };
    ph(); s.chatPh = ph;
    const scroll = s.chatScroll = $('.ch-scroll', el);
    scroll.addEventListener('scroll', () => {
      if (scroll.scrollTop < 300) chatLoadOlder(s);
      if (chatAtBottom(s)) chatNewPill(s, false);
    }, { passive: true });
    el.addEventListener('click', (e) => chatClick(s, e));
    input.addEventListener('keydown', (e) => chatKey(s, e));
    // 手机键盘上的「发送」：有的输入法不发回车键，直接插一个换行 (同手机输入栏，见 30-mobile-input.js)；Shift+回车 (实体键盘) 照样换行
    let shiftEnter = false;
    input.addEventListener('keydown', (e) => { shiftEnter = e.key === 'Enter' && e.shiftKey; }, true);
    if (isTouch) input.addEventListener('beforeinput', (e) => {
      if ((e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') && !e.isComposing && !shiftEnter) { e.preventDefault(); chatSendNow(s); }
    });
    input.addEventListener('input', () => { chatAutosize(s); chatSlash(s); chatRefreshSend(s); });
    input.addEventListener('paste', (e) => { // 粘贴截图 / 文件：传到主机 (同下方输入框，见 62-attach.js)
      const cd = e.clipboardData;
      if (!cd?.files.length || [...cd.types].includes('text/plain')) return;
      e.preventDefault(); e.stopImmediatePropagation();
      attachFiles(cd.files);
    });
    $('.ch-find input', el).addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); chatFindGo(s, e.shiftKey ? -1 : 1); }
      if (e.key === 'Escape') { e.preventDefault(); chatFindClose(s); }
    });
    $('.ch-find input', el).addEventListener('input', () => { s.chatFind = null; $('.ch-find-n', el).textContent = ''; });
    s.term.onWriteParsed(() => { if (s.chatView) chatScanSoon(s); });
    chatKeysRender(s);
    chatHead(s);
  }
  const chatName = (s) => chatAgent(s.chat?.conv?.agent).name || 'Agent';

  function chatHead(s) {
    const el = s.chatEl;
    if (!el) return;
    const conv = s.chat?.conv, id = conv?.agent || '';
    $('.ch-agent', el).innerHTML = `${agentLogo(id)}<b>${esc(chatAgent(id).name || id || 'Agent')}</b>`;
    $('.ch-title', el).textContent = conv?.title || '';
    const st = s.srvState, live = conv?.live;
    const cls = !live ? 'off' : st?.cls || 'idle';
    const lab = !live ? '已退出' : st?.label || '';
    const pill = $('.ch-state', el);
    pill.className = `ch-state ${cls}`;
    pill.textContent = lab;
    s.chatPh?.();
    // 别的设备在用：输入框上面一条「在本机继续」(终端里的那个弹窗被对话盖住了)
    const lock = $('.ch-lock', el), locked = s.mine === false && !!s.ownerNotice;
    lock.classList.toggle('hidden', !locked);
    if (locked) $('.ch-lock-t', el).textContent = s.ownerOnline === false ? `${s.ownerName || '另一台设备'}已断开` : `正在${s.ownerName || '另一台设备'}上使用`;
    chatRefreshSend(s);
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
    chatHead(s);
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
    if (it.k === 'user' || it.k === 'text') el.style.contentVisibility = 'auto';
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

  // 列表最下面：还没进对话记录的、刚发的话；正在干活；要你选的
  function chatRefreshLive(s) {
    const live = s.chatEl && $('.ch-live', s.chatEl);
    if (!live) return;
    const c = s.chat, st = s.srvState;
    let h = '';
    for (const p of c?.pending || []) h += `<div class="ch-item ch-user pending"><div class="ch-bubble">${esc(p.t)}<div class="ch-img">${p.slow ? '还没进对话记录' : '已发送'}</div></div></div>`;
    const busy = c?.conv?.live && st?.cls === 'run';
    if (busy) h += `<div class="ch-busy"><span class="ch-spin"></span><span>${esc(s.chatBusyText || st.detail || '运行中')}</span></div>`;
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
    if (live.innerHTML !== h) live.innerHTML = h;
    chatRefreshSend(s);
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
    const mode = A.mode ? A.mode(rows.slice(-6).join('\n')) : '';
    const mb = $('[data-a=mode]', s.chatEl);
    mb.classList.toggle('hidden', !mode);
    if (mode) mb.textContent = mode;
    const w = chatChoice(rows, s.term.cols);
    const waiting = s.srvState?.label === '待选择';
    s.chatWait = w || (waiting ? { q: s.srvState.detail || '需要你在终端里操作', opts: [], cur: -1, snap: rows.filter((r, i, a) => r.trim() || a[i - 1]?.trim()).slice(-24).join('\n') } : null);
    if (s.chatWait && !w) s.chatSnapOpen = true;
    chatRefreshLive(s);
    if (s.chatWait && chatAtBottom(s, 200)) chatToBottom(s);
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
    } else if (a === 'term') { s.chatPeek = true; chatSync(s); if (!isTouch) s.term.focus(); }
    else if (a === 'find') chatSearch(s);
    else if (a === 'fprev' || a === 'fnext') chatFindGo(s, a === 'fprev' ? -1 : 1);
    else if (a === 'fclose') chatFindClose(s);
    else if (a === 'send') chatSendNow(s);
    else if (a === 'attach') pickFiles();
    else if (a === 'slash') { if (!s.chatInput.value) { s.chatInput.value = '/'; chatAutosize(s); } chatSlash(s, true); s.chatInput.focus(); }
    else if (a === 'slashpick') { s.chatInput.value = b.dataset.c + ' '; chatAutosize(s); $('.ch-slash', s.chatEl).classList.add('hidden'); s.chatInput.focus(); chatRefreshSend(s); }
    else if (a === 'mode') { if (!inputLocked(s)) send(s, { type: 'data', data: '\x1b[Z' }); }
    else if (a === 'keys') { $('.ch-keys', s.chatEl).classList.toggle('hidden'); b.classList.toggle('on'); }
    else if (a === 'key') { if (!inputLocked(s)) send(s, { type: 'data', data: b.dataset.seq ?? keySeq(b.dataset.k, {}) }); }
    else if (a === 'opt') chatPick(s, +b.dataset.i);
    else if (a === 'wkey') { if (!inputLocked(s)) send(s, { type: 'data', data: keySeq(b.dataset.k, {}) }); chatScanSoon(s); }
    else if (a === 'snap') { s.chatSnapOpen = !s.chatSnapOpen; chatRefreshLive(s); }
    else if (a === 'claim') { // 在本机继续 (同终端里的弹窗，见 42-owner.js 的 claimSize)：终端藏着量不了，先按现在的行列接管，回到终端时再按本机排
      s.mine = true; updateOwnerNotice(s);
      send(s, { type: 'resize', cols: s.term.cols, rows: s.term.rows, claim: 'take' });
      chatHead(s);
    }
  }

  // ---- 输入框
  function chatKey(s, e) {
    const input = s.chatInput;
    const slash = $('.ch-slash', s.chatEl);
    if (!slash.classList.contains('hidden') && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Tab')) {
      e.preventDefault();
      const bs = [...slash.querySelectorAll('button')];
      let i = bs.findIndex((x) => x.classList.contains('sel'));
      if (e.key === 'Tab' && i >= 0) { bs[i].click(); return; }
      i = (i + (e.key === 'ArrowUp' ? -1 : 1) + bs.length) % bs.length;
      bs.forEach((x, k) => x.classList.toggle('sel', k === i));
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      const sel = slash.classList.contains('hidden') ? null : slash.querySelector('button.sel');
      if (sel && !/\s/.test(input.value.trim())) { sel.click(); return; }
      chatSendNow(s);
      return;
    }
    if (e.key === 'Escape') {
      if (!slash.classList.contains('hidden')) { e.preventDefault(); slash.classList.add('hidden'); return; }
      if (!input.value) { e.preventDefault(); if (!inputLocked(s)) send(s, { type: 'data', data: '\x1b' }); } // 空着时按 Esc = 打断 Agent (同终端里)
    }
  }
  function chatAutosize(s) {
    const t = s.chatInput;
    if (isTouch) return; // 可编辑的 div 自己按内容变高 (最高见 style.css)
    t.style.height = 'auto';
    t.style.height = Math.min(t.scrollHeight, 220) + 'px';
  }
  // 发送 / 停止：输入框空着、Agent 在跑时这个按钮是「停止」(按 Esc)
  function chatRefreshSend(s) {
    const b = s.chatEl && $('.ch-send', s.chatEl);
    if (!b) return;
    const stop = !s.chatInput.value.trim() && s.srvState?.cls === 'run' && s.chat?.conv?.live;
    b.textContent = stop ? '■' : '↑';
    b.title = stop ? '停止 (Esc)' : '发送 (Enter)';
    b.classList.toggle('stop', !!stop);
  }
  function chatSendNow(s) {
    const input = s.chatInput;
    const text = input.value.replace(/\s+$/, '');
    if (inputLocked(s)) { chatHead(s); return; }
    if (!text.trim()) {
      if (s.srvState?.cls === 'run') send(s, { type: 'data', data: chatAgent(s.chat?.conv?.agent).stop });
      return;
    }
    if (!s.sid || s.ws?.readyState !== WebSocket.OPEN) { syncConnHint(s, true); return; } // 没连上：字留在输入框里 (同下方输入框)
    submitText(s, text);
    input.value = '';
    chatAutosize(s);
    $('.ch-slash', s.chatEl).classList.add('hidden');
    const p = { t: text };
    p.timer = setTimeout(() => { p.slow = true; chatRefreshLive(s); p.timer = setTimeout(() => { chatDropPending(s, p.t); chatRefreshLive(s); }, 60000); }, 8000);
    if (!text.startsWith('/')) s.chat.pending.push(p);
    chatRefreshLive(s);
    chatToBottom(s);
    if (text.startsWith('/')) chatScanSoon(s); // 斜杠命令可能弹出选择框 (/model、/resume…)
  }
  // 打 / 开头：列出这个 Agent 的常用命令 (照样能打列表里没有的)
  function chatSlash(s, force) {
    const box = $('.ch-slash', s.chatEl), v = s.chatInput.value;
    const m = /^\/(\S*)$/.exec(v);
    const list = chatAgent(s.chat?.conv?.agent).slash || [];
    if (!m || (!list.length && !force)) { box.classList.add('hidden'); return; }
    const q = m[1].toLowerCase();
    const hits = list.filter(([c]) => c.slice(1).toLowerCase().startsWith(q));
    box.innerHTML = hits.map(([c, d], i) => `<button type="button" data-a="slashpick" data-c="${esc(c)}" class="${i ? '' : 'sel'}"><b>${esc(c)}</b><span>${esc(d)}</span></button>`).join('')
      || '<div class="ch-slash-none">回车照样发给 Agent</div>';
    box.classList.remove('hidden');
  }
  function chatKeysRender(s) {
    const keys = [['esc', 'Esc'], ['tab', 'Tab'], ['up', '↑'], ['down', '↓'], ['left', '←'], ['right', '→'], ['enter', '回车'], ['^c', '^C']];
    let h = keys.map(([k, l]) => `<button type="button" data-a="key" data-k="${k}">${l}</button>`).join('')
      + `<button type="button" data-a="key" data-seq="${esc('\x1b[Z')}" title="Shift+Tab">⇧Tab</button>`;
    for (const id of keybar.keys) { // 按键栏里自己加的按键 (如 /compact) 也放进来
      const d = keybar.custom[id];
      if (d) h += `<button type="button" data-a="key" data-seq="${esc(decodeSeq(d.seq))}" title="${esc(d.seq)}">${esc(d.label)}</button>`;
    }
    $('.ch-keys', s.chatEl).innerHTML = h;
  }
  // 📎 传完的路径、批注 (见 62-attach.js 的 insertPaths / insertText)：对话模式下填进对话的输入框
  function chatInsert(s, text) {
    if (!s.chatView || !s.chatInput) return false;
    const v = s.chatInput.value;
    s.chatInput.value = v + (v && !/\s$/.test(v) ? ' ' : '') + text;
    chatAutosize(s); chatRefreshSend(s);
    if (!isTouch) s.chatInput.focus();
    return true;
  }
  function chatFocus(s) {
    if (!s.chatInput || isTouch) return;
    s.chatInput.focus({ preventScroll: true });
  }

  // ---- 滚动
  const chatAtBottom = (s, slack = 60) => { const sc = s.chatScroll; return !sc || sc.scrollHeight - sc.scrollTop - sc.clientHeight < slack; };
  function chatToBottom(s) { const sc = s.chatScroll; if (sc) sc.scrollTop = sc.scrollHeight; chatNewPill(s, false); }
  function chatNewPill(s, on) {
    const p = s.chatEl && $('.ch-newpill', s.chatEl);
    if (!p) return;
    p.classList.toggle('hidden', !on);
    p.onclick = () => chatToBottom(s);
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
    if (!f.hits.length) return;
    f.i = (f.i + (dir < 0 ? -1 : 1) + f.hits.length) % f.hits.length;
    if (dir < 0 && f.i === f.hits.length - 1 && !f.started) f.i = f.hits.length - 1;
    f.started = true;
    s.chatEl.querySelectorAll('.ch-hit').forEach((x) => x.classList.remove('ch-hit'));
    const el = s.chatEl.querySelector(`.ch-items [data-id="${CSS.escape(f.hits[f.i])}"]`);
    if (!el) return;
    const it = s.chat.byId.get(f.hits[f.i]);
    if (it?.k === 'tool' || it?.k === 'think') { s.chat.open.add(it.id); const n = chatItemEl(s, it); el.replaceWith(n); n.classList.add('ch-hit'); n.scrollIntoView({ block: 'center' }); }
    else { el.classList.add('ch-hit'); el.scrollIntoView({ block: 'center' }); }
    $('.ch-find-n', s.chatEl).textContent = `${f.i + 1}/${f.hits.length}`;
  }
