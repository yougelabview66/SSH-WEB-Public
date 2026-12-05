'use strict';
// 版本号：package.json 和 package-lock.json 要一样，网页上显示的、app.js / style.css 后面带的 ?v= 都是 package.json 的；
// xterm 的 ?v= 是 xterm 自己的版本号；网页文件压缩 (gzip) 发送 (v1.87.4)
// (只改了 package-lock.json 的话，网页一直显示旧版本，浏览器还会继续用缓存里的旧 app.js)
const { BASE, ok } = require('./helpers');
const pkg = require('../package.json'), lock = require('../package-lock.json');

(async () => {
  ok(pkg.version === lock.version && pkg.version === lock.packages[''].version, `package.json (${pkg.version}) 和 package-lock.json (${lock.version} / ${lock.packages[''].version}) 版本一样`);
  const html = await (await fetch(BASE + '/')).text();
  ok(html.includes(`content="${pkg.version}"`) && html.includes(`/app.js?v=${pkg.version}`) && html.includes(`/style.css?v=${pkg.version}`), `首页的版本号和 app.js / style.css 的 ?v= 都是 ${pkg.version}`);
  // 压缩 (v1.87.4)：浏览器说收 gzip 的，网页、app.js、style.css、xterm 都压过再发，解开和原样的一模一样；不收的原样发。
  // xterm 网址里的 ?v= 是 xterm 自己的版本号 (SSH-WEB 更新了、xterm 没变就不用再下)
  const http = require('http'), zlib = require('zlib');
  const get = (u, headers = {}) => new Promise((ok2, no) => http.get(BASE + u, { headers }, (r) => {
    const parts = []; r.on('data', (d) => parts.push(d)); r.on('end', () => ok2({ status: r.statusCode, h: r.headers, body: Buffer.concat(parts) }));
  }).on('error', no));
  const xv = ['xterm', 'addon-fit', 'addon-web-links', 'addon-webgl'].map((n) => require(`../node_modules/@xterm/${n}/package.json`).version).join('-');
  ok(html.includes(`/vendor/xterm/lib/xterm.js?v=${xv}`) && html.includes(`/vendor/addon-webgl/lib/addon-webgl.js?v=${xv}`) && html.includes(`/vendor/xterm/css/xterm.css?v=${xv}`)
    && !/\/vendor\/[^"]*\?v=\d+\.\d+\.\d+"/.test(html.replace(new RegExp(xv.replace(/\./g, '\\.'), 'g'), '')),
    `xterm 的 ?v= 是 xterm 自己的版本号 (${xv})，不是 SSH-WEB 的`);
  for (const u of ['/', `/app.js?v=${pkg.version}`, `/style.css?v=${pkg.version}`, `/vendor/xterm/lib/xterm.js?v=${xv}`, `/vendor/addon-webgl/lib/addon-webgl.js?v=${xv}`, `/vendor/xterm/css/xterm.css?v=${xv}`]) {
    const raw = await get(u), gz = await get(u, { 'Accept-Encoding': 'gzip, deflate, br' });
    let same = false;
    try { same = zlib.gunzipSync(gz.body).equals(raw.body); } catch {}
    const imm = u === '/' ? /no-cache/.test(gz.h['cache-control'] || '') : /immutable/.test(gz.h['cache-control'] || '');
    ok(raw.status === 200 && gz.status === 200 && !raw.h['content-encoding'] && gz.h['content-encoding'] === 'gzip' && /accept-encoding/i.test(gz.h.vary || '')
      && same && gz.body.length < raw.body.length * 0.45 && imm && gz.h['content-type'] && gz.h['content-type'].split(';')[0] === raw.h['content-type'].split(';')[0],
      `${u}：收 gzip 的压过再发 (${raw.body.length} → ${gz.body.length} 字节)，解开一样，不收的原样发，缓存方式不变: ${JSON.stringify({ ce: gz.h['content-encoding'], vary: gz.h.vary, cc: gz.h['cache-control'], ct: [raw.h['content-type'], gz.h['content-type']], same })}`);
    if (u === '/') {
      const again = await get(u, { 'Accept-Encoding': 'gzip', 'If-None-Match': gz.h.etag });
      ok(gz.h.etag && again.status === 304, `首页没变时回 304 (不用再下): ${JSON.stringify({ etag: gz.h.etag, status: again.status })}`);
    }
  }
  // 压缩的那条路不能借 .. 读到 xterm 目录外面的文件 (这里的 package.json 是 SSH-WEB 自己的)
  const esc = await get('/vendor/xterm/..%2f..%2f..%2fpackage.json', { 'Accept-Encoding': 'gzip' });
  let escBody = esc.body.toString();
  try { escBody = zlib.gunzipSync(esc.body).toString(); } catch {}
  ok(!escBody.includes('"name": "ssh-web"') && !escBody.includes(`"version": "${pkg.version}"`), `压缩的那条路读不到 xterm 目录外的文件: ${esc.status}`);
  process.exit();
})().catch((e) => { console.error(e); process.exit(1); });
