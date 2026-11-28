'use strict';
// WebSocket：浏览器 <-> 后台会话。握手时校验登录和来源；消息里 connect / attach 挂载会话，之后转发按键、尺寸等
const { WebSocketServer } = require('ws');
const { MAX_SESSIONS, VERSION } = require('./config');
const auth = require('./auth');
const { Session, sessions, closedIds, saveTabs } = require('./session');
const { buildConfig, str } = require('./ssh-target');
const { eventSockets, broadcastEvent } = require('./events');

// 拒绝其他网站发起的 WebSocket 连接 (跨站 WebSocket 劫持)
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // 非浏览器客户端
  try {
    const host = new URL(origin).host;
    if (!auth.authEnabled && !auth.localHostname(host)) return false; // 没设密码：只认本机的网页 (防 DNS 重绑定，见 auth.js)
    const fwd = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    return host === req.headers.host || (fwd && host === fwd);
  } catch {
    return false;
  }
}

// 浏览器发来的 claim (要不要当使用者，见 session/size.js 的 resize)：'take' = 点了「在本机继续」；false = 只报告尺寸；
// 其他 ('auto'，老版本网页的 true) = 没有使用者时才当 —— 还没刷新的老页面不会把排版抢走
const claimOf = (c) => (c === 'take' ? true : c === false ? false : 'auto');

