  // ------------------------------------------------------------ 自定义按键栏
  const KEY_DEFS = {
    history: { label: '历史', k: 'history' }, cli: { label: '⇄ CLI', k: 'cli', desc: '光标切到终端，直接打进 CLI 自带的输入框 (同电脑上连按两下 Alt)，再点切回' }, esc: { label: 'Esc', k: 'esc' }, tab: { label: 'Tab', k: 'tab' },
    shift: { label: 'Shift', mod: 'shift' }, ctrl: { label: 'Ctrl', mod: 'ctrl' }, alt: { label: 'Alt', mod: 'alt' },
    up: { label: '↑', k: 'up' }, down: { label: '↓', k: 'down' }, left: { label: '←', k: 'left' }, right: { label: '→', k: 'right' },
    bs: { label: '⌫', k: 'bs' }, home: { label: 'Home', k: 'home' }, end: { label: 'End', k: 'end' },
    pgup: { label: 'PgUp', k: 'pgup' }, pgdn: { label: 'PgDn', k: 'pgdn' },
    '^c': { label: '^C', k: '^c', desc: '中断' }, '^d': { label: '^D', k: '^d', desc: '退出' },
    '^z': { label: '^Z', k: '^z', desc: '挂起' }, '^l': { label: '^L', k: '^l', desc: '清屏' },
    copy: { label: '复制', k: 'copy' }, paste: { label: '粘贴', k: 'paste' },
    // 以下默认不显示，可以在设置里添加
    enter: { label: 'Enter', k: 'enter', desc: '回车' },
    space: { label: '空格', k: 'space', desc: '输入框有字时插到光标处，空着时直接发给终端 (如 Claude Code 多选题勾选)' },
    escesc: { label: 'Esc Esc', k: 'escesc', desc: 'Claude Code 撤回' },
    sendnow: { label: '立即发送', k: 'sendnow', desc: 'Claude Code：排队的消息不等这轮回完，立即发送 (Ctrl+X Ctrl+S)' },
    '^b': { label: '^B', k: '^b', desc: 'tmux 前缀' }, '^r': { label: '^R', k: '^r', desc: '搜索历史' },
    '^a': { label: '^A', k: '^a', desc: '行首' }, '^e': { label: '^E', k: '^e', desc: '行尾' },
    '^u': { label: '^U', k: '^u', desc: '删到行首' }, '^w': { label: '^W', k: '^w', desc: '删一个词' },
    '^k': { label: '^K', k: '^k', desc: '删到行尾' },
  };
  for (let i = 1; i <= 12; i++) KEY_DEFS['f' + i] = { label: 'F' + i, k: 'f' + i };
  for (const ch of ['|', '/', '-', '~', '\\', '*', '&', '>', '<', '$', "'", '"', ':', ';', '_', '=', '`', '!', '#', '@', '%', '(', ')', '[', ']', '{', '}']) {
    KEY_DEFS['t:' + ch] = { label: ch, t: ch };
  }
  // 默认 = 原来的按键和顺序
  const DEFAULT_KEYS = ['history', 'cli', 'esc', 'tab', 'shift', 'ctrl', 'alt', 'up', 'down', 'left', 'right', 'bs',
    'home', 'end', 'pgup', 'pgdn', 't:|', 't:/', 't:-', 't:~', '^c', '^d', '^z', '^l', 'copy', 'paste'];
  let keybar = { keys: DEFAULT_KEYS.slice(), custom: {} };

  // 自定义按键内容的转义: \r \n \t \e \\ \xHH \uHHHH
  function decodeSeq(str) {
    return str.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[rnte\\])/g, (m, c) => {
      if (c[0] === 'x' || c[0] === 'u') return String.fromCharCode(parseInt(c.slice(1), 16));
      return { r: '\r', n: '\n', t: '\t', e: '\x1b', '\\': '\\' }[c];
    });
  }

  const keyDef = (id, cfg = keybar) => KEY_DEFS[id] || (cfg.custom[id] && { label: cfg.custom[id].label, seq: cfg.custom[id].seq, desc: cfg.custom[id].seq });

  function renderKeyBar() {
    const box = $('#mobileBar .mkeys');
    box.innerHTML = '';
    for (const id of keybar.keys) {
      const d = keyDef(id);
      if (!d) continue;
      const b = document.createElement('button');
      b.textContent = d.label;
      if (d.k) { b.dataset.k = d.k; if (d.k === 'cli') b.classList.toggle('on', !!mDirect); }
      else if (d.t) b.dataset.t = d.t;
      else if (d.mod) { b.dataset.mod = d.mod; b.classList.toggle('on', !!mods[d.mod]); }
      else if (d.seq != null) { b.dataset.seq = decodeSeq(d.seq); b.title = d.seq; }
      box.appendChild(b);
    }
    const set = document.createElement('button');
    set.className = 'kset';
    set.dataset.a = 'kset';
    set.title = '自定义按键栏';
    set.textContent = '⚙';
    box.appendChild(set);
  }

  async function loadKeybar() {
    try {
      const st = await api('GET', '/api/settings');
      if (st.keybar && Array.isArray(st.keybar.keys)) keybar = { keys: st.keybar.keys, custom: st.keybar.custom || {} };
      chatServerMode(st.chatMode); // 对话模式的开关：这台设备没选过才照服务端记的 (见 67-chat.js)
    } catch {}
    renderKeyBar();
  }

  let keyEdit = null;
  function openKeysEditor() {
    keyEdit = { keys: keybar.keys.slice(), custom: { ...keybar.custom } };
    $('#kcLabel').value = '';
    $('#kcSeq').value = '';
    renderKeysEditor();
    mInput.blur();
    $('#keysPanel').classList.remove('hidden');
  }

  function renderKeysEditor() {
    const cur = $('#keysCur');
    cur.innerHTML = '';
    keyEdit.keys.forEach((id, i) => {
      const d = keyDef(id, keyEdit);
      if (!d) return;
      const row = document.createElement('div');
      row.className = 'krow';
      row.innerHTML = `<span class="kl"></span><span class="kd"></span>
        <button data-op="up" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button data-op="down" ${i === keyEdit.keys.length - 1 ? 'disabled' : ''}>↓</button>
        <button data-op="del">✕</button>`;
      $('.kl', row).textContent = d.label;
      $('.kd', row).textContent = d.desc || '';
      row.addEventListener('click', (e) => {
        const op = e.target.dataset.op;
        const k = keyEdit.keys;
        if (op === 'up' && i > 0) [k[i - 1], k[i]] = [k[i], k[i - 1]];
        else if (op === 'down' && i < k.length - 1) [k[i + 1], k[i]] = [k[i], k[i + 1]];
        else if (op === 'del') k.splice(i, 1);
        else return;
        renderKeysEditor();
      });
      cur.appendChild(row);
    });
    const avail = $('#keysAvail');
    avail.innerHTML = '';
    const ids = [...DEFAULT_KEYS, ...Object.keys(KEY_DEFS), ...Object.keys(keyEdit.custom)];
    for (const id of [...new Set(ids)]) {
      if (keyEdit.keys.includes(id)) continue;
      const d = keyDef(id, keyEdit);
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = d.label;
      b.title = d.desc || '';
      b.onclick = () => { keyEdit.keys.push(id); renderKeysEditor(); };
      avail.appendChild(b);
    }
  }

  $('#keysCustom').addEventListener('submit', (e) => {
    e.preventDefault();
    const label = $('#kcLabel').value.trim();
    const seq = $('#kcSeq').value;
    if (!label || !seq) return alert('请填写名称和发送内容');
    const id = 'c:' + Math.random().toString(36).slice(2, 10);
    keyEdit.custom[id] = { label, seq };
    keyEdit.keys.push(id);
    $('#kcLabel').value = '';
    $('#kcSeq').value = '';
    renderKeysEditor();
  });
  $('#keysReset').addEventListener('click', () => {
    if (!confirm('恢复默认按键和顺序？自定义按键也会被删除。')) return;
    keyEdit = { keys: DEFAULT_KEYS.slice(), custom: {} };
    renderKeysEditor();
  });
  $('#keysCancel').addEventListener('click', () => $('#keysPanel').classList.add('hidden'));
  $('#keysSave').addEventListener('click', async () => {
    // 不在按键栏里的自定义按键一起删除
    const custom = {};
    for (const id of keyEdit.keys) if (keyEdit.custom[id]) custom[id] = keyEdit.custom[id];
    try {
      await api('PUT', '/api/settings/keybar', { keys: keyEdit.keys, custom });
      keybar = { keys: keyEdit.keys, custom };
      clearMods();
      renderKeyBar();
      $('#keysPanel').classList.add('hidden');
    } catch (err) { alert('保存失败：' + err.message); }
  });
  $('#keysPanel').addEventListener('mousedown', (e) => { if (e.target.id === 'keysPanel') $('#keysPanel').classList.add('hidden'); });

  // ------------------------------------------------------------ 终端字体大小 (侧边栏 A- A+；手机双指捏合是浏览器原生缩放，见 57-touch-scroll.js)
  const FONT_MIN = 8;
  const FONT_MAX = 28;
  const defaultFont = () => (window.innerWidth < 760 ? 12 : 14);
  let fontSize = (() => { try { return parseInt(localStorage.getItem('sshweb.fontSize'), 10) || defaultFont(); } catch { return defaultFont(); } })();

  function setFontSize(n, save = true) {
    n = Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(n)));
    if (n !== fontSize) {
      fontSize = n;
      for (const x of sessions) x.term.options.fontSize = n;
      if (active) syncSize(active);
    }
    if (save) { try { localStorage.setItem('sshweb.fontSize', String(n)); } catch {} }
    $('#fontLabel').textContent = String(fontSize);
    // 对话模式的字比终端大一号 (style.css 的 --chat-k：对话正文按 14px 写的，乘上它就是终端的字号 + 1；别的字跟着按比例，见 67-chat.js。
    // v1.86.10 起跟着终端的字号 (项目负责人「同样的字号，字体大小搞成这个 CLI 模式一样」，以前按这台设备默认字号算、手机上还另外大一号)；
    // v1.86.13 起大一号 (项目负责人「对话模式的文字大小修改成比设置的大 1 号，就是设置的 cli 的现在是 12，那对话模式就 13」)；
    // v1.86.40 起电脑上和终端一样大，只有平板、手机 (手指点的，isTouch) 大一号 (项目负责人「win 端，对话模式文字大小修改成跟 cli 的一样，只有平板跟手机模式的是比 cli 模式的大一号」)
    document.documentElement.style.setProperty('--chat-k', `calc(${isTouch ? fontSize + 1 : fontSize} / 14)`);
    document.documentElement.style.setProperty('--term-fs', `${fontSize}px`); // 对话最下面的状态栏和终端一样大 (style.css 的 .ch-status)
  }
  $('#fontDec').addEventListener('click', () => setFontSize(fontSize - 1));
  $('#fontInc').addEventListener('click', () => setFontSize(fontSize + 1));

  // 终端中间的小提示；el：放在哪里 (默认终端，历史视图盖在终端上，要放进历史视图里)
  function fontToast(s, text, ms, el = (s.chatView && s.chatEl) || s.box) { // 对话显示着时写在对话上 (终端框藏着)
    let t = el.querySelector(':scope > .font-toast');
    if (!t) { t = document.createElement('div'); t.className = 'font-toast'; el.appendChild(t); }
    t.textContent = text;
    clearTimeout(t.timer);
    t.timer = setTimeout(() => t.remove(), ms || 800);
  }

  function updateMobileBar() {
    $('#mobileBar').classList.toggle('hidden', !(isTouch && active));
    $('#deskBar').classList.toggle('hidden', !(!isTouch && active && deskOn));
    $('#btnInput').classList.toggle('hidden', !(!isTouch && active));
    $('#btnInput').classList.toggle('on', deskOn);
    syncDeskMode();
    applyDeskPos();
    updateHostFloat();
    syncLsBars();
    if (cmdMode && cmdMode.s !== active) setCmdMode(false);
    // 每个标签有自己的草稿
    const draft = active?.draft || '';
    if (dInput.value !== draft) { dInput.value = draft; autosizeDesk(); }
    if (mText() !== draft) setMobileText(draft);
  }

  // iOS 键盘弹出时不会缩小页面，用 visualViewport 调整高度，让输入栏始终在键盘上方
  // 只在键盘弹出 (可视区域比页面矮) 时固定高度，其余时候交回给 CSS 的 100%，不会停在过时的高度上。
  // 之后重新量终端区域、整屏重画 (键盘收起、切标签后都要，见 activate)
  let kbFixT = 0; // 键盘新打开后 0.3 秒补排的那一次 (见 relayout 里的注释)
  function relayout() {
    const vv = window.visualViewport;
    if (vv) {
      const h = Math.round(vv.height), full = document.documentElement.clientHeight;
      // 双指放大页面 (电脑触控板、手机) 时可视区域也会变小，那不是键盘弹出，不固定高度。
      // 焦点不在输入框里时键盘不可能开着，也不固定：刚打开页面时地址栏伸缩，可视区域会短暂比页面矮，
      // 以前被当成键盘弹出，界面停在矮的高度上 (没占满屏幕，要点一下输入框再收起键盘才恢复)
      const typing = !!document.activeElement?.matches?.('input, textarea, [contenteditable]');
      const want = typing && h > 0 && h < full - 1 && vv.scale <= 1.01 ? h + 'px' : '';
      if (app.style.height !== want) app.style.height = want;
      // 键盘收起：取消挂着的补排 (放大、收键盘时补排已经没有意义，到点也不该跑，见下面 want 分支)
      if (!want && kbFixT) { clearTimeout(kbFixT); kbFixT = 0; }
      // 键盘新打开：0.3 秒后再排一次 (排过的先清掉，不堆积)。iOS 第一次弹键盘 (中文输入法第一次加载) 时
      // 自己把页面往上推好让输入框露出来，这一推晚于这次 relayout，而且只报滚动不报 resize —— 上面这次排完
      // 输入框下面还是空出一大片 (键盘那么高)，一直留到键盘收起 (项目负责人 2026-12-01 又遇到；v1.85.84 那套
      // 监听滚动 + 4 个补查点的改法 v1.85.92 回退了)。实测 0.3 秒补排不够：iOS 第一次弹中文键盘时中文输入法的
      // 候选栏在键盘之后 (0.5 ~ 1 秒) 才长出来，长出来把可视区域再压矮一截，iOS 不再报 resize —— 0.3 秒量的
      // 高度还是不含候选栏的，#app 偏高，输入框和键盘之间还是空白 (标签栏还在、页面没被推走，实测确认)。
      // 0.6 秒补排一次实测还有一点空白 (比之前小很多，2026-12-01)：候选栏长得慢的机型还没就位，加到 1.2 秒。只补这一次 (先清掉挂起的，不堆积)、不在
      // 动画过程中反复动，没有 v1.85.87 ~ 91 那些跳帧、闪烁的副作用；relayout 幂等，高度没变就什么都不做
      if (want && !app.classList.contains('kb')) { clearTimeout(kbFixT); kbFixT = setTimeout(relayout, 1200); }
      app.classList.toggle('kb', !!want); // 键盘开着：键盘已经盖住了 iPhone 底部的小横条，输入栏不再留安全区 (style.css)
      window.scrollTo(0, 0);
    }
    if (active && !active.scrollView && !active.chatView) { // 历史视图打开时、对话模式显示着对话时 (终端藏着、不改行数，见 67-chat.js) 不重排
      active.fit.fit();
      active.term.refresh(0, active.term.rows - 1);
    }
  }
  if (window.visualViewport) {
    const vv = window.visualViewport;
    // 双指放大中 (缩放比例大于 1)：只把高度交回 CSS (放大不算键盘弹出)，不滚回左上角、不重画终端 ——
    // 手指没松开时稍微一动 iOS 就接连报可视区域变大小，以前每次都 scrollTo(0, 0) + 终端整屏重画，画面被拉向左上角、
    // 手势又带回来，一直闪 (项目负责人 2026-11-26「双指放大之后手指不松开，画面会出现闪烁，放手就不会」，以前就有)。
    // 放大不改页面排版，终端不用重新量；缩回原大小时可视区域又变一次，那时照常排 (切标签直接调 relayout，不经过这里)。
    // 弹 / 收输入法的排版 2026-11-27 回退到 v1.85.83 的样子 (v1.85.84、87、89 ~ 91 的改动都去掉了，见 AGENTS.md)，这一条留着
    const onVV = () => {
      if (vv.scale > 1.01) {
        if (app.style.height) { app.style.height = ''; app.classList.remove('kb'); }
        if (kbFixT) { clearTimeout(kbFixT); kbFixT = 0; } // 放大不算键盘弹出：挂着的补排取消，到点也不跑 (会 scrollTo 打断手势)
        return;
      }
      relayout();
    };
    vv.addEventListener('resize', onVV);
    // 离开输入框 (键盘收起)：浏览器有时不报可视区域变化，过一会儿自己再算一次；焦点只是换到另一个输入框时照旧固定
    if (isTouch) document.addEventListener('focusout', () => setTimeout(onVV, 300));
    // 从后台回来 / 旋转屏幕：键盘可能在后台收起了，浏览器却没通知 (或报的是过时的高度)，
    // 主动重新算几次 (有的浏览器回到前台后过一会儿才更新可视区域)
    // 最后按这台设备的尺寸同步一次：你回到这台设备上用了，排版就按它的
    // 旋转屏幕还有个坑：有的浏览器 (和安卓 App 的 WebView) 转完过一两秒才更新可视区域、之后也不再报，以前停在转之前的高度 ——
    // 输入栏被压扁，或者跑到屏幕外、怎么滑都回不到最底下 (用户实测，开关一次输入法才恢复)。所以再多等两次 (1.2 秒、2.5 秒) 再算
    const resync = () => {
      onVV(); setTimeout(onVV, 150); setTimeout(() => { onVV(); if (active) syncSize(active); }, 500);
      setTimeout(onVV, 1200); setTimeout(onVV, 2500);
    };
    document.addEventListener('visibilitychange', () => { if (!document.hidden) resync(); });
    window.addEventListener('pageshow', resync);
    window.addEventListener('focus', resync);
    window.addEventListener('orientationchange', resync);
    screen.orientation?.addEventListener?.('change', resync);
    // 窗口大小变了 (转屏、分屏、折叠屏展开)：停下来 300ms 再算一次
    let resizeT = 0;
    window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(onVV, 300); });
  }

