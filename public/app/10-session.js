  // ------------------------------------------------------------ 终端会话

  // 补 xterm 6 的一个毛病：终端滚动条的位置有时没跟上缓冲区 (项目负责人 Windows 主机上「调整输入框大小的时候，
  // 回到实时画面的按钮出现了，但是又是在实时画面的」「点击回到实时之后按钮一直都在」)。
  // xterm 在终端里滚过一次 (滚轮、回到最底下) 后记下 _latestYDisp，之后行数变化等引起的同步 (queueSync) 拿这个旧值去比，
  // 不再改滚动条的位置。终端变矮、光标在最后一行时 (Windows 主机上 Claude Code 常这样) 缓冲区跟着往下挪了几行，
  // 滚动条还停在原来的位置；下一次滚轮 (哪怕往下滚) 就按滚动条把画面拉回上面几行，还当成「在往上翻」，
  // 新输出也不跟到底 —— 右下角一直显示「回到实时画面」。xterm 6.1 测试版里还是这样。
  // 改成：不是滚动条自己滚出来的同步，一律按缓冲区现在的位置摆滚动条。
  // 还有一种 (项目负责人「在其他的主机标签调整输入框的高度，然后再 win 主机标签就出现回到实时画面按钮，但是点击按钮还一直在」)：
  // 标签藏着时 xterm 停了渲染 (_isPaused)，切回来时如果先排版 (行数变了) 后恢复渲染，改行数时画布的尺寸先不改 (等恢复了才改)，
  // 这时同步滚动条用的还是旧的画布高度，滚动范围少算了几行，摆不到底，被卡住的那一下又被当成「往上翻」把画面拉上去；
  // 恢复渲染后画布尺寸变了却没人再同步，滚轮、点按钮都按旧范围算，滚不到底，有新输出才好。
  // 浏览器告诉 xterm「显示出来了」的时机不一定，所以时有时无。
  // 所以：同步时画布尺寸还是改行数之前的，先把 xterm 推迟的那次改尺寸做掉再同步 (做不了就等恢复渲染画一次时补上)；
  // 画的时候发现滚动范围和画布对不上也补；程序 / 按钮让终端滚 (scrollLines：回到最底下、手指滑) 前，
  // 滚动条和缓冲区对不上就先对上再滚
  function fixViewportSync(term) {
    const core = term._core, vp = core?._viewport, rs = core?._renderService;
    if (!vp || typeof vp.queueSync !== 'function') return;
    const queueSync = vp.queueSync.bind(vp);
    vp.queueSync = (ydisp) => {
      if (ydisp === undefined) vp._latestYDisp = undefined;
      return queueSync(ydisp);
    };
    const se = vp._scrollableElement;
    if (!rs || !se || typeof vp._sync !== 'function' || typeof vp.scrollLines !== 'function' || typeof se.getScrollDimensions !== 'function') return;
    const css = () => rs.dimensions?.css;
    // 画布尺寸还是按改行数之前的行数算的 (渲染停着时 xterm 把改尺寸推迟到恢复渲染)
    const behind = () => { const c = css(); return !!c?.cell.height && Math.round(c.canvas.height / c.cell.height) !== core.rows; };
    const catchUp = () => {
      if (!rs._isPaused || !behind()) return true;
      try { rs._pausedResizeTask?.flush(); } catch {}
      return !behind();
    };
    const sync = vp._sync.bind(vp);
    let skipped = false;
    vp._sync = (ydisp) => {
      if (!catchUp()) { skipped = true; return; }
      return sync(ydisp);
    };
    // 滚动范围 (高度、总高度) 不是按现在的画布和行数摆的
    const stale = () => {
      const d = se.getScrollDimensions(), c = css();
      return !!c && (d.height !== c.canvas.height || d.scrollHeight !== c.cell.height * core.buffer.lines.length);
    };
    term.onRender(() => { if (skipped || stale()) { skipped = false; vp.queueSync(); } });
    const scrollLines = vp.scrollLines.bind(vp);
    vp.scrollLines = (disp) => {
      const ch = css()?.cell.height;
      if (ch && catchUp() && (stale() || Math.round(se.getScrollPosition().scrollTop / ch) !== core.buffer.ydisp)) {
        vp._latestYDisp = undefined;
        sync();
      }
      return scrollLines(disp);
    };
  }

  // restore: 服务端已有的后台会话信息 (刷新 / 重新打开浏览器时恢复)
  function openSession(params, title, connType, restore) {
    $('#empty').classList.add('hidden');
    const s = { id: Math.random().toString(36).slice(2), params, title, connType, cli: CliInput.create(), fresh: true };
    if (restore) {
      s.remoteId = restore.id;
      s.histHost = restore.histHost;
    } else {
      const h = params.hostId ? hosts.find((x) => x.id === params.hostId) : params;
      s.histHost = h ? histHostLabel(h) : title;
    }

    s.el = document.createElement('div');
    s.el.className = 'term';
    s.box = document.createElement('div');
    s.box.className = 'term-box';
    s.el.appendChild(s.box);
    $('#terms').appendChild(s.el);

    s.term = new Terminal({
      cursorBlink: true,
      fontSize,
      fontFamily: 'ui-monospace, "Cascadia Code", Menlo, Consolas, "DejaVu Sans Mono", monospace',
      theme: termTheme(),
      scrollback,
      allowProposedApi: true,
    });
    CellWidth.useCellWidth(s.term); // ✅ 这类表情算两格 (同 tmux / Claude Code，见 public/cellwidth.js)
    s.fit = new FitAddon.FitAddon();
    s.term.loadAddon(s.fit);
    const rawFit = s.fit.fit.bind(s.fit);
    // 被别的设备锁住时按它的行列镜像显示 (见 42-owner.js)；对话模式显示着对话时不按本机屏幕改行列 (终端藏着，见 67-chat.js：弹 / 收输入法不让 Agent 重画)，
    // 别的设备在用时照它的行列 (chatSyncSize)
    s.fit.fit = () => { if (s.chatView) chatSyncSize(s); else mirrorFit(s, rawFit); };
    s.term.loadAddon(new WebLinksAddon.WebLinksAddon());
    s.term.open(s.box);
    fixViewportSync(s.term);
    agentMouse(s); // 各 Agent 的鼠标处理 (见 09-agents.js)
    watchOwnCursor(s); // Windows 主机上 Claude Code 跑着时不画终端光标 (见 09-agents.js)
    // 程序退出时的终端型号询问 (DA，ESC [ c) 不回答：Codex 退出时先弹出键盘增强设置 (ESC [ < u，只有退出时才发)、关掉括号粘贴等，
    // 接着问一次终端型号就退出了，不等回答 (实测 Codex 0.166)。回答 (ESC [ ? 1 ; 2 c) 晚到一点就落进 shell：
    // 提示符后面多出「1;2c」，紧接着打的命令被拼坏 (「1;2cclear」)。弹出键盘设置后 300 毫秒内的这种询问算退出时的，不回答
    s.term.parser.registerCsiHandler({ prefix: '<', final: 'u' }, () => { s.kbdPopAt = Date.now(); return false; });
    // 进过全屏备用画面 (Linux 上的 OpenCode 一开就进)：认 Agent 时才用「不在备用画面 = 全屏 Agent 已退出」(见 09-agents.js 的 agentIdOf)。
    // Windows 的终端 (ConPTY) 不转出备用画面，一直是普通画面，不能这么判断
    s.term.buffer.onBufferChange((b) => { if (b.type === 'alternate') s.altSeen = true; });
    s.term.parser.registerCsiHandler({ final: 'c' }, (params) => {
      if (s.kbdPopAt && Date.now() - s.kbdPopAt < 300 && params.length <= 1 && !(params[0] > 0)) { s.kbdPopAt = 0; return true; }
      return false;
    });
    // 远端程序通过 OSC 52 设置剪贴板：tmux 开鼠标后拖动选中、松开即复制，vim 等插件的复制也走这里。
    // 只允许写入，不响应读取请求 (同 Windows Terminal)，避免剪贴板内容被远端读走
    s.term.parser.registerOscHandler(52, (data) => {
      const b64 = data.slice(data.indexOf(';') + 1);
      if (!b64 || b64 === '?' || s.muteOsc52 || b64.length > 4 * 1024 * 1024) return true;
      try {
        const text = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
        const had = document.activeElement;
        copyText(text); // HTTP 下借用临时文本框复制，会抢走焦点，复制完还回去
        if (had && had !== document.activeElement) had.focus({ preventScroll: true });
      } catch {}
      return true;
    });
    enableTouchScroll(s);
    // 滚轮进历史视图 (见 openLocalScroll)：统一在 box 的捕获阶段最先走一遍 localScrollWheel，不再依赖
    // xterm 的内部分发 —— 程序开了鼠标 (tmux) 时它把滚轮报给程序、没开时自己滚滚动区，两条路里
    // attachCustomWheelEventHandler 不一定被调到 (有反馈说输入框关着、焦点在终端上时触发不了)。
    // 返回 false (要进 / 已在历史视图) 就拦下不再给 xterm；返回 true 照旧交给它处理 (报给程序 / 自己滚)
    s.box.addEventListener('wheel', (e) => {
      if (s.bypassWheel || e.target.closest('.lscroll')) return;
      if (localScrollWheel(s, e) === false) { e.preventDefault(); e.stopPropagation(); }
    }, { capture: true, passive: false });
    if (isTouch) {
      // 触屏：xterm 的隐藏输入框在手机输入法下会丢字 / 重复，改用底部输入栏
      s.term.textarea.setAttribute('readonly', 'readonly');
      // 别的设备在用 (锁住，见 42-owner.js)：点终端不弹键盘 (打了也发不出去)，要写字点下面的输入栏
      s.term.textarea.addEventListener('focus', () => { if (!isLocked(s) && mDirect !== s) mInput.focus(); }); // 点了「⇄ CLI」就留在终端
      // 点终端上的按钮 (回到实时画面、重连等) 和历史视图不弹键盘：「回到实时画面」点完历史视图已经关了、输入栏刚回来，
      // 这一下 click 冒泡上来再聚焦输入框就会弹出输入法
      s.box.addEventListener('click', (e) => {
        if (s.longPressed) { s.longPressed = false; return; }
        if (!isLocked(s) && mDirect !== s && !e.target.closest('button, .lscroll, .tsearch')) mInput.focus(); // 搜索框自己要焦点；「⇄ CLI」时留在终端
      });
    } else {
      // 电脑：下方输入框开着时，点终端后光标回到下方输入框；点击本身照常交给 tmux / Claude Code。
      // 不抢的情况：选中了文字 (方便复制)、连按两下 Alt 进终端直接打字、
      // 终端的输入框里打过字、还没删光也没发送 (锁定，想改里面的内容；见 lib/cli-input.js，任何设备上打的都算)
      s.box.addEventListener('click', (e) => {
        if (e.button !== 0 || !deskOn || termDirect || s.term.hasSelection() || e.target.closest('button, .lscroll, .tsearch')) return;
        if (s.cli.locked()) { // 拖动选字松开也有 click，那不是想回输入框，不提示
          if (!selectingText()) fontToast(s, '终端的输入框里有没发送的字，光标留在终端 · 连按两下 Alt 回到下方输入框', 2500);
          return;
        }
        dInput.focus({ preventScroll: true });
      });
    }
    // 历史视图打开时输入栏藏起来、终端区域变高，先不重新排版 (免得 tmux 整屏重画)，关掉后尺寸又和原来一样
    s.ro = new ResizeObserver(() => { if (active === s && !s.scrollView && !rbResizing) s.fit.fit(); }); // 拖右边栏宽度时先不排，松手再排 (见 66-right-bar.js)
    s.ro.observe(s.box);
    s.term.onData((data) => {
      data = filterMouse(data); // 点击时手抖 / 连点两下：不让 tmux 当成拖动选字 / 双击选词 (见 DRAG_PX / DBL_MS)
      if (/\x1b\[[IO]/.test(data) && agentDoes(s, 'noFocusReport')) data = data.replace(/\x1b\[[IO]/g, ''); // Grok：焦点通知会让它整屏重画 (见 09-agents.js)
      // 显示着对话：藏着的终端有没有焦点不算数 (焦点在下方输入框)，它自己的焦点进出不发，对话那边按这个标签看没看着报 (见 67-chat.js 的 chatFocusReport)
      if (/\x1b\[[IO]/.test(data) && s.chatView) data = data.replace(/\x1b\[[IO]/g, '');
      if (!data) return;
      // 终端对程序询问的自动应答 (不是用户打的字)：服务端不算输入，不影响主机状态和打字预测
      if (TERM_REPLY_RE.test(data)) {
        // Windows 主机：程序的询问经 ConPTY 转给外面的终端，回答经 ConPTY 回去时被当成键盘输入 (ESC 被吃掉，
        // 剩下的 y、rgb:…、\ 打进 Claude 的输入框)。模式报告 ($y)、颜色 / OSC、DCS (版本号)、焦点进出不回答；
        // 终端型号 (DA，…c) 和光标位置 / 状态报告 (…R / …n) 照常回答：程序拿终端型号的回答当「询问结束」的信号，
        // 收不到就一直等，方向键这类 ESC 开头的按键被当成没收完的回答吞掉 (v1.68.2 拦了它，方向键就不好使了)
        if (s.winHost) data = (data.match(/\x1b\[[?>]?[\d;]*c|\x1b\[\??[\d;]*[Rn]/g) || []).join('');
        if (data) send(s, { type: 'data', data, auto: true });
        return;
      }
      if (data === '\r') beginCapture(s);
      send(s, { type: 'data', data });
    });
    s.term.onResize(({ cols, rows }) => {
      predClear(s, false);
      if (s.pred) { s.pred.sure = false; s.pred.next = null; }
      sendSize(s, cols, rows);
    });
    // 旧式鼠标编码 (X10 等) 的上报走 onBinary，需要按原始字节发送
    s.term.onBinary((data) => {
      data = filterMouse(data, true);
      if (!data || inputLocked(s)) return; // 别的设备在用 (见 42-owner.js)
      if (s.ws && s.ws.readyState === WebSocket.OPEN) s.ws.send(Uint8Array.from(data, (c) => c.charCodeAt(0) & 255));
    });
    // 复制粘贴快捷键
    s.term.attachCustomKeyEventHandler((e) => {
      // 复制: Ctrl+Shift+C；Windows / Linux 上有选中内容时 Ctrl+C 也复制 (同 Windows Terminal)，没选中仍发送 ^C 中断
      if (e.type === 'keydown' && e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyC'
          && (e.shiftKey || (!isMac && s.term.hasSelection()))) {
        e.preventDefault();
        const text = s.term.getSelection();
        if (text) {
          copyText(text); // HTTP 下没有剪贴板接口时会借用临时文本框，复制完把焦点还给终端
          s.term.focus();
          if (!e.shiftKey) s.term.clearSelection();
        }
        return false;
      }
      // Ctrl+End：终端往上翻过 (不在最底下) 时回到最底下 (同历史视图里的 Ctrl+End)，不发给程序
      if (e.type === 'keydown' && e.ctrlKey && e.key === 'End' && !e.shiftKey && !e.altKey && !e.metaKey) {
        const b = s.term.buffer.active;
        if (b.viewportY < b.baseY) { e.preventDefault(); s.term.scrollToBottom(); return false; }
      }
      // Windows / Linux 上 Ctrl+V 也粘贴 (同 Windows Terminal、VS Code)；xterm 默认会把它当 ^V 发给终端。
      // 返回 false 让浏览器执行默认的粘贴，由 xterm 的粘贴处理发送 (支持括号粘贴)。vim 列选择可用 Ctrl+Q
      if (!isMac && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.code === 'KeyV') return false;
      return true;
    });
    // 选中就复制 (同 tmux 开了鼠标时松开就复制)：电脑上在终端里用鼠标选中文字 (拖动、双击选词、三击选行)，
    // 松开时自动复制到剪贴板。没有 tmux 的会话 (常驻会话 (Windows)、直接的 shell) 靠这个；tmux 自己选的 (没按 Shift) 不经过这里
    if (!isTouch) {
      // 只看「在终端里按下、松开后有选中的文字」：只是点一下 xterm 会清掉选中，不会误复制。
      // 不靠 onSelectionChange 判断有没有选：xterm 在松开之后才发它。用捕获阶段：xterm 自己的鼠标处理可能不让事件冒泡上来
      let pressed = false;
      s.box.addEventListener('mousedown', (e) => { if (e.button === 0) pressed = true; }, true);
      // 挂在 window 上：关标签时要摘掉 (closeSession 里 s.offs)，不然一直留着，还拉着整个终端不让回收
      const onUp = (e) => {
        if (!pressed || e.button !== 0) return;
        pressed = false;
        setTimeout(() => { // 等 xterm 处理完这次松开
          if (s.closed) return;
          const text = s.term.getSelection();
          if (text.trim()) copyText(text).then((done) => { if (done) fontToast(s, '已复制', 900); });
        }, 0);
      };
      window.addEventListener('mouseup', onUp, true);
      (s.offs ||= []).push(() => window.removeEventListener('mouseup', onUp, true));
    }

    s.tab = document.createElement('div');
    s.tab.className = 'tab';
    s.tab.innerHTML = '<span class="dot"></span><span class="title"></span><button class="x" title="关闭" aria-label="关闭">×</button>';
    // 标签显示「主机名-序号」: 家里 NAS-1、家里 NAS-2…，新开的标签接着同一主机当前最大的序号往后排
    // (有 1 和 3 时新开的是 4，不补空出的 2)；该主机没有打开的标签时从 1 开始
    if (restore && restore.n) {
      s.baseTitle = title;
      s.n = restore.n;
    } else if (restore) {
      const m = /^(.*) \((\d+)\)$/.exec(title); // 兼容旧版本的「名称 (2)」
      s.baseTitle = m ? m[1] : title;
      s.n = m ? +m[2] : 1;
    } else {
      const max = Math.max(0, ...sessions.filter((x) => x.baseTitle === title).map((x) => x.n));
      s.baseTitle = title;
      s.n = max + 1;
    }
    // 命过名的标签：「主机名-」后面显示自定义的部分 (服务端记着，刷新后带回来)
    s.suffix = restore && typeof restore.suffix === 'string' ? restore.suffix.replace(/\s+/g, ' ').trim().slice(0, 100) : '';
    s.title = title = `${s.baseTitle}-${s.suffix || s.n}`;
    $('.title', s.tab).textContent = title;
    s.tab.title = title;
    s.tab.addEventListener('click', (e) => {
      // 松开 / 手指抬起时已经切过了、刚拖动换了位置不切 (见 70-tabs-shortcuts.js 的 endDrag)：这一下补来的 click 不再管
      // (手机 Chrome 的触摸校正可能把它挪到旁边的 × 上，不能当成点了关闭)
      if (Date.now() - (s.skipClickAt || 0) < 500) return;
      if (e.target.classList.contains('x')) askClose(s); // 别的设备在用时先确认 (见 42-owner.js)
      else activate(s);
    });
    // 手机 Chrome 的触摸校正会把点在标签文字上的手指吸到旁边能点的元素上 —— 只认自己挂了 click 的，标签是 × 的祖先、不算，
    // 候选只剩 ×：× 加宽后标签又窄时，点标签就成了点关闭。文字也挂一个 (冒泡给上面的标签处理)，按住哪个算哪个
    $('.title', s.tab).addEventListener('click', () => {});
    s.tab.addEventListener('auxclick', (e) => { if (e.button === 1) askClose(s); });
    $('#tabs').appendChild(s.tab);

    if (restore) {
      s.restoring = document.createElement('div');
      s.restoring.className = 'restoring';
      s.restoring.innerHTML = '<div class="spinner"></div>正在恢复会话…';
      s.box.appendChild(s.restoring);
    }
    sessions.push(s);
    if (!restore) activate(s);
    connect(s);
    return s;
  }

  function setStatus(s, st) {
    const dot = $('.dot', s.tab);
    dot.className = 'dot' + (st === 'ok' ? ' ok' : st === 'bad' ? ' bad' : '');
  }

  // 终端自动应答：设备属性 (DA1/DA2)、状态 / 光标位置报告 (DSR/CPR)、模式报告 (DECRPM)、焦点进出、
  // OSC 颜色查询的回答 (10/11/12/4 …)、DCS 回答 (XTGETTCAP 等)
  const TERM_REPLY_RE = /^(?:\x1b\[[?>]?[\d;]*c|\x1b\[\??[\d;]*[Rn]|\x1b\[\??[\d;]*\$y|\x1b\[[IO]|\x1b\][\d;]+[^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;

  // 这台设备是什么 (别的设备上提示「正在 手机 上使用」)
  const deviceName = isTouch ? (Math.min(screen.width, screen.height) < 600 ? '手机' : '平板') : '电脑';

  function send(s, obj) {
    // 连接断了、正在重连：发不出去，右下角马上显示「正在连接… 点击重连」(按了键没反应，告诉一声为什么)
    if (!s.ws || s.ws.readyState !== WebSocket.OPEN) { if (obj.type === 'data' && !obj.auto) syncConnHint(s, true); return; }
    if (obj.type === 'data' && !obj.auto && inputLocked(s)) return; // 别的设备在用：先点「在本机继续」(见 42-owner.js)
    // 打字 / 按键 = 回到实时画面。程序询问的自动应答 (auto，如焦点进出 \x1b[O / \x1b[I) 不算：
    // 打开历史视图时焦点从终端挪到历史视图上，开了焦点上报 (?1004) 的程序会让 xterm 立刻发一个「焦点离开」，
    // 以前这一下就把刚打开的历史视图关掉了 —— 不启用输入框 (焦点在终端) 时滚轮进不了历史画面就是这个原因
    if (obj.type === 'data' && !obj.auto && s.scrollView) closeLocalScroll(s);
    // 终端自己的滚动区往上翻着也回到最底下：xterm 只管从它自己的输入框打的字，手机输入栏 / 下方输入框发的它不知道
    if (obj.type === 'data' && !obj.auto) scrollTermToBottom(s);
    // tmux 复制模式里 Ctrl+End 没有用 (不认这个键，按了没反应)：换成 q 退出复制模式，同「回到实时画面」
    if (obj.type === 'data' && obj.data === '\x1b[1;5F' && tmuxInCopyMode(s)) obj = { ...obj, data: 'q', tmux: true };
    // tmux：给 tmux 的按键 (退出复制模式的 q)，不是打进程序输入框的字 —— 不预测回显、不算进终端输入框的内容
    // (以前算进去了：以为输入框里有个 q，之后点终端光标一直留在终端，不回下方输入框)
    if (obj.type === 'data' && typeof obj.data === 'string' && !obj.auto && !obj.tmux) {
      predictInput(s, obj.data); // 打字预测回显
      s.cli.feed(obj.data, { running: s.srvState?.cls === 'run' }); // 终端输入框里的内容先在本地算一遍 (服务器算好后会同步过来，以服务器的为准)
    }
    // 大段粘贴分块发送，避免单条消息超过服务端 1MB 上限导致连接被断开
    if (obj.type === 'data' && typeof obj.data === 'string' && obj.data.length > 32768) {
      for (let i = 0; i < obj.data.length; i += 32768) {
        const last = i + 32768 >= obj.data.length;
        postInput(s, { ...(last ? obj : { type: 'data' }), data: obj.data.slice(i, i + 32768) }); // echo / gap 标在最后一块上
      }
    } else if (obj.type === 'data' && !obj.auto) postInput(s, obj);
    else s.ws.send(JSON.stringify(obj));
    // 打了字 / 要了历史：顺便查连接还活着没有 (发心跳，一会儿没回话就算断了，见 checkAlive)。
    // 按 Esc / Ctrl+C 想打断正在跑的程序、画面一直在刷新 (Claude Code 干活时；连接断了就看断之前，见 busyOut)：等得短一点 ——
    // 连接悄悄断了时按的 Esc 要等换上新连接才补发 (见 resendInput)
    if ((obj.type === 'data' && !obj.auto) || obj.type === 'tmux-history') {
      const urgent = obj.type === 'data' && (obj.data === '\x1b' || obj.data === '\x03') && (s.busyOut || 0) >= 5;
      expectReply(s, urgent ? URGENT_WAIT_MS : TYPE_WAIT_MS);
    }
  }
  // 打的字 / 按键：编上号 (ni 是这个标签自己的，n 一个个往上加)，记一会儿。连接悄悄断了 (锁屏、换网络回来，网页还以为连着) 时
  // 发出去的会丢 —— 以前按 Esc 想打断 Claude Code，前几下全丢，要等换上新连接再按才行 (项目负责人「按很多次都没反应」)。
  // 换上新连接时把可能没送到的再发一遍 (见 resendInput)，服务端按编号去掉重复的 (lib/ws.js)，旧连接其实送到了的不会执行两次
  const INPUT_KEEP_MS = 15000;
  function postInput(s, o) {
    s.inId ||= Math.random().toString(36).slice(2, 10);
    const str = JSON.stringify({ ...o, ni: s.inId, n: (s.inN = (s.inN || 0) + 1) });
    const now = Date.now(), list = (s.sentIn ||= []);
    list.push({ str, at: now, ws: s.ws });
    while (list.length && (now - list[0].at > INPUT_KEEP_MS || list.length > 300)) list.shift();
    s.ws.send(str);
  }
  // 换上了新连接 ws：旧连接上最后一次收到回话之后 (再往前留 1 秒) 发出去的按键可能没送到，在新连接上再发一遍
  function resendInput(s, ws) {
    for (const e of s.sentIn || []) {
      if (!e.ws || e.ws === ws) continue;
      if (e.at > (e.ws.lastRecv || 0) - 1000) ws.send(e.str);
      e.ws = ws; // 以后这条也断了：按新连接收到回话的时间算
    }
  }

  // 告诉服务端这条连接收到了多少 (v1.85.15)：终端输出的字节数 + 快照的字数 (ws.rx，服务端同样算发了多少)。
  // 服务端拿来算在路上的有多少：网速跟不上输出时跳过中间的画面，等这边收得差不多了发一份现在的 (见 lib/session/index.js 的 LAG_MAX)，
  // 不再让旧画面越积越多、打的字的回显和心跳的回话排在后面 (弱网时看着卡死，心跳超时被断开)。
  // 攒够 ACK_BYTES 马上报，不够的 ACK_MS 后报；直接发在这条连接上 (新旧连接在比的时候也不排队)
  const ACK_BYTES = 32 * 1024;
  const ACK_MS = 200;
  function ackRx(ws, n) {
    ws.rx = (ws.rx || 0) + n;
    const flush = () => {
      clearTimeout(ws.ackTimer); ws.ackTimer = 0;
      if (ws.readyState !== WebSocket.OPEN || ws.rx === ws.rxSent) return;
      ws.rxSent = ws.rx;
      ws.send(JSON.stringify({ type: 'ack', rx: ws.rx }));
    };
    if (ws.rx - (ws.rxSent || 0) >= ACK_BYTES) flush();
    else if (!ws.ackTimer) ws.ackTimer = setTimeout(flush, ACK_MS);
  }

  // 打开 WebSocket 并挂载到后台会话：已有会话用 attach，新连接用 connect。
  // 一个标签只有一条连接 (v1.85.16 去掉了 v1.85.4 起的「新旧连接一起试」，项目负责人要求)：换连接 = 关掉旧的、开新的
  function connect(s) {
    clearTimeout(s.retryTimer);
    clearTimeout(s.aliveTimer); s.aliveTimer = 0;
    s.frozeOff = false; // 冻住时关掉的：这就重连了 (醒来时 resume 不用再连一遍)
    s.screenAt = 0;
    const old = s.ws;
    // 新连接接上会话 (服务端发来 status) 之前不算连着：sid 是旧连接的。以前回到前台重连时 sid 还留着，
    // 这时滑动就去要历史，请求发在还没接上的新连接上 / 已经死掉的旧连接上，等 12 秒超时再冷却 30 秒
    if (s.sid) { s.sid = null; updateSftpBtn(); }
    // 在等的历史走的是旧连接，不会来了：作废，连上后替你再要一次、打开历史视图 (同没连上时滑的那一下，见 55-local-scroll.js 的 historyConnected)
    if (s.scrollLoading) s.lsWantAt = Date.now();
    cancelHistoryWait(s);
    dropHeldOut(s); // 后台时攒着没画的输出：新连接从终端里现有的画面接着补
    if (!s.autoRetry) hideReconnect(s); // 断开了在自动重连的：按钮一直留着，连上了再收 (见 onmessage 的 status)
    setStatus(s, 'wait');
    // 旧的连接还开着 (点「重试」、回前台重连时)：先关掉，不然服务端那边多挂一个。
    // 它可能早就死了 (关不掉，服务端要等心跳才发现)：连上时让服务端按编号直接断开它 (drop，见 lib/session/index.js 的 dropClient)
    // 没连上过的 (还在连 / 连不上) 服务端那边没有它：不换，还是断开之前那条
    if (old && (old.readyState === WebSocket.OPEN || old.lastRecv)) s.dropCid = old.cid;
    if (old) {
      old.onopen = old.onmessage = old.onclose = null; // 晚到的事件不管
      clearTimeout(old.stuckTimer);
      s.ws = null;
      if (old.readyState <= WebSocket.OPEN) try { old.close(); } catch {}
    }
    if (s.box.clientWidth && !s.scrollView) s.fit.fit();

    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.binaryType = 'arraybuffer';
    ws.cid = Math.random().toString(36).slice(2, 10); // 连接编号
    s.connAt = Date.now();
    s.ws = ws;
    s.lastMsg = Date.now();
    syncConnHint(s);
    // 卡在半路 (信号差时常见：连接请求发出去了一直没回音，或者连通了、服务端的回话一直到不了)：浏览器自己要一两分钟才放弃，
    // 这期间一直连不上，网络好了也不会重来。connectWait 内这条连接上什么都没收到 (服务端接上会话马上回 attached，
    // 见 lib/session/index.js 的 attach) 就当它断了 (同 onclose)：照常重连 (显示「重新连接」按钮，同断线)。
    // 新开的标签 (还没有会话) 不管：服务端开会话要连主机，可能就是慢
    ws.stuckTimer = setTimeout(() => {
      if (ws.lastRecv || s.closed || !s.remoteId || s.ws !== ws) return;
      dropConn(ws);
    }, connectWait(s));

    ws.onopen = () => {
      if (s.ws !== ws) return;
      s.lastMsg = Date.now();
      // 连上时的尺寸。要不要当使用者 (终端按这台设备排版)：最先用的客户端锁定标签，别人只能点「在本机继续」接管 ——
      // 这里只在没人用时才当 ('auto')；原来就是这台在用的 (同一个页面重连、同一个浏览器刷新)，服务端认得出 (pageId / deviceId)，还是它。
      // 是不是这台在用 (s.mine) 先照旧，服务端连上就会重新告诉：锁着的断线重连期间也锁着，打的字不会发出去
      // 镜像显示的是使用者的行列，报这台设备自己放得下的 (见 sendSize)
      const own = s.mine === false && s.box.clientWidth ? s.fit.proposeDimensions() : null;
      const size = !s.box.clientWidth ? {} : own?.cols ? { cols: own.cols, rows: own.rows } : { cols: s.term.cols, rows: s.term.rows };
      size.claim = document.hidden ? false : 'auto';
      // 还没显示出来 (恢复标签时后台的标签量不出尺寸)：等量出尺寸再接管 (见 syncSize)
      s.wantClaim = size.cols ? false : size.claim;
      size.device = deviceName;
      if (s.remoteId) {
        // 打开页面时在后台、还没看过的标签：先只要状态，不要画面 (最多 5000 行的快照)，切过来时再要 (见 activate)。
        // 冻住 / 后台待久了醒来换连接时 (wakeLite，见 wakeTab) 不在看的标签也这样：醒来一下子十来个标签一起补画面，
        // 正在看的、点推送要看的那个就得排在后面等。还没要过画面的 (lite) 重连也照旧只要状态
        const lite = s !== active && (!s.shown || s.lite || !!s.wakeLite);
        s.wakeLite = false;
        // offset: 已收到的输出字节数，断线重连时服务端只补发缺的部分
        s.lite = lite;
        ws.send(JSON.stringify({ type: 'attach', id: s.remoteId, offset: s.offset, pageId, deviceId, lite, cid: ws.cid, acks: true, ...(s.dropCid && { drop: s.dropCid }), ...size }));
        if (!lite) s.screenAt = Date.now(); // 接着要下画面 (见 screenLoading)
        s.dropCid = null;
        resendInput(s, ws); // 断了重连：断之前可能没送到的按键补上
      } else {
        // suffixNew：名字是刚改的、还没送到服务端 (服务重启期间改的名等)，接上常驻会话时要记到会话上 (见 session/index.js)
        ws.send(JSON.stringify({ type: 'connect', ...s.params, title: s.baseTitle, n: s.n, ...(s.suffix && { suffix: s.suffix }), ...(s.pendingSuffix != null && { suffixNew: true }), histHost: s.histHost, pageId, deviceId, cid: ws.cid, acks: true, ...size }));
      }
      ws.pingAt = Date.now(); // 心跳从现在算 (见 checkAlive 下面每秒看一眼的定时器)
    };
    ws.onmessage = (ev) => {
      if (!ws.lastRecv) { // 连上了 (这条连接上第一次收到东西)：重连的次数、断开的时间不算了 (见 onclose)
        s.everUp = true; // 这个页面里连上过：之后连不上就是断了，按钮写「点击重连」(见 retryable)
        // 断开过的：网络好了，别的标签在等下一次重连的 (一直连不上以后最多隔 10 秒) 也马上连，不各等各的
        if (s.lostAt) for (const x of sessions) if (x !== s && !x.closed && x.lostAt && x.ws?.readyState > WebSocket.OPEN) { clearTimeout(x.retryTimer); connect(x); }
        s.lostAt = 0; s.retries = 0;
      }
      ws.lastRecv = Date.now(); // 这条连接最后一次收到东西 (换连接时按它算哪些按键可能没送到，见 resendInput)
      if (ev.data instanceof ArrayBuffer) ackRx(ws, ev.data.byteLength);
      if (s.ws !== ws) return;
      // 收到东西 = 还活着：在查的不用等了 (之后再打字可以马上再查，见 checkAlive)
      if (s.aliveTimer) { clearTimeout(s.aliveTimer); s.aliveTimer = 0; }
      // 页面的 JS 停过 (冻住了没收到 freeze 事件、电脑睡眠过) 刚醒：这条多半是排着队的旧输出，后面还有一大堆，
      // 写进 xterm 就要从旧到新全画一遍。不写，换新连接只补缺的 (旧连接后面的消息都不要了，见上面 s.ws !== ws)
      if (!document.hidden && Date.now() - tickAt >= PAUSED_MS) { pausedSeen = true; wakeTabs(); if (s.ws !== ws) return; }
      const now = Date.now();
      // 连着收到消息、间隔都不到 0.4 秒的条数：画面在一直刷新 (Claude Code 干活时)。连接断了就停在断之前的值；
      // 程序真的停了，下一条 (心跳的回话等) 隔得久，归零 (见 send 里的 URGENT_WAIT_MS)
      s.busyOut = now - (s.lastMsg || 0) < 400 ? Math.min((s.busyOut || 0) + 1, 10) : 0;
      s.lastMsg = now; // 收到过东西 (输出 / pong) = 连接还活着 (见心跳和 wakeTabs)
      if (ev.data instanceof ArrayBuffer) {
        if (s.screenAt && !s.awaitScreen) s.screenAt = 0; // 补发的那一大段 (见 resume) 下完了
        if (s.awaitScreen) return; // 回到前台向服务端要了画面：在那之前到的输出都包含在回答里了 (见 releaseOut)
        if (s.offset !== undefined) s.offset += ev.data.byteLength;
        s.lastOut = Date.now();
        if (pipWin && s.lastOut - (lastStatusPaint || 0) > 300) { lastStatusPaint = s.lastOut; renderDeskTabs(); }
        const replay = s.muteOsc52;
        if (document.hidden) { holdOut(s, new Uint8Array(ev.data), replay); return; }
        writeOut(s, new Uint8Array(ev.data), replay);
        return;
      }
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'attached') {
        const isNew = !s.remoteId;
        s.remoteId = m.session.id;
        s.params = m.session.params || s.params;
        // 新开的标签刚有会话号：正在看它就马上按它摆一次输入框 —— 模式、浮动位置、浮动高度这时才记得下来 (见 syncDeskMode、applyDeskPos)，
        // 不然要等下次切回来才记，那时最近一次选的模式 / 拖到的位置可能已经被别的标签改掉了
        if (isNew && s === active) { syncDeskMode(); applyDeskPos(); }
        if (m.session.n && m.session.n !== s.n) setTabNumber(s, m.session.n); // 其他设备可能已用了这个序号
        if ((m.session.suffix || '') !== s.suffix) {
          if (s.pendingSuffix != null) { // 命名时断线没送到：连上补发
            send(s, { type: 'rename', suffix: s.pendingSuffix });
            s.pendingSuffix = null;
          } else applyTabSuffix(s, m.session.suffix || ''); // 别的设备上命过名 / 服务端还原的
        } else s.pendingSuffix = null;
        if (isNew) saveTabOrder();
        if (active === s) saveActive();
        reportWatching();
        if ('chatMode' in m) chatServerMode(m.chatMode); // 对话模式的开关：这台设备没选过才照服务端记的 (见 67-chat.js)
        chatAttached(s, m.chatConv); // 对话模式开着：告诉服务端 (断线重连后也要再说，见 67-chat.js)
      } else if (m.type === 'renamed') { // 这个标签命了名 (本机 / 别的设备 / 服务端还原上次的名字)
        applyTabSuffix(s, m.suffix);
        s.pendingSuffix = null;
      } else if (m.type === 'params') { // 接上了常驻会话 (见 lib/session/daemon.js)：记下是哪个，服务重启后照原样接回去
        s.params = m.params || s.params;
      } else if (m.type === 'big') {
        // 服务端接着要发一大条 (落后了补的整屏快照，见 lib/session/index.js 的 sendScreen)：同上，下完之前查连接没回话不算断了
        s.screenAt = Date.now();
      } else if (m.type === 'snapshot') {
        if (typeof m.data === 'string') ackRx(ws, m.data.length);
        // 网速跟不上时服务端补的现在的画面 (catchup，见 lib/session/index.js 的 ack)：这边正好在等自己要的画面 (sync，见 releaseOut)，
        // 不要这份 (还是等着，之后的输出照旧丢掉)，免得两份叠在一起
        if (m.catchup && s.awaitScreen) return;
        s.awaitScreen = false;
        s.screenAt = 0;
        s.offset = m.offset;
        // 网页在后台：先不画 (同 holdOut)，回到前台再画；之后的输出接在它后面攒着
        s.snapSize = m.cols && m.rows ? { cols: m.cols, rows: m.rows } : null; // 这份画面是按多大画的 (见 applySnapshot)
        if (document.hidden) { s.holdSnap = m.data; s.hold = []; s.holdBytes = 0; s.holdFrom = m.offset; return; }
        applySnapshot(s, m.data);
      } else if (m.type === 'resume') {
        if (m.catchup && s.awaitScreen) return; // 同上 (snapshot)：后面跟着的那段输出也因为还在等而丢掉
        s.awaitScreen = false;
        // 后面跟着的那段输出很大 (慢网络上要下好一阵)：下完之前查连接没回话不算断了 (见 screenLoading)，收到下一条就算下完了
        s.screenAt = m.bytes > BIG_MSG ? Date.now() : 0;
        // 接下来的一帧是断开期间的输出补发，其中的复制序列是以前的，不再写剪贴板
        if (m.bytes) s.muteOsc52 = true;
        // 画面还在，服务端接着补发断开期间的输出
        doneRestoring(s);
        if (active === s) syncSize(s);
      } else if (m.type === 'winpty') {
        // Windows 主机：终端隔着 ConPTY，缩放时不自己重新折行，交给 ConPTY 重画 (见 lib/session/index.js 的 detectWinPty)
        s.term.options.windowsPty = m.on ? { backend: 'conpty' } : undefined;
        s.winHost = !!m.on;
        s.el.dataset.winpty = m.on ? '1' : '';
        syncOwnCursor(s);
      } else if (m.type === 'status') {
        s.sid = m.status === 'connected' ? m.sid : null;
        setStatus(s, m.status === 'connected' ? 'ok' : m.status === 'connecting' ? 'wait' : 'bad');
        if (m.status === 'closed') showReconnect(s, '重新连接');
        // 服务端在重连主机 (connecting)：显示着「正在连接… 点击重连」的留着 (收了又过 0.8 秒显示，闪一下)，连上了才收
        else if (m.status === 'connected' || !s.autoRetry) hideReconnect(s);
        updateSftpBtn();
        syncConnHint(s);
        if (s === active) updateLat();
        if (m.status === 'connected' && s === active) measureRtt(); // 连上就测，不等下一轮
        if (m.status === 'connected') {
          historyConnected(s); // 上次是连接问题取不到历史的：不用再冷却，滑一下就能进历史画面 (见 55-local-scroll.js)
          if (s.sftp && s.sftp.open) s.sftp.load(s.sftp.path);
          // 重新连接 SSH 时，服务端用它记着的最后一次尺寸开新 shell (可能是别的设备设的)：按这台设备的屏幕同步一次
          if (active === s) { syncSize(s); focusTerm(s); }
        }
      } else if (m.type === 'hostkey') {
        activate(s);
        hostkeyDialog(m, s.id).then((accept) => { if (accept != null) send(s, { type: 'hostkey-response', accept }); });
      } else if (m.type === 'prompt') {
        activate(s);
        promptDialog(m, s.id).then((answers) => {
          if (answers === undefined) return; // 已在其他设备上回答
          send(s, answers ? { type: 'prompt-response', answers } : { type: 'prompt-response', cancel: true });
        });
      } else if (m.type === 'agent-cwd') { // Agent 的目录变了：右边栏重新读 (见 66-right-bar.js)
        rbAgentCwd(s);
      } else if (m.type === 'toast') { // 服务端的一句提示 (比如常驻会话里不用再开 tmux)
        fontToast(s, m.text, 6000);
      } else if (m.type === 'daemon-pick' && dpOpen?.tag === s.id) { // 选择框开着 (删完一个服务端再问)：原地刷新列表
        dpOpen.update(m);
      } else if (m.type === 'daemon-pick') { // 常驻会话：选接哪个 (见 lib/session/daemon.js 的 pickDaemon)
        activate(s);
        daemonPickDialog(m, s.id, (kill, force) => send(s, { type: 'daemon-pick-response', kill, keep: true, ...(force && { force: true }) })).then((r) => {
          if (r === undefined) return; // 已在其他设备上选了
          // 切到正用着这个会话的标签：这个标签不要了 (同「退出」，服务端关掉它)
          if (r?.go) { if (!r.go.closed) activate(r.go); r = null; }
          send(s, r ? { type: 'daemon-pick-response', ...r } : { type: 'daemon-pick-response', cancel: true });
        });
      } else if (m.type === 'daemon-update') { // 主机上在跑的 sshwebd 是旧版、里面还有常驻会话：要不要现在强制换成新版 (见 lib/session/daemon.js)
        activate(s);
        dialog('sshwebd 有新版本', `<p>主机上在跑的 sshwebd 是 v${esc(m.old)}，SSH-WEB 带了 v${esc(m.ver)}，里面还有 ${m.n} 个常驻会话在跑。</p>
          <p class="muted">${m.keep ? '换成新版时这些会话里正跑的程序会结束，换完会话在原来的目录重新打开、补上之前的输出，Claude Code 等的对话自动继续' : '换成新版会结束这些会话（里面正跑的程序一起结束；Claude Code 等的对话可以在「💬 会话历史」里继续）'}。先用现有的也行，下次连接时再问。</p>`,
        [{ label: '否，先用现有的', value: null, cancel: true }, { label: '是，换成新版', value: true, cls: 'danger' }])
          .then((r) => send(s, { type: 'daemon-update-response', update: r.value === true }));
      } else if (m.type === 'tmux-history') {
        onTmuxHistory(s, m);
      } else if (m.type === 'owner') {
        s.mine = m.mine; // 是不是这台设备在用 (终端按它排版)
        if (m.cols) s.srvSize = { cols: m.cols, rows: m.rows };
        updateOwnerNotice(s, m);
        chatSyncSize(s);
        if (active === s && s.box.clientWidth && !s.scrollView) s.fit.fit(); // 锁住：换成镜像；解锁：按本机排版
      } else if (m.type === 'tsize') {
        s.srvSize = { cols: m.cols, rows: m.rows }; // 使用者那边尺寸变了，镜像跟着变
        chatSyncSize(s);
        if (active === s && s.mine === false && s.box.clientWidth && !s.scrollView) s.fit.fit();
      } else if (m.type === 'agent') {
        s.agent = { id: m.agent, name: m.name }; // 钩子报的这个标签里在跑的 Agent (按键栏「立即发送」用，见 30-mobile-input.js)
        syncOwnCursor(s);
      } else if (m.type === 'cli') {
        s.cli.set(m); // 服务器算的终端输入框内容 (包括别的设备上打的字)
      } else if (m.type === 'state') {
        s.srvState = { label: m.label, cls: m.cls, detail: m.detail || '', agent: m.agent || '' };
        s.tab.title = s.srvState.detail ? `${s.title}\n${m.label}：${s.srvState.detail}` : s.title; // 鼠标移到标签上也看得到在做什么
        paintTabAgent(s); // 正在干活：标题后面画 Agent 的标志
        renderDeskTabs();
        gitOnState(s, m); // Agent 做完了：代码改动面板开着就刷新 (见 66-git-changes.js)
        codeOnState(s, m); // Agent 回复完：手机上先把复制面板要的代码块原文拿好 (见 60-copy-panel.js)
        chatOnState(s); // 对话模式：运行中 / 待选择 (见 67-chat.js)
      } else if (m.type === 'chat') { // 对话模式的对话 (见 67-chat.js、lib/session/chat.js)
        chatOnMsg(s, m);
      } else if (m.type === 'chat-img') { // 对话模式：点开看的图片
        chatOnImg(s, m);
      } else if (m.type === 'chat-sub') { // 对话模式：子 Agent 做了什么
        chatOnSub(s, m);
      } else if (m.type === 'pong') {
        if (Number.isFinite(m.t)) { s.rtt = latSample(s, 'web', Math.round(performance.now() - m.t)); if (s === active) updateLat(); }
      } else if (m.type === 'lat') {
        s.sshRtt = latSample(s, 'ssh', m.ssh);
        if (s === active) updateLat();
      } else if (m.type === 'notice') {
        // 标签上的 🔔：有没看过的新通知才挂 (哪些算新通知、什么时候算看过由服务端记，见 Session.newNotice)
        const viewing = s === active && !document.hidden;
        if (viewing && m.seq > m.ack) reportWatching(); // 正在看：告诉服务端看过了
        s.tab.classList.toggle('ring', m.seq > m.ack && !viewing);
      } else if (m.type === 'prompt-done') {
        dismissDialog(s.id);
      } else if (m.type === 'error') {
        setStatus(s, 'bad');
        // 会话创建前的错误 (参数无效 / 数量上限) 服务端不会写入终端
        if (!s.remoteId) {
          s.term.write(`\r\n\x1b[31m✖ ${m.message}\x1b[0m\r\n`);
          showReconnect(s, '重试');
        }
      } else if (m.type === 'terminated') {
        // 在其他设备上关闭了这个标签
        closeSession(s, true);
      } else if (m.type === 'gone') {
        // 服务端没有这个会话了 (别的设备关掉了 / 服务重启过)：标签以服务端为准，直接关掉。
        // 以前服务重启后留着标签提示「后台会话已不存在」，别的设备新开的又同步过来，标签越来越多
        closeSession(s, true);
      }
    };
    ws.onclose = () => {
      clearTimeout(ws.stuckTimer);
      if (s.closed || s.ws !== ws) return;
      clearTimeout(s.aliveTimer); s.aliveTimer = 0;
      s.sid = null;
      if (s.scrollLoading) s.lsWantAt = Date.now(); // 在等的历史不会来了：连上后再要一次 (同 connect)
      cancelHistoryWait(s);
      updateSftpBtn();
      setStatus(s, 'wait');
      if (!s.remoteId) { showReconnect(s, '重试'); return; }
      // 断开了 (浏览器报的，或者查出来的，见 checkAlive)：马上显示按钮，点了立刻重连，同时自动重连
      // (项目负责人「检测到断联就出现重连按钮，点击就重新连接」，自动重连照旧)。
      // 页面在前台时很快就再试 (RETRY_MS，网络一通马上连上)；一直连不上 RETRY_FAST_FOR 以后、页面在后台时按 1、2、4…10 秒退避；
      // 断网又在后台时先不试 (费电)，回到前台 / 网络恢复时马上重连 (见 wakeTabs)
      s.lostAt ||= Date.now();
      const n = s.retries || 0;
      s.retries = n + 1;
      const fast = !document.hidden && Date.now() - s.lostAt < RETRY_FAST_FOR;
      const delay = fast ? RETRY_MS[Math.min(n, RETRY_MS.length - 1)] : Math.min(1000 * 2 ** n, 10000);
      showReconnect(s, null, true);
      // 别的标签走的是同一个网络，多半也断了：马上查一下 (不等它们 25 秒一次的心跳)
      if (!document.hidden) for (const x of sessions) if (x !== s) checkAlive(x, WAKE_WAIT_MS);
      if (document.hidden && navigator.onLine === false) return;
      s.retryTimer = setTimeout(() => connect(s), delay);
    };
  }
  // 当它断了：不等浏览器发现 (Safari 网络断了、换了网络以后经常一直不报，连接看着还开着)，关掉，照断开处理 (onclose)
  function dropConn(ws) {
    const lost = ws.onclose;
    ws.onopen = ws.onmessage = ws.onclose = null; // 晚到的事件不管 (关闭事件要等浏览器放弃，不能指望它)
    try { ws.close(); } catch {}
    lost?.();
  }

  // ---- 查连接还活着没有 (v1.85.16，项目负责人「增强断联的检测」)
  // 浏览器自己很久才发现连接断了 (Safari 换网络、走出 Wi-Fi 范围后经常一直不报，连接看着还开着；别的浏览器也要几十秒到几分钟)，
  // 所以网页自己查：发心跳 (服务端马上回 pong)，等一会儿 (按测到的来回时间放长，见 replyWait) 这条连接上什么都没收到就算断了：
  // 关掉、显示「重新连接」按钮、自动重连 (见 onclose)。什么时候查：
  // - 页面在前台、正在看的标签：IDLE_CHECK_MS 什么都没收到 (程序在输出时一直收得到，不用查)，等 ALIVE_WAIT_MS
  // - 回到前台、点推送通知切过来 (见 wakeTabs)：等 WAKE_WAIT_MS
  // - 打了字 / 要了历史 (见 send)：等 TYPE_WAIT_MS；按 Esc / Ctrl+C 打断正在跑的程序时等 URGENT_WAIT_MS
  // - 别的 (不在看的标签、页面在后台)：KEEPALIVE_MS 发一次心跳 (也防 Cloudflare / 反向代理空闲 100 秒断开)，页面在前台时顺便查
  // 网络变了 (换了 Wi-Fi / 流量)、页面的 JS 停过 (电脑睡眠、页面被冻住)：旧连接多半死了，不查，直接换 (见 wakeTab)
  const IDLE_CHECK_MS = 3000;
  // 闲着时不着急：v1.85.16~20 等 4 秒，手机信号不好时回话偶尔在路上卡几秒，好好的连接被当成断了，
  // 突然显示「正在连接…」又马上连上 (项目负责人「有时候在使用，突然出现重连中，然后很快就连接上了」)。打字 / 按 Esc 时的照旧
  const ALIVE_WAIT_MS = 8000;
  const WAKE_WAIT_MS = 2000;
  const TYPE_WAIT_MS = 3000;
  const URGENT_WAIT_MS = 1500;
  const KEEPALIVE_MS = 25000;
  // 断开后重连：页面在前台时第 1、2、3、4… 次隔这么久再试 (第一次马上)，一直连不上 RETRY_FAST_FOR 以后按退避。
  // 等回话的时间不能太短：只有一条连接，算错了就是真的断开重连一次 (项目负责人「弱网状态下不要频繁断联」)
  const RETRY_MS = [0, 500, 1000, 1000, 1000, 1000, 2000, 2000, 3000];
  const RETRY_FAST_FOR = 60000;
  // 正在下画面 (刚连上、要了画面：最多 5000 行的快照是一整条消息，慢网络上要下好一阵，下完之前这条连接上什么都收不到)：
  // 查的时候没回话先不算断了，下完再说；下了 SCREEN_WAIT_MS 还没下完照常算 (下到一半断了的)
  const SCREEN_WAIT_MS = 20000;
  const BIG_MSG = 16 * 1024; // 这么大的一条消息慢网络上要下一阵 (服务端发之前说一声，见 'big' / 'resume')
  const screenLoading = (s) => !!s.screenAt && Date.now() - s.screenAt < SCREEN_WAIT_MS;
  // 查：从现在起 ms (按来回时间放长) 内这条连接上要收到东西 (心跳的回话、输出都算)，收不到就算断了。
  // 已经在查 (那之后什么都没收到，心跳在路上)：不再发心跳，截止时间取早的那个
  function checkAlive(s, ms) {
    const ws = s.ws;
    if (s.closed || !s.remoteId || !ws || ws.readyState !== WebSocket.OPEN) return;
    const now = Date.now(), due = now + replyWait(s, ms);
    if (s.aliveTimer) {
      if (due < s.aliveDue) armAlive(s, ws, due);
      return;
    }
    ws.pingAt = now;
    ws.send(JSON.stringify({ type: 'ping' })); // 不带 t：回话不算进测到的来回时间 (测延迟另有，见 25-latency.js；刚醒来时偏大)
    armAlive(s, ws, due);
  }
  function armAlive(s, ws, due) {
    clearTimeout(s.aliveTimer);
    s.aliveDue = due;
    s.aliveTimer = setTimeout(() => {
      s.aliveTimer = 0; // 收到东西时会清掉 (见 onmessage)：到这里 = 这之间什么都没收到
      if (s.ws !== ws || s.closed || document.hidden) return; // 已经换了连接 / 页面在后台 (后台的定时器不准，回到前台再查)
      if (screenLoading(s)) { armAlive(s, ws, Date.now() + 1000); return; }
      if (s !== active) s.wakeLite = true; // 不在看的标签重连时只要状态，切过去再要画面 (见 activate)
      dropConn(ws);
    }, Math.max(0, due - Date.now()));
  }
  // 打了字 / 要了历史：查一下 (一直打字时，上一次的回话到了才发下一个心跳，见 checkAlive)
  function expectReply(s, ms) {
    if (!document.hidden) checkAlive(s, ms);
  }
  // 每秒看一眼：前台正在看的标签闲了就查；别的到 KEEPALIVE_MS 发心跳 (页面在前台时顺便查)
  setInterval(() => {
    const now = Date.now();
    for (const s of sessions) {
      const ws = s.ws;
      if (s.closed || !s.remoteId || !ws || ws.readyState !== WebSocket.OPEN || !ws.lastRecv || s.aliveTimer) continue;
      if (!document.hidden && s === active) { if (now - (s.lastMsg || 0) >= IDLE_CHECK_MS) checkAlive(s, ALIVE_WAIT_MS); continue; }
      if (now - (ws.pingAt || 0) < KEEPALIVE_MS) continue;
      if (!document.hidden) { checkAlive(s, ALIVE_WAIT_MS); continue; }
      ws.pingAt = now;
      ws.send(JSON.stringify({ type: 'ping' }));
    }
  }, 1000);
  // 等回话等多久 (v1.85.15)：网络慢 (来回要一秒左右) 时固定的几秒太容易把好好的连接当成断了，
  // 所以至少等最近测到的来回时间 (最近 3 次里最慢的，见 25-latency.js 的 latSample) 的 3 倍，最多 REPLY_MAX_MS。
  // 网络正常 (来回几十到几百毫秒) 时还是 ms
  const REPLY_MAX_MS = 6000;
  function replyWait(s, ms) {
    const rtt = Math.max(0, ...(s.latN?.web || []));
    return Math.max(ms, Math.min(rtt * 3, REPLY_MAX_MS));
  }
  // 连接卡在半路 (见 connect 的 stuckTimer)：这么久什么都没收到就放弃这次。网络慢时按来回时间放长
  const connectWait = (s) => Math.max(CONNECT_MS, Math.min(Math.max(0, ...(s.latN?.web || [])) * 6, 15000));
  const CONNECT_MS = 6000;

  // 回到前台、网络变了、页面的 JS 停过：在等重连的马上连 (不用等退避)。看着还连着的：网络变了 / JS 停过的直接换新连接
  // (旧连接多半死了，或者排着一大堆旧输出)，别的查一下 (WAKE_WAIT_MS 没回话算断了，见 checkAlive)。
  // 换新连接时带着已收到的字节数，服务端只补发缺的部分，画面不会重来；不在看的标签先只要状态 (wakeLite)，切过去再要画面
  let hiddenAt = document.hidden ? Date.now() : 0;
  let netStale = false; // 网络变过 (换了 Wi-Fi / 流量、断网又恢复)：旧连接多半死了，回到前台时直接换
  // JS 停过没有：页面在跑时下面的定时器每 TICK_MS 跑一次，后台时浏览器把它压到最慢大约一分钟一次；
  // 隔了 PAUSED_MS 以上一次都没跑 = 页面被冻住过 / 电脑睡眠过。醒来先跑到的是定时器还是排着队的消息 (见 onmessage) 都认得出
  const TICK_MS = 15000;
  const PAUSED_MS = 150000;
  let tickAt = Date.now(), pausedSeen = false;
  function wakeTabs() {
    if (document.hidden) { hiddenAt ||= Date.now(); return; }
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    const paused = pausedSeen || Date.now() - tickAt >= PAUSED_MS;
    pausedSeen = false;
    tickAt = Date.now();
    const stale = paused || netStale;
    netStale = false;
    // 正在看的标签先连
    for (const s of [active, ...sessions.filter((x) => x !== active)]) wakeTab(s, stale, stale || (isTouch && away >= 2000));
  }
  // 一个标签。stale：旧连接多半死了，直接换；moved：手机在后台待过 / 网络变了，正在连的多半卡在半路了
  function wakeTab(s, stale, moved) {
    if (!s || s.closed) return;
    if (!s.remoteId) { releaseOut(s); return; }
    // 断开了、还没连上的：从头按很快的间隔重试 (RETRY_MS)。以前断开超过 RETRY_FAST_FOR (后台待久了、一直没网) 的，
    // 回到前台马上连的那一次没连上，之后还是隔 10 秒才试一次 (看着「点击重连也要好久才能连接」)
    if (s.lostAt) { s.lostAt = Date.now(); s.retries = 0; }
    const ws = s.ws;
    if (!ws || ws.readyState > WebSocket.OPEN) { // 断开了、在等重连：马上连
      if (stale && s !== active) s.wakeLite = true;
      connect(s);
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) { // 正在连
      // 连接请求走的是之前的网络，多半卡在半路了：连了 2 秒以上的重来，不等 connectWait
      if (moved && Date.now() - (s.connAt || 0) > 2000) { if (s !== active) s.wakeLite = true; connect(s); return; }
      releaseOut(s);
      return;
    }
    if (stale && Date.now() - (s.connAt || 0) > 2000) { if (s !== active) s.wakeLite = true; connect(s); return; } // 刚换过的不再换
    releaseOut(s); // 后台时攒着的输出 (见 holdOut)
    checkAlive(s, WAKE_WAIT_MS);
    if (s === active) chatWake(s); // 对话模式：叫服务端马上读新的 (见 67-chat.js)
  }
  document.addEventListener('visibilitychange', wakeTabs);
  // 网络变了：断网又恢复、换了 Wi-Fi / 流量 (navigator.connection 的 type，安卓 Chrome 有；只看 type，网速估计一直在变，不算)
  function netChanged() { netStale = true; wakeTabs(); }
  window.addEventListener('online', netChanged);
  const netInfo = navigator.connection;
  let netType = netInfo?.type;
  netInfo?.addEventListener?.('change', () => { if (netInfo.type === netType) return; netType = netInfo.type; netChanged(); });

  // JS 停过没有 (定时器和常量在上面 wakeTabs 前面)
  setInterval(() => {
    if (Date.now() - tickAt >= PAUSED_MS) {
      pausedSeen = true; // 在后台：回到前台时换 (见 wakeTabs)
      if (!document.hidden) wakeTabs();
    }
    tickAt = Date.now();
  }, TICK_MS);

  // 页面要被冻住了 (Edge 的睡眠标签、Chrome 省电模式冻结后台标签)：冻着时 JS 不跑，连接还开着，服务端照样发，
  // 消息在浏览器里排着队、服务端那边越积越多 (积压超过 1MB 还会停读 SSH，里面的程序 (Claude Code) 跟着卡住，15 秒后才断开这个页面)；
  // 醒来时一下子交给网页，已经在前台了就全写进 xterm，几 MB 的状态行重绘从旧到新画一遍 ——
  // 看着就是点推送进来停在旧消息上、好久才追上。现在冻住前把连接都关掉，醒来再连，只补缺的
  document.addEventListener('freeze', () => {
    for (const s of sessions) {
      clearTimeout(s.aliveTimer); s.aliveTimer = 0;
      if (s.closed || !s.remoteId || !s.ws) continue;
      const ws = s.ws;
      s.ws = null; // 它的关闭事件不再管 (不排重连，见 onclose)
      s.frozeOff = true;
      clearTimeout(ws.stuckTimer);
      try { ws.close(); } catch {}
    }
  });
  document.addEventListener('resume', () => {
    tickAt = Date.now(); // 冻着时关掉的连接这里就重连了，不用再按「JS 停过」换一遍
    pausedSeen = false;
    for (const s of [active, ...sessions.filter((x) => x !== active)]) {
      if (!s || s.closed || !s.frozeOff) continue;
      s.frozeOff = false;
      clearTimeout(s.retryTimer);
      if (s !== active) s.wakeLite = true;
      connect(s);
    }
  });

  // 连不上的时候 (断开了在重连、回到前台换连接 (网络变了、JS 停过)、服务端在重连主机)：画面上还是之前的内容，看着像加载好了，
  // 其实还不能用 (滑动取不了历史、打的字要等)。都只用右下角的按钮说 (「正在连接… 点击重连」，点了马上重连，见 reconnectPress)：
  // v1.85.17 起不再在终端正中另外显示「正在连接…」(项目负责人「去掉中间的正在连接提示，只显示右下角断连的正在连接，点击重连」)。
  // 断开了马上显示 (见 onclose)；换连接、服务端在重连主机的超过 CONN_HINT_MS 还没好才显示 (连得快的不闪一下)；
  // 没连上时滑动想看历史、打了字 (now) 马上显示。正在恢复会话 (整块盖着「正在恢复会话…」) 时不显示。
  // 连接失败要点了才重来的 (「重新连接」SSH 断了 /「重试」) 是另外的按钮，不在这里管
  const CONN_HINT_MS = 800;
  const connBusy = (s) => !s.closed && !!s.remoteId && !s.restoring && (!s.reconnectBtn || s.autoRetry)
    && (!s.sid || s.ws?.readyState !== WebSocket.OPEN);
  // now：马上显示，不等。返回是不是正在连接 (显示着 / 要显示按钮)
  function syncConnHint(s, now) {
    clearTimeout(s.connHintTimer); s.connHintTimer = 0;
    if (!connBusy(s)) {
      s.connBusyAt = 0;
      // 连接失败、要点按钮了：没连上时滑的那一下不再等着打开历史 (断开了在自动重连的照等，见 55-local-scroll.js)
      if (s.reconnectBtn && !s.autoRetry) s.lsWantAt = 0;
      return false;
    }
    if (s.reconnectBtn) { renderReconnect(s); return true; } // 状态变了 (断开了 / 连上了服务端在连主机)：写的跟着变
    const t = performance.now();
    s.connBusyAt ||= t; // 从什么时候开始不能用的
    const due = now ? t : s.connBusyAt + CONN_HINT_MS;
    if (due > t) { s.connHintTimer = setTimeout(() => syncConnHint(s), due - t); return true; } // 到时候再看一遍
    showReconnect(s, null, true);
    return true;
  }

  // 回到最新的实时画面：关掉历史视图，终端滚动区滚到最底下 (点推送通知进来时：要看的是现在的)
  function goLive(s) {
    if (s.scrollView) closeLocalScroll(s);
    scrollTermToBottom(s);
  }
  function scrollTermToBottom(s) {
    const b = s.term.buffer.active;
    if (b.viewportY < b.baseY) s.term.scrollToBottom();
  }

  // 终端输出写进 xterm。replay：断线期间补发的那一帧，里面的复制序列是以前的，不写剪贴板
  function writeOut(s, data, replay) {
    if (replay) s.muteOsc52 = true;
    s.term.write(data, () => {
      if (replay) s.muteOsc52 = false;
      checkCapture(s);
      predCheck(s);
    });
  }
  // 还原服务端保存的画面和滚动记录
  function applySnapshot(s, data) {
    predClear(s, false);
    // 对话模式显示着 (终端藏着、不按本机排)：照这份画面的行列排 —— 服务端的终端和主机一样大。以前藏着的终端可能是别的行列
    // (刚打开就是对话模式没排过、使用者那边改过大小还没跟上)，按主机的行列画的画面在这里折行、叠乱，读不出 / 后面的命令列表
    // (项目负责人 2026-11-29 截图「打了 / 没出现命令」)
    const sz = s.snapSize;
    s.snapSize = null;
    if (s.chatView && sz && (s.term.cols !== sz.cols || s.term.rows !== sz.rows)) s.term.resize(sz.cols, sz.rows);
    s.term.reset();
    // 画完停在最底下：几千行的快照手机上要画好一会儿，期间滚动区被滚上去过的话 xterm 不会跟到底，停在中间的旧画面上
    s.term.write(data, () => s.term.scrollToBottom());
    doneRestoring(s);
    if (active === s) syncSize(s);
  }

  // 网页在后台时收到的输出先不写进终端，攒着，回到前台再说 (见 releaseOut)。
  // 浏览器把后台网页的定时器压得很慢 (待了 5 分钟以上大约一分钟才跑一次)，xterm 靠定时器一小段一小段地处理写进去的输出，
  // 后台待久了攒下几 MB 没处理 (Claude Code 干活时状态行一秒刷好几次)；回到前台它要把这些重绘从旧到新全画一遍，
  // 看着就是「Ebbing… (1h 5m 50s …)」停在旧的时间不动，过好一阵才追上
  const HOLD_MAX = 256 * 1024;
  function holdOut(s, data, replay) {
    // holdFrom：攒之前终端画到了第几字节。新开的标签没记 (undefined)，要画面时服务端给整屏快照
    if (s.hold == null) { s.hold = []; s.holdBytes = 0; s.holdFrom = s.offset === undefined ? undefined : s.offset - data.length; }
    if (replay) s.muteOsc52 = false; // 记在这一帧上，写的时候再关剪贴板 (见 writeOut)
    if (s.hold === false) return; // 攒太多了：不再攒，回到前台直接要现在的画面
    s.hold.push([data, replay]);
    s.holdBytes += data.length;
    if (s.holdBytes > HOLD_MAX) s.hold = false;
  }
  // 回到前台：攒的不多就照常写进终端 (不用等服务端)；攒太多了不一条条补画，向服务端要现在的画面 ——
  // 服务端只补发缺的部分，缺得多时给一整屏快照 (见 lib/session/index.js 的 sendScreen)
  function releaseOut(s) {
    const { hold, holdSnap, holdFrom } = s;
    if (hold == null) return;
    s.hold = s.holdSnap = null;
    if (hold === false) {
      // 攒着的里面有还没画的快照：终端里还是快照之前的画面，只补后面缺的会对不上，要整屏快照 (不给 offset)
      const from = holdSnap != null ? undefined : holdFrom;
      s.offset = from;
      s.awaitScreen = true;
      s.screenAt = Date.now();
      send(s, { type: 'sync', offset: from });
      return;
    }
    if (holdSnap != null) applySnapshot(s, holdSnap);
    for (const [data, replay] of hold) writeOut(s, data, replay);
  }
  // 换新连接：攒着的不要了，从终端里现有的画面接着补 (还没画的快照：终端里是快照之前的画面，对不上，整屏重要)
  function dropHeldOut(s) {
    if (s.holdSnap != null) s.offset = undefined;
    else if (s.hold != null) s.offset = s.holdFrom;
    s.hold = s.holdSnap = null;
    s.awaitScreen = false;
  }

  function doneRestoring(s) {
    s.restoring?.remove();
    s.restoring = null;
    syncConnHint(s);
  }

  // 让服务端终端尺寸与当前显示一致 (其他设备可能改过尺寸)
  function syncSize(s) {
    if (!s.box.clientWidth) return;
    if (!s.scrollView) s.fit.fit();
    sendSize(s, s.term.cols, s.term.rows);
  }

  // 告诉服务端这台设备的终端尺寸。不是使用者时只记下来 (换给它时用)，不改排版 (要接管见 claimSize)
  function sendSize(s, cols, rows) {
    if (!s.ws || s.ws.readyState !== WebSocket.OPEN) return; // 还没连上：连上时会带上尺寸
    if (s.mine === false) { // 镜像显示的是使用者的行列，报告的是这台设备放得下的
      const d = s.fit.proposeDimensions();
      if (!d?.cols || !d?.rows) return;
      cols = d.cols; rows = d.rows;
    }
    send(s, { type: 'resize', cols, rows, claim: s.mine ? 'auto' : (s.wantClaim || false) });
    s.wantClaim = false;
  }

  // 右下角的按钮。auto：连不上、在自动重连 (见 onclose、syncConnHint)：写「正在连接… 点击重连」，点了马上重连 (不等下一次)，
  // 连上了才收起来 (重连的过程中一直显示)。不是 auto 的：text (「重新连接」SSH 断了 /「重试」)
  function showReconnect(s, text, auto) {
    if (!s.reconnectBtn) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'primary reconnect'; // 样子 (普通按钮 / 连接状态的小条) 见 renderReconnect
      // 触屏上手指抬起就算点了 (同按键栏，见 30-mobile-input.js 的 pressOnRelease)：按钮在终端上，手指稍微一动，
      // 终端就当成在滑 (拦下 touchmove，浏览器不发 click)；另一根手指搭在屏幕上时浏览器也不发 click ——
      // 项目负责人 iPhone 上「点击重连也要好久才能连接，要点多次」。按下也不交给终端 (不当成滑动、长按)
      pressOnRelease(b, '.reconnect', () => reconnectPress(s));
      b.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
      b.addEventListener('mousedown', (e) => e.preventDefault()); // 不抢走输入框焦点
      b.addEventListener('click', () => reconnectPress(s)); // 鼠标、键盘点的
      (chatMainEl(s) || s.box).appendChild(b); // 对话显示着时放在对话里 (终端框藏着，见 67-chat.js)
      s.reconnectBtn = b;
    }
    clearTimeout(s.connHintTimer); s.connHintTimer = 0;
    s.autoRetry = !!auto;
    s.reconnectText = text;
    renderReconnect(s);
  }

  function hideReconnect(s) {
    clearTimeout(s.btnTimer); s.btnTimer = 0;
    s.reconnectBtn?.remove();
    s.reconnectBtn = null;
    s.autoRetry = false;
    syncConnHint(s); // 还是连不上 (服务端在重连主机)：过 CONN_HINT_MS 显示「正在连接… 点击重连」
  }

  // 写什么：
  // - 「正在连接… 点击重连」：网页和服务端的连接断了 (见 retryable)，点了马上重连
  // - 「正在连接…」(变暗，点了没反应)：第一次连 (打开主机标签、打开页面恢复标签)、连上了服务端在连主机 ——
  //   项目负责人「第一次打开主机标签连接的时候右下角也会显示连接中，点击重连，这样子不好」。卡住连不上 (6 秒，见 connect 的 stuckTimer) 就算断了，变成可以点
  // - 点了以后也写「正在连接…」(变暗)，直到这次连接有结果、至少 BTN_TAP_MS：看得出点到了
  //   (以前点了字不变，看着没反应就再点，每点一次都把正在建的连接掐掉从头连，越点越慢)
  const BTN_TAP_MS = 800;
  function renderReconnect(s) {
    const b = s.reconnectBtn;
    if (!b) return;
    clearTimeout(s.btnTimer); s.btnTimer = 0;
    if (!s.autoRetry) { // 「重新连接」/「重试」：普通的按钮
      if (b.classList.contains('conn')) b.className = 'primary reconnect';
      if (b.textContent !== s.reconnectText) b.textContent = s.reconnectText;
      return;
    }
    const left = (s.tapAt || 0) + BTN_TAP_MS - Date.now();
    const busy = left > 0 || (!!s.tapWs && s.ws === s.tapWs && connecting(s.tapWs)) || !retryable(s);
    if (left > 0) s.btnTimer = setTimeout(() => renderReconnect(s), left);
    // 连接状态：圆角小条，转圈 +「正在连接…」，能点时后面跟一块「点击重连」(样子见 style.css 的 .reconnect.conn)。
    // 转圈的图标一直留着 (换掉会从头转，跳一下)，只加 / 拿掉「点击重连」
    if (!b.classList.contains('conn')) {
      b.className = 'reconnect conn';
      b.innerHTML = '<span class="rc-spin"></span><span class="rc-text">正在连接…</span>';
      b.rcAct ||= Object.assign(document.createElement('span'), { className: 'rc-act', textContent: '点击重连' });
    }
    if (busy) b.rcAct.remove();
    else if (!b.rcAct.isConnected) b.appendChild(b.rcAct);
    b.classList.toggle('busy', busy);
  }
  // 还在连：没断开、这条连接上还什么都没收到 (服务端接上会话马上回 attached)
  const connecting = (ws) => ws.readyState <= WebSocket.OPEN && !ws.lastRecv;
  // 网页和服务端的连接断了，点「重连」有用：断开过还没连上 (lostAt，见 onclose)；这个页面里连上过、现在的连接还没通 (回到前台、网络变了换连接)。
  // 第一次连还没通的、连上了服务端在连主机的不算 (点了也快不了)
  const retryable = (s) => !!s.lostAt || (!!s.everUp && !(s.ws && s.ws.readyState === WebSocket.OPEN && s.ws.lastRecv));
  // 点「正在连接… 点击重连」：
  // - 正在连、刚开始连 (TAP_WAIT_MS 以内，网络慢按来回时间放长)：不掐掉从头连 (从头连更慢)，到时候还没连上马上重来
  // - 别的 (断开了在等下一次、连了很久还没好)：马上重连
  // 都从头按很快的间隔重试 (RETRY_MS，不按一直连不上以后的退避)。只写「正在连接…」的 (第一次连、服务端在连主机) 点了不管
  const TAP_WAIT_MS = 2000;
  function reconnectPress(s) {
    if (s.closed) return;
    if (!s.autoRetry) {
      // 主机那边的 SSH 断了 (「重新连接」，这条连接还好好的)：让服务端重连主机
      if (s.remoteId && s.ws && s.ws.readyState === WebSocket.OPEN) send(s, { type: 'reconnect' });
      else connect(s);
      return;
    }
    if (!retryable(s)) return;
    const now = Date.now(), ws = s.ws;
    s.tapAt = now;
    s.lostAt = now; s.retries = 0;
    if (ws && connecting(ws) && now - (s.connAt || 0) < tapWait(s)) {
      s.tapWs = ws;
      clearTimeout(ws.stuckTimer);
      ws.stuckTimer = setTimeout(() => { if (!ws.lastRecv && s.ws === ws && !s.closed) dropConn(ws); }, s.connAt + tapWait(s) - now);
    } else {
      connect(s);
      s.tapWs = s.ws;
    }
    renderReconnect(s);
  }
  const tapWait = (s) => Math.max(TAP_WAIT_MS, Math.min(Math.max(0, ...(s.latN?.web || [])) * 5, 15000));

  // 标签顺序与当前标签保存起来，重新打开时恢复
  function saveTabOrder() {
    const ids = sessions.map((x) => x.remoteId).filter(Boolean);
    if (ids.length) api('PUT', '/api/sessions/order', { ids, pageId }).catch(() => {});
  }

  function saveActive() {
    try { if (active && active.remoteId) localStorage.setItem('sshweb.active', active.remoteId); } catch {}
  }

  async function fetchSessions() {
    try { return await api('GET', '/api/sessions'); } catch { return []; }
  }

  function restoreSessions(list) {
    let want = null;
    try { want = localStorage.getItem('sshweb.active'); } catch {}
    // 点击通知打开网页时 (?session=xxx) 直接切到对应标签
    const fromNotify = new URLSearchParams(location.search).get('session');
    if (fromNotify) {
      want = fromNotify;
      history.replaceState(null, '', '/');
    }
    const opened = list.map((info) => openSession(info.params || {}, info.title, info.connType, info));
    activate(opened.find((x) => x.remoteId === want) || opened[opened.length - 1]);
  }
