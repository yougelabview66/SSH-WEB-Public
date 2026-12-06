  // ------------------------------------------------------------ 各主机 (标签) 状态
  let deskTabList = [], lastStatusPaint = 0;

  // 主机状态画到所有显示着的地方：网页内悬浮窗、置顶到桌面的小窗口
  function statusBoxes() {
    const out = [];
    if (!hostFloat.classList.contains('hidden') && !hostFloat.classList.contains('min')) out.push(hfTabs);
    if (pipWin) out.push(pipWin.document.querySelector('.dp-tabs'));
    return out.filter(Boolean);
  }

  function renderDeskTabs() {
    const boxes = statusBoxes();
    const sumOn = !hostFloat.classList.contains('hidden') && hostFloat.classList.contains('min');
    if (!boxes.length && !sumOn) return;
    deskTabList = tabOrder();
    // 状态由服务端判断后推过来 (lib/status.js)；没连上的显示未连接
    const states = deskTabList.map((x) => (!x.sid ? ['未连接', 'off'] : x.srvState ? [x.srvState.label, x.srvState.cls] : ['空闲', 'idle']));
    // 卡片下面一行小字：Agent 在做什么 (装了钩子才有，见 lib/session/hooks.js)
    const html = deskTabList.map((x, i) => {
      const [st, cls] = states[i];
      const dt = x.sid && x.srvState?.detail;
      return `<div class="dp-tab${x === active ? ' cur' : ''}" data-k="${i}">
        <span class="${$('.dot', x.tab).className}"></span><span class="nm">${esc($('.title', x.tab).textContent)}</span>
        <span class="stt ${esc(cls)}">${esc(st)}</span>${dt ? `<span class="dt" title="${esc(dt)}">${esc(dt)}</span>` : ''}</div>`;
    }).join('');
    // 有主机要显示在做什么时 (手机 / 平板上一直这样)，卡片竖着一张一行，悬浮窗展开时固定宽度 (不随着那行字变宽，太长的省略)
    const col = isTouch || deskTabList.some((x) => x.sid && x.srvState?.detail);
    for (const box of boxes) {
      if (box.innerHTML !== html) box.innerHTML = html;
      box.classList.toggle('col', col);
    }
    if (hostFloat.classList.contains('col') !== col) {
      hostFloat.classList.toggle('col', col);
      if (!hostFloat.classList.contains('hidden')) placeHostFloat();
    }
    alignHfHead();
    // 悬浮窗收起时，标题栏上用小圆点显示每个标签的状态
    const sum = states.map(([st, cls], i) => {
      const dt = deskTabList[i].sid && deskTabList[i].srvState?.detail;
      return `<i class="hf-d ${cls}" title="${esc($('.title', deskTabList[i].tab).textContent)}：${st}${dt ? ' · ' + esc(dt) : ''}"></i>`;
    }).join('');
    if (hfSum.innerHTML !== sum) hfSum.innerHTML = sum;
  }
  // 页面在后台不跑 (手机省电)；悬浮窗开着照常刷新。标签上 Agent 的标志也在这里跟上 (断开、新开；见 17-tabs.js 的 paintTabAgent)
  setInterval(() => { if (!document.hidden) sessions.forEach(paintTabAgent); if (!document.hidden || pipWin) renderDeskTabs(); }, 500);

  // 按下就切标签 (每 0.5 秒会重画，不等 click)，不抢走输入框焦点
  function onStatusDown(e) {
    if (e.button !== 0) return;
    const row = e.target.closest('.dp-tab');
    if (!row) return;
    e.preventDefault();
    const x = deskTabList[+row.dataset.k];
    if (x && x !== active) activate(x);
  }

  // ------------------------------------------------------------ 主机状态悬浮窗 (状态卡片)
  // 「⋯ 更多 → 状态卡片」开关 (电脑默认开；手机默认关，会盖住一部分终端)。
  // 显示在终端上 (和输入框模式无关)，按住标题栏拖动，开关 / 位置 / 收起状态每台设备各自记住；
  // 📌 置顶到桌面 (电脑)：浏览器的文档画中画 (Chrome / Edge 116+)，浏览器最小化后也浮在最上面
  const hostFloat = $('#hostFloat'), hfTabs = $('#hostFloat .dp-tabs'), hfSum = $('#hostFloat .hf-sum');
  let pipWin = null;
  const hfPos = (() => { try { return JSON.parse(localStorage.getItem('sshweb.hostFloat')) || {}; } catch { return {}; } })();
  const saveHf = () => { try { localStorage.setItem('sshweb.hostFloat', JSON.stringify(hfPos)); } catch {} };
  if (hfPos.min) hostFloat.classList.add('min');
  // 收起时按钮是「+」(展开)，展开时是「–」(收起)：收起了还显示「–」容易以为点了会再缩小。
  // 用线条图标 (文字的「–」「×」字形偏下，和标题、「自动」对不齐)
  const svgIc = (d) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const syncMinBtn = () => {
    const b = hostFloat.querySelector('[data-a=min]'), min = hostFloat.classList.contains('min');
    b.innerHTML = svgIc(min ? '<path d="M5 12h14"/><path d="M12 5v14"/>' : '<path d="M5 12h14"/>');
    b.title = min ? '展开' : '收起';
    b.setAttribute('aria-label', b.title);
  };
  syncMinBtn();
  // 电脑默认开，手机默认关
  let hfOn = (() => { try { const v = localStorage.getItem('sshweb.hfOn'); return isTouch ? v === '1' : v !== '0'; } catch { return !isTouch; } })();
  const btnFloatM = $('#btnFloatM'); // 开关在「⋯ 更多」菜单里 (电脑、手机一样)
  const toggleHf = () => {
    hfOn = !hfOn;
    try { localStorage.setItem('sshweb.hfOn', hfOn ? '1' : '0'); } catch {}
    updateHostFloat();
    syncPip(true); // 关掉时悬浮窗也一起关；钉住着重新打开时 (点了菜单，浏览器也能开) 悬浮窗回来
  };
  btnFloatM.addEventListener('click', toggleHf);
  const pipOk = 'documentPictureInPicture' in window;
  // 📌 钉住到电脑桌面 (只给电脑：手机浏览器不支持，手机上的状态卡片也放不下)，每台设备各自记住，再点一次取消：
  // - 桌面端 (SSH-WEB.Desktop)：悬浮窗是它自己开的窗口，随时能开 (documentPictureInPicture.sshwebAuto)。
  //   软件在前台时只显示软件里的卡片；最小化、切到别的软件 (sshwebBackground) 时换成电脑桌面上的悬浮窗，回来再换回软件里的
  // - 浏览器：悬浮窗 (文档画中画) 只能在点击 / 按键时打开，到了后台再开是开不了的：点钉住马上打开、一直开着；
  //   刷新网页后第一次点击 / 按键时自动再打开
  // 自己关掉悬浮窗 = 取消钉住 (以前的「自动」并进来了)
  const pipApp = pipOk && !!window.documentPictureInPicture.sshwebAuto;
  const pinBtn = hostFloat.querySelector('[data-a=pip]');
  if (!pipOk || isTouch) pinBtn.remove();
  let pinned = (() => {
    try { const v = localStorage.getItem('sshweb.pin'); return v != null ? v === '1' : localStorage.getItem('sshweb.autoPin') === '1'; } catch { return false; }
  })();
  const syncPinBtn = () => {
    pinBtn.classList.toggle('on', pinned);
    pinBtn.title = (pinned ? '已钉住：' : '钉住到桌面：')
      + (pipApp ? '最小化或切到别的软件时，状态卡片浮在电脑桌面上' : '状态卡片浮在电脑桌面上，浏览器最小化、切到别的软件时也在最上面')
      + (pinned ? '。点击取消' : '');
  };
  syncPinBtn();
  const setPinned = (v) => {
    pinned = v;
    try { localStorage.setItem('sshweb.pin', v ? '1' : '0'); localStorage.removeItem('sshweb.autoPin'); } catch {}
    syncPinBtn();
  };
  let pipClosing = false; // 是这边关的 (回到前台、取消钉住、关掉状态卡片、网页刷新)，不算自己关掉悬浮窗
  function closePip() {
    if (!pipWin) return;
    pipClosing = true;
    try { pipWin.close(); } catch {}
  }
  const appInBg = () => !!window.documentPictureInPicture?.sshwebBackground;
  // 悬浮窗该不该开着。gesture：这是一次点击 / 按键 (浏览器只有这时能打开)
  function syncPip(gesture) {
    if (!pipOk || isTouch) return;
    if (!pinned || !hfOn || !active) { closePip(); return; }
    if (pipApp) { if (!appInBg()) closePip(); else if (!pipWin) openStatusPip(true); }
    else if (gesture && !pipWin) openStatusPip(true);
  }
  if (pipApp) window.documentPictureInPicture.addEventListener?.('backgroundchange', () => syncPip(false));
  const tryPin = (e) => {
    if (pipApp || !pinned || pipWin) return;
    if (e.type === 'keydown' && (e.key === 'Escape' || e.repeat)) return; // 浏览器不把 Esc 算作用户操作，打不开
    if (e.target?.closest?.('#hostFloat [data-a=pip]')) return; // 点的就是钉住按钮：交给它 (这一下是取消钉住)
    syncPip(true);
  };
  window.addEventListener('pointerdown', tryPin, true);
  window.addEventListener('keydown', tryPin, true);
  window.addEventListener('pagehide', () => { pipClosing = true; }); // 网页刷新 / 关掉：浏览器把悬浮窗一起关，不算取消钉住

  // 位置用「离 main 右边 / 上边的距离」保存，窗口大小变了也贴着右上角；超出范围时收回来
  function placeHostFloat() {
    const main = hostFloat.parentElement;
    const top0 = $('#tabbar').offsetHeight;
    const maxR = Math.max(0, main.clientWidth - hostFloat.offsetWidth);
    const maxT = Math.max(top0, main.clientHeight - hostFloat.offsetHeight);
    let r = Math.min(Math.max(0, hfPos.r ?? 12), maxR);
    let t = Math.min(Math.max(top0, hfPos.t ?? top0 + 8), maxT);
    // 电脑上开着 SFTP 文件面板 (终端右边)：卡片在它上面会挡住面板，让到面板左边；放不下就挪到面板的按钮下面。
    // 只是这时候让开，记的位置不变，面板关了就回去 (手机上开着面板时卡片藏起来，见 style.css)
    const panel = !isTouch && active?.sftp?.open && $('.sftp', active.el);
    if (panel && panel.offsetWidth) {
      const mr = main.getBoundingClientRect(), pr = panel.getBoundingClientRect();
      const pw = mr.right - pr.left;
      if (r < pw) {
        if (pw + 8 <= maxR) r = pw + 8;
        else t = Math.min(Math.max(t, [...panel.querySelectorAll('.sftp-bar')].pop().getBoundingClientRect().bottom - mr.top + 8), maxT);
      }
    }
    hostFloat.style.right = r + 'px';
    hostFloat.style.top = t + 'px';
  }

  function updateHostFloat() {
    btnFloatM.classList.toggle('hidden', !active);
    btnFloatM.classList.toggle('on', hfOn);
    const show = !!active && hfOn && !pipWin;
    const was = !hostFloat.classList.contains('hidden');
    hostFloat.classList.toggle('hidden', !show);
    if (show) {
      if (!was) renderDeskTabs();
      placeHostFloat();
    }
    // 标签有没有了、状态卡片开关变了：悬浮窗跟着开 / 关 (放到这一轮脚本跑完以后，下面的变量都初始化好了)
    queueMicrotask(() => syncPip(false));
  }
  new ResizeObserver(() => { if (!hostFloat.classList.contains('hidden')) { alignHfHead(); placeHostFloat(); } }).observe(hostFloat.parentElement);
  // 手机 / 平板：终端区里开着文件面板、性能监控、搜索框 (CLI 的、对话里的) 时卡片先藏起来 (.away)，关掉后回来；对话里的搜索框
  // 放左边也和卡片叠着 (窗口太窄，.cover，见 67-chat.js 的 chatFindPlace) 时电脑上也藏。卡片浮在整个终端区上面，这几个都在终端区里面，层级再高也压不过它。
  // 以前写在 style.css (main:has(...))，安卓平板 App 里旧的 WebView (Chromium 105 以前) 不认 :has，卡片照样盖在面板上
  // (项目负责人 2026-12-06「怎么安卓app有那种打开子页面被那个状态卡片挡住的问题？」，v1.87.18)。
  // 开关面板、切标签时调：sftp-panel 事件 (文件面板、性能监控、切标签，见 25-latency.js 的 updateSftpBtn)、58-term-search.js、67-chat.js
  function syncHfAway() {
    const el = active?.el;
    const away = !!el && (!!el.querySelector('.ch-find.cover:not(.hidden)') || (isTouch && !!el.querySelector('.sftp, .mon, .tsearch:not(.hidden)')));
    hostFloat.classList.toggle('away', away);
  }
  document.addEventListener('sftp-panel', () => { syncHfAway(); if (!hostFloat.classList.contains('hidden')) placeHostFloat(); }); // SFTP 面板、性能监控开关、切标签 (见 25-latency.js)

  hostFloat.addEventListener('mousedown', onStatusDown);
  hostFloat.querySelector('.hf-head').addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    e.preventDefault();
    const head = e.currentTarget;
    head.setPointerCapture(e.pointerId);
    const r0 = hostFloat.getBoundingClientRect(), main = hostFloat.parentElement.getBoundingClientRect();
    const x0 = e.clientX, y0 = e.clientY;
    const r0px = main.right - r0.right, t0px = r0.top - main.top;
    hostFloat.classList.add('dragging');
    const move = (ev) => {
      hfPos.r = r0px - (ev.clientX - x0);
      hfPos.t = t0px + (ev.clientY - y0);
      placeHostFloat();
    };
    const up = () => {
      head.removeEventListener('pointermove', move);
      head.removeEventListener('pointerup', up);
      head.removeEventListener('pointercancel', up);
      hostFloat.classList.remove('dragging');
      hfPos.r = parseFloat(hostFloat.style.right);
      hfPos.t = parseFloat(hostFloat.style.top);
      saveHf();
      if (active) focusTerm(active);
    };
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', up);
    head.addEventListener('pointercancel', up);
  });
  hostFloat.querySelector('.hf-head').addEventListener('mousedown', (e) => e.preventDefault()); // 不抢走输入框焦点
  hostFloat.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.a === 'close') { if (hfOn) toggleHf(); return; } // 关掉 (同「⋯ 更多 → 状态卡片」，记住)
    if (b.dataset.a === 'min') {
      hfPos.min = hostFloat.classList.toggle('min');
      syncMinBtn();
      saveHf();
      renderDeskTabs();
      placeHostFloat();
    } else if (b.dataset.a === 'pip') {
      setPinned(!pinned);
      if (!pinned) closePip();
      else if (!pipApp) openStatusPip();
      else {
        syncPip(false);
        if (active) fontToast(active, '已钉住：最小化或切到别的软件时，状态卡片浮在电脑桌面上', 3000);
      }
    }
  });

  // 钉住到桌面的悬浮窗：和网页里的卡片一个样子 (标题栏 + 卡片)，样式直接引用同一个 style.css
  let pipOpening = false;
  async function openStatusPip(auto) {
    if (pipWin) return pipWin.focus();
    if (pipOpening) return;
    pipOpening = true;
    let w;
    try {
      // disallowReturnToOpener：不显示 Chrome 自带的「返回标签页」按钮 (点了会关掉悬浮窗)，用自己的「↩ 回到 SSH-WEB」代替
      w = await window.documentPictureInPicture.requestWindow({ width: 300, height: 170, disallowReturnToOpener: true });
    } catch (e) {
      if (!auto) alert('无法打开悬浮窗：' + e.message); // 自动打开失败不打扰，下次操作再试
      return;
    } finally {
      pipOpening = false;
    }
    pipWin = w;
    const d = w.document;
    d.title = '主机状态 - SSH-WEB';
    const link = d.createElement('link');
    link.rel = 'stylesheet';
    link.href = new URL('style.css', location.href).href;
    d.head.appendChild(link);
    syncPipTheme();
    // 桌面端的悬浮窗没有系统的标题栏 (pip-app)：按住这条标题栏拖动，右边自己放一个关闭按钮
    d.body.className = 'pip-body' + (pipApp ? ' pip-app' : '');
    d.body.innerHTML = '<div class="hf-head pip-head"><span class="hf-title">主机状态</span>'
      + `<button data-a="back" title="${pipApp ? '切回 SSH-WEB' : '切回 SSH-WEB 网页，悬浮窗继续留着'}">↩ 回到 SSH-WEB</button>`
      + (pipApp ? `<button data-a="close" title="关掉悬浮窗 (取消钉住)" aria-label="关闭">${svgIc('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>')}</button>` : '')
      + '</div><div class="dp-tabs"></div>';
    // 点卡片：切到那个标签并把 SSH-WEB 切到前面 (桌面端回到前台后悬浮窗自己收起，浏览器里悬浮窗继续留着)
    d.addEventListener('mousedown', (e) => {
      if (e.target.closest('[data-a=close]')) { e.preventDefault(); w.close(); return; }
      if (e.target.closest('[data-a=back]') || e.target.closest('.dp-tab')) { onStatusDown(e); window.focus(); }
    });
    // 焦点在小窗口上也算网页在前台 (不推送)，在小窗口上操作也算有人在
    w.addEventListener('focus', reportWatching);
    w.addEventListener('blur', reportWatching);
    for (const ev of ['pointerdown', 'pointermove', 'keydown', 'wheel']) w.addEventListener(ev, onAct, { capture: true, passive: true });
    w.addEventListener('pagehide', () => {
      if (pipWin !== w) return;
      pipWin = null;
      setTimeout(reportWatching);
      if (!pipClosing) setPinned(false); // 自己关掉悬浮窗 (点了 ✕) = 取消钉住
      pipClosing = false;
      updateHostFloat();
    });
    updateHostFloat();
    renderDeskTabs();
  }
  // 标题栏最右边的按钮和第一行最右边的卡片右边对齐 (卡片自动换行，第一行通常到不了最右边)：网页里悬浮窗的「–」
  function firstRowGap(box) {
    const cards = box.children;
    if (!cards.length) return 0;
    const top = cards[0].offsetTop;
    let right = 0;
    for (const c of cards) if (c.offsetTop === top) right = Math.max(right, c.getBoundingClientRect().right);
    return Math.max(0, Math.round(box.getBoundingClientRect().right - right));
  }
  function alignHfHead() {
    const head = hostFloat.querySelector('.hf-head');
    head.style.paddingRight = '';
    // 手机上卡片常常一排只放得下一张，对齐到第一排会把「–」拉到中间：不对齐，贴着右边
    if (isTouch || hostFloat.classList.contains('hidden') || hostFloat.classList.contains('min')) return;
    // 悬浮窗宽度按内容撑开：卡片撑的宽度才对齐；只有一两张卡片时宽度由标题栏撑，加宽标题栏只会把整个窗口撑宽，保持原样
    const w0 = hostFloat.offsetWidth;
    const base = parseFloat(getComputedStyle(head).paddingRight);
    const pad = firstRowGap(hfTabs);
    if (pad <= base) return;
    head.style.paddingRight = pad + 'px';
    if (hostFloat.offsetWidth > w0) head.style.paddingRight = '';
  }
  function syncPipTheme() {
    if (!pipWin) return;
    const t = document.documentElement.dataset.theme;
    if (t) pipWin.document.documentElement.dataset.theme = t;
    else delete pipWin.document.documentElement.dataset.theme;
  }

  // 按住上下拖动的通用处理：onMove(鼠标相对按下时的位移 dy)，requestAnimationFrame 节流，松开后保存
  function dragY(e, onMove) {
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    deskBar.classList.add('dragging');
    document.body.classList.add('no-select');
    const y0 = e.clientY;
    let y = y0, raf = 0;
    const update = () => { raf = 0; onMove(y - y0); };
    const move = (ev) => {
      y = ev.clientY;
      if (!raf) raf = requestAnimationFrame(update);
    };
    const up = () => {
      if (raf) { cancelAnimationFrame(raf); update(); }
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      deskBar.classList.remove('dragging');
      document.body.classList.remove('no-select');
      saveDeskPos();
      dInput.focus();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  // 按比例设置浮动位置 (像素)，超出范围时停在边界，不记住超出的值
  function setLiftPx(px) {
    const h = deskBar.parentElement.clientHeight;
    const own = active?.remoteId; // 记到这个标签上，同时作为共用位置 (没拖过的标签用)
    deskLift = Math.max(0, px) / h;
    if (own) floatLift[active.remoteId] = deskLift;
    applyDeskPos();
    deskLift = deskLiftPx() / h;
    if (own) floatLift[active.remoteId] = deskLift;
  }

  // 拖左边的把手上下调整位置
  $('#dGrip').addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || deskMode === 'bottom') return;
    const lift0 = deskLiftPx();
    dragY(e, (dy) => setLiftPx(lift0 - dy));
  });

  // 拖上边缘调整输入框高度 (最低高度，字多了照样自动变高)，往上拖变高，下边缘 / 浮动位置不动；双击恢复默认
  // 最低 / 默认 40px = 一行；右边的按钮和输入框设定的高度一样高 (最高 60px，见 style.css)
  // (以前默认 60px 存在 sshweb.deskMinH 里：拖高过的 (> 60) 保留，60 当作没设置过，改用新默认)
  // 底部模式：所有标签 (主机) 共用一个高度 (deskHDef)，在哪个标签拖、双击都一起变 (项目负责人「所有的主机的输入框的高度是一样的，但是输入框模式可以有不同」)；
  // 浮动模式：每个标签各记各的 (floatH，按会话 ID；第一次浮动显示时先记下共用的那个)，只改这个标签 (项目负责人 2026-11-24「浮动模式下，不同的标签的输入框位置、高度单独自己的标签记忆」)
  // (v1.85.26 以前每个标签各记一份、不分模式，存在 sshweb.deskHs 里，不再用，saveDeskPos 时删掉)
  const DESK_MIN_H = 40;
  let deskHDef = (() => {
    try {
      const v = parseInt(localStorage.getItem('sshweb.deskH'), 10);
      if (v) return Math.max(DESK_MIN_H, v);
      const old = parseInt(localStorage.getItem('sshweb.deskMinH'), 10);
      return old > 60 ? old : DESK_MIN_H;
    } catch { return DESK_MIN_H; }
  })();
  let deskMinH = deskHDef;
  // 现在这个标签该用的高度：浮动 = 它自己的 (还没记过就先记下共用的)，底部 = 共用的
  function deskHFor() {
    const id = active?.remoteId;
    if (deskMode !== 'float' || !id) return deskHDef;
    if (!(floatH[id] >= DESK_MIN_H)) { floatH[id] = deskHDef; saveDeskPos(); }
    return floatH[id];
  }
  // 切标签、换模式后：换成该用的高度
  function syncDeskH() {
    const h = deskHFor();
    if (h === deskMinH) return;
    deskMinH = h;
    applyMinH();
  }
  // 拖 / 双击改高度：浮动只改这个标签的，底部改共用的
  function putDeskH(h) {
    const id = active?.remoteId;
    if (deskMode === 'float' && id) floatH[id] = h;
    else deskHDef = h;
    deskMinH = h;
  }

  function setMinHStyle() {
    dInput.style.minHeight = deskMinH + 'px';
    dInput.style.maxHeight = `max(40vh, ${deskMinH}px)`;
    deskBar.style.setProperty('--desk-h', deskMinH + 'px');
  }
  function applyMinH() {
    setMinHStyle();
    autosizeDesk();
  }
  setMinHStyle();

  function setMinH(h) {
    // 最高到 main 的一半
    const main = deskBar.parentElement.clientHeight;
    let max = Math.round(main * 0.5);
    putDeskH(Math.round(Math.max(DESK_MIN_H, Math.min(h, max))));
    applyMinH();
  }

  $('#dResize').addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const h0 = dInput.offsetHeight;
    dragY(e, (dy) => setMinH(h0 - dy));
  });
  $('#dResize').addEventListener('dblclick', () => {
    putDeskH(DESK_MIN_H);
    applyMinH();
    saveDeskPos();
    dInput.focus();
  });

  function setDeskOn(on) {
    deskOn = on;
    if (!on && cmdMode) setCmdMode(false);
    try { localStorage.setItem('sshweb.deskInput', on ? '1' : '0'); } catch {}
    updateMobileBar();
    if (active) focusTerm(active);
  }

