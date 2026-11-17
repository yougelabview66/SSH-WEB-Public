'use strict';
// 终端自动应答去重 (lib/session/input.js 的 writeNow)：几台设备同时开着同一个标签，程序问终端一个问题时每台都回答，
// 只把先到的那个转给程序 (多的一份会被程序当成打的字)。
// 以前只记最近一条：程序一次问三样 (终端型号、光标位置、背景色)，一台设备的三个回答全到了另一台的才到，
// 后到的终端型号和「最近一条」对不上，又转发一次 (status 测试的「同一个询问只转发一个回答」时过时不过就是这个)
const { ok } = require('./helpers');
const SessionInput = require('../lib/session/input.js');

let now = 1e12;
const realNow = Date.now;
Date.now = () => now;
const make = () => { const out = []; const s = Object.create(SessionInput.prototype); s.stream = { write: (d) => out.push(d) }; return { s, out }; };
const A = { id: 'A' }, B = { id: 'B' };
const DA = '\x1b[?1;2c', CPR = '\x1b[5;3R', BG = (c) => `\x1b]11;rgb:${c}/${c}/${c}\x1b\\`;
const show = (o) => JSON.stringify(o.join(''));

{ // 一台的三个回答全到了，另一台的才到 (以前这里会多转发)
  const { s, out } = make();
  for (const d of [DA, CPR, BG('1e1e')]) s.writeNow(d, A);
  now += 300;
  for (const d of [DA, CPR, BG('1e1e')]) s.writeNow(d, B);
  ok(out.join('') === DA + CPR + BG('1e1e'), '一台设备的三个回答全到了另一台的才到：只转发先到的三个: ' + show(out));
}
{ // 两台交替到
  const { s, out } = make();
  s.writeNow(DA, A); s.writeNow(DA, B); s.writeNow(CPR, A); s.writeNow(CPR, B);
  ok(out.join('') === DA + CPR, '两台的回答交替到：各只转发一次: ' + show(out));
}
{ // 一条消息里连着几个回答
  const { s, out } = make();
  for (const d of [DA, CPR, BG('1e1e')]) s.writeNow(d, A);
  s.writeNow(DA + CPR + BG('1e1e'), B);
  ok(out.join('') === DA + CPR + BG('1e1e'), '另一台的几个回答连在一条里：拆开比，都不转发: ' + show(out));
}
{ // 深色、浅色主题的设备回答的背景色不一样；尺寸不一样时光标位置也不一样
  const { s, out } = make();
  s.writeNow(BG('1e1e'), A); s.writeNow(BG('ffff'), B);
  s.writeNow(CPR, A); s.writeNow('\x1b[7;1R', B);
  ok(out.join('') === BG('1e1e') + CPR, '两台回答的背景色 / 光标位置不一样：按回答的是什么比，只转发先到的: ' + show(out));
}
{ // 程序连着问两次：两次的回答都转发，另一台的两次都不转发
  const { s, out } = make();
  s.writeNow(DA, A); s.writeNow(DA, A); s.writeNow(DA, B); s.writeNow(DA, B);
  ok(out.join('') === DA + DA, '程序连着问两次：先到那台的两个回答都转发，另一台的两个都不转发: ' + show(out));
}
{ // 只有一台设备
  const { s, out } = make();
  s.writeNow(DA, A); now += 100; s.writeNow(DA, A);
  ok(out.join('') === DA + DA, '只开着一台设备：每次的回答都转发: ' + show(out));
}
{ // 慢的设备 1.2 秒后才回答 (以前只等 0.5 秒，会多转发)；过了 2 秒算新的
  const { s, out } = make();
  s.writeNow(DA, A); now += 1200; s.writeNow(DA, B);
  ok(out.join('') === DA, '慢的设备 1.2 秒后才回答：不转发: ' + show(out));
  now += 100; s.writeNow(CPR, A); now += 2100; s.writeNow(CPR, B);
  ok(out.join('') === DA + CPR + CPR, '隔了 2 秒以上的同样回答：当成又问了一次，照常转发: ' + show(out));
}
{ // 焦点进出：各台设备自己的事
  const { s, out } = make();
  s.writeNow('\x1b[I', A); s.writeNow('\x1b[I', B); s.writeNow('\x1b[O', A);
  ok(out.join('') === '\x1b[I\x1b[I\x1b[O', '焦点进出不算重复，照常转发: ' + show(out));
}
Date.now = realNow;
