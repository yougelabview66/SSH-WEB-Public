'use strict';
// 新建的主机排在它那一组的最后 (v1.85.77)。以前新建的没有顺序号，没排过序的按名字排：
// 名字靠前的新主机会插到中间 (项目负责人「新建一个主机，他在倒数第二的位置，不是在最后一个位置的」)
const { BASE, ok, wait, run, launch, post } = require('./helpers');

run(async () => {
  // 模拟以前就有、从没拖过排序的主机 (没有顺序号，按名字排)
  await post('/api/hosts', { name: 'beta', host: '10.0.0.2', port: 22, username: 'u', password: 'x' });
  await post('/api/hosts', { name: 'delta', host: '10.0.0.4', port: 22, username: 'u', password: 'x' });
  await post('/api/hosts', { name: 'g-one', host: '10.0.1.1', port: 22, username: 'u', password: 'x', group: 'G' });
  const browser = await launch();
  const p = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('dialog', (d) => { errors.push('不该弹框: ' + d.message()); d.dismiss().catch(() => {}); });
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not(.hidden)'); await p.waitForSelector('.host');
  const shown = () => p.evaluate(() => [...document.querySelectorAll('#hostList .host .name')].map((e) => e.textContent).join(','));
  const add = async (name, group = '', connect = false) => {
    await p.click('#btnNew'); await wait(300);
    await p.fill('#hostForm [name=name]', name); await p.fill('#hostForm [name=group]', group);
    await p.fill('#hostForm [name=host]', '127.0.0.1'); await p.fill('#hostForm [name=port]', '1');
    await p.fill('#hostForm [name=username]', 'u'); await p.fill('#hostForm [name=password]', 'x');
    await p.click(connect ? '#hostForm button[type=submit]' : '#btnSaveOnly'); await wait(800);
  };

  // 1. 从没拖过：新建 alpha (名字排在最前面) → 排在最后，不是按名字插到最前面
  await add('alpha');
  ok(await shown() === 'beta,delta,alpha,g-one', '从没拖过排序时新建：排在没分组那一组的最后: ' + await shown());

  // 2. 项目负责人碰到的：上次拖完以后又加了一台 (没有顺序号，zulu)，再新建 mike → mike 在最后，不是倒数第二
  await post('/api/hosts', { name: 'zulu', host: '10.0.0.26', port: 22, username: 'u', password: 'x' });
  await p.reload(); await p.waitForSelector('.host');
  ok(await shown() === 'beta,delta,alpha,zulu,g-one', '没顺序号的 zulu 排在排过序的后面: ' + await shown());
  await add('mike');
  ok(await shown() === 'beta,delta,alpha,zulu,mike,g-one', '再新建 mike：排在 zulu 后面，是最后一个: ' + await shown());

  // 3. 新建在别的分组里：排在那一组的最后；「连接」(保存并连接) 也一样
  await add('a-two', 'G');
  await add('a-three', 'G', true);
  ok(await shown() === 'beta,delta,alpha,zulu,mike,g-one,a-two,a-three', '分组 G 里新建 (只保存 / 保存并连接)：都排在 G 的最后: ' + await shown());

  // 4. 编辑 (改名) 不动位置；刷新以后顺序还在 (存在服务器上)
  if (await p.isHidden('#sidebar')) { await p.click('#btnToggle'); await wait(300); }
  const row = p.locator('.host', { hasText: 'alpha' }).first();
  await row.hover(); await row.locator('[data-op=edit]').click(); await wait(300);
  await p.fill('#hostForm [name=name]', 'aaa'); await p.click('#btnSaveOnly'); await wait(800);
  ok(await shown() === 'beta,delta,aaa,zulu,mike,g-one,a-two,a-three', '改名不动位置: ' + await shown());
  const p2 = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  await p2.goto(BASE + '/'); await p2.waitForSelector('.host');
  const s2 = await p2.evaluate(() => [...document.querySelectorAll('#hostList .host .name')].map((e) => e.textContent).join(','));
  ok(s2 === 'beta,delta,aaa,zulu,mike,g-one,a-two,a-three', '另开一个网页：顺序一样 (存在服务器上): ' + s2);
  ok(errors.length === 0, '无页面错误 ' + errors.join('; '));
  await browser.close();
});
