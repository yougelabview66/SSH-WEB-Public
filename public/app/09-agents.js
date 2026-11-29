  // ------------------------------------------------------------ 各 Agent 的特殊处理
  // 按这个标签里在跑的 Agent 决定 (见 agentIdOf)。每个 Agent 一项，
  // 别处只问 agentDoes(s, '某功能')：改哪个 Agent 只动它自己那一项，不影响别的 (Claude Code 用着没问题，别跟着 Grok 一起改)。
  // 认不出是哪个 Agent：一项都没有，照通用的处理
  //  - sendNow：按键栏「立即发送」发 Ctrl+X Ctrl+S (Claude Code 排队的消息不等这轮回完就发)；别的 Agent 里这两个键另有用处，不发
  //  - dragSelect：程序开着鼠标时，电脑上左键拖动直接在终端里选字 (不用按住 Shift)，单击照常交给程序
  //  - keepSelOnHover：终端里有选中时，不让终端收到没按键的鼠标移动 —— 程序要了所有鼠标移动 (Grok 是这样) 时，
  //    鼠标一动终端就上报一次，上报算用户输入，xterm 会把选中清掉 (松开鼠标一挪，刚选的字就没了)
  //  - promptLine：它的输入框那一行长什么样 (以 > / ❯ 开头，前面可能有边框)。下方输入栏发消息前先替你点一下这里 (见 agentBeforeSend)
  //  - screen：屏幕最下面几行有这个就认作是它 (Grok 底下一直有「Ctrl+x:shortcuts」)
  //  - ownHistory：历史视图看它会话文件里的完整对话 (服务端读，见 lib/agents/ 里各自的 history)，不抓终端历史 ——
  //    Grok 的全屏 (填充) 界面把对话放在自己的界面里滚动，终端历史里只有每次重画留下的一屏
  //  - noFocusReport：不把终端「获得 / 失去焦点」的通知 (ESC [I / ESC [O) 转给它 —— Grok 一收到就清屏、整屏重画，
  //    刚拖出来的选区立刻被冲掉 (实测 Grok 1.0.70；Hermes 的网页终端也是这样，见 hermes-inputbar 的 patch18)
  //  - ownCursor：它自己在输入框里画光标 (反色格子)，终端光标一直藏着。Windows 主机上它在跑时不画终端光标 (见 syncOwnCursor)
  const AGENTS = {
    claude: { sendNow: true, ownCursor: true },
    grok: { dragSelect: true, keepSelOnHover: true, noFocusReport: true, ownHistory: true, promptLine: /^(\s*[│┃|]?\s*)[>❯›]/, screen: /Ctrl\+x:shortcuts/ },
    // 全屏界面 (没有关掉的设置)：历史视图从它的数据库读完整对话 (lib/agents/opencode.js 的 history)。
    // 屏幕最下面一直有「ctrl+p commands」：还没跟它说话 (插件没报过事件) 也认得出
    // altScreen：一直是全屏界面 —— 终端不在备用屏幕上就是它已经退出了 (OpenCode 退出时不报事件，钩子报的还停在它)
    // (只在这个标签进过备用画面时这么判断：Windows 的终端不转出备用画面，OpenCode 开着也是普通画面)
    opencode: { ownHistory: true, altScreen: true, screen: /ctrl\+p\s+commands/ },
  };
  // 这个标签里在跑的 Agent：屏幕上明明白白是它 (各 Agent 的 screen) 就是它；屏幕上认不出才用钩子报的 (s.agent.id，见 10-session.js 的
  // 'agent' 消息)。屏幕优先：钩子报的可能是这个标签里以前跑过的、或者记错标签的 Agent (同一台主机上 Claude Code 和 Grok 都开着)，
  // 也可能还没报 (没装钩子、SSH-WEB 重启后 Agent 还没发过事件 —— Grok 里中文发不出去就一直等不到事件)
  // 屏幕最下面的 6 行指的是最后 6 行有字的：同一个终端同时开在两台设备上时，终端按小的那边的大小画，
  // 大的这边屏幕底下空着几行，只看最后 6 行就一个字都没有，认不出 (OpenCode 还没说话时就进不了历史画面)
  function agentIdOf(s) {
    const b = s?.term?.buffer.active;
    if (b) {
      const tail = [];
      for (let y = s.term.rows - 1; y >= 0 && tail.length < 6; y--) {
        const t = b.getLine(b.baseY + y)?.translateToString(true) || '';
        if (t.trim()) tail.push(t);
      }
      const text = tail.join('\n');
      for (const [id, a] of Object.entries(AGENTS)) if (a.screen?.test(text)) return id;
    }
    const id = s?.agent?.id || null;
    return AGENTS[id]?.altScreen && s.altSeen && b && b.type !== 'alternate' ? null : id;
  }
  const agentDoes = (s, what) => !!AGENTS[agentIdOf(s)]?.[what];

  // 自己画光标的 Agent (ownCursor，Claude Code) 在 Windows 主机上跑着时，终端光标不画。
  // Windows 主机隔着 ConPTY：缩放后 ConPTY 整屏重画时把它藏起来的终端光标又显示出来 (Linux 主机没有这一层，不会这样)，
  // 网页里多出一个跟着它画到哪就跳到哪的绿框 —— 焦点在下方输入框时是空心框，关了输入框、在终端里打字时是实心块
  // (项目负责人 2026-11-19「调整窗体大小的时候，win 主机的标签里面就老是出现这个绿框」「发送消息的时候这个绿框还会乱飞」)。
  // 只改 xterm 画光标时读的「光标藏着没有」：程序发来的显示 / 藏起照常记下，它退出后照记下的画 (退出时它自己会显示光标)。
  // 中文输入法的候选框照旧跟着真实的光标位置；程序问「光标藏着没有」(DECRQM 25) 时这期间回答藏着
  function watchOwnCursor(s) {
    const cs = s.term._core?.coreService;
    if (!cs || typeof cs.isCursorHidden !== 'boolean') return;
    let hidden = cs.isCursorHidden;
    try {
      Object.defineProperty(cs, 'isCursorHidden', { configurable: true, get: () => hidden || !!s.ownCursor, set: (v) => { hidden = v; } });
    } catch {}
  }
  // 换了 Agent (钩子报的，见 10-session.js 的 'agent')、认出是 Windows 主机时调用
  function syncOwnCursor(s) {
    const on = !!s.winHost && agentDoes(s, 'ownCursor');
    if (on === !!s.ownCursor) return;
    s.ownCursor = on;
    s.term.refresh(0, s.term.rows - 1);
  }
  // Agent 的标志 (常驻会话选择框里名字前面画，服务端告诉是哪个 Agent，见 lib/agents/index.js 的 agentLabel)。
  // 都取自 LobeHub 图标库 (@lobehub/icons-static-svg 的同名 svg；Pi 的和 pi.dev 官网标志同一个图形)；颜色跟着文字走
  // Claude Code 的是它自己在终端标题、转圈里用的「✳」(画成 SVG：直接写字符 iPhone 上会显示成绿底的 emoji)，用 Claude 的橙色。
  // 常驻会话选择框里 Claude Code 还是写「✳」字符 (lib/agents/claude.js 的 icon)，这里的只给标签上用 (见 17-tabs.js 的 paintTabAgent)
  const AGENT_LOGOS = {
    claude: '<svg class="ag-logo" viewBox="0 0 24 24" fill="none" stroke="#d97757" stroke-width="2.6" stroke-linecap="round" aria-label="Claude Code"><path d="M12 1.6v20.8M1.6 12h20.8M4.6 4.6l14.8 14.8M19.4 4.6 4.6 19.4"/></svg>',
    grok: '<svg class="ag-logo" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" aria-label="Grok"><path d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"/></svg>',
    codex: '<svg class="ag-logo" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" aria-label="Codex"><path clip-rule="evenodd" d="M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z"/></svg>',
    antigravity: '<svg class="ag-logo" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" aria-label="Antigravity"><path d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z"/></svg>',
    opencode: '<svg class="ag-logo" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" aria-label="OpenCode"><path d="M16 6H8v12h8V6zm4 16H4V2h16v20z"/></svg>',
    pi: '<svg class="ag-logo" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" aria-label="Pi"><path clip-rule="evenodd" d="M1 1h16.5v11H12v5.5H6.5V23H1V1zm5.5 5.5V12H12V6.5H6.5z"/><path d="M17.5 12H23v11h-5.5V12z"/></svg>',
  };
  const agentLogo = (id) => AGENT_LOGOS[id] || '';

  // 对话模式 (v1.86.0，见 67-chat.js) 里各 Agent 不一样的：busy = 屏幕上在干活的那一行 (Claude Code 的「✽ Spinning… (12s · ↓ 1.2k tokens)」)，
  // 对话最下面「正在…」后面写它；没写的 Agent 写钩子报的在做什么 / 「运行中」。
  // v1.86.1 起输入用下方输入栏 (同 CLI 模式)，不再列斜杠命令、没有停止按钮；v1.86.2 起去掉顶上那条 (Agent 名字、模式)
  // mode：屏幕最下面几行里的模式 (Claude Code「⏵⏵ auto mode on」「⏸ manual mode on」)，写在对话最下面那一行的右边
  const CLAUDE_MODES = { 'auto mode': '自动', 'manual mode': '手动确认', 'accept edits': '自动改文件', 'plan mode': '计划', 'bypass permissions': '不用确认', 'default mode': '默认' };
  const CHAT_AGENTS = {
    claude: {
      // 也认 /compact 压缩时的「✶ Compacting conversation… (3s)」(两个词，2.1.332 / 2.1.319 实测；斜杠命令不报钩子，见 67-chat.js 的 chatCompacting)
      busy: /^\s*[·✢✳✶✻✽*]\s+(\S+….*|Compacting conversation….*)$/m,
      // agy 画成「►► bypass permissions on」(项目负责人 2026-11-28 截图，Windows 主机)
      mode: (t) => { const m = /(⏵⏵|►►|⏸)\s+([a-z ]+?) on\b/i.exec(t); return m ? CLAUDE_MODES[m[2].toLowerCase()] || m[2] : ''; },
      // 正在写的回复 (还没记进会话文件)：输入框上面那一段「● …」(下面的行缩进两格)；「● Bash(…)」这种是工具，不算 (见 67-chat.js 的 chatScan)
      stream: (rows, cols) => {
        let top = -1;
        for (let i = rows.length - 2; i > 0; i--) if (/^\s*[❯>]/.test(rows[i]) && /^\s*─{8,}/.test(rows[i - 1])) { top = i - 1; break; }
        if (top < 1) return '';
        let j = top - 1;
        // 先跳过下面的空行、转圈那一行、提示 (「  ⎿  Tip: …」和它缩进更深的续行)
        // (连着两个以上空行：上面不是正在写的，是早先的)
        for (let blank = 0; j >= 0; j--) {
          if (!rows[j].trim()) { if (++blank > 2) return ''; continue; }
          blank = 0;
          if (!(/^\s*[✻✶✽✳✢·*]\s/.test(rows[j]) || /^\s+⎿/.test(rows[j]) || /^\s{4,}\S/.test(rows[j]))) break;
        }
        const end = j;
        // 往上：缩进两格的、段落中间的空行 (连着两个空行就不是同一段了)，到「● 」那一行
        while (j >= 0 && /^( {2}| *$)/.test(rows[j]) && !/^\s*⎿/.test(rows[j]) && !(!rows[j].trim() && !rows[j - 1]?.trim())) j--;
        if (j < 0 || !/^● \S/.test(rows[j]) || /^● [A-Z][\w-]*\(/.test(rows[j])) return '';
        let out = '';
        for (let k = j; k <= end; k++) {
          const raw = rows[k], t = (k === j ? raw.slice(2) : raw.replace(/^ {2}/, '')).replace(/\s+$/, '');
          const w = (x) => [...x].reduce((n, ch) => n + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1), 0); // 占几格 (中文两格)
          const prevFull = k > j && w(rows[k - 1].replace(/\s+$/, '')) >= cols - 2; // 上一行写满了：是折过来的，接回去
          out += k === j ? t : prevFull ? (/[\u3000-\u9fff\uff00-\uffef]$/.test(out) || /^[\u3000-\u9fff\uff00-\uffef]/.test(t) ? '' : ' ') + t : '\n' + t;
        }
        return out.trim();
      },
      // 屏幕下面有没有它的输入框 (上面一条横线、下一行「❯ 」)：没有 = 开着 /config、/model、/resume 这类界面 (见 67-chat.js 的 chatScan)。
      // Windows 上它的输入框是「> 」(它在 Windows、TERM=linux 时用 > 代替 ❯；测试机上 TERM=linux 的 2.1.319 实测别的都一样)，以前只认 ❯，
      // Windows 主机上一直当成开着界面、下面一个黄框，状态栏、预测、Esc 拿回刚发的话也都读不到 (项目负责人 2026-11-28 截图)。这里几个都认 >
      // 整屏找：打了 / 下面弹出的命令列表有 20 多行 (2.1.319 实测)，把输入框挤到屏幕上半截；以前只看最下面 16 行，打 / 就当成开着界面、出黄框
      inputBox: (rows) => rows.some((l, i) => i > 0 && /^\s*[❯>](\s|$)/.test(l) && /^\s*─{8,}/.test(rows[i - 1])),
      // 开着 /config、/model、/export、/permissions、/hooks 这类界面：没有输入框，而且最下面是它界面的提示「… · Esc to cancel」
      // (2.1.332 实测：/config「Esc to go back」、/model「Enter to save · Esc to cancel」、/permissions、/hooks「Esc to close」、/export、按两下 Esc 的回退「Esc to cancel」)。
      // 以前只看没有输入框：Windows 主机上退出 / 重画到一半时屏幕上只剩状态栏那几行，也当成开着界面，冒出黄框 (项目负责人 2026-11-29「没有触发什么命令」截图)
      dialog(rows) {
        if (this.inputBox(rows)) return false;
        return rows.filter((r) => r.trim()).slice(-3).some((r) => /\bEsc to (?:cancel|go back|close|exit)\b/i.test(r));
      },
      // 输入框里淡色的预测 (Claude Code 的 prompt suggestion：回答过两轮以后猜你下一句要说什么；刚启动时的示例提示也是这样画的)。
      // 真的 2.1.319 实测：输入框那一行「❯ 跑一下测试」(❯ 后面是不换行空格 U+00A0)，光标在「❯ 」后面 (盖着第一个字，那个字不是淡色)，后面的字都是淡色 (dim)；
      // Tab / → 填进它的输入框，Ctrl+U 清掉、打了字又删光会再出来，输入框空着回车什么都不发。有一个不是淡色的字 = 你打的字，不算
      suggest(term) {
        const b = term.buffer.active, top = b.baseY, cell = b.getNullCell();
        const at = (y) => b.getLine(top + y), str = (y) => at(y)?.translateToString(true) || '';
        for (let y = term.rows - 1; y > 0; y--) {
          const m = /^(\s*)[❯>][ \u00a0]/.exec(str(y));
          if (!m || !/^\s*─{8,}/.test(str(y - 1))) continue;
          const x0 = m[0].length;
          if (b.cursorY !== y || b.cursorX !== x0) return '';
          let dim = 0, own = 0, out = '';
          for (let yy = y; yy < term.rows && (yy === y || !/^\s*─{8,}/.test(str(yy))); yy++) { // 长的折到下一行的接上
            const line = at(yy);
            if (!line) break;
            for (let x = yy === y ? x0 : 0; x < line.length; x++) {
              line.getCell(x, cell);
              if (!cell.getWidth()) continue; // 中文后半格
              const ch = cell.getChars() || ' ';
              out += ch;
              if (yy === y && x === x0) continue; // 光标盖着的
              if (ch.trim()) { if (cell.isDim()) dim++; else own++; }
            }
            out = out.replace(/\s+$/, '') + ' ';
          }
          const t = out.replace(/\s+/g, ' ').trim();
          return dim && !own && !/^Try "/.test(t) ? t : ''; // 刚启动时的示例提示 (Try "edit <filepath> to...") 不是猜的下一句
        }
        return '';
      },
      // 状态栏：输入框下面那条横线往下、有字的那几行 (settings.json 里 statusLine 配的命令打出来的、「⏵⏵ auto mode on」那一行、右边的提示)，
      // 真的 2.1.319 实测：横线下面先是 statusLine 的几行 (缩进两格，没写颜色的字它画成 246 号灰色，第一行右边可能有「◐ medium · /effort」这种提示)，
      // 最后一行是模式 (「⏸ manual mode on」「⏵⏵ accept edits on (shift+tab to cycle)」)；干活时一样
      // 返回屏幕上的行号 (见 67-chat.js 的 chatStatusSync)。不知道的时候返回 null (显示上一次的)：输入框不在 (要你选、开着 /config 这类界面)、
      // 输入框里打了 / 或 @ (下面是命令 / 文件列表)、下面行太多 (按 ? 开着的快捷键说明)
      status(term) {
        const b = term.buffer.active, str = (y) => b.getLine(b.baseY + y)?.translateToString(true) || '';
        const sep = (y) => /^\s*─{8,}/.test(str(y));
        for (let y = term.rows - 2; y > 0; y--) {
          const m = /^\s*[❯>](?:[  ](.*))?$/.exec(str(y));
          if (!m || !sep(y - 1)) continue;
          if (/^\s*[/@]/.test(m[1] || '')) return null;
          let z = y + 1;
          while (z < term.rows && !sep(z)) z++; // 输入框里的字折成好几行
          if (z >= term.rows) return null;
          const ys = [];
          for (let k = z + 1; k < term.rows; k++) ys.push(k);
          while (ys.length && !str(ys.at(-1)).trim()) ys.pop();
          // 开头只有横线的行不要 (终端比它画的窄时，输入框下面那条横线折过来的一截；项目负责人「下方的状态栏去掉顶上的那条横线」)
          while (ys.length && (!str(ys[0]).trim() || /^\s*─+\s*$/.test(str(ys[0])))) ys.shift();
          // 按 ? 开着的快捷键说明 (2.1.319 实测 12 行：「! for shell mode」「/ for commands」…) 不是状态栏
          return ys.length > 12 || ys.some((k) => /^\s*(! for (shell|bash) mode|\/ for commands)\b/.test(str(k))) ? null : ys;
        }
        return null;
      },
    },
    codex: {
      busy: /^\s*[•◦·]?\s*(Working.*esc to interrupt.*)$/m,
      // 状态栏：输入框 (最下面「› 」开头那一行，折成几行的接着) 下面空一行以后的几行 (「模型 · 目录」「? for shortcuts」、警告)。
      // 测试机上 Codex 0.160 实测：打 / 时命令列表弹在输入框上面，下面照旧；选项 (「› 1. …」) 不是输入框
      status(term) {
        const str = termRow(term);
        for (let y = term.rows - 1; y >= 0; y--) {
          if (!/^›(\s|$)/.test(str(y))) continue;
          if (/^›\s+\d+[.)]\s/.test(str(y))) return null;
          let z = y + 1;
          while (z < term.rows && str(z).trim()) z++;
          const ys = [];
          for (let k = z + 1; k < term.rows; k++) if (str(k).trim()) ys.push(k);
          return ys.length && ys.length <= 6 ? ys : null;
        }
        return null;
      },
    },
    // pi：同 Claude Code，横线中间是输入框 (前面没有 ❯)，下面「目录 (分支)」「上下文用量 · 模型」(测试机上 pi 0.73 实测)；
    // 打 / 时命令列表插在输入框和这两行中间 (「→ settings …」「(1/21)」)：留着上一次的
    pi: { status: (term) => ruledStatus(term, /^→ |^\s*\(\d+\/\d+\)\s*$/) },
    // OpenCode：方框输入框 (「┃」，底下一条「╹▀▀▀」)，框里最后一行「Build · 模型」，框下面「tab agents  ctrl+p commands」、最下面「目录:分支 … 版本」
    // (测试机上 OpenCode 1.19 的首页实测；对话中的样子没看过，照同样的框找)
    opencode: {
      status(term) {
        const str = termRow(term);
        for (let y = term.rows - 1; y > 0; y--) {
          if (!/^\s*╹▀{6,}/.test(str(y))) continue;
          const ys = [];
          for (let k = y - 1; k >= Math.max(0, y - 12) && /^\s*┃/.test(str(k)); k--) if (str(k).replace(/[┃\s]/g, '')) { ys.push(k); break; }
          for (let k = y + 1; k < term.rows; k++) if (str(k).trim()) ys.push(k);
          return ys.length && ys.length <= 6 ? ys : null;
        }
        return null;
      },
    },
  };
  // 屏幕上第 y 行的字 (状态栏的几个读法共用)
  function termRow(term) { const b = term.buffer.active; return (y) => b.getLine(b.baseY + y)?.translateToString(true) || ''; }
  // 通用的状态栏读法 (没有自己读法的 Agent 用，见 67-chat.js 的 chatStatusSync)：屏幕最下面「横线 / 输入框 / 横线」(Claude Code、agy、pi 都是这样)
  // 下面有字的那几行。找不到、下面超过 8 行 (弹着列表、帮助)、有 bad 认出来的行时返回 null (显示上一次的)
  function ruledStatus(term, bad) {
    const str = termRow(term), sep = (y) => /^\s*─{8,}(?:\s.*─)?\s*$/.test(str(y)); // 中间可能嵌着字 (「──── 名字 ─」，Claude Code 2.1.332 那样)
    let last = -1, top = -1;
    for (let y = term.rows - 1; y > 0; y--) if (sep(y)) { last = y; break; }
    for (let y = last - 1; y >= Math.max(0, last - 9); y--) if (sep(y)) { top = y; break; }
    if (last < 0 || top < 0) return null;
    const ys = [];
    for (let k = last + 1; k < term.rows; k++) if (str(k).trim()) ys.push(k);
    return ys.length && ys.length <= 8 && !ys.some((k) => bad?.test(str(k))) ? ys : null;
  }
  // agy (Antigravity CLI) 底下和 Claude Code 一样：横线、「> 」输入框、横线，下面是 statusLine 配的几行和模式那一行
  // (项目负责人 2026-11-28 截图「agy 在对话模式的时候不显示状态栏」：agy 1.5.18，Windows 主机，「►► bypass permissions on (shift+tab to cycle)」)。
  // v1.86.28 起整套照 Claude Code 读 (项目负责人「其他的 bug 跟功能你按照计划全改了」：在干活那一行、正在写的、输入框 (打开了界面、
  // Esc 拿回刚发的话、命令列表)、消息预测、状态栏、模式)。agy 干活时的样子没看过：认不出的那几样不起作用 (不显示)，不会乱出东西
  CHAT_AGENTS.antigravity = { ...CHAT_AGENTS.claude };
  const chatAgent = (id) => CHAT_AGENTS[id] || {};

  // 下方输入栏发消息前 (见 35-desk-input.js 的 submitText)：程序开着鼠标、认得出输入框在哪 (promptLine) 时，先替你点一下它的输入框。
  // Grok 的焦点停在聊天记录上 (单击过某条记录、按过 Esc / Tab) 时，打英文它会自己回到输入框，打中文却直接丢掉 (实测 Grok 1.0.70)，
  // 发中文看着就是没反应；点输入框是它说的回到输入框的办法。点在输入框里已有文字的末尾 —— 点哪光标就到哪，
  // 点在开头的话发的字会插到原来的字前面。找不到输入框 (弹着菜单等) 就不点
  function agentBeforeSend(s) {
    const re = AGENTS[agentIdOf(s)]?.promptLine;
    if (!re || s.term.modes.mouseTrackingMode === 'none') return;
    const b = s.term.buffer.active, rows = s.term.rows;
    for (let y = rows - 1; y >= Math.max(0, rows - 10); y--) { // 输入框在屏幕最下面几行
      const line = b.getLine(b.baseY + y);
      const m = re.exec(line?.translateToString(true) || '');
      if (!m) continue;
      // 按格子找：提示符 (> / ❯) 在哪一格、右边框在哪一格、中间最后一个字到哪一格 (中文占两格)
      let px = -1, border = line.length, end = -1, cell;
      for (let x = 0; x < line.length; x++) {
        cell = line.getCell(x, cell);
        const ch = cell?.getChars() || '';
        if (px < 0) { if ('>❯›'.includes(ch) && ch) px = x; continue; }
        if ('│┃|'.includes(ch) && ch) { border = x; break; }
        if (ch && ch !== ' ') end = x + Math.max(1, cell.getWidth());
      }
      if (px < 0) continue;
      const at = Math.min(Math.max(end, px + 2), border - 1, s.term.cols - 1); // 从 0 数的格
      const col = at + 1, row = y + 1;
      send(s, { type: 'data', data: `\x1b[<0;${col};${row}M\x1b[<0;${col};${row}m` });
      return;
    }
  }

  // 电脑上终端里的鼠标 (dragSelect / keepSelOnHover)，每个标签打开终端后挂一次 (见 10-session.js)
  function agentMouse(s) {
    if (isTouch) return;
    const appMouse = () => s.term.modes.mouseTrackingMode !== 'none';
    const onScreen = (e) => !!e.target.closest?.('.xterm-screen');
    // 按下先不交给 xterm (它会马上报给程序)：挪够 DRAG_PX 算拖动 → 补一个按着 Shift 的按下，xterm 当成选字；
    // 没挪就松开算单击 → 补一个原样的按下，接着真的松开照常到 xterm，程序收到完整的一次单击
    s.box.addEventListener('mousedown', (e) => {
      if (!e.isTrusted || e.button !== 0 || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
      if (!agentDoes(s, 'dragSelect') || !appMouse() || !onScreen(e)) return;
      e.stopPropagation();
      const start = e;
      const replay = (shiftKey) => start.target.dispatchEvent(new MouseEvent('mousedown', {
        bubbles: true, cancelable: true, view: window, detail: start.detail, button: 0, buttons: 1,
        clientX: start.clientX, clientY: start.clientY, screenX: start.screenX, screenY: start.screenY, shiftKey,
      }));
      const done = () => { removeEventListener('mousemove', move, true); removeEventListener('mouseup', up, true); };
      const move = (ev) => {
        if (Math.hypot(ev.clientX - start.clientX, ev.clientY - start.clientY) < DRAG_PX) return;
        done();
        replay(true); // 这一下挪动接着传到 xterm，选区从按下的地方拉到这里
      };
      const up = (ev) => { if (ev.button === 0) { done(); replay(false); } };
      addEventListener('mousemove', move, true);
      addEventListener('mouseup', up, true);
    }, true);
    s.box.addEventListener('mousemove', (e) => {
      if (!e.buttons && s.term.hasSelection() && appMouse() && agentDoes(s, 'keepSelOnHover')) e.stopPropagation(); // 先看有没有选中 (看屏幕认 Agent 要读几行)
    }, true);
  }
