'use strict';
// 各 Agent 文件共用的小工具 (会话历史抽出来的字段怎么解析、事件名怎么统一)

const str = (v) => (typeof v === 'string' ? v : '');
// 「"…"」(JSON 字符串) → 文字；坏了就原样
const unq = (v) => { if (!v) return ''; try { return str(JSON.parse(v)); } catch { return v; } };
// JSON 字符串里面的内容 (没有外面的引号)
const unesc = (v) => { if (!v) return ''; try { return str(JSON.parse(`"${v}"`)); } catch { return v; } };
const parseJson = (v) => { try { const o = JSON.parse(v); return o && typeof o === 'object' ? o : null; } catch { return null; } };
const oneLine = (s, n = 200) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
// 你说的话：去掉 Grok 的 <user_query> 包装、开头的 <system-reminder> 之类
const cleanPrompt = (s) => oneLine(String(s || '').replace(/<\/?user_query>/g, '').replace(/^(\s*<[a-z-]+>[\s\S]*?<\/[a-z-]+>)+/i, ''));
// 会话历史脚本输出里一个会话的某个字段 (第一个值)
const field = (r, k) => (r.f[k] || [])[0] || '';
// 事件名统一成小写下划线 (Grok 可能是 userPromptSubmit / user_prompt_submit)
const evName = (v) => String(v || '').trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-\s]+/g, '_').toLowerCase();

const pr = (fn) => new Promise((resolve, reject) => fn((e, v) => (e ? reject(e) : resolve(v))));

// 读文件 (太大就只读最后 max 字节，去掉开头不完整的那行)
async function readTail(sftp, f, max) {
  const st = await pr((cb) => sftp.stat(f, cb));
  const start = Math.max(0, st.size - max), len = st.size - start;
  const h = await pr((cb) => sftp.open(f, 'r', cb));
  try {
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = await new Promise((resolve, reject) => sftp.read(h, buf, got, len - got, start + got, (e, nr) => (e ? reject(e) : resolve(nr))));
      if (!n) break;
      got += n;
    }
    const text = buf.subarray(0, got).toString('utf8');
    return start ? text.slice(text.indexOf('\n') + 1) : text;
  } finally { sftp.close(h, () => {}); }
}

// Markdown 里用 ``` / ~~~ 围起来的代码块 → [{ lang, code }]。列表里缩进的代码块：每行去掉围栏那么多的缩进。
// 没收尾的 (回复还没写完) 不算
function fencedBlocks(md) {
  const out = [];
  let open = null;
  for (const l of String(md || '').split('\n')) {
    if (!open) {
      const m = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)/.exec(l);
      if (m) open = { ind: m[1].length, fence: m[2], lang: m[3], body: [] };
      continue;
    }
    const c = /^\s*(`{3,}|~{3,})\s*$/.exec(l);
    if (c && c[1][0] === open.fence[0] && c[1].length >= open.fence.length) {
      out.push({ lang: open.lang, code: open.body.join('\n') });
      open = null;
      continue;
    }
    open.body.push(open.ind ? l.replace(new RegExp(`^ {0,${open.ind}}`), '') : l);
  }
  return out;
}

module.exports = { str, unq, unesc, parseJson, oneLine, cleanPrompt, field, evName, pr, readTail, fencedBlocks };
