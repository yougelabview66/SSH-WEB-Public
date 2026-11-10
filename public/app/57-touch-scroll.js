  // ------------------------------------------------------------ 触屏滑动滚动
  // xterm.js 6 不支持触摸滚动，手指滑动会被浏览器当成下拉刷新。这里自己处理，行为与电脑滚轮一致：
  // - 程序开启了鼠标追踪 (Claude Code、tmux、htop、vim mouse=a 等)：发送鼠标滚轮事件，由程序自己滚动
  // - 普通界面：滚动终端的历史记录 (带惯性)
  // - 不支持鼠标的全屏程序：不发送任何按键，避免误触发 (比如方向键会调出历史输入)
  function enableTouchScroll(s) {
    const WHEEL_LINES = 3; // 手指移动 3 行发送一次滚轮 (同普通鼠标滚轮)
    const WHEEL_GAP = 35;  // 两次滚轮事件最小间隔 ms，给远端 (tmux 等) 重绘留时间
    const WHEEL_MAX_QUEUE = 4;
    const LS_TOUCH_OPEN = 12; // 只能看历史视图时，手指往下挪这么多 (px) 就去取历史 (见 scrollPx)；比手指点一下时的抖动大
    let lastY = null;
    let lastX = 0;
    let lastT = 0;
    let vel = 0;      // px/ms
    let acc = 0;      // 还没换算成行 / 滚轮的累计像素
    let pendingPx = 0; // 本帧待处理的滑动距离 (合并同一帧内的多次 touchmove)
    let frame = 0;
    let lh = 17;
    let wheelQueue = 0; // 待发送的滚轮次数，正数 = 往回看
    let wheelTimer = 0;
    let lastWheelAt = 0;

    const measure = () => {
      const screen = s.box.querySelector('.xterm-screen');
      lh = (screen && s.term.rows && screen.clientHeight / s.term.rows) || 17;
    };
    const wheelMode = () => s.term.modes.mouseTrackingMode !== 'none' || daemonHistory(s); // 常驻会话：手指滑也进历史视图

    // 交给 xterm 按滚轮处理，它会按程序要求的鼠标协议 (SGR 等) 编码发送
    const sendWheel = (dir) => {
      const target = s.term.element.querySelector('.xterm-screen') || s.term.element;
      const r = target.getBoundingClientRect();
      target.dispatchEvent(new WheelEvent('wheel', {
        deltaY: dir > 0 ? -1 : 1, deltaMode: WheelEvent.DOM_DELTA_LINE,
        clientX: Math.min(Math.max(lastX, r.left + 1), r.right - 1), clientY: r.top + r.height / 2,
        bubbles: true, cancelable: true,
      }));
    };

    // 按固定间隔匀速发送，避免一次甩动瞬间发出几十个事件导致远端重绘堆积、画面一顿一顿
    const pumpWheel = () => {
      wheelTimer = 0;
      if (s.scrollView || s.scrollLoading) wheelQueue = 0; // 已经在等历史 / 历史视图开了：剩下的由手指直接拖 (见 scrollPx)
      if (!wheelQueue) return;
      const wait = WHEEL_GAP - (performance.now() - lastWheelAt);
      if (wait > 0) { wheelTimer = setTimeout(pumpWheel, wait); return; }
      const dir = Math.sign(wheelQueue);
      sendWheel(dir);
      wheelQueue -= dir;
      lastWheelAt = performance.now();
      if (wheelQueue) wheelTimer = setTimeout(pumpWheel, WHEEL_GAP);
    };

    const queueWheel = (n) => {
      if (Math.sign(n) !== Math.sign(wheelQueue)) wheelQueue = 0; // 反向时丢弃旧方向
      wheelQueue = Math.max(-WHEEL_MAX_QUEUE, Math.min(WHEEL_MAX_QUEUE, wheelQueue + n));
      if (!wheelTimer) pumpWheel();
    };

    // dy > 0: 手指下滑 = 往回看
    const scrollPx = (dy) => {
      if (s.scrollView) return touchScrollView(s, dy); // 历史视图已经打开：跟着手指滚 (见 55-local-scroll.js)
      if (s.scrollLoading) return pullWhileLoading(s, dy); // 正在等历史：画面不动，记下手指滑了多远 (历史来了补上)
      if (Math.sign(dy) !== Math.sign(acc)) acc = 0;
      acc += dy;
      if (wheelMode()) {
        // 只能看历史视图的 (常驻会话里的 Claude Code 这类，见 historyViewOnly)：往回滑这一下只用来打开历史视图、不发给程序，
        // 手指往下挪 LS_TOUCH_OPEN 就去取历史 (v1.86.0)，不用等挪满 3 行 (约 50px，慢慢滑要好一会儿才有反应)。
        // 挪了多远记下来 (lsTouchPx)：历史来了照这个距离往回补，内容回到手指底下 (见 openLocalScroll 的 smoothBack)
        if (acc >= LS_TOUCH_OPEN && !wheelQueue && historyViewOnly(s)) {
          s.lsTouchPx = acc;
          acc = 0;
          queueWheel(1);
          return;
        }
        const unit = lh * WHEEL_LINES;
        const n = Math.trunc(acc / unit);
        if (n) { acc -= n * unit; queueWheel(n); }
        return;
      }
      const lines = Math.trunc(acc / lh);
      if (!lines) return;
      acc -= lines * lh;
      if (s.term.buffer.active.type === 'normal') s.term.scrollLines(-lines);
      else showScrollHint(s);
    };

    // 同一帧内的多次 touchmove 合并处理 (高刷新率手机上 touchmove 比屏幕刷新还频繁)
    const flush = () => {
      frame = 0;
      const dy = pendingPx;
      pendingPx = 0;
      if (dy) scrollPx(dy);
    };

    // 惯性：按时间衰减 (与刷新率无关)；tmux 等远端滚动衰减更快，松手后不会一直漂
    let lastFrameT = 0;
    const momentum = (t) => {
      const dt = Math.min(t - lastFrameT, 50);
      lastFrameT = t;
      if (Math.abs(vel) < 0.04) return;
      scrollPx(vel * dt);
      vel *= Math.pow(wheelMode() && !s.scrollView ? 0.88 : 0.95, dt / 16);
      frame = requestAnimationFrame(momentum);
    };

    // 长按 (不移动) 打开复制面板
    let pressTimer = 0;
    let pressX = 0;
    let pressY = 0;
    const cancelPress = () => { clearTimeout(pressTimer); pressTimer = 0; };
    s.box.addEventListener('touchstart', (e) => {
      cancelPress();
      s.longPressed = false;
      if (e.touches.length === 1 && !e.target.closest('button, .scroll-hint')) {
        pressX = e.touches[0].clientX;
        pressY = e.touches[0].clientY;
        pressTimer = setTimeout(() => {
          pressTimer = 0;
          lastY = null; // 本次触摸不再滚动
          s.longPressed = true;
          navigator.vibrate?.(15);
          openCopyPanel(s, { x: pressX, y: pressY });
        }, 500);
      }
    }, { passive: true });
    s.box.addEventListener('touchmove', (e) => {
      if (pressTimer && Math.hypot(e.touches[0].clientX - pressX, e.touches[0].clientY - pressY) > 8) cancelPress();
    }, { passive: true });
    s.box.addEventListener('touchend', cancelPress, { passive: true });
    s.box.addEventListener('touchcancel', cancelPress, { passive: true });

    // 双指捏合交给浏览器自己缩放页面 (同看网页的习惯)。以前这里是拦下双指、改成调终端字号，
    // 每捏一下都会改 fontSize → 重新 fit → 终端行列变化 → 给服务端发 resize，远端 (tmux / Claude Code) 整屏重画，
    // 手感很卡，而且和「双指放大界面」的预期不一样。调字号用侧边栏的 A- / A+ (见 45-keybar-font.js)。
    // 注意：别再给 .term-box 加 touch-action: none，那会把浏览器原生的双指缩放也一起关掉

    s.box.addEventListener('touchstart', (e) => {
      cancelAnimationFrame(frame);
      frame = 0;
      pendingPx = 0;
      wheelQueue = 0; clearTimeout(wheelTimer); wheelTimer = 0; // 手指按住 = 停止滚动，排队没发完的滚轮也不再发
      // 在历史视图里按下的：交给浏览器自己滚 (上下、左右都行，带惯性)。以前也被这里拦下、只换算成上下滚，
      // 左右滑不动 —— 超宽的表格不折行，要左右滑着看 (见 54-grid-view.js 的 splitByCells)
      if (e.touches.length !== 1 || e.target.closest?.('.lscroll')) { lastY = null; return; }
      // 手指重新按下是新的一下：刚往上推回实时画面留下的静默期 (见 55-local-scroll.js 的 closeByWheel，挡的是那一下剩下的滚动) 不算了。
      // 以前推回去马上再往下滑，这一下整个被吞掉 (每挪一点还把静默期往后延)，看着就是「滑了没反应」
      s.lsWheelUntil = 0;
      measure();
      lastY = e.touches[0].clientY;
      lastX = e.touches[0].clientX;
      lastT = performance.now();
      vel = 0;
      acc = 0;
    }, { passive: true });

    s.box.addEventListener('touchmove', (e) => {
      if (lastY == null || e.touches.length !== 1) return;
      e.preventDefault(); // 阻止下拉刷新 / 页面滚动
      const y = e.touches[0].clientY;
      const now = performance.now();
      const dy = y - lastY;
      vel = 0.7 * (dy / Math.max(now - lastT, 1)) + 0.3 * vel;
      lastY = y;
      lastT = now;
      pendingPx += dy;
      if (!frame) frame = requestAnimationFrame(flush);
    }, { passive: false });

    s.box.addEventListener('touchend', () => {
      if (lastY == null) return;
      lastY = null;
      cancelAnimationFrame(frame);
      flush();
      // 停顿后再松手不需要惯性
      if (performance.now() - lastT > 80) vel = 0;
      vel = Math.max(-4, Math.min(4, vel));
      lastFrameT = performance.now();
      frame = requestAnimationFrame(momentum);
    }, { passive: true });
  }
