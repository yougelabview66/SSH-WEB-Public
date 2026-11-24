'use strict';
// 会话：建立 SSH 连接 (直连 / Cloudflare 隧道)、主机指纹校验、验证码等交互认证、断开。方法挂到 Session 上 (见 index.js)
const { Client } = require('ssh2');
const { WebSocket, createWebSocketStream } = require('ws');
const { SSH_READY_TIMEOUT, SSH_KEEPALIVE, HOSTKEY_POLICY, DAEMON_AUTO_RECONNECT } = require('../config');
const store = require('../store');
const { fingerprint, keyType } = require('../ssh-target');

// 等待用户输入验证码 / 确认指纹的最长时间
const USER_INPUT_TIMEOUT = 5 * 60 * 1000;

class SessionSsh {
  // 握手超时计时；等待用户输入时换成更长的计时
  armTimeout(ms, message) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(message), ms);
  }

  // 向浏览器提问 (验证码 / 指纹确认)；没有浏览器挂载时等待，挂载后补发
  ask(type, payload) {
    return new Promise((resolve) => {
      this.armTimeout(USER_INPUT_TIMEOUT, '等待输入超时');
      this.pending = { type, payload, resolve };
      this.broadcast({ type, ...payload });
    }).finally(() => { if (this.status === 'connecting') this.armTimeout(SSH_READY_TIMEOUT, '连接超时'); });
  }

  answer(msg) {
    if (this.pending && this.pending.type + '-response' === msg.type) {
      const { resolve } = this.pending;
      this.pending = null;
      // 其他浏览器关闭弹窗。keep：弹窗不关，服务端马上再问一次 (常驻会话选择框里删除一个，原地刷新列表，见 daemon.js 的 pickDaemon)
      if (!msg.keep) this.broadcast({ type: 'prompt-done' });
      resolve(msg);
    }
  }

  // 停掉「连上以后再探测一次」的定时器 (见 index.js 的 attach)
  stopProbeWhenUp() {
    clearInterval(this.probeWhenUp);
    this.probeWhenUp = null;
  }


  closeConn() {
    clearTimeout(this.timer);
    this.latPending = false;
    this.sshRtt = undefined;
    clearInterval(this.flowTimer);
    this.flowTimer = null;
    this.stopProbeWhenUp?.();
    clearInterval(this.oldCleanTimer);
    this.oldCleanTimer = null;
    // 还没回答的问题 (常驻会话选择框、验证码等)：连接没了，网页上的弹窗也关掉 (不然回答了也没人收；重连后会重新问)
    if (this.pending) this.broadcast({ type: 'prompt-done' });
    this.pending = null;
    try { this.stream && this.stream.close(); } catch {}
    try { this.ssh && this.ssh.end(); } catch {}
    try { this.tunnel && this.tunnel.terminate(); } catch {}
    this.stream = this.ssh = this.tunnel = null;
    this.sftpPromise = null;
    this.monPrev = null;
    this.unwatchHooks(); // 这台主机的钩子事件改由别的标签读 (见 hooks.js)
  }

  fail(message) {
    if (this.status === 'closed') return;
    this.goQuiet();
    this.closeConn();
    this.line(`\r\n\x1b[31m✖ ${message}\x1b[0m`);
    this.broadcast({ type: 'error', message });
    this.setStatus('closed');
    // 自动重连没连上 (主机还连不上)：接着重试；认证失败、指纹不对、取消了、问了没人回答 (要输密码、确认指纹) 就不再试，
    // 等网页打开这个标签时再连 (见 index.js 的 attach)
    if (this.autoRe && !/认证|指纹|取消|验证|密码|等待输入/.test(message)) this.autoReconnect(this.autoRe);
    else this.autoRe = 0;
  }

  ended() {
    if (this.status === 'closed') return;
    this.goQuiet();
    this.closeConn();
    this.line('\r\n\x1b[33m连接已断开\x1b[0m');
    this.setStatus('closed');
    // 连上没多久就又断了 (网络一直抖、主机那边一接上就退出)：接着上一轮的次数往后排，不从头每秒重连一遍 (最多 8 次)
    // 恢复的标签还没连上过：接着这一轮的次数排，不从头来 (主机一直连不上时最多 8 次)
    const stable = !this.restoring && Date.now() - (this.connectedAt || 0) > 60000;
    // 服务重启后恢复的标签还没连上过 (restoring) 也接着试
    if ((this.daemonId && DAEMON_AUTO_RECONNECT) || this.restoring) this.autoReconnect(stable ? 0 : this.autoReLast || 0);
  }

  // 常驻会话的连接断了 (网络断过、SSH 没响应)：会话还在主机上，自动重新连上接回去，不用点「重新连接」。
  // 服务重启后恢复的标签连不上 (NAS 刚开机网络还没好、主机关着) 也这样重试 (见 index.js 的 restoreTabs)。
  // 隔 1 / 3 / 5 / 10 / 20 / 30 / 30 / 30 秒再试，最多 8 次 (两分多钟)，之后不试了，右下角出现「重新连接」按钮，点了再试
  // (网页重新挂上这个标签时也会立即再试一次，见 index.js 的 attach)。
  // 连上没满 60 秒又断的接着上一轮的次数排 (网络一直抖时不从头每秒连一遍)；标签关了、已经连上 / 正在连就不试了
  autoReconnect(n) {
    clearTimeout(this.autoReTimer);
    // 置 null：别的代码用 !this.autoReTimer 判断「现在没在等重试」(见 index.js 的 attach —— 网页重新挂上
    // 这个标签时立即再试一次)。只 clearTimeout 的话变量里还留着那个已经跑完的 Timeout 对象 (永远是真)，
    // 自动重试用完 8 次之后就再也不会立即重试了
    this.autoReTimer = null;
    if (n >= 8) { this.autoRe = 0; return; }
    const delay = [1000, 3000, 5000, 10000, 20000, 30000][Math.min(n, 5)];
    this.autoReTimer = setTimeout(() => {
      this.autoReTimer = null; // 到点了：这次重试已经不在等
      const { sessions } = require('./index');
      if (!sessions.has(this.id) || this.status !== 'closed') return;
      this.autoRe = this.autoReLast = n + 1;
      this.line(`\x1b[90m${this.restoring ? '服务重启过，' : '常驻会话还在主机上，'}自动重新连接 (第 ${n + 1} 次) …\x1b[0m`);
      this.connect();
    }, delay);
    this.autoReTimer.unref?.();
  }

  // SSH 没响应了 (网络断过，心跳还没发现)：当成断开，常驻会话自动重连 (见 ended)
  sshDead() {
    if (this.status !== 'connected') return;
    this.goQuiet();
    this.line('\r\n\x1b[33mSSH 连接没有响应 (网络断过)\x1b[0m');
    this.ended();
  }

  // 常驻会话的连接断了 (NAS 断网等)：里面的程序 (Claude Code 等) 还在主机上，接回去以后它只补画变了的地方。
  // 以前断开、重连的提示 (连接已断开 / 自动重新连接 / 正在连接 / 主机指纹 / 接上常驻会话) 从光标那里一行行往下写，
  // 盖在它的输入框、状态行上，还把画面往上顶 —— 接回去以后这些字一直留着，跟它的字叠在一起，它之后按位置补画也对不上，
  // 要缩放窗口或者发消息让它整屏重画才没 (项目负责人 2026-11-24「重连之后出现重连的字符跟 AI 的字符重合」，NAS 断网后出现的)。
  // 现在：断开期间的提示只写在终端最下面一行 (后一条盖掉前一条；光标、颜色存了再恢复，不换行、不滚屏)，
  // 接回原来的会话时先把这一行恢复成断开前的样子，再接着补发 (见 daemon.js 的 openDaemon)；
  // 接不回去 (会话没了、被别的标签接走、改用普通终端) 也先恢复这一行，之后的提示照常一行行写。普通终端断了里面的程序也没了，照旧
  goQuiet() {
    if (this.quiet || !this.daemonId || this.status !== 'connected') return;
    const q = this.quiet = { ...this.quietSize(), row: null };
    // 断开前的输出都画完了再记下最下面那一行 (排在之后写的提示前面)
    try {
      this.term.write('', () => {
        try { // 标签关了、终端已经释放：不读
          const t = this.term, b = t.buffer.active;
          if (this.quiet !== q || t.cols !== q.cols || t.rows !== q.rows) return;
          const y = b.baseY + t.rows - 1;
          q.row = this.serializer._serializeBufferByRange(t, b, { start: y, end: y }, true);
        } catch {}
      });
    } catch {}
  }

  quietSize() {
    const { cols, rows } = this.termSize || { cols: this.term.cols, rows: this.term.rows };
    return { cols, rows };
  }

  // 清掉最下面一行写上 body：自动换行先关掉 (太长的截断，不会滚屏)，光标、颜色、插入 / 原点模式写完恢复原样
  quietWrite(body) {
    const { cols, rows } = this.quietSize();
    const m = this.term.modes;
    this.output(Buffer.from('\x1b7' + (m.originMode ? '\x1b[?6l' : '') + (m.insertMode ? '\x1b[4l' : '') + '\x1b[?7l'
      + `\x1b[${rows};1H\x1b[0m\x1b[${cols}X` + body + '\x1b[0m'
      + (m.wraparoundMode ? '\x1b[?7h' : '') + (m.insertMode ? '\x1b[4h' : '') + (m.originMode ? '\x1b[?6h' : '') + '\x1b8'));
  }

  // 断开期间的提示 (见 index.js 的 line)
  quietLine(text) {
    this.quietWrite(text.replace(/[\r\n]+/g, ' ').trim());
  }

  // 接回去了 / 接不回去：最下面一行恢复成断开前的样子。断开期间改过大小 (手机弹键盘等) 记下的那一行对不上了，
  // 只清掉最下面一行 (最后一条提示)；接回去时主机上的终端跟着改大小，Claude Code 这类会整屏重画
  endQuiet() {
    const q = this.quiet;
    if (!q) return;
    this.quiet = null;
    const s = this.quietSize();
    this.quietWrite(s.cols === q.cols && s.rows === q.rows ? q.row ?? '' : '');
  }

  connect() {
    if (this.status !== 'closed') return;
    const cfg = this.cfg;
    const attempt = ++this.attempt;
    const alive = () => attempt === this.attempt && this.status === 'connecting';
    this.status = 'connecting';
    this.setStatus('connecting');
    const knownKey = cfg.connType === 'cloudflare' ? `cf:${cfg.host}` : `${cfg.host}:${cfg.port}`;
    const target = cfg.connType === 'cloudflare' ? `${cfg.host} (Cloudflare 隧道)` : `${cfg.host}:${cfg.port}`;
    this.line(`\r\n\x1b[90m正在连接 ${this.tabName()} (${cfg.username}@${target}) ...\x1b[0m`);

    const ssh = new Client();
    this.ssh = ssh;
    const connectOpts = {
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      readyTimeout: 0, // 由 armTimeout 控制，等待用户输入时不计时
      keepaliveInterval: SSH_KEEPALIVE,
      keepaliveCountMax: 3,
      tryKeyboard: true,
      hostVerifier: (key, verify) => {
        verifyHostKey(key).then(verify, () => verify(false));
      },
    };
    if (cfg.privateKey) {
      connectOpts.privateKey = cfg.privateKey;
      if (cfg.passphrase) connectOpts.passphrase = cfg.passphrase;
    }
    if (cfg.password) connectOpts.password = cfg.password;

    // 主机指纹校验 (类似 OpenSSH 的 known_hosts)
    const verifyHostKey = async (key) => {
      const fp = fingerprint(key);
      const type = keyType(key);
      this.line(`\x1b[90m主机指纹: ${type} ${fp}\x1b[0m`);
      if (HOSTKEY_POLICY === 'off') return true;

      const known = store.known.read();
      const old = known[knownKey];
      if (old && old.fingerprint === fp) return true;

      const save = () => {
        const k = store.known.read();
        k[knownKey] = { keyType: type, fingerprint: fp, addedAt: new Date().toISOString() };
        store.known.write(k);
      };
      if (!old && HOSTKEY_POLICY === 'accept-new') {
        save();
        return true;
      }
      const r = await this.ask('hostkey', {
        status: old ? 'changed' : 'new',
        host: target,
        keyType: type,
        fingerprint: fp,
        oldKeyType: old?.keyType,
        oldFingerprint: old?.fingerprint,
      });
      if (!alive()) return false;
      if (!r.accept) {
        this.fail(old ? '主机指纹不匹配，已拒绝连接' : '已取消：未信任主机指纹');
        return false;
      }
      save();
      return true;
    };

    // keyboard-interactive: 密码提示自动用已保存密码应答一次，其余 (TOTP 验证码等) 交给用户输入
    let passwordAutoUsed = false;
    ssh.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
      if (!prompts.length) return finish([]);
      const answers = prompts.map((pr) => {
        if (!passwordAutoUsed && cfg.password && !pr.echo && /pass(word|code)?|密码/i.test(pr.prompt)
            && !/verif|code|token|otp|验证/i.test(pr.prompt)) {
          return cfg.password;
        }
        return null;
      });
      if (answers.some((a) => a !== null)) passwordAutoUsed = true;
      const need = answers.map((a, i) => (a === null ? i : -1)).filter((i) => i >= 0);
      if (!need.length) return finish(answers);

      this.ask('prompt', {
        title: name || '',
        instructions: instructions || '',
        prompts: need.map((i) => ({ prompt: prompts[i].prompt, echo: !!prompts[i].echo })),
      }).then((r) => {
        if (!alive()) return;
        if (r.cancel || !Array.isArray(r.answers)) return this.fail('已取消认证');
        need.forEach((idx, k) => { answers[idx] = String(r.answers[k] ?? ''); });
        finish(answers);
      });
    });

    ssh.on('ready', () => {
      if (!alive()) return;
      clearTimeout(this.timer);
      console.log(`[${new Date().toISOString()}] ${this.clientIp} -> ${cfg.username}@${target} 已连接`);
      // 常驻会话 (sshwebd，见 daemon.js)：开不起来先降级成普通终端、自动修复 sshwebd 再切回来 (openDaemonRetry)。
      // 新建主机默认勾着；不是 Windows / Linux 主机的不提示
      if (!cfg.winDaemon) return this.openShell(ssh, alive);
      // 兜住：openDaemonRetry 里面只 catch 了 openDaemon，它自己的降级 / 修复 / 重连那段如果抛错
      // (比如 openShell 开通道失败、connect() 抛错)，以前没人接，会变成 unhandled rejection，标签停在「连接中」
      this.openDaemonRetry(ssh, alive).catch((e) => {
        if (!alive()) return;
        // 已经降级过了 (openDaemonRetry 内部先开了普通终端，之后修复 / 重连那段抛错)：别再开一个，
        // 两次 ssh.shell() 会留下一个没人关的通道，后开的把 this.stream 顶掉、前一个泄漏
        if (this.stream) return;
        this.endQuiet();
        this.line(`\x1b[33m⚠ 常驻会话没开起来：${e.message || e}，改用普通终端\x1b[0m`);
        try { this.openShell(ssh, alive); } catch {}
      });
    });

    ssh.on('error', (err) => {
      if (this.ssh !== ssh) return;
      const hint = err.level === 'client-authentication' ? '认证失败，请检查用户名/密码/密钥/验证码' : err.message;
      if (this.status === 'connected') {
        this.goQuiet();
        this.line(`\r\n\x1b[31m✖ ${hint}\x1b[0m`);
        this.ended();
      } else {
        this.fail(hint);
      }
    });
    ssh.on('close', () => { if (this.ssh === ssh) this.ended(); });

    this.armTimeout(SSH_READY_TIMEOUT, '连接超时');

    if (cfg.connType === 'cloudflare') {
      this.line(`\x1b[90m通过 Cloudflare 隧道连接 ${/^wss?:\/\//.test(cfg.host) ? cfg.host : 'wss://' + cfg.host} ...\x1b[0m`);
      this.openCloudflareTunnel(cfg)
        .then((sock) => {
          if (!alive()) return sock.destroy();
          connectOpts.sock = sock;
          ssh.connect(connectOpts);
        })
        .catch((e) => { if (alive()) this.fail(e.message); });
      return;
    }

    try {
      ssh.connect(connectOpts);
      ssh.setNoDelay(true); // 和 OpenSSH 一样关闭 Nagle，按键不等待合并，回显更快
    } catch (e) {
      this.fail(e.message);
    }
  }

  // LC_SSHWEB：给这个会话的 shell 做个标记，在里面启动的 tmux 客户端会继承，本地快速滚动靠它精确找到对应的 pane
  // (sshd 默认 AcceptEnv LANG LC_*；不接受时忽略，退回按终端大小猜)
  openShell(ssh, alive) {
    ssh.shell({ term: 'xterm-256color', cols: this.cols, rows: this.rows }, { env: { LC_SSHWEB: this.id } }, (err, stream) => {
      if (!alive()) return;
      if (err) return this.fail('打开 Shell 失败: ' + err.message);
      this.endQuiet(); // 常驻会话断开后改成了普通终端：断开时最下面一行的提示收掉 (见 goQuiet)
      this.stream = stream;
      stream.on('data', (d) => this.output(d));
      stream.stderr.on('data', (d) => this.output(d));
      stream.on('close', () => { if (this.ssh === ssh) this.ended(); });
      this.setStatus('connected');
    });
  }

  // 与 cloudflared access ssh 相同: 以 WebSocket 连接隧道主机名，SSH 原始字节走二进制帧
  openCloudflareTunnel(cfg) {
    return new Promise((resolve, reject) => {
      const headers = { 'User-Agent': 'cloudflared/ssh-web' };
      if (cfg.cfClientId && cfg.cfClientSecret) {
        headers['CF-Access-Client-Id'] = cfg.cfClientId;
        headers['CF-Access-Client-Secret'] = cfg.cfClientSecret;
      }
      const url = /^wss?:\/\//.test(cfg.host) ? cfg.host : `wss://${cfg.host}`;
      const t = new WebSocket(url, {
        headers,
        handshakeTimeout: SSH_READY_TIMEOUT,
        followRedirects: false,
        perMessageDeflate: false,
      });
      this.tunnel = t;
      let settled = false;
      t.on('unexpected-response', (req, res) => {
        settled = true;
        let msg = `Cloudflare 隧道握手失败: HTTP ${res.statusCode}`;
        if (res.statusCode === 302 || res.statusCode === 403 || res.statusCode === 401) {
          msg += '（该主机名受 Cloudflare Access 保护，请填写 Service Token 并在 Access 策略中放行 Service Auth）';
        } else if (res.statusCode === 502 || res.statusCode === 530) {
          msg += '（隧道离线或 NAS 上 cloudflared 未运行 / ingress 未指向 ssh://localhost:22）';
        }
        res.resume();
        reject(new Error(msg));
      });
      t.on('open', () => {
        settled = true;
        t._socket && t._socket.setNoDelay(true);
        const duplex = createWebSocketStream(t);
        duplex.on('error', () => {});
        resolve(duplex);
      });
      t.on('error', (e) => {
        if (!settled) {
          settled = true;
          reject(new Error('Cloudflare 隧道连接失败: ' + e.message));
        }
      });
    });
  }
}

module.exports = SessionSsh;
