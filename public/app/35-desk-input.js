  // ------------------------------------------------------------ 电脑输入栏
  // 打字先在本地输入框里编辑 (不走网络，没有回显延迟)，回车才整段发给终端；
  // 输入框为空时方向键 / Tab / 退格 / Ctrl+字母等直接发给终端，方便翻历史、补全、中断

  function autosizeDesk() {
    dInput.style.height = 'auto';
    const h = dInput.scrollHeight + 2;
    dInput.style.height = h + 'px';
    dInput.style.overflowY = h > dInput.clientHeight + 4 ? 'auto' : 'hidden'; // 到达最大高度才显示滚动条
    if (deskMode !== 'bottom') applyDeskPos(); // 输入栏变高后重新限制位置，不超出终端区域
  }
  // 窗口宽度变化后文字折行数会变，重新算高度
  window.addEventListener('resize', () => { if (deskOn) autosizeDesk(); });

  function setDeskText(text) {
    dInput.value = text;
    if (active) active.draft = text;
    autosizeDesk();
  }

  function deskSend() {
    const text = dInput.value;
    // 别的设备在用：字留在输入框里，接管后再发。没连上 (正在重连)：字也留着，右下角马上显示「正在连接… 点击重连」(同手机输入栏)
    if (!active?.sid) { if (active) syncConnHint(active, true); return; }
    if (inputLocked(active)) return;
    setDeskText('');
    submitText(active, text);
  }

  // tmux 复制模式 (往上翻历史时 tmux 自己的查看模式，右下角有「回到实时画面」) 里发的字会被复制模式
  // 当成按键吃掉 (j k 移动、回车复制并退出、/ 搜索…)，到不了程序：先发 q 退出 (同点「回到实时画面」)，
  // tmux 按顺序处理，紧跟着的内容就进了程序。退出后 tmux 重画要一个来回，期间画面还像在复制模式，不重复发 q
  function leaveTmuxCopyMode(s) {
    if (!s?.sid || Date.now() - (s.copyExitAt || 0) < 1500 || !tmuxInCopyMode(s)) return;
    s.copyExitAt = Date.now();
    send(s, { type: 'data', data: 'q', tmux: true });
  }

  // 回车和文字分开写进终端 (程序一次读到会当成粘贴、不提交)：文字标上 echo、回车标上 gap 一起马上发出，
  // 服务端等程序把文字显示出来再写回车 (一直没显示出来最多等 0.4 ~ 1.5 秒；单独的回车和上一次写隔开 ENTER_GAP)，
  // 发送后终端尺寸变化也由服务端排到回车之后 (见 lib/session/input.js 的 write)
  const ENTER_GAP = 50;

  // 把输入栏里编辑好的一段文字发给终端并回车 (电脑 / 手机输入栏共用)
  function submitText(s, text) {
    if (!s || !s.sid) return;
    leaveTmuxCopyMode(s);
    if (!text) { beginCapture(s); send(s, { type: 'data', data: '\r' }); return; }
    agentBeforeSend(s); // Grok：先点一下它的输入框 (焦点可能在聊天记录上，见 09-agents.js)
    let data = text.replace(/\r?\n/g, '\r');
    // 多行内容按粘贴发送 (Claude Code 等支持括号粘贴的程序不会把中间的换行当回车)
    if (data.includes('\r') && s.term.modes.bracketedPasteMode) data = '\x1b[200~' + data + '\x1b[201~';
    send(s, { type: 'data', data, echo: true });
    beginCapture(s); // 记历史等回显，见 checkCapture
    send(s, { type: 'data', data: '\r', gap: ENTER_GAP });
    if (s.chatView) chatSent(s, text); // 对话模式：进对话记录之前先显示一条「已发送」(见 67-chat.js)
  }

  // 命令模式：空输入框里打 / 后，输入逐字直接发给终端，Claude Code 的 / 命令候选列表会在终端里弹出，
  // ↑ ↓ 选择、Tab 补全、Enter 执行；Enter / Esc / Ctrl+C 或退格删光后回到本地编辑
  let cmdMode = null; // { s: 所在标签, n: 已发出的字数 (退格删光时退出) }
  // 提示文字：一行放得下就用完整的，放不下换短的；再放不下就截短加省略号 —— 提示文字折行会把空输入框撑高，
  // 打字 / 发送时输入框高度来回变，每次都让终端改尺寸、程序整屏重画
  const DESK_PH = [dInput.placeholder, 'Enter 发送 · Shift+Enter 换行 · 连按两下 Alt 切到 CLI 输入框', 'Enter 发送 · Shift+Enter 换行'];
  const CMD_PH = ['命令模式：直接输入到终端，Enter 执行，Esc 退出', '命令模式 · Enter 执行 · Esc 退出'];
  // 显示着对话时：连按两下 Alt 没有动作了，写 Alt+Z (v1.86.48，见 70-tabs-shortcuts.js)
  const CHAT_PH = ['输入后按 Enter 发送 · Shift+Enter 换行 · Alt+Z 切换到 CLI 模式', 'Enter 发送 · Shift+Enter 换行 · Alt+Z 切到 CLI', 'Enter 发送 · Shift+Enter 换行'];
  const phCtx = document.createElement('canvas').getContext('2d');
  function fitPlaceholder() {
    const sg = !cmdMode && chatSuggestFor(active); // 对话模式：Claude Code 猜的下一句 (见 67-chat.js 的 chatSuggestSync)
    const list = cmdMode ? CMD_PH : sg ? [`${sg} · Tab 填入`, sg] : active?.chatView ? CHAT_PH : DESK_PH;
    const cs = getComputedStyle(dInput);
    const room = dInput.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 2;
    phCtx.font = cs.font;
    const fits = (t) => phCtx.measureText(t).width <= room;
    let ph = room > 0 ? list.find(fits) : list[0];
    if (!ph) { // 最短的也放不下：截短
      const short = list.at(-1);
      let n = short.length - 1;
      while (n > 1 && !fits(short.slice(0, n) + '…')) n--;
      ph = short.slice(0, n) + '…';
    }
    if (dInput.placeholder !== ph) dInput.placeholder = ph;
  }
  // 宽度变了 (窗口大小、侧边栏开关)：重新挑提示文字、重新算高度
  let dInputW = 0;
  new ResizeObserver(() => {
    if (dInput.clientWidth === dInputW) return;
    dInputW = dInput.clientWidth;
    fitPlaceholder();
    autosizeDesk();
  }).observe(dInput);

  function setCmdMode(on) {
    if (on) leaveTmuxCopyMode(active); // 不然 / 会变成复制模式里的搜索
    cmdMode = on ? { s: active, n: 0 } : null;
    $('#deskBar').classList.toggle('cmd', on);
    $('#mobileBar').classList.toggle('cmd', on);
    fitPlaceholder();
    if (active?.chatView) chatScanSoon(active); // 对话模式：最下面跟着显示 / 收起终端画面 (Agent 的命令列表，见 67-chat.js)
  }

  function flushCmd() {
    const text = dInput.value;
    if (!cmdMode || !text || inputLocked(active)) return; // 别的设备在用：字留在输入框里
    setDeskText('');
    cmdMode.n += [...text].length;
    sendKeys(text);
  }

  function cmdEnter() {
    flushCmd();
    const data = active ? chatCmdKey(active, '\r') : '\r'; // 对话模式在后台挪着读命令列表、它指着的被挪走了：先挪回来再回车 (见 67-chat.js)
    setCmdMode(false);
    if (active) beginCapture(active);
    sendKeys(data);
  }

  const DESK_KEYS = {
    ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Home: 'home', End: 'end',
    PageUp: 'pgup', PageDown: 'pgdn', Tab: 'tab', Backspace: 'bs', Delete: 'del',
  };

  // tmux 前缀键：Ctrl+B 和紧跟着的下一个键一起发给 tmux (Ctrl+B D 断开、Ctrl+B C 新窗口、Ctrl+B 方向键…)，
  // 不管输入框里有没有字；不然下一个键会变成输入框里的字，tmux 等不到
  let tmuxPrefix = false;
  function prefixKeySeq(e) {
    const md = { shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey };
    if (DESK_KEYS[e.key]) return keySeq(DESK_KEYS[e.key], md);
    if (e.ctrlKey && /^Key[A-Z]$/.test(e.code)) return String.fromCharCode(e.code.charCodeAt(3) - 64);
    if (e.key === 'Enter') return '\r';
    if (e.key === 'Escape') return '\x1b';
    if (e.key.length === 1) return e.key;
    return '';
  }
  dInput.addEventListener('blur', () => { tmuxPrefix = false; });

  dInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // 输入法选字中
    if (active && tmuxPrefix) {
      if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return; // 只按了修饰键：继续等下一个键
      tmuxPrefix = false;
      const seq = prefixKeySeq(e);
      if (seq) { e.preventDefault(); sendKeys(seq); }
      return;
    }
    if (active && e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && e.code === 'KeyB') {
      e.preventDefault();
      sendKeys('\x02');
      tmuxPrefix = true;
      return;
    }
    if (chatAtKey(e)) { e.preventDefault(); return; } // 对话模式：@ 文件列表开着 (见 67-chat.js 的 chatAt)
    const inCmd = !!cmdMode; // 命令模式里按的 Esc 只是收起命令列表 (下面的 chatEsc 不管)
    if (cmdMode) {
      if (e.key === 'Enter') { e.preventDefault(); return cmdEnter(); }
      if (e.key === 'Escape' || (e.ctrlKey && e.code === 'KeyC')) setCmdMode(false); // 照常发给终端
      else if (e.key === 'Backspace' && --cmdMode.n <= 0) setCmdMode(false);
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      return deskSend();
    }
    if (!active || e.metaKey) return;
    const md = { shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey };
    // Esc 随时发给终端 (如打断 Claude Code)，不影响正在编辑的文字
    if (e.key === 'Escape') { e.preventDefault(); if (!md.alt && !inCmd && chatEsc(active)) return; return sendKeys(md.alt ? '\x1b\x1b' : '\x1b'); } // 对话模式：见 67-chat.js 的 chatEsc
    // 对话模式：↑ / ↓ 翻以前说过的话 (见 67-chat.js 的 chatRecall)
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !md.shift && !md.ctrl && !md.alt && chatRecall(active, e.key === 'ArrowUp' ? 'up' : 'down', dInput.value)) { e.preventDefault(); return; }
    // 对话模式：输入框空着时 Tab / → 把 Claude Code 猜的下一句填进来 (见 67-chat.js 的 chatSuggestTake)
    if ((e.key === 'Tab' || e.key === 'ArrowRight') && !dInput.value && !md.shift && !md.ctrl && !md.alt && !inCmd) {
      const sg = chatSuggestTake(active);
      if (sg) { e.preventDefault(); dInput.value = sg; dInput.setSelectionRange(sg.length, sg.length); active.draft = sg; autosizeDesk(); return; }
    }
    if (dInput.value) {
      if (e.key === 'Tab') e.preventDefault(); // 有文字时 Tab 不跳走焦点
      return;
    }
    let seq;
    if (DESK_KEYS[e.key]) seq = keySeq(DESK_KEYS[e.key], md);
    else if (e.ctrlKey && !e.altKey && /^Key[A-Z]$/.test(e.code) && e.code !== 'KeyV') {
      seq = String.fromCharCode(e.code.charCodeAt(3) - 64); // Ctrl+C / Ctrl+D / Ctrl+R …
    }
    if (seq) { e.preventDefault(); sendKeys(seq); }
  });
  dInput.addEventListener('input', (e) => {
    if (!e.isComposing && active?.sid) {
      if (cmdMode) return flushCmd();
      if (dInput.value === '/' && !isLocked(active)) { const pre = chatCmdPrefix(active); setCmdMode(true); if (pre) sendKeys(pre); return flushCmd(); } // 对话模式：它输入框里剩的字先清掉 (见 67-chat.js)
    }
    if (active) active.draft = dInput.value;
    autosizeDesk();
    chatAtSync(); // 对话模式：光标前面是「@几个字」就列出文件 (见 67-chat.js)
  });
  dInput.addEventListener('compositionend', () => flushCmd()); // 命令参数里的中文上屏后发送
  dInput.addEventListener('click', () => chatAtSync()); // 点了换了光标位置
  $('#dSend').addEventListener('click', () => { if (cmdMode) cmdEnter(); else deskSend(); dInput.focus(); });
  $('#dHide').addEventListener('click', () => setDeskOn(false));
  $('#btnInput').addEventListener('click', () => setDeskOn(!deskOn));

  // 输入栏模式：底部 / 浮动 (盖在终端上，拖左边的把手上下调整位置)；
  // 每个标签各自记住模式、浮动位置、浮动时的高度 (按会话 ID)；底部模式的高度所有标签共用一个 (见 40-host-status.js 的 deskHFor)。
  // 新开的标签用最近一次选的模式 / 拖到的位置 / 高度，第一次显示时就记成它自己的，之后在别的标签切换、拖动不会带着它变
  // (项目负责人 2026-11-24「底部模式下，所有标签使用同样的输入框的高度，浮动模式下，不同的标签的输入框位置、高度单独自己的标签记忆，
  // 不同的标签可使用不同的输入框模式」；以前没切换过 / 没拖过的标签一直跟着最近一次的走，浮动时的高度也是所有标签共用)；
  // 位置 = 距 main 底部占 main 高度的比例，每台电脑各自记住
  const DESK_MODES = { bottom: '底部', float: '浮动' };
  const loadJson = (k) => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch { return {}; } };
  // 以前的「抬高」模式已去掉，当作底部
  let deskModeDef = (() => { try { return localStorage.getItem('sshweb.deskMode') === 'float' ? 'float' : 'bottom'; } catch { return 'bottom'; } })();
  let deskMode = deskModeDef;
  const deskModes = loadJson('sshweb.deskModes');
  let deskLift = (() => { try { const v = parseFloat(localStorage.getItem('sshweb.deskLift')); return v >= 0 && v < 1 ? v : 1 / 3; } catch { return 1 / 3; } })();
  const floatLift = loadJson('sshweb.floatLift');
  const floatH = loadJson('sshweb.floatH'); // 浮动时各标签自己的高度 (按会话 ID)
  const liftFrac = () => (active?.remoteId && floatLift[active.remoteId] != null ? floatLift[active.remoteId] : deskLift);
  const deskBar = $('#deskBar');

  // 切到别的标签：换成那个标签的模式和高度。这个标签还没记过模式：把现在的 (最近一次选的) 记成它自己的
  function syncDeskMode() {
    const id = active?.remoteId;
    if (id && !DESK_MODES[deskModes[id]]) { deskModes[id] = deskModeDef; saveDeskPos(); }
    const m = id && deskModes[id];
    deskMode = DESK_MODES[m] ? m : deskModeDef;
    syncDeskH();
  }

  // 按比例算出像素值，并限制在允许范围内 (窗口变小时自动收回)
  function deskLiftPx() {
    const mainH = deskBar.parentElement.clientHeight;
    const max = mainH - $('#tabbar').offsetHeight - deskBar.offsetHeight;
    return Math.round(Math.max(0, Math.min(liftFrac() * mainH, max)));
  }

  function applyDeskPos() {
    const shown = !deskBar.classList.contains('hidden');
    for (const m of Object.keys(DESK_MODES)) deskBar.classList.toggle(m, m === deskMode);
    $('#dMode').textContent = DESK_MODES[deskMode];
    if (!shown || deskMode === 'bottom') { deskBar.style.bottom = ''; return; }
    // 这个标签还没记过自己的浮动位置：先把现在的 (共用的，最近一次拖到的) 记成它自己的。以前没拖过的标签一直跟着共用的走，
    // 在一个标签里拖一下，别的没拖过的标签全跟着挪到同一个地方 (项目负责人「浮动模式下，不同的主机标签下位置是一致的」)
    if (active?.remoteId && floatLift[active.remoteId] == null) { floatLift[active.remoteId] = deskLift; saveDeskPos(); }
    deskBar.style.bottom = deskLiftPx() + 'px';
  }

  // main 的高度变了 (窗口大小、手机键盘调整的 #app 高度) 就重新按比例算位置；
  // 不用 window resize：那时 visualViewport 还没把 #app 调到新高度
  new ResizeObserver(() => applyDeskPos()).observe(deskBar.parentElement);

  function saveDeskPos() {
    try {
      localStorage.setItem('sshweb.deskMode', deskModeDef);
      localStorage.setItem('sshweb.deskModes', JSON.stringify(deskModes));
      localStorage.setItem('sshweb.deskLift', String(deskLift));
      localStorage.setItem('sshweb.deskH', String(deskHDef));
      localStorage.removeItem('sshweb.deskHs'); // 以前每个标签各记的高度，不再用
      localStorage.setItem('sshweb.floatLift', JSON.stringify(floatLift));
      localStorage.setItem('sshweb.floatH', JSON.stringify(floatH));
    } catch {}
  }

  $('#dMode').addEventListener('click', () => {
    deskMode = deskModeDef = deskMode === 'float' ? 'bottom' : 'float';
    if (active?.remoteId) deskModes[active.remoteId] = deskMode;
    syncDeskH(); // 换成这个模式的高度 (底部：共用的；浮动：这个标签自己的)
    saveDeskPos();
    applyDeskPos();
    updateHostFloat();
    dInput.focus();
  });

