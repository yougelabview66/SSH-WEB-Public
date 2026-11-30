  // ------------------------------------------------------------ 界面打开 / 关闭的动画 (v1.86.53)
  // 项目负责人 2026-11-30「其他的界面打开关闭能否也加上动画？」「主机标签切换也能加上动画吗？还有侧边栏各种子面板，更多菜单这些」
  // (Alt+Z 换模式的淡入见 67-chat.js 的 chatSync，主机标签切换见 17-tabs.js 的 activate)。
  // 不改各处开关的代码：看 class 里 hidden 的变化 (MutationObserver，整个页面，后来才加进页面的面板也算)。
  //  - 打开 (拿掉 hidden)：加 anim-in 播一下 (淡入、往上 / 往下挪一点，0.12 ~ 0.16 秒)，看得见、点得到都和以前一样
  //  - 关闭 (加上 hidden)：照原来的样子再留 0.12 秒 (行内 display !important) 播退场的，播的时候不挡点击；逻辑上照旧当它已经关了 (hidden 在)
  // 系统设了减少动画的都不播。自动化测试的浏览器 (navigator.webdriver) 不播退场的 —— 老测试关了马上看「藏起来了没有」，
  // 留着的那 0.12 秒会当成还开着；要测退场的打开 localStorage 的 sshweb.animOut (test/anim.test.js)
  const ANIM_REDUCE = window.matchMedia('(prefers-reduced-motion: reduce)');
  const ANIM_KINDS = [
    ['.overlay', 'ov', true], // 弹窗、面板 (确认框、主机设置、历史命令、复制面板、按键设置、登录…)：背景淡入，里面的往上挪一点
    ['#morePop, #tabListPop, #latPop', 'pop', true], // 弹出菜单 (⋯ 更多、▾ 全部标签、网络延迟)：往下滑一点
    ['#hostFloat', 'card', true], // 主机状态卡片：放大一点
    ['#rightBar', 'fade', (el) => el.classList.contains('mobile')], // 右边栏：电脑上收起要让终端马上变宽，只播打开的；手机上盖在上面的两样都播
    ['.rb-pane, .tsearch', 'fade', false], // 右边栏的页签 (项目文件 / 代码改动)、搜索框：只播打开的
  ];
  function animKind(el) {
    for (const [sel, k, out] of ANIM_KINDS) if (el.matches?.(sel)) return { k, out: typeof out === 'function' ? out(el) : out };
    return null;
  }
  const animOutOn = () => { if (!navigator.webdriver) return true; try { return localStorage.getItem('sshweb.animOut') === '1'; } catch { return false; } };
  const HID = /(^|\s)hidden(\s|$)/;
  new MutationObserver((ms) => {
    if (ANIM_REDUCE.matches) return;
    const first = new Map(); // 同一批里同一个元素改了好几次：按这一批开始前的样子和现在比 (开了马上又关，没画出来过的不播)
    for (const m of ms) if (!first.has(m.target)) first.set(m.target, m.oldValue || '');
    for (const [el, old] of first) {
      const was = HID.test(old), now = el.classList.contains('hidden');
      if (was === now) continue;
      const a = animKind(el);
      if (!a) continue;
      clearTimeout(el._animT);
      if (!now) { // 打开
        el.style.removeProperty('display');
        el.classList.remove('anim-out', 'anim-in');
        el.dataset.animDisp = getComputedStyle(el).display; // 关的时候照这个样子留着
        void el.offsetWidth; // 重新开始播
        el.classList.add('anim-in', 'anim-' + a.k);
        el._animT = setTimeout(() => el.classList.remove('anim-in'), 260);
      } else if (a.out && animOutOn() && el.dataset.animDisp && el.dataset.animDisp !== 'none') { // 关闭
        el.classList.remove('anim-in');
        el.style.setProperty('display', el.dataset.animDisp, 'important');
        el.classList.add('anim-out', 'anim-' + a.k);
        el._animT = setTimeout(() => { el.classList.remove('anim-out'); el.style.removeProperty('display'); }, 140);
      } else el.classList.remove('anim-in');
    }
  }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
