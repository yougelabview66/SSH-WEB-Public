  // ------------------------------------------------------------ 标签拖动排序
  // 鼠标：按住拖动超过 5px 开始；触屏：长按 350ms 开始 (避免和左右滑动标签栏冲突)
  const tabsEl = $('#tabs');
  let drag = null;

  function beginDrag() {
    if (!drag) return;
    drag.started = true;
    drag.tab.classList.add('dragging');
    tabsEl.classList.add('drag-active');
    if (drag.touch) navigator.vibrate?.(15);
  }

  function moveDrag(x) {
    const tabs = [...tabsEl.children];
    const i = tabs.indexOf(drag.tab);
    const prev = tabs[i - 1];
    const next = tabs[i + 1];
    const mid = (el) => { const r = el.getBoundingClientRect(); return r.left + r.width / 2; };
    if (prev && x < mid(prev)) tabsEl.insertBefore(drag.tab, prev);
    else if (next && x > mid(next)) tabsEl.insertBefore(drag.tab, next.nextSibling);
    // 拖到边缘时自动滚动标签栏
    const r = tabsEl.getBoundingClientRect();
    if (x < r.left + 30) tabsEl.scrollLeft -= 12;
    else if (x > r.right - 30) tabsEl.scrollLeft += 12;
  }

  // e：松开 (pointerup) 时传进来；滑动标签栏、取消 (pointercancel) 时没有或不是 pointerup
  function endDrag(e) {
    if (!drag) return;
    clearTimeout(drag.timer);
    const d = drag;
    drag = null;
    if (d.started) {
      d.tab.classList.remove('dragging');
      tabsEl.classList.remove('drag-active');
    }
    // 拖动换了位置：只是排顺序，不切到拖的这个标签 (项目负责人「我可能只是换标签位置，不是切换标签」，v1.85.61；
    // 以前拖完会切过去)。松开后浏览器还会补一个 click，也不切 (见 10-session.js 的 skipClickAt)
    if (d.started && [...tabsEl.children].indexOf(d.tab) !== d.i0) {
      const order = [...tabsEl.children]; // sessions 顺序与界面保持一致
      sessions.sort((a, b) => order.indexOf(a.tab) - order.indexOf(b.tab));
      saveTabOrder();
      d.s.skipClickAt = Date.now();
      return;
    }
    // 没换位置 (按下又松开，或者手抖挪了几像素又回到原处)：算点了这个标签，松开时就切过去，不等 click。
    // 按住的这一下里标签被挤走了 (左边的标签冒出 / 去掉 🔔、当前标签变粗体变宽，后面的都跟着平移)，松开时鼠标已经不在它上面，
    // 浏览器就不发 click，以前点了没反应、要再点一次 (v1.85.60)。
    // 触屏也一样 (v1.85.65)：手指在标签栏上滑动的，挪过 8px 时已经结束 (见 pointermove)、浏览器自己滚了 (pointercancel)，走不到这里
    if (e?.type === 'pointerup') {
      activate(d.s);
      d.s.skipClickAt = Date.now();
    }
  }

  tabsEl.addEventListener('pointerdown', (e) => {
    const tab = e.target.closest('.tab');
    if (!tab || e.target.closest('.x') || e.button > 0) return;
    const s = sessions.find((x) => x.tab === tab);
    if (!s) return;
    drag = { s, tab, startX: e.clientX, startY: e.clientY, started: false, touch: e.pointerType !== 'mouse', i0: [...tabsEl.children].indexOf(tab) }; // i0：按下时排第几 (松开时看换没换位置)
    if (drag.touch) drag.timer = setTimeout(beginDrag, 350);
  });
  // 电脑上按下标签时焦点不离开输入框 / 终端 (同 ‹ › ▾ 按钮)，切过去以后焦点照旧放到新标签的输入框 (见 17-tabs.js 的 activate)。
  // 以前按下的那一刻焦点先离开输入框：Windows 桌面端 (Electron) 上打完字点标签偶尔第一下没反应 (Edge 里没遇到)，
  // 怀疑是焦点离开正在用中文输入法的输入框时，输入法收尾把这一下点击干扰了 (v1.85.62，没确认)。
  // 手机不管：点标签时收起键盘照旧
  tabsEl.addEventListener('mousedown', (e) => { if (!isTouch && e.button === 0 && e.target.closest('.tab')) e.preventDefault(); });
  window.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.started) {
      const moved = Math.max(Math.abs(e.clientX - drag.startX), Math.abs(e.clientY - drag.startY));
      if (drag.touch) {
        if (moved > 8) endDrag(); // 长按前就移动了 = 在滑动标签栏
        return;
      }
      if (moved < 5) return;
      beginDrag();
    }
    moveDrag(e.clientX);
  });
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);
  // 触屏拖动时阻止页面 / 标签栏滚动
  tabsEl.addEventListener('touchmove', (e) => { if (drag && drag.started) e.preventDefault(); }, { passive: false });
  tabsEl.addEventListener('contextmenu', (e) => { if (e.target.closest('.tab')) e.preventDefault(); });

  // 手机 / 平板：抬起手指就切到点的标签 (同上面鼠标松开)，不等 click。标签栏照旧是浏览器自己滑 (带惯性)：
  // 惯性还在滚时点标签，浏览器只拿这一下停住滚动、不发 click，以前点了切不过去 (项目负责人「滑动主机标签之后里面点击主机标签也是切换不过去的」)。
  // 1.85.63~64 试过网页自己跟着手指滑、自己做惯性，项目负责人要回原来的滚动效果 (v1.85.65)。
  // iPhone 上惯性滚动中按下 / 抬起，可能只报 touch 事件、不报 pointer 事件：touch 事件也认 (pointer 事件先到就已经记下了，这里不重复)。
  // 挪过 8px 是在滑，不算点；抬起时谁先到都算一次 (endDrag 里只处理一次)
  tabsEl.addEventListener('touchstart', (e) => {
    if (drag || e.touches.length > 1) return;
    const t = e.changedTouches[0], tab = e.target.closest?.('.tab');
    if (!t || !tab || e.target.closest('.x')) return;
    const s = sessions.find((x) => x.tab === tab);
    if (s) drag = { s, tab, startX: t.clientX, startY: t.clientY, started: false, touch: true, i0: [...tabsEl.children].indexOf(tab) };
  }, { passive: true });
  tabsEl.addEventListener('touchmove', (e) => {
    const t = e.changedTouches[0];
    if (drag && drag.touch && !drag.started && t && Math.max(Math.abs(t.clientX - drag.startX), Math.abs(t.clientY - drag.startY)) > 8) endDrag();
  }, { passive: true });
  tabsEl.addEventListener('touchend', () => { if (drag && drag.touch) endDrag({ type: 'pointerup' }); }, { passive: true });
  tabsEl.addEventListener('touchcancel', () => { if (drag && drag.touch) endDrag(); }, { passive: true });

  // 按界面上的顺序排列的标签
  const tabOrder = () => [...tabsEl.querySelectorAll('.tab')].map((el) => sessions.find((x) => x.tab === el)).filter(Boolean);

  // ------------------------------------------------------------ 标签多到放不下
  // 不显示滚动条 (电脑上的滚动条会把标签压矮)；还有更多的那一边渐隐，电脑上两边有 ‹ › 箭头，
  // 滚轮上下滚也能左右翻；▾ 列出全部标签
  const tabsL = $('#tabsL'), tabsR = $('#tabsR'), btnTabList = $('#btnTabList'), tabListPop = $('#tabListPop');
  let overflowRaf = 0, revealPending = false;
  function updateTabsOverflow() {
    overflowRaf = 0;
    // 箭头 / ▾ 自己也占地方：按不算它们时放不放得下来判断，免得它们一出一收来回跳
    const extra = [tabsL, tabsR, btnTabList].reduce((w, b) => w + (b.classList.contains('hidden') ? 0 : b.offsetWidth), 0);
    const sw = tabsEl.scrollWidth, cw = tabsEl.clientWidth, x = tabsEl.scrollLeft;
    const over = sw > cw + extra + 1;
    const was = !btnTabList.classList.contains('hidden');
    tabsL.classList.toggle('hidden', !over || isTouch);
    tabsR.classList.toggle('hidden', !over || isTouch);
    btnTabList.classList.toggle('hidden', !over);
    // 标签增删 / 改名 (连上后标题加上 -N 会变宽)、箭头出现 / 消失改变了宽度：当前标签重新滚进视野；用户自己滚动时不管
    if ((over !== was || revealPending) && active && !drag) revealTab(active.tab); // 拖动排序时不拉回
    revealPending = false;
    if (!over && !tabListPop.classList.contains('hidden')) closeTabList();
    const l = over && x > 1, r = over && x + tabsEl.clientWidth < sw - 1;
    tabsEl.classList.toggle('more-l', l);
    tabsEl.classList.toggle('more-r', r);
    tabsL.disabled = !l;
    tabsR.disabled = !r;
  }
  // 把标签滚进视野，并且不停在两边渐隐的地方
  // 两边留出渐隐的宽度 (第一个 / 最后一个标签那一头没有渐隐，不用留)；标签栏太窄 (手机) 放不下留边时不留，再放不下就左边对齐
  function revealTab(tab) {
    if (!tab.isConnected) return;
    const r = tab.getBoundingClientRect(), c = tabsEl.getBoundingClientRect(), cw = tabsEl.clientWidth, x = tabsEl.scrollLeft;
    let left = r.left - c.left + x, right = left + r.width;
    if (right - left + 64 <= cw) {
      if (tab.previousElementSibling) left -= 32;
      if (tab.nextElementSibling) right += 32;
    }
    // 取整：标签的位置带小数，浏览器把 scrollLeft 舍成整数，右边对齐时舍掉的那点会把标签右边缘切掉不到 1px (停在渐隐上)
    if (left < x || right - left > cw) tabsEl.scrollLeft = Math.floor(left);
    else if (right > x + cw) tabsEl.scrollLeft = Math.ceil(right - cw);
  }
  const queueOverflow = (reveal) => {
    if (reveal === true) revealPending = true;
    if (!overflowRaf) overflowRaf = requestAnimationFrame(updateTabsOverflow);
  };
  tabsEl.addEventListener('scroll', queueOverflow, { passive: true });
  new ResizeObserver(() => queueOverflow(true)).observe(tabsEl);
  new MutationObserver(() => queueOverflow(true)).observe(tabsEl, { childList: true, subtree: true, characterData: true });

  tabsEl.addEventListener('wheel', (e) => {
    if (tabsEl.scrollWidth <= tabsEl.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return; // 触控板左右滑照常
    e.preventDefault();
    tabsEl.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 20 : 1);
  }, { passive: false });
  for (const [b, dir] of [[tabsL, -1], [tabsR, 1]]) {
    b.addEventListener('mousedown', (e) => e.preventDefault()); // 不抢走输入框焦点
    b.addEventListener('click', () => tabsEl.scrollBy({ left: dir * tabsEl.clientWidth * 0.7, behavior: 'smooth' }));
  }

  function renderTabList() {
    const html = tabOrder().map((x, i) => {
      const [st, cls] = !x.sid ? ['未连接', 'off'] : x.srvState ? [x.srvState.label, x.srvState.cls] : ['空闲', 'idle'];
      return `<div class="dp-tab${x === active ? ' cur' : ''}" data-k="${i}">
        <span class="${$('.dot', x.tab).className}"></span><span class="nm">${esc($('.title', x.tab).textContent)}</span>
        <span class="stt ${esc(cls)}">${esc(st)}</span></div>`;
    }).join('');
    if (tabListPop.innerHTML !== html) tabListPop.innerHTML = html;
    const r = btnTabList.getBoundingClientRect();
    tabListPop.style.top = r.bottom + 4 + 'px';
    tabListPop.style.right = Math.max(8, window.innerWidth - r.right) + 'px';
    tabListPop.style.maxHeight = `calc(100% - ${r.bottom + 12}px)`;
  }
  let tabListTimer = 0;
  function closeTabList() {
    tabListPop.classList.add('hidden');
    btnTabList.classList.remove('on');
    clearInterval(tabListTimer);
  }
  btnTabList.addEventListener('mousedown', (e) => e.preventDefault());
  btnTabList.addEventListener('click', () => {
    if (!tabListPop.classList.contains('hidden')) return closeTabList();
    tabListPop.classList.remove('hidden');
    btnTabList.classList.add('on');
    renderTabList();
    tabListPop.querySelector('.cur')?.scrollIntoView({ block: 'nearest' });
    tabListTimer = setInterval(renderTabList, 500); // 状态跟着变
  });
  tabListPop.addEventListener('mousedown', (e) => e.preventDefault());
  tabListPop.addEventListener('click', (e) => {
    const row = e.target.closest('.dp-tab');
    const x = row && tabOrder()[+row.dataset.k];
    closeTabList();
    if (x && x !== active) activate(x);
  });
  document.addEventListener('pointerdown', (e) => {
    if (!tabListPop.classList.contains('hidden') && !tabListPop.contains(e.target) && !btnTabList.contains(e.target)) closeTabList();
  }, true);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !tabListPop.classList.contains('hidden')) { closeTabList(); e.stopPropagation(); e.preventDefault(); }
  }, true);

  // 顶栏最右边「⋯ 更多」：不常用的按钮收在菜单里 (性能监控、端口预览)，顶栏不再变宽，标签栏留得宽 (手机上尤其)
  const btnMore = $('#btnMore'), morePop = $('#morePop');
  function closeMore() {
    morePop.classList.add('hidden');
    btnMore.classList.remove('open');
  }
  btnMore.addEventListener('mousedown', (e) => e.preventDefault()); // 不抢走输入框焦点
  btnMore.addEventListener('click', () => {
    if (!morePop.classList.contains('hidden')) return closeMore();
    const r = btnMore.getBoundingClientRect();
    morePop.style.top = r.bottom + 4 + 'px';
    morePop.style.right = Math.max(8, window.innerWidth - r.right) + 'px';
    morePop.classList.remove('hidden');
    btnMore.classList.add('open');
  });
  morePop.addEventListener('mousedown', (e) => e.preventDefault());
  morePop.addEventListener('click', (e) => { if (e.target.closest('button')) closeMore(); }); // 点了菜单项 (它自己的处理先执行) 就收起
  document.addEventListener('pointerdown', (e) => {
    if (!morePop.classList.contains('hidden') && !morePop.contains(e.target) && !btnMore.contains(e.target)) closeMore();
  }, true);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !morePop.classList.contains('hidden')) { closeMore(); e.stopPropagation(); e.preventDefault(); }
  }, true);

  // 「✏️ 命名标签」：给当前标签的「主机名-」后面换一个名字，主机名称保留。刷新、重新打开、别的设备、接着的常驻会话
  // 都用新名字 (怎么传到服务端和别的设备见 17-tabs.js 的 renameTab)。没连上也能改：先改本地，连上时会带上。
  // 输入框 16px：手机上聚焦小字输入框会把整个页面放大 (同终端搜索框、手机输入栏的做法)；打开时全选现在的名字，直接输入就替换
  $('#btnRename').addEventListener('click', () => {
    const s = active;
    if (!s) return;
    dialog('命名标签', `<label>「${esc(s.baseTitle)}-」后面显示的内容<input name="name" type="text" maxlength="100" style="font-size:16px" value="${esc(String(s.suffix || s.n))}" autocomplete="off" spellcheck="false"></label>
      <p class="muted">主机名称保留，只改它后面的部分；清空恢复按序号显示。</p>`, [
      { label: '取消', value: null, cancel: true },
      { label: '保存', value: true, cls: 'primary', submit: true },
    ], 'rename-' + s.id, (body) => {
      // 打开时全选现在的名字：直接打字就替换掉 (弹窗先聚焦输入框，下一轮再选中；iOS 上 select() 不一定生效，再设一次选区)
      const inp = body.querySelector('input[name=name]');
      setTimeout(() => { if (document.activeElement !== inp) inp.focus(); inp.select(); inp.setSelectionRange(0, inp.value.length); });
    }).then((r) => {
      if (!r.value || s.closed) return;
      renameTab(s, r.form.elements.name.value);
    });
  });

  // ------------------------------------------------------------ 标签切换快捷键
  // Alt+1~9 跳到第 N 个标签，Alt+← / Alt+↑ 上一个、Alt+→ / Alt+↓ 下一个 (循环)；按界面上的标签顺序。
  // 捕获阶段处理，不再发给终端 / 输入框；Ctrl+Tab、Ctrl+数字会被浏览器占用，所以用 Alt
  const TAB_STEP = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };
  window.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const n = /^Digit([1-9])$/.exec(e.code);
    if (!n && !TAB_STEP[e.code]) return;
    if (document.querySelector('.overlay:not(.hidden):not(.tab-away)')) return; // 弹窗打开时不切换
    const list = tabOrder();
    if (!list.length) return;
    e.preventDefault();
    e.stopPropagation();
    let target;
    if (n) target = list[n[1] - 1];
    else {
      const i = list.indexOf(active);
      target = list[(i + TAB_STEP[e.code] + list.length) % list.length];
    }
    if (target && target !== active) activate(target);
  }, true);

  // ------------------------------------------------------------ 连按两下 Alt：光标在输入框和终端之间切换 (只切换光标，两边的字都不动；CLI 模式下才有，显示着对话时没有动作)
  // 只算单独按下又松开的 Alt (Alt+1 等组合键里的 Alt 不算)；输入框隐藏时顺便打开
  let altClean = false, altLast = 0;
  window.addEventListener('keydown', (e) => {
    altClean = e.key === 'Alt' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.shiftKey;
    if (e.key !== 'Alt') altLast = 0;
  }, true);
  window.addEventListener('keyup', (e) => {
    if (e.key !== 'Alt' || !altClean) return;
    altClean = false;
    e.preventDefault(); // Windows 上单独按 Alt 会激活浏览器菜单
    const now = Date.now();
    if (now - altLast > 400) { altLast = now; return; }
    altLast = 0;
    if (isTouch || !active || document.querySelector('.overlay:not(.hidden):not(.tab-away)')) return;
    // 显示着对话时不动 (v1.86.48，项目负责人「在对话模式下双击 alt 要没有动作」；以前会换成终端、光标切过去)；换模式用 Alt+Z
    if (active.chatView) return;
    const inDesk = document.activeElement === dInput;
    if (active.scrollView) closeLocalScroll(active); // 历史视图打开时下方输入框是藏起来的：先回到实时画面，再放回输入框
    if (inDesk) { chatPeekTerm(active); active.term.focus(); termDirect = true; } // 对话显示着：先换成终端 (见 67-chat.js)
    else if (!deskOn) setDeskOn(true);
    else dInput.focus();
  }, true);
  window.addEventListener('blur', () => { altClean = false; altLast = 0; });

  // ------------------------------------------------------------ Alt+Z：在 CLI 模式和对话模式之间切换 (同「⋯ 更多 → 对话模式」，记在这台设备上)
  // (v1.86.48，项目负责人「增加快捷键 alt+z 是直接在 cli 跟对话模式切换」)。捕获阶段处理，不再发给终端 / 输入框；弹窗开着时不管
  // 0.4 秒内又来一次不算：输入法 (搜狗等) 开着时一次 Alt+Z 可能来两个 keydown，切过去马上又切回来，看着就是「切换失败又跳回之前的模式」
  // (项目负责人「alt+z 切换 cli 跟对话模式的，好像有时候会切换失败又跳回之前的模式了」，v1.86.49)
  let altZAt = 0;
  window.addEventListener('keydown', (e) => {
    if (e.code !== 'KeyZ' || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (document.querySelector('.overlay:not(.hidden):not(.tab-away)')) return;
    e.preventDefault();
    e.stopPropagation();
    const now = performance.now();
    if (e.repeat || now - altZAt < 400) return;
    altZAt = now;
    chatToggleMode();
  }, true);