function attachWebSocket(server) {
  // 压缩终端输出 (文本压缩率高，手机 / 隧道上省流量、更快)；按键回显这类小帧不压缩，不增加延迟
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
    perMessageDeflate: {
      threshold: 256,
      zlibDeflateOptions: { level: 3 },
      concurrencyLimit: 4,
    },
  });

  server.on('upgrade', (req, socket, head) => {
    const reject = (code, text) => {
      socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
    };
    if (req.url.startsWith('/p/')) return; // 端口预览的 WebSocket (见 forward.js)
    socket.on('error', () => {});
    try {
      if (!req.url.startsWith('/ws') || new URL(req.url, 'http://x').pathname !== '/ws') return reject(404, 'Not Found');
      if (auth.localOnlyBlocked(req)) return reject(403, 'Forbidden'); // 没设密码只许本机 (见 auth.js)
      if (!auth.isAuthed(req)) return reject(401, 'Unauthorized');
      if (!sameOrigin(req)) return reject(403, 'Forbidden');
      const jti = auth.authEnabled ? auth.tokenOf(req)?.jti : null;
      wss.handleUpgrade(req, socket, head, (ws) => { ws.jti = jti; wss.emit('connection', ws, req); });
    } catch {
      reject(400, 'Bad Request');
    }
  });

  wss.on('connection', (ws, req) => {
    const clientIp = req.headers['cf-connecting-ip'] ||
      req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
    const sendCtl = (obj) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
    };

    // WebSocket 心跳，防止 NAS 反代 / 路由器掐断空闲连接
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', (raw, isBinary) => {
      // 网页发来什么都算它还活着 (v1.85.15)：弱网时心跳 (ping 帧) 排在一堆输出后面，网页要很久才收到、才回得了，
      // 以前 30~60 秒没回就断开它；网页自己隔 25 秒发一次心跳，收东西时还报收到多少 (ack)
      ws.isAlive = true;
      const sess = ws.session;
      if (isBinary) {
        if (sess) sess.write(raw);
        return;
      }
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      switch (msg.type) {
        case 'connect': {
          if (sess) return;
          if (sessions.size >= MAX_SESSIONS) {
            return sendCtl({ type: 'error', message: `会话数量已达上限 (${MAX_SESSIONS})，请先关闭不用的标签` });
          }
          let cfg;
          try {
            cfg = buildConfig(msg);
          } catch (e) {
            return sendCtl({ type: 'error', message: e.message });
          }
          const s = new Session(cfg, {
            title: msg.title, n: msg.n, suffix: msg.suffix, suffixNew: msg.suffixNew, histHost: msg.histHost, hostId: msg.hostId, cols: msg.cols, rows: msg.rows, clientIp, daemonId: msg.daemonId, daemonAt: msg.daemonAt,
          });
          // 序号由服务端决定：接着所有设备上同名会话的最大序号往后排 (浏览器只知道自己打开时的标签)
          let maxN = 0;
          for (const x of sessions.values()) if (x.title === s.title) maxN = Math.max(maxN, x.n);
          s.n = Math.min(maxN + 1, 999);
          // 连接时临时输入的密码 / 私钥 (主机没保存凭据，网页弹窗问的)：只在内存里，服务重启后恢复不了，不记这个标签 (见 session/index.js 的 saveTabs)
          s.typedSecret = !!(str(msg.password) || str(msg.privateKey));
          sessions.set(s.id, s);
          saveTabs();
          ws.device = str(msg.device).slice(0, 10);
          ws.pageId = str(msg.pageId).slice(0, 20);
          ws.deviceId = str(msg.deviceId).slice(0, 20);
          ws.cid = str(msg.cid).slice(0, 12); // 连接编号 (网页换连接时用来指出断开哪一条，见 Session.dropClient)
          ws.acks = msg.acks === true; // 网页会报收到多少：网速跟不上时跳过中间的画面 (见 session/index.js 的 LAG_MAX)
          s.attach(ws);
          s.setOwner(ws); // 新建会话的设备就是使用者
          if (s.cols && s.rows) ws.size = { cols: s.cols, rows: s.rows };
          s.connect();
          broadcastEvent({ type: 'session-created', session: s.info(), pageId: str(msg.pageId) });
          break;
        }
        case 'attach': {
          if (sess) return;
          const s = sessions.get(String(msg.id));
          if (!s) return sendCtl({ type: 'gone', closed: closedIds.has(String(msg.id)) }); // closed：在别的设备上关掉了 (不是服务重启)
          ws.device = str(msg.device).slice(0, 10); // 手机 / 平板 / 电脑，其他设备上提示「正在 xx 上使用」
          ws.pageId = str(msg.pageId).slice(0, 20); // 哪个页面 (断线重连还是同一个，刷新就换了)
          ws.deviceId = str(msg.deviceId).slice(0, 20); // 哪个浏览器 (刷新 / 重新打开还是同一个，见 session/size.js 的 adoptOwner)
          s.adoptOwner(ws);
          s.resize(msg.cols, msg.rows, ws, claimOf(msg.claim));
          ws.cid = str(msg.cid).slice(0, 12);
          ws.acks = msg.acks === true;
          s.attach(ws, msg.offset, msg.lite === true);
          // 网页换了新连接 (这一条)：同一个页面的旧连接多半已经死了，这里马上断开，不等心跳 (30~60 秒) 发现 (见 Session.dropClient)
          if (msg.drop) s.dropClient(ws, str(msg.drop));
          break;
        }
        case 'ack': // 网页收到了多少终端输出 (见 Session.ack)
          if (sess) sess.ack(ws, msg.rx);
          break;
        case 'drop': { // 断开同一个页面的另一条连接 (v1.85.4~1.85.15 的网页新旧连接一起试时用；现在换连接时写在 attach 的 drop 里)
          if (sess) sess.dropClient(ws, str(msg.cid));
          break;
        }
        case 'sync': // 要画面：后台标签切过来了 (见 Session.attach 的 lite)；网页在后台攒了太多输出没画，回到前台不一条条补了 (见 public/app/10-session.js 的 releaseOut)。
          // 只补发 offset 之后缺的部分，缺得多时给整屏快照；没给 offset 给快照
          if (sess) sess.sendScreen(ws, Number.isSafeInteger(msg.offset) ? msg.offset : undefined);
          break;
        case 'data':
          // 换连接时网页补发的 (旧连接悄悄断了，可能没送到，见 public/app/10-session.js 的 resendInput)：编号见过的不再写，免得执行两次
          if (sess && msg.auto !== true && typeof msg.ni === 'string' && Number.isSafeInteger(msg.n) && sess.seenInput(msg.ni.slice(0, 16), msg.n)) break;
          if (sess && typeof msg.data === 'string') sess.write(msg.data, msg.auto === true ? ws : null, ws, { gap: Number(msg.gap) || 0, echo: msg.echo === true, tmux: msg.tmux === true });
          break;
        case 'resize':
          if (sess) sess.resize(msg.cols, msg.rows, ws, claimOf(msg.claim));
          break;
        case 'rename': // 给标签命名：改「主机名-」后面显示的部分 (见 session/index.js 的 rename)，主机设置不动
          if (sess) sess.rename(str(msg.suffix));
          break;
        case 'reconnect':
          if (sess) sess.connect();
          break;
        case 'watching': // 浏览器当前是否正在看这个标签 (页面可见且是当前标签，决定终端按哪台设备排版)；
          ws.watching = !!msg.watching; // front：网页在前台 (没最小化、浏览器是当前窗口)，决定要不要推送
          if (msg.front !== undefined) ws.front = !!msg.front;
          if (ws.watching && sess) sess.ackNotice(); // 正在看：之前的通知算看过 (标签上的 🔔 去掉)
          break;
        case 'close': // kill：关标签时也结束接着的常驻会话 (网页上问过，见 42-owner.js)；别的标签正用着就只关标签
          if (sess && msg.kill) { const s0 = sess, did = sess.daemonId; s0.killDaemon().then((r) => { console.log(`[${new Date().toISOString()}] 关标签 ${s0.tabName()}：常驻会话 ${did} ${r === 'ok' ? '已结束' : r === 'busy' ? '别的标签正用着，保留' : '没能结束，保留'}`); if (s0.status !== 'closed' || sessions.has(s0.id)) s0.terminate(); }); }
          else if (sess) sess.terminate();
          break;
        case 'prompt-response':
        case 'hostkey-response':
        case 'daemon-pick-response':
        case 'daemon-update-response':
          if (sess) sess.answer(msg);
          break;
        case 'chat': // 对话模式开 / 关 (见 session/chat.js)
          if (sess) sess.chatWatch(ws, msg.on === true, typeof msg.fk === 'string' ? msg.fk.slice(0, 40) : '', Number.isInteger(msg.v) ? msg.v : -1);
          break;
        case 'chat-sub': // 对话模式：点开子 Agent 看它做了什么
          if (sess && typeof msg.agent === 'string') sess.chatSub(ws, msg.agent.slice(0, 64));
          break;
        case 'chat-img': // 对话模式：点开你说的话里的图片
          if (sess && typeof msg.id === 'string') sess.chatImg(ws, msg.id.slice(0, 200));
          break;
        case 'chat-more': // 对话模式往上翻到头了：要更早的
          if (sess && typeof msg.before === 'string') sess.chatMore(ws, msg.before.slice(0, 200));
          break;
        case 'tmux-history':
          if (sess) sess.captureTmux(ws, msg.lines, typeof msg.agent === 'string' ? msg.agent : '');
          break;
        case 'ping': // 带时间戳的用来测网页 ↔ 服务端的往返延迟，原样带回；顺便测一次到目标主机的 SSH 延迟
          if (!Number.isFinite(msg.t)) { sendCtl({ type: 'pong' }); break; }
          sendCtl({ type: 'pong', t: msg.t });
          if (sess) sess.measureLatency();
          break;
        case 'events': // 页面的事件连接 (不挂载会话)；告诉页面服务器现在的版本 (服务器更新重启后页面重连就知道了)
          if (!sess) eventSockets.add(ws);
          sendCtl({ type: 'version', version: VERSION });
          break;
      }
    });

    const detach = () => {
      eventSockets.delete(ws);
      if (ws.session) ws.session.detach(ws);
    };
    ws.on('close', detach);
    ws.on('error', detach);
  });

  const heartbeat = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (!ws.isAlive) return ws.terminate();
      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);
  wss.on('close', () => clearInterval(heartbeat));

  // 退出登录：用这个凭证打开的 WebSocket 马上断开
  const closeByJti = (jti) => {
    for (const ws of wss.clients) if (ws.jti === jti) ws.close(4001, 'logged out');
  };
  return { wss, closeByJti };
}

module.exports = { attachWebSocket };
