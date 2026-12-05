  // ------------------------------------------------------------ 手机输入栏
  const mInput = $('#mInput');
  // 手机输入框是可编辑的 div (contenteditable)，不是 <textarea>：手机浏览器和系统的密码管理会在
  // 每个表单输入框弹键盘时，在输入法上方加一条「密码填充」栏 (autocomplete="off" 也挡不住)，
  // 可编辑的 div 不算表单输入框。这里给它补上 textarea 的 value / selectionStart / selectionEnd /
  // setSelectionRange / select，下面的逻辑照旧当 textarea 用
  makeTextbox(mInput);

  function makeTextbox(el) {
    // 不支持 plaintext-only 的浏览器 (旧 Firefox) 用 true，粘贴时自己只插纯文字
    if (el.contentEditable !== 'plaintext-only') {
      el.contentEditable = 'true';
      el.addEventListener('paste', (e) => {
        e.preventDefault();
        document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
      });
    }
    // 纯文字：文字节点；<br>、块元素 (浏览器自己插入的) 算换行；最后那个 <br> 只是让空的最后一行有高度
    const textOf = (root) => {
      let out = '';
      const walk = (node) => {
        for (let n = node.firstChild; n; n = n.nextSibling) {
          if (n.nodeType === Node.TEXT_NODE) out += n.data;
          else if (n.nodeName === 'BR') { if (n !== root.lastChild || root !== el) out += '\n'; }
          else {
            if ((n.nodeName === 'DIV' || n.nodeName === 'P') && out && !out.endsWith('\n')) out += '\n';
            walk(n);
          }
        }
      };
      walk(root);
      return out;
    };
    // 选区在文字里的位置；不在输入框里时用最后一次的 (同 textarea 失去焦点后还记得光标)
    let last = [0, 0];
    const offsets = () => {
      const sel = getSelection();
      if (!sel?.rangeCount) return null;
      const r = sel.getRangeAt(0);
      if (!el.contains(r.startContainer) || !el.contains(r.endContainer)) return null;
      const pre = document.createRange();
      pre.selectNodeContents(el);
      pre.setEnd(r.startContainer, r.startOffset);
      const a = textOf(pre.cloneContents()).length;
      pre.setEnd(r.endContainer, r.endOffset);
      return (last = [a, textOf(pre.cloneContents()).length]);
    };
    document.addEventListener('selectionchange', offsets);
    // 文字位置 → DOM 位置
    const point = (pos) => {
      let left = pos;
      const find = (node) => {
        for (let n = node.firstChild; n; n = n.nextSibling) {
          if (n.nodeType === Node.TEXT_NODE) {
            if (left <= n.data.length) return [n, left];
            left -= n.data.length;
          } else if (n.nodeName === 'BR') {
            if (left === 0) return [node, [...node.childNodes].indexOf(n)];
            left -= 1;
          } else {
            const p = find(n);
            if (p) return p;
          }
        }
        return null;
      };
      return find(el) || [el, el.childNodes.length];
    };
    const select = (a, b) => {
      const sel = getSelection();
      if (!sel) return;
      const r = document.createRange();
      r.setStart(...point(a));
      r.setEnd(...point(Math.max(a, b)));
      sel.removeAllRanges();
      sel.addRange(r);
      last = [a, Math.max(a, b)];
    };
    const syncEmpty = () => el.classList.toggle('empty', !textOf(el).replace(/\u200b/g, ''));
    el.addEventListener('input', syncEmpty);
    Object.defineProperties(el, {
      value: {
        get: () => textOf(el),
        set: (v) => {
          el.textContent = v;
          if (v.endsWith('\n')) el.appendChild(document.createElement('br')); // 显示出最后的空行
          last = [v.length, v.length];
          if (document.activeElement === el) select(v.length, v.length);
          syncEmpty();
        },
      },
      selectionStart: { get: () => (offsets() || last)[0] },
      selectionEnd: { get: () => (offsets() || last)[1] },
      setSelectionRange: { value: (a, b) => (document.activeElement === el ? select(a, b) : (last = [a, b])) },
      // 不在输入框里时设的光标位置 (setSelectionRange 只记下，聚焦后要自己放回去，见 imeRestart)
      savedSelection: { get: () => last.slice() },
      select: { value: () => { el.focus({ preventScroll: true }); select(0, textOf(el).length); } },
    });
    // 聚焦时光标回到上次的位置 (可编辑的 div 默认放在最前面)，点到哪里就以点的位置为准
    el.addEventListener('focus', () => { if (!offsets()) select(...last); });
    syncEmpty();
  }

  // 手机输入栏和电脑输入栏逻辑一致：打字先在本地编辑，点 ↵ / 键盘「发送」才整段发给终端；
  // 空输入框里打 / 进入命令模式 (逐字发送，见 setCmdMode)，开着 Ctrl / Alt 时打的字也直接发送。
  // 输入框里常驻一个零宽字符作为「哨兵」：
  // 这样空输入框里按退格也会产生 input 事件，可以可靠地发送 ⌫
  const SENTINEL = '​';
  let composing = false;

  const mText = () => mInput.value.split(SENTINEL).join('');
  // 光标不停在哨兵前面 (点输入框最左边时可编辑的 div 会把光标放在那里，打的字就跑到哨兵前面了)
  document.addEventListener('selectionchange', () => {
    if (document.activeElement !== mInput || composing) return;
    if (mInput.selectionStart === 0 && mInput.selectionEnd === 0 && mInput.value.startsWith(SENTINEL)) mInput.setSelectionRange(1, 1);
  });

  // 光标跑到了输入框外面 (iPhone 长按空格键拖光标：拖到最后一个字再往右，落进右边 📎 / ↵ 按钮里；手指稍微往上偏，落进上面的按键栏。
  // 按钮已经设成不能放光标，见 style.css，这里兜底)：输入框还聚焦着，打的字却哪儿也不去，光标不见了、看着像焦点丢了
  // (项目负责人 2026-12-05「拖到最后一个文字的时候光标就消失不见了」「我想让他保持在文字最后」)。放回输入框：
  // 往右跑出去的 (输入框后面的 📎 / ↵) 停在文字最后，往别处 (上面的按键栏、对话里) 跑出去的停在跑出去之前的位置；
  // 选着一段、一头跑进输入栏的只收回那一头 (右边的到最后、上面的到最前面)。焦点在输入栏上时才管：键盘收着、在对话里选一段字都不动
  const mBar = $('#mobileBar');
  document.addEventListener('selectionchange', () => {
    const sel = getSelection();
    if (composing || !sel?.rangeCount || !mBar.contains(document.activeElement)) return;
    const a = sel.anchorNode, f = sel.focusNode, out = (n) => !mInput.contains(n);
    if (!out(a) && !out(f)) return;
    const after = (n) => !!(mInput.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (sel.isCollapsed) {
      const at = mBar.contains(a) && after(a) ? mInput.value.length : mInput.savedSelection[1]; // savedSelection：最后一次在输入框里的位置
      if (document.activeElement !== mInput) mInput.focus({ preventScroll: true });
      mInput.setSelectionRange(at, at);
      return;
    }
    if (!mBar.contains(a) || !mBar.contains(f)) return;
    const back = (n) => {
      const r = document.createRange();
      r.selectNodeContents(mInput);
      if (after(n)) r.collapse(false);
      else { r.collapse(true); const t = mInput.firstChild; if (t?.nodeType === Node.TEXT_NODE && t.data.startsWith(SENTINEL)) r.setStart(t, 1); }
      return [r.startContainer, r.startOffset];
    };
    const [an, ao] = out(a) ? back(a) : [a, sel.anchorOffset], [fn, fo] = out(f) ? back(f) : [f, sel.focusOffset];
    if (document.activeElement !== mInput) mInput.focus({ preventScroll: true });
    sel.setBaseAndExtent(an, ao, fn, fo);
  });

  function setMobileText(text, caret = text.length) {
    mInput.value = SENTINEL + text;
    try { mInput.setSelectionRange(caret + 1, caret + 1); } catch {}
    if (active) active.draft = text;
    autosizeMobile();
  }

  // 文字满一行自动换行、输入框变高 (最高 30vh，再多在框里滚动)
  // 输入栏藏着 (历史视图打开、没有标签) 时量不出来 (scrollHeight 是 0)：以前照样设，输入框被设成 2px 高，
  // 回到实时画面输入栏出来时被压扁 (项目负责人平板上转屏后进历史画面、再回来遇到：转屏、地址栏伸缩报的窗口大小变化
  // 正好赶上历史视图开着)。藏着时不量，记下来，等输入栏出来再量
  let mSizeLater = false;
  function autosizeMobile() {
    if (!mInput.getClientRects().length) { mSizeLater = true; return; }
    mSizeLater = false;
    mInput.style.height = 'auto';
    const h = mInput.scrollHeight + 2;
    mInput.style.height = h + 'px';
    mInput.style.overflowY = h > mInput.clientHeight + 4 ? 'auto' : 'hidden';
  }
  window.addEventListener('resize', () => { if (isTouch) autosizeMobile(); });
  // 输入栏从藏着变成显示 (大小从 0 变成有)：排好版、画出来之前补量一次，不会先闪一下扁的
  if (window.ResizeObserver) new ResizeObserver(() => { if (mSizeLater && mInput.getClientRects().length) autosizeMobile(); }).observe($('#mobileBar'));
  const resetInput = () => setMobileText('');

  // 把输入框里的文字立即发给终端并清空 (命令模式、修饰键，或按特殊键前保持先后顺序)
  function flushInput() {
    // 命令模式里输入法正常上屏 (compositionend) 时就发送：正在派发组字事件，不在这里让输入框离开，过后再让输入法重新开始
    if (justComposed) { if (takeText(sendKeys)) setTimeout(() => imeRestart(() => {})); return; }
    imeRestart(() => takeText(sendKeys)); // 修饰键留给后面的按键
  }

  // 把输入框里的字拿出来交给 send 并清空输入框，返回拿到的字
  function takeText(send) {
    const text = mText();
    // 别的设备在用 / 没连上 (正在重连)：字留在输入框里 —— 以前没连上时照样清空，发又发不出去，字就没了
    if (text && (inputLocked(active) || !active?.sid)) return '';
    setMobileText('');
    if (!text) return '';
    if (cmdMode) cmdMode.n += [...text].length;
    send(text);
    armReinsert(text);
    return text;
  }

  // 本地编辑的内容变化后：需要立即发送的情况就发送，否则只保存草稿
  function onMobileText() {
    const text = mText();
    if (isReinsert(text)) return setMobileText('');
    if (mods.ctrl || mods.alt) {
      // 开着 Ctrl / Alt：只把新打的字按组合键发出去 (如 Ctrl + c = ^C)，输入框里原来的文字不动
      const prev = active?.draft || '';
      let p = 0, q = 0;
      while (p < prev.length && p < text.length && prev[p] === text[p]) p++;
      while (q < prev.length - p && q < text.length - p && prev[prev.length - 1 - q] === text[text.length - 1 - q]) q++;
      const typed = text.slice(p, text.length - q);
      setMobileText(prev, p);
      if (typed) {
        if (cmdMode) cmdMode.n += [...typed].length;
        sendKeys(applyMods(typed));
      }
      return;
    }
    if (cmdMode) return flushInput();
    if (text === '/' && active?.sid && !isLocked(active)) { const pre = chatCmdPrefix(active); setCmdMode(true); if (pre) sendKeys(pre); return flushInput(); } // 对话模式：它输入框里剩的字先清掉 (见 67-chat.js)
    if (active) active.draft = text;
    chatAtSync(); // 对话模式：光标前面是「@几个字」就列出文件 (见 67-chat.js)
  }

  mInput.addEventListener('focus', () => { if (!mInput.value.startsWith(SENTINEL)) setMobileText(mText()); });
  // 安卓上按返回键 / 输入法的收起键只把键盘收起来，焦点还留在输入框里：之后点 ↵ (选 CLI 的选项)、方向键等，
  // 浏览器又把键盘弹出来。所以看到键盘收起 (宽度不变、可视高度比聚焦以来最矮时高出一截) 就让输入框失去焦点，
  // 要打字再点输入框或终端。没有屏幕键盘 (实体键盘) 时高度不变，不受影响
  const viewH = () => Math.min(innerHeight, window.visualViewport?.height ?? innerHeight);
  let kbLow = null; // 输入框聚焦以来最矮的可视高度 (键盘开着时的高度)
  mInput.addEventListener('focus', () => { kbLow = { w: innerWidth, h: viewH() }; });
  function checkKeyboardClosed() {
    if (!isTouch || !kbLow || document.activeElement !== mInput) return;
    const h = viewH();
    if (innerWidth !== kbLow.w) kbLow = { w: innerWidth, h }; // 转屏：重新量
    else if (h < kbLow.h) kbLow.h = h;
    else if (h - kbLow.h > 150) mInput.blur();
  }
  window.addEventListener('resize', checkKeyboardClosed);
  window.visualViewport?.addEventListener('resize', checkKeyboardClosed);
  // 浏览器漏报可视区域变化时，点按钮前再量一次
  document.addEventListener('pointerdown', checkKeyboardClosed, true);
  mInput.addEventListener('compositionstart', () => { composing = true; });
  // 中文 / 联想输入：上屏后再处理
  let justComposed = false; // 正在处理组字结束 (命令模式里这时就把字发出去、清空输入框)
  mInput.addEventListener('compositionend', () => {
    composing = false;
    justComposed = true;
    try { onMobileText(); } finally { justComposed = false; }
  });
  // 键盘上的「发送」(textarea 里默认是换行) 和实体键盘的回车 = 发送；Shift+回车才换行
  let shiftEnter = false; // 实体键盘 Shift+回车：放行换行
  mInput.addEventListener('beforeinput', (e) => {
    if (shiftEnter) return; // 放行，input 里再清掉标记
    if ((e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') && !composing) {
      e.preventDefault();
      mobileEnter();
    }
  });
  mInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.shiftKey) { shiftEnter = true; return; }
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); mobileEnter(); }
  });
  mInput.addEventListener('input', (e) => {
    if (composing || e.isComposing) {
      // 输入法把刚发出去的字当成组字又填回来：结束组字，上屏后删掉
      if (isReinsert(mText())) imeRestart(() => setMobileText(''));
      return;
    }
    // 个别输入法的「发送」没有先经过 beforeinput：换行已经插进去了，删掉再发送
    if (shiftEnter && (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph')) shiftEnter = false; // Shift+回车：保留换行
    else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') {
      const at = mInput.selectionStart;
      if (mInput.value[at - 1] === '\n') mInput.value = mInput.value.slice(0, at - 1) + mInput.value.slice(at);
      return mobileEnter();
    }
    autosizeMobile();
    if (!mInput.value.startsWith(SENTINEL)) {
      // 哨兵被删掉 = 在输入框最前面按了退格：空输入框就发 ⌫ 给终端，有文字就什么都不删
      const rest = mText();
      if (!rest) {
        const had = active?.draft;
        resetInput();
        if (had) return; // 选中文字后删除，只是清空输入框
        if (cmdMode && --cmdMode.n <= 0) setCmdMode(false);
        return sendKeys('\x7f');
      }
      setMobileText(rest, 0);
    }
    onMobileText();
  });
  $('#mForm').addEventListener('submit', (e) => {
    e.preventDefault();
    mobileEnter();
  });

  // 手机输入法自己也记着字：正在组的字 (英文正在打的那个词、中文拼音选字)、联想用的前文。直接改输入框里的字
  // (发出去后清空)，有的输入法还按它记着的来，接着又把字填回输入框 (CLI 里有了，输入框里还留着，下次跟着再发一遍)。
  // 所以发出去、清空前后让输入法重新开始：输入框离开 (浏览器把正在组的字上屏) 再回来 (输入法重新读输入框，
  // 安卓上是 restartInput)，它记着的字全部丢掉。同一段代码里离开又回来，键盘不会收起
  let imeState = null; // 正在 imeRestart：{ composed: 开始时输入法在组字 }
  function imeRestart(fn) {
    if (imeState || !isTouch || document.activeElement !== mInput) return fn();
    imeState = { composed: composing };
    void mInput.selectionStart; // 记下现在的光标位置
    mInput.blur(); // 正在组的字上屏 (compositionend；命令模式里这时就发出去了)
    composing = false;
    try { return fn(); } finally {
      imeState = null;
      // 回来后光标放回该在的地方 (输入框里的字换过了，浏览器留着的选区已经不对)
      const sel = mInput.savedSelection;
      if (!document.activeElement || document.activeElement === document.body) {
        mInput.focus({ preventScroll: true });
        mInput.setSelectionRange(...sel);
      }
    }
  }

  // 第二道：发出去后输入法还紧跟着把这段字 (或它的结尾) 填回来，删掉。只看发出去后 0.5 秒内的第一次输入；
  // 不是组字中发出去的，填回来的要两个字以上才算 (人一次只打一个字，免得接着打的字被删)
  let reinsert = null;
  function armReinsert(text) {
    if (!isTouch || !(imeState || justComposed || document.activeElement === mInput)) return;
    reinsert = { text, at: Date.now(), composed: !!(imeState?.composed || justComposed) };
  }
  const isReinsert = (text) => {
    const r = reinsert;
    reinsert = null;
    return !!(r && text && Date.now() - r.at < 500 && r.text.endsWith(text) && (r.composed || [...text].length >= 2));
  };

  function mobileEnter() {
    if (inputLocked(active)) return; // 别的设备在用：字留在输入框里，接管后再发
    // 没连上 (锁屏回来、换网络时正在重连)：字留在输入框里，连上再点 ↵ (同电脑输入框)，右下角马上显示「正在连接… 点击重连」。
    // 以前先清空输入框再发，没连上发不出去 (submitText 里不发)，打的字就没了
    if (!active?.sid) { if (active) syncConnHint(active, true); return; }
    imeRestart(() => {
      if (cmdMode) { flushInput(); const fx = chatCmdKey(active, '\r').slice(0, -1); if (fx) sendKeys(fx); setCmdMode(false); } // 先挪回来再回车 (见 67-chat.js 的 chatCmdKey)
      const text = mText();
      setMobileText('');
      submitText(active, text);
      if (text) armReinsert(text);
    });
  }

  // 「⇄ CLI」(电脑上的连按两下 Alt)：光标切到终端，键盘打的字直接进 CLI 自带的输入框；再点一下、或点下方输入栏切回。
  // 手机上终端平时是只读的 (输入法直接打进终端会丢字、重复，所以才有下方输入栏)，切过去时才放开，切回再锁上
  let mDirect = null; // 光标切到了终端的那个标签
  function setTermDirect(on) {
    const s = active;
    if (mDirect) { mDirect.term.textarea.setAttribute('readonly', 'readonly'); mDirect = null; }
    $('#mobileBar [data-k=cli]')?.classList.remove('on');
    if (!on || !s) return;
    if (isLocked(s)) return fontToast(s, '别的设备正在用这个标签，先点「在本机继续」', 1800);
    mDirect = s;
    chatPeekTerm(s); // 对话显示着：先换成终端 (见 67-chat.js)
    $('#mobileBar [data-k=cli]')?.classList.add('on');
    s.term.textarea.removeAttribute('readonly');
    s.term.focus();
    fontToast(s, '已切到 CLI 自带的输入框 (中文输入法可能丢字) · 再点 ⇄ CLI 或点下方输入栏切回', 2500);
  }
  mInput.addEventListener('focus', () => { if (mDirect) setTermDirect(false); });

  // 按钮按下时不抢走输入框焦点，避免键盘收起
  $('#mobileBar').addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  // 触屏上手指抬起就算按了，不等 click：另一根手指搭在屏幕上 (拿手机时拇指、手掌碰着)、按得稍久、画面正好在变时浏览器不发 click，
  // 按钮亮了一下却没反应 —— 项目负责人 iPhone 上按 Esc 打断 Claude Code「时好时坏、要按好多次」(同「回到实时画面」，见 55-local-scroll.js)。
  // el 里符合 sel 的按钮：同一根手指在同一个按钮上按下、抬起，中间没挪 10px 以上、scroller 没被左右滑 (在翻按钮) 才算；
  // 算了就拦下之后的 click (不按两次，也不抢输入框焦点，同上面的 mousedown)。鼠标、键盘 (Enter / 空格) 点的照旧走 click。
  // all：页面上所有按钮共用的那一份 (见下面的 tapAnyButton)，多几条：别的地方自己处理了 (preventDefault) 的不再点；
  // 按钮所在的列表刚在滚 (惯性还没停，这一下是让它停住，浏览器也不算点)、按住的时候按钮被滚走了，都不算
  function pressOnRelease(el, sel, onPress, scroller, all) {
    const touches = new Map(); // 手指编号 → 按下时的位置、按钮、scroller 滚到哪、按钮在哪
    el.addEventListener('touchstart', (e) => {
      for (const t of e.changedTouches) {
        const b = t.target.closest?.(sel);
        if (!b || !el.contains(b) || (all && (b.matches(all.skip) || all.flinging(b)))) continue;
        const r = b.getBoundingClientRect();
        touches.set(t.identifier, { x: t.clientX, y: t.clientY, b, sl: scroller ? scroller.scrollLeft : 0, bx: r.left, by: r.top });
      }
    }, { passive: true });
    el.addEventListener('touchmove', (e) => {
      for (const t of e.changedTouches) {
        const k = touches.get(t.identifier);
        if (k && Math.hypot(t.clientX - k.x, t.clientY - k.y) > 10) touches.delete(t.identifier); // 在滑：不算点
      }
    }, { passive: true });
    el.addEventListener('touchcancel', (e) => { for (const t of e.changedTouches) touches.delete(t.identifier); }, { passive: true });
    el.addEventListener('touchend', (e) => {
      for (const t of e.changedTouches) {
        const k = touches.get(t.identifier);
        touches.delete(t.identifier);
        if (!k || Math.hypot(t.clientX - k.x, t.clientY - k.y) > 10 || (scroller && Math.abs(scroller.scrollLeft - k.sl) > 2)) continue;
        if (all) {
          if (e.defaultPrevented) continue; // 自己处理过了 (按键栏、↵、重连、回到实时画面)
          const r = k.b.getBoundingClientRect();
          if (Math.abs(r.left - k.bx) > 2 || Math.abs(r.top - k.by) > 2) continue; // 按住的时候列表滚了
        }
        if (document.elementFromPoint(t.clientX, t.clientY)?.closest(sel) !== k.b) continue;
        if (e.cancelable) e.preventDefault(); // 浏览器不再补一个 click
        onPress(k.b);
      }
    }, { passive: false });
  }
  // 页面上所有的按钮都这样 (项目负责人 2026-11-28「历史会话界面点击关闭按钮第一次没有反应，但是选中了按钮，第二次点击才关闭」，
  // 「所有的按钮过一遍」)：以前只有按键栏、↵、重连、回到实时画面、标签是手指抬起就算，面板的 ×、顶栏按钮、菜单、对话框的按钮都还等 click，
  // 拿手机时别的手指碰着屏幕就点不动。手指抬起时直接 button.click()，按钮自己的 click 处理照旧 (表单的提交按钮照样提交)。
  // 不管的：📎 (iPhone 上选照片的菜单和点的时候的预览要浏览器自己的点击，见 index.html)；禁用的按钮 click() 本来就不执行
  const scrolledAt = new WeakMap(); // 能滚的元素 → 最后一次滚动的时间
  document.addEventListener('scroll', (e) => { if (e.target instanceof Element) scrolledAt.set(e.target, performance.now()); }, { capture: true, passive: true });
  const flinging = (b) => {
    for (let x = b.parentElement; x; x = x.parentElement) if (performance.now() - (scrolledAt.get(x) || -1e9) < 100) return true;
    return false;
  };
  pressOnRelease(document, 'button', (b) => b.click(), null, { skip: '#mAttach', flinging });
  // 点了「回到实时画面」(历史画面、对话模式往上翻着，见 55-local-scroll.js / 67-chat.js)，藏着的输入栏马上出来，正好出在按钮那个位置 (右下角)：
  // 手指抬起后浏览器还会补一个 click，平时 touchend 里 preventDefault 就没了，滑动的惯性还没停时 (touchend 不能取消) 拦不住，
  // 落到刚出来的 ↵ / 📎 上 (项目负责人「快速触发进入历史画面，再点击回到实时画面按钮，回到实时界面之后会误触输入框右边的按钮」)。
  // 0.5 秒内输入栏上的 click 都不算
  let barShieldUntil = 0;
  const shieldBars = () => { barShieldUntil = performance.now() + 500; };
  document.addEventListener('click', (e) => {
    if (performance.now() < barShieldUntil && e.target.closest?.('#mobileBar, #deskBar')) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  const mkeys = $('#mobileBar .mkeys');
  pressOnRelease(mkeys, 'button', (b) => keybarPress(b), mkeys);
  // 手指按着键时边框变亮 (.press)，松手、开始滑 (挪过 10px，同 pressOnRelease 不算点) 就灭 (v1.87.9，项目负责人要点键有反馈：
  // 以前靠 :hover 的亮框，松手后一直粘着、界面一变还粘到别的键上，v1.87.7 手机上去掉了，见 style.css)。很快的一下也亮够 120ms 再灭，看得见
  const pressing = new Map(); // 手指编号 → { b: 按着的键, x, y, t: 按下的时间 }
  const pressOff = (b, t0) => { clearTimeout(b.pressT); b.pressT = setTimeout(() => b.classList.remove('press'), Math.max(0, 120 - (performance.now() - t0))); };
  mkeys.addEventListener('touchstart', (e) => {
    if (e.touches.length === e.changedTouches.length) { // 新的一下 (没有别的手指按着)：万一有没灭的 (没等到 touchend) 先灭掉
      pressing.clear();
      for (const x of mkeys.querySelectorAll('.press')) { clearTimeout(x.pressT); x.classList.remove('press'); }
    }
    for (const t of e.changedTouches) {
      const b = t.target.closest?.('button');
      if (!b || !mkeys.contains(b)) continue;
      clearTimeout(b.pressT);
      b.classList.add('press');
      pressing.set(t.identifier, { b, x: t.clientX, y: t.clientY, t: performance.now() });
    }
  }, { passive: true });
  mkeys.addEventListener('touchmove', (e) => {
    for (const t of e.changedTouches) {
      const k = pressing.get(t.identifier);
      if (k && Math.hypot(t.clientX - k.x, t.clientY - k.y) > 10) { pressing.delete(t.identifier); clearTimeout(k.b.pressT); k.b.classList.remove('press'); }
    }
  }, { passive: true });
  for (const ev of ['touchend', 'touchcancel']) {
    mkeys.addEventListener(ev, (e) => {
      for (const t of e.changedTouches) { const k = pressing.get(t.identifier); if (k) { pressing.delete(t.identifier); pressOff(k.b, k.t); } }
    }, { passive: true });
  }
  // 「复制」手指一按下就去拿代码块原文 (松手才打开面板，见 60-copy-panel.js 的 fetchCodeBlocks)
  mkeys.addEventListener('pointerdown', (e) => { if (e.target.closest?.('button')?.dataset.k === 'copy') fetchCodeBlocks(active); }, { passive: true });
  // 手指最后一次抬起的时间：按键栏上手指点的上面 pressOnRelease 已经算过了 (抬起时 preventDefault，浏览器不再补 click)，
  // 手指抬起后紧跟着来的 click 不是这里点的：别处点了一下、界面跟着变了，浏览器补的 click 落到刚出来 / 挪过来的键上；
  // 或者惯性滚动中 touchend 取消不了，同一下又补一个 click。都不算 —— 以前会把 Ctrl / Shift / Alt 自己打开 (v1.87.7，
  // 项目负责人「没有点 ctrl 的按钮，但有时候点进界面，就会显示这个键是选中状态」)、Esc 这类键发两次
  let touchUpAt = -1e9;
  document.addEventListener('touchend', () => { touchUpAt = performance.now(); }, { capture: true, passive: true });
  mkeys.addEventListener('click', (e) => { // 鼠标、键盘 (Enter / 空格) 点的
    if (e.detail && performance.now() - touchUpAt < 800) return; // 键盘、button.click() 的 detail 是 0，照旧
    const b = e.target.closest('button');
    if (b) keybarPress(b);
  });
  // ↵ 发送：同按键栏 (点了不发 click 就不会提交表单，这里直接发)。键盘上的「发送」不经过这里 (见上面的 keydown / beforeinput)
  pressOnRelease($('#mForm'), 'button[type=submit]', () => mobileEnter());
  function keybarPress(b) {
    if (b.dataset.a === 'kset') return openKeysEditor();
    if (b.dataset.k === 'history') return openHistory();
    if (b.dataset.k === 'copy') return openCopyPanel(active);
    if (b.dataset.k === 'cli') { // 切回：光标回到下方输入栏 (键盘本来就开着，不会多弹一次)
      if (mDirect === active) { setTermDirect(false); return mInput.focus({ preventScroll: true }); }
      return setTermDirect(true);
    }
    // 要改输入框里的字 (编辑、发出去清空)：前后让输入法重新开始 (见 imeRestart)；输入框空着、没在组字就不用
    if (mText() || composing) imeRestart(() => keybarKey(b));
    else keybarKey(b);
  }
  function keybarKey(b) {
    if (b.dataset.mod) return setMod(b.dataset.mod, !mods[b.dataset.mod]);
    if (b.dataset.t && mDirect === active) return sendKeys(applyMods(b.dataset.t)); // 光标在终端里：直接发给终端
    if (b.dataset.t) {
      // | / - ~ 等字符键：和键盘打字一样先放进输入框
      const t = mods.shift ? b.dataset.t.toUpperCase() : b.dataset.t;
      if (mods.shift) setMod('shift', false);
      const v = mText(), at = Math.max(0, (mInput.selectionStart ?? v.length + 1) - 1);
      setMobileText(v.slice(0, at) + t + v.slice(at), at + t.length);
      return onMobileText();
    }
    const k = b.dataset.k;
    // 对话模式：输入框空着时 Tab 把 Claude Code 猜的下一句填进来 (见 67-chat.js 的 chatSuggestTake)
    if (k === 'tab' && !mText() && !mods.shift && !mods.ctrl && !mods.alt && !cmdMode) {
      const sg = chatSuggestTake(active);
      if (sg) { setMobileText(sg, sg.length); return onMobileText(); }
    }
    // 对话模式：↑ / ↓ 翻以前说过的话 (见 67-chat.js 的 chatRecall)
    if ((k === 'up' || k === 'down') && !mods.shift && !mods.ctrl && !mods.alt && chatRecall(active, k, mText())) return;
    // 立即发送 (Claude Code 的 Ctrl+X Ctrl+S)：钩子说这个标签里是不认这两个键的 Agent (见 09-agents.js 的 sendNow)、或 Agent 已退出就不发 ——
    // 别的 Agent 里 Ctrl+X / Ctrl+S 另有用处；普通终端里 Ctrl+S 让画面卡住。不知道是什么 (没装钩子) 照旧发
    const ag = active?.agent;
    if (k === 'sendnow' && ag && !agentDoes(active, 'sendNow')) {
      clearMods();
      return fontToast(active, ag.id ? `立即发送只支持 Claude Code，这个标签里是 ${ag.name || ag.id}` : '没有在运行的 Agent，立即发送没发', 1800);
    }
    const text = mText();
    if (text) {
      const plain = !mods.shift && !mods.ctrl && !mods.alt;
      const at = Math.max(0, (mInput.selectionStart ?? text.length + 1) - 1);
      // 输入框有文字时 ⌫ ← → Home End 编辑输入框；回车 = 发送
      if (plain && k === 'bs') return at > 0 && setMobileText(text.slice(0, at - 1) + text.slice(at), at - 1);
      if (plain && CARET[k]) return setMobileText(text, CARET[k](at, text.length));
      if (plain && k === 'space') return setMobileText(text.slice(0, at) + ' ' + text.slice(at), at + 1), onMobileText();
      if (plain && k === 'enter') return mobileEnter();
      // Esc、^C 等控制键不影响正在编辑的文字；其他键 (Tab 补全等) 先把文字发出去再发按键
      if (!['esc', 'escesc'].includes(k) && !/^\^/.test(k)) flushInput();
    }
    // 对话模式按 Esc 打断：排着队的先拿回来再打断 (见 67-chat.js 的 chatEsc)
    if (k === 'esc' && !cmdMode && !mods.shift && !mods.ctrl && !mods.alt && chatEsc(active)) return;
    if (cmdMode && k === 'enter') { const fx = chatCmdKey(active, '\r').slice(0, -1); if (fx) sendKeys(fx); } // 同 mobileEnter
    if (cmdMode && (['esc', 'escesc', 'enter', '^c'].includes(k) || (k === 'bs' && --cmdMode.n <= 0))) setCmdMode(false);
    if (b.dataset.seq != null) { clearMods(); return sendKeys(b.dataset.seq); }
    if (k === 'paste') return pasteKey();
    const seq = keySeq(k);
    if (seq) sendKeys(seq);
  }
  async function pasteKey() {
    if (inputLocked(active)) return; // 别的设备在用：不弹粘贴框 (粘贴的内容也发不出去)
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch {}
    if (!text) text = prompt('粘贴内容（浏览器不允许直接读取剪贴板时在这里粘贴）：') || '';
    if (text) sendKeys(text);
  }

  const CARET = {
    left: (at) => Math.max(0, at - 1), right: (at, n) => Math.min(n, at + 1),
    home: () => 0, end: (at, n) => n,
  };
