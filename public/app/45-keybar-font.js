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
  }
  $('#fontDec').addEventListener('click', () => setFontSize(fontSize - 1));
  $('#fontInc').addEventListener('click', () => setFontSize(fontSize + 1));

  // 终端中间的小提示；el：放在哪里 (默认终端，历史视图盖在终端上，要放进历史视图里)
  function fontToast(s, text, ms, el = s.box) {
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
  // 弹 / 收键盘的那一秒里会排好几次 (可视区域变化、iOS 推页面的滚动、得到焦点后的几次重量，见下面)，以前每次都
  // scrollTo(0, 0) + 终端整屏重画，高度分几步报 (键盘一次、中文候选栏一次) 时终端改几次行数、Claude Code 跟着整屏重画几次，
  // 弹键盘时跳帧 (项目负责人 2026-11-27「展开输入法的过程中有点跳帧」)。现在：
  // - 高度没变就什么都不做，页面在顶上不滚；
  // - 高度变了：输入栏马上贴到键盘上方，终端先整个跟着挪、贴着底 (上面几行暂时被盖住，kbAnchor)，
  //   KB_SETTLE_MS 里高度不再变了才一次改行数、整屏重画 (这期间终端的 ResizeObserver 也不排，kbSettling，见 10-session.js)；
  // - 高度没变、只是页面被推上去了：等 iOS 推完再拉回 (pullLater，见下面的 pullBack)，不跟着它的动画一路抢。
  // force (切标签，见 activate)：照旧马上量、整屏重画
  const KB_SETTLE_MS = 150;
  // 改行数、整屏重画这一下重活 (几十毫秒) 等键盘的动画放完 (iOS 约 0.3 秒) 再做，不在动画中间掉帧：
  // 离这次开始弹 / 收键盘 (kbStartAt) 不到 KB_ANIM_MS 就再等一会儿 (项目负责人 2026-11-27「展开输入法的时候有时候还是感觉帧率不是很高」，
  // 选了「重活往后放」)。终端这期间照旧挪着、看着已经在最终的位置，晚一点换上看不出来
  const KB_ANIM_MS = 400;
  let kbSettling = false, kbSettleT = 0, kbAnchor = null, kbStartAt = 0;
  const kbLater = () => Math.max(0, kbStartAt + KB_ANIM_MS - performance.now());
  let pullLater = () => {};
  function relayout(force) {
    const vv = window.visualViewport;
    const s = active && !active.scrollView ? active : null; // 历史视图打开时不重排 (见 55-local-scroll.js)
    let moved = false;
    if (vv) {
      const h = Math.round(vv.height), full = document.documentElement.clientHeight;
      // 双指放大页面 (电脑触控板、手机) 时可视区域也会变小，那不是键盘弹出，不固定高度。
      // 焦点不在输入框里时键盘不可能开着，也不固定：刚打开页面时地址栏伸缩，可视区域会短暂比页面矮，
      // 以前被当成键盘弹出，界面停在矮的高度上 (没占满屏幕，要点一下输入框再收起键盘才恢复)
      const typing = !!document.activeElement?.matches?.('input, textarea, [contenteditable]');
      const want = typing && h > 0 && h < full - 1 && vv.scale <= 1.01 ? h + 'px' : '';
      if (app.style.height !== want) {
        for (const x of sessions) if (x.kbHold) kbRelease(x, true); // 还在等上一次的重画：先换上，下面按换上后的样子挪
        // 镜像显示 (别的设备在用，终端整体缩放放进来，见 42-owner.js) 不挪，停稳后照常重新缩放
        if (!force && !kbAnchor && s && s.mine !== false && s.term.element) kbAnchor = { s, h0: s.box.clientHeight };
        app.style.height = want;
        moved = true;
      }
      app.classList.toggle('kb', !!want); // 键盘开着：键盘已经盖住了 iPhone 底部的小横条，输入栏不再留安全区 (style.css)
      if (window.scrollX || window.scrollY || vv.offsetTop || vv.offsetLeft) {
        // 刚改了高度 (界面要马上在可视区域里，不然键盘上方先露出一截页面底色)、键盘没开着：马上滚回顶上
        if (force || moved || !want) window.scrollTo(0, 0);
        else pullLater();
      }
    }
    if (force) return kbSettled(true);
    if (!moved) return;
    if (!kbSettling) kbStartAt = performance.now(); // 这一轮弹 / 收键盘开始
    kbSettling = true;
    if (kbAnchor) kbAnchor.s.term.element.style.translate = `0 ${kbShift(kbAnchor)}px`;
    clearTimeout(kbSettleT);
    kbSettleT = setTimeout(kbSettled, KB_SETTLE_MS);
  }
  // 终端挪多少：挪到改完行数以后字会在的位置 (行高的整数倍)，换上新行数的那一刻字不动。
  // 以前按输入栏挪了多少就挪多少 (保持离底边原来的距离)：换上新行数后终端区域高度除以行高的零头变了，字往下 / 往上跳几像素
  // (项目负责人 2026-11-27「输入法完全展开之后，还有一个小的下降的动作」，测试里量到往下 7px)；
  // 收键盘时更明显：字先跟着输入栏下去，换上新行数时 xterm 在底下加空行、字回到原处，又跳上来一大截。
  // 照 xterm 改行数的做法算 (Buffer.resize)：变矮先去掉光标下面的行、不够再把上面的滚出去；变高只有光标在最后一行时才从上面补回滚出去的行，
  // 不然在底下加空行。量不出来时照旧按输入栏挪的距离
  function kbShift(a) {
    const s = a.s, t = s.term, b = t.buffer.active, scr = t.element.querySelector('.xterm-screen');
    const ch = scr && t.rows ? scr.clientHeight / t.rows : 0, d = s.fit.proposeDimensions();
    if (!ch || !d?.rows) return s.box.clientHeight - a.h0;
    const r0 = t.rows, r1 = d.rows, below = r0 - 1 - b.cursorY;
    if (r1 < r0) {
      // 光标下面画着东西 (Claude Code 的输入框下边线、状态行)：程序会按新的行数重画到最底下 (见 kbSettled)，最后一行对着改完以后的最后一行
      for (let y = b.cursorY + 1; y < r0; y++) if (b.getLine(b.baseY + y)?.translateToString(true).trim()) return (r1 - r0) * ch;
      return -Math.max(0, r0 - r1 - below) * ch; // 光标下面是空的 (普通 shell)：照 xterm 先去掉空行
    }
    const win = t.options.windowsMode || t.options.windowsPty?.backend !== undefined || t.options.windowsPty?.buildNumber !== undefined;
    return !win && below === 0 ? Math.min(b.baseY, r1 - r0) * ch : 0; // Windows 主机 (ConPTY) 变高一律在底下加空行
  }
  // 高度停稳了 (或切了标签)：终端回到原位，重新量行列 (变了才告诉服务端)、整屏重画一次。
  // 弹键盘、终端要变矮时不马上在网页上改行数 (kbHold)：xterm 变矮时先删掉光标下面的几行 —— Claude Code 的光标停在输入框里，
  // 下面的输入框下边线、状态行一下子没了，画面往下跳一截；新的行数传到主机，Claude Code 整屏重画再传回来，那几行又出来、跳回去
  // (项目负责人 2026-11-27「展开输入法之后终端刷新画面，感觉还是有点闪烁，好像闪了几下才稳定」，选了「等重画到了再一起换」)。
  // 所以先只告诉主机新的行数，网页上终端照旧挪着贴着底、这期间的输出先攒着；重画到了 (攒的输出停了 KB_HOLD_QUIET)、
  // 或者等了 KB_HOLD_MAX 还没有 (普通 shell 不重画)，改行数和写攒下的在同一个任务里做完 (见 kbRelease)，
  // 下一帧画出来的就是重画好的画面。终端变高 (收键盘) 不攒：xterm 变高是从上面补回滚出去的行，底下不动，Claude Code 也不重画
  const KB_HOLD_MAX = 400, KB_HOLD_QUIET = 40;
  function kbSettled(force) {
    clearTimeout(kbSettleT);
    kbSettleT = 0;
    for (const x of sessions) if (x.kbHold) kbRelease(x, true); // 上一次还在等 (键盘高度又变了 / 切了标签)：先马上换上
    const s = active && !active.scrollView ? active : null;
    if (!force && s && kbAnchor?.s === s && s.mine !== false && s.sid && s.ws?.readyState === WebSocket.OPEN
      && !s.awaitScreen && s.hold == null && !document.hidden) {
      const d = s.fit.proposeDimensions();
      if (d?.rows && d.cols === s.term.cols && d.rows < s.term.rows) {
        s.kbHold = { cols: d.cols, rows: d.rows, buf: [], quietT: 0, maxT: setTimeout(() => kbRelease(s), KB_HOLD_MAX) };
        sendSize(s, d.cols, d.rows); // 新的行数马上发：程序早点重画，重画先攒着，换上等键盘动画放完 (见 kbRelease)
        return; // 终端照旧挪着 (kbAnchor)、ResizeObserver 照旧不排 (kbSettling)，换上时再收
      }
    }
    if (!force && kbLater()) { kbSettleT = setTimeout(kbSettled, kbLater()); return; } // 收键盘 (终端变高) 等：键盘动画还没放完
    kbSettling = false;
    if (kbAnchor) { kbAnchor.s.term.element.style.translate = ''; kbAnchor = null; }
    if (s) {
      s.fit.fit();
      s.term.refresh(0, s.term.rows - 1);
    }
  }
  // 攒着时收到的输出 (见 10-session.js 的 onmessage)：停了 KB_HOLD_QUIET 就换上
  function kbHoldOut(s, data, replay) {
    const h = s.kbHold;
    h.buf.push([data, replay]);
    if (h.releasing || h.due) return; // 已经在换了 / 到点就换，一起写
    clearTimeout(h.quietT);
    h.quietT = setTimeout(() => kbRelease(s), KB_HOLD_QUIET);
  }
  // 换上：终端回到原位、改成新的行数、写攒下的输出，在同一个任务里做完，中间不画一帧。
  // xterm 的 write 是排进队列慢慢处理的，处理满 12ms 就让出来 (浏览器可以先画一帧)：改行数本身就要好几毫秒，
  // 排在队列里改完行数、还没处理重画就可能先画出删掉两行的那一帧 (测试里遇到过)。所以先等前面排着的输出处理完，
  // 再直接改行数、用 xterm 自己的同步写入 (_writeBuffer.writeSync，内部接口，没有了 / 正在处理一半时退回照常排队) 写攒下的。
  // now = 马上改 (键盘高度又变了、切标签：接着要按新的样子量)
  function kbRelease(s, now) {
    const h = s.kbHold;
    if (!h || (h.releasing && !now)) return;
    clearTimeout(h.quietT);
    clearTimeout(h.maxT);
    // 键盘动画还没放完：等放完 (这期间到的接着攒，不再把时间往后推 —— 一直有输出也到点就换)
    if (!now && kbLater()) { h.due = true; h.quietT = setTimeout(() => kbRelease(s), kbLater()); return; }
    h.releasing = true; // 换上之前到的输出照样攒着 (见 kbHoldOut)：不然它按旧的行数、排在攒下的重画前面写进去
    const wb = s.term._core?._writeBuffer;
    const swap = () => {
      if (s.kbHold !== h) return; // 已经换上了 / 换成整屏快照了 (kbDrop)
      s.kbHold = null;
      if (s.closed) return;
      const anchored = kbAnchor?.s === s;
      if (anchored) { s.term.element.style.translate = ''; kbAnchor = null; }
      if (s.term.cols !== h.cols || s.term.rows !== h.rows) s.term.resize(h.cols, h.rows);
      if (!kbAnchor) kbSettling = false;
      // 队列是空的、或者排着的还没开始处理才同步写 (处理到一半时同步写会把处理过的再处理一遍)；补发的帧 (replay) 要关剪贴板，照常写
      const sync = typeof wb?.writeSync === 'function' && (!wb._writeBuffer?.length || !wb._bufferOffset) && !h.buf.some(([, r]) => r);
      if (sync) {
        for (const [data] of h.buf) wb.writeSync(data);
        checkCapture(s);
        predCheck(s);
      } else for (const [data, replay] of h.buf) writeOut(s, data, replay);
      // 之后照常量一次 (攒着的时候输入栏的高度可能也变了)
      s.term.write('', () => { if (active === s && !s.scrollView && !kbSettling) s.fit.fit(); });
    };
    if (now) swap();
    else s.term.write('', () => queueMicrotask(swap)); // 前面排着的处理完、这一轮处理结束以后 (画下一帧之前)
  }
  // 换成整屏快照了 (见 10-session.js 的 applySnapshot)：攒的都包含在快照里，不要了，照快照的大小排
  function kbDrop(s) {
    const h = s.kbHold;
    if (!h) return;
    s.kbHold = null;
    clearTimeout(h.quietT);
    clearTimeout(h.maxT);
    if (kbAnchor?.s === s) { s.term.element.style.translate = ''; kbAnchor = null; }
    if (!kbAnchor) kbSettling = false;
  }
  if (window.visualViewport) {
    const vv = window.visualViewport;
    // 双指放大中 (缩放比例大于 1)：只把高度交回 CSS (放大不算键盘弹出)，不滚回左上角、不重画终端 ——
    // 手指没松开时稍微一动 iOS 就接连报可视区域变大小，以前每次都 scrollTo(0, 0) + 终端整屏重画，画面被拉向左上角、
    // 手势又带回来，一直闪 (项目负责人 2026-11-26「双指放大之后手指不松开，画面会出现闪烁，放手就不会」，以前就有)。
    // 放大不改页面排版，终端不用重新量；缩回原大小时可视区域又变一次，那时照常排 (切标签直接调 relayout，不经过这里)。
    // 同一帧里来的几次 (可视区域变化、滚动、定时器) 合成一次，在下一帧画之前排
    let vvRaf = 0;
    const onVV = () => {
      if (vvRaf) return;
      vvRaf = requestAnimationFrame(() => {
        vvRaf = 0;
        if (vv.scale > 1.01) {
          if (app.style.height) { app.style.height = ''; app.classList.remove('kb'); }
          return;
        }
        relayout();
      });
    };
    vv.addEventListener('resize', onVV);
    // iPhone 主屏幕 App 第一次弹键盘：输入框和键盘之间空出一大片 (项目负责人 2026-11-26，收起再弹就没有)。
    // iOS 弹键盘时自己把页面往上推，好让输入框露出来；第一次它事先不知道键盘多高 (中文输入法第一次才加载)，
    // 这一推可能晚于上面 relayout 缩界面、滚回顶上 —— 界面已经缩到键盘上方，又被推上去一截，输入框下面露出页面底色，
    // 只报滚动、不报可视区域变大小，一直留到键盘收起。所以键盘开着时页面被推了就拉回顶上 (重新排一次，v1.85.84；v1.85.87 起等推完再拉)；
    // 键盘弹出后一秒内再量几次，防 iOS 晚报 / 漏报键盘高度。
    // 只管 #app 里的输入框 (手机输入框、终端)：弹窗 (#modal 等) 在 #app 外面，它的输入框被键盘挡住时还靠 iOS 推上去；
    // 双指放大后拖着看也是滚动，不拉回。
    // iOS 推页面是一段动画、一路报滚动：推的过程中不拉 (以前每报一次就拉回一次，它接着推，输入框上下抖)，
    // PULL_QUIET_MS 没有新的滚动、还停在被推上去的位置，才拉回顶上一次
    const PULL_QUIET_MS = 100;
    const inApp = () => app.contains(document.activeElement);
    const pushed = () => app.classList.contains('kb') && vv.scale <= 1.01 && inApp()
      && (vv.offsetTop > 0 || window.scrollY > 0 || vv.offsetLeft > 0 || window.scrollX > 0);
    let pullT = 0;
    pullLater = () => {
      clearTimeout(pullT);
      pullT = setTimeout(() => {
        pullT = 0;
        if (!pushed()) return;
        window.scrollTo(0, 0);
        onVV(); // 再量一次高度 (iOS 推的时候键盘高度可能也变了)
      }, PULL_QUIET_MS);
    };
    const pullBack = () => { if (pushed()) pullLater(); };
    vv.addEventListener('scroll', pullBack);
    window.addEventListener('scroll', pullBack);
    if (isTouch) {
      document.addEventListener('focusin', () => {
        if (!inApp() || !document.activeElement.matches('input, textarea, [contenteditable]')) return;
        for (const ms of [100, 300, 600, 1000]) setTimeout(() => { if (inApp()) onVV(); }, ms);
      });
    }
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

