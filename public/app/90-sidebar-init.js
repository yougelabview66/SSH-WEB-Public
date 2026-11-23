  // ------------------------------------------------------------ 侧边栏
  const mobile = () => window.innerWidth <= 760;
  function setSidebar(open) {
    if (mobile()) app.classList.toggle('side-open', open);
    else app.classList.toggle('side-closed', !open);
    setTimeout(() => active && active.fit.fit(), 50);
  }
  const sidebarOpen = () => (mobile() ? app.classList.contains('side-open') : !app.classList.contains('side-closed'));
  $('#btnToggle').addEventListener('click', () => setSidebar(!sidebarOpen()));
  $('#btnSideClose').addEventListener('click', () => { setSidebar(false); if (active) focusTerm(active); });
  function closeSidebarOnMobile() { if (mobile()) app.classList.remove('side-open'); }
  $('#terms').addEventListener('click', closeSidebarOnMobile);
  // 打开网页时侧边栏默认收起 (项目负责人 2026-11-23：平常看的是终端，要选主机再点 ☰)；手机上本来就是收起的抽屉。
  // 不记上次开没开：每次打开网页都是收起的。localStorage 里 sshweb.sideOpenAtStart = '1' 时照旧展开
  // (给老测试用：它们直接点侧边栏里的主机，终端列数也是按侧边栏开着算的，见 test/helpers.js 的 keepSide)
  let sideAtStart = false;
  try { sideAtStart = localStorage.getItem('sshweb.sideOpenAtStart') === '1'; } catch {}
  if (!sideAtStart) app.classList.add('side-closed');
  $('#btnNewEmpty').addEventListener('click', () => openModal(null));

  applyTheme();
  renderKeyBar();
  setFontSize(fontSize, false);
  initPush();
  init().catch((e) => alert('初始化失败: ' + e.message));
