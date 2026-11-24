'use strict';
// 复制面板的「复制」按钮 (见 public/app/60-copy-panel.js)：标签里 Agent 回复的代码块原文。
// Claude Code 在窄屏 (手机) 上自己把长命令按屏幕宽度折成几行 (写的是真换行)、每行前面加上回复的缩进，
// 从屏幕上复制出来的命令执行就出错：长命令被拆成几条、行尾的 \ 被挤到下一行、heredoc 的结束标记前面多了空格
// (项目负责人「复制粘贴执行都是有错的」)。屏幕上分不清哪些换行是折出来的，所以从 Agent 的会话文件里读原文，
// 网页按去掉空白后的文字对上屏幕上的那几行，在旁边放按钮。
// 读这个标签最近聊过的几个对话 (Agent 退出了、/clear 换了对话，屏幕上还留着以前的回复)，只认有 codes 的 Agent
const { sftpOf } = require('./sftp');
const { agentById } = require('./agents');
const { hostKey } = require('./session/hooks');

const MAX_BLOCKS = 80; // 最多给最近这么多个 (屏幕上的复制面板最多 1000 行，放不下更多)
const MAX_CODE = 20000; // 太长的不给 (按钮是复制命令用的，不是复制整个文件)
const pr = (fn) => new Promise((resolve, reject) => fn((e, v) => (e ? reject(e) : resolve(v))));

// 这个标签最近聊过的对话：钩子记的 (recentConvs，最近的在前)，加上常驻会话记着的 (服务重启后钩子还没再报事件时)
function convsOf(sess) {
  const list = [...(sess.recentConvs || [])];
  const d = sess.daemonAgentSid?.('claude');
  if (d && !list.some((c) => c.id === d)) list.push({ id: d, agent: 'claude', cwd: '' });
  return list.filter((c) => agentById(c.agent || 'claude')?.codes).slice(0, 3);
}

async function codeBlocksOf(sess) {
  const convs = convsOf(sess);
  if (!convs.length || !sess.ssh || sess.status !== 'connected') return [];
  const sftp = await sftpOf(sess);
  // 主目录记在这条 SFTP 上 (不用每次都问一个来回)
  if (sftp.sshwebHome == null) sftp.sshwebHome = await pr((cb) => sftp.realpath('.', cb));
  const home = sftp.sshwebHome;
  const cwds = (c) => [...new Set([c.cwd, sess.agentCwd, sess.termCwd].filter(Boolean))];
  // 旧的对话在前、新的在后 (网页从下往上对，新的先对上)
  const per = await Promise.all(convs.map((c) => agentById(c.agent || 'claude').codes.read({ sftp, home, key: hostKey(sess), id: c.id, cwds: cwds(c) }).catch(() => [])));
  const seen = new Set(), out = [];
  for (const b of per.reverse().flat().reverse()) { // 同一段代码只给最新的一份
    if (!b.code.trim() || b.code.length > MAX_CODE || seen.has(b.code)) continue;
    seen.add(b.code);
    out.push(b);
    if (out.length >= MAX_BLOCKS) break;
  }
  return out.reverse();
}

module.exports = { codeBlocksOf };
