# AGENTS.md：给 AI 编码助手看的项目说明和进度

这份文件写给在这个仓库里干活的 AI 编码助手（Claude Code、Codex、OpenCode 等），也方便人快速了解现状。
功能细节看 [docs/功能详细说明.md](docs/功能详细说明.md)，开发和测试方法看 [CONTRIBUTING.md](CONTRIBUTING.md)。

更新时间：2026-11-08

## 项目是什么

SSH-WEB 是浏览器里的 SSH 终端（Node.js 服务端 + 网页），重点照顾手机和 AI 编码 Agent：

- 断线不丢会话（常驻会话 sshwebd，或 tmux）。
- 手机上能顺手操作：输入栏、按键栏、历史画面、长按复制。
- Agent 状态卡片和推送：靠各 Agent 的钩子 / 插件 / 终端状态信号认出「运行中、待选择、完成、报错」，推送到手机。
- 会话历史：列出主机上各 Agent 的对话，一键「继续」，在不同 Agent 之间切换。
- 文件管理、端口预览、资源监控、右边栏（项目文件、代码改动）。

支持的主机：Linux（常驻会话或 tmux）、Windows（常驻会话，sshwebd 用 ConPTY）、macOS（常驻会话，v1.85.2 起；项目负责人 2026-11-07 在 Mac 上确认能用）。

## 当前版本和状态

| 项目 | 状态 |
|---|---|
| SSH-WEB（私有库） | v1.85.14 |
| SSH-WEB-Public（原公开库） | 2026-11-08 项目负责人决定不再开源，已改成私有库。2026-11-08 项目负责人让把代码推到 v1.85.12（只推代码，没发 Release、没打镜像；镜像还停在 1.85.7 / 1.85 / latest，公开留着，GitHub 不让公开过的镜像改私有）。平时只推私有库 `origin`，明确说了才推这里（推 main 会自动跑它的测试，令牌没有 Actions 权限，取消不了） |
| sshwebd | 0.1.9（v1.85.2 加了 macOS 版，Linux、Windows 版功能没变，版本号没升，主机上不用换） |
| 自动化测试 | 98 组（v1.85.1 加了 wakescroll、bgout，v1.85.3 加了 freeze，v1.85.4 加了 race，v1.85.10 加了 inresend，v1.85.11 加了 keytouch）。2026-11-08 在测试机上跑 v1.85.8 全套 96 组全部通过（含 sendgap）。2026-11-07 在 4 核 8G 的测试机上跑 v1.85.4 全套（Docker：Playwright 1.49 镜像 + tmux + Node 22.23，同 CI；`sshweb-test-remote`）：95 组通过，sendgap 的「回车 40ms 内写」在容器里实测 43~50ms，v1.85.0、v1.85.3 一样，是机器时序。1G 内存的开发机上内存紧时 mob、lscroll、attach 这类按时序判断的测试会偶尔失败，先看可用内存再重跑，别当成代码问题 |

## 目录结构

- `server.js`：入口。
- `lib/`：服务端。
  - `lib/session/`：一个终端标签的连接（SSH、常驻会话、钩子事件、输入）。
  - `lib/agents/<agent>.js`：每个 Agent 一个文件（钩子安装、事件差异、会话历史、屏幕特征）。
  - `lib/hooks.js`：钩子脚本（hook.sh / hook.ps1 / watch.ps1）和安装、卸载。
  - `lib/agent-sessions.js`：会话历史列表、「继续」、删除对话。
  - `lib/forward.js`：端口预览。
- `public/app/NN-*.js`：网页，按编号顺序拼成一个 app.js（服务端请求时拼）。各 Agent 的网页端特征在 `public/app/09-agents.js`。
- `sshwebd/`：终端守护程序（Go），Docker 构建时编出 exe。不提交编好的文件。
- `test/`：自动化测试，`node test/run.js [名字…]`，每组自己起服务、用模拟 SSH 主机，不碰真实主机。
- `docs/功能详细说明.md`：所有功能的详细说明，改功能要同步更新。

## 开发约定（必须遵守）

- **提交**：改完、测试通过就提交并推送，提交信息用中文，一句话说清改了什么、为什么。只 `git add` 本次相关的文件。在 main 上直接提交。
- **只推私有库**：远程 `origin` 是私有库。原来的公开库 SSH-WEB-Public 2026-11-08 已改成私有、不再开源，项目负责人明确说了才推那里。
- **版本号**：改代码要升版本，`package.json` 和 `package-lock.json` 两处一起改（`package-lock.json` 里有两处），改完跑 `node test/run.js version`。只改文档可以不升。
- **测试**：改了行为要加或改测试；推送前相关测试必须通过，失败就不提交。全套约 15 分钟，机器配置低时分批跑。
- **Agent 相关改动集中在 `lib/agents/` 和 `public/app/09-agents.js`**，不要在通用代码里按 Agent 名字写分支。改别的 Agent 不能影响 Claude Code。
- **新功能要考虑 Windows 主机**（PowerShell / cmd、ConPTY、Windows 版 OpenSSH 的差异）。
- **不写敏感信息**：代码、测试、文档、截图里不出现密码、密钥、真实主机名、IP、私人域名和真实姓名，用 `example.com`、`192.168.1.x` 之类代替。
- **测试不碰真实环境**：用临时目录；端到端实测时要隔离 sshwebd 的 socket，不能执行 pkill 之类会杀掉本机正在用的会话的命令。
- 代码注释和界面文字用中文。

## 各 Agent 适配进度

| Agent | Linux | Windows | 状态从哪来 | 备注 |
|---|---|---|---|---|
| Claude Code | ✅ 实测 | 未测（不需要） | 钩子（settings.json） | 最主要的 Agent |
| Codex 0.166 | ✅ 实测 | 没测（测试机连不上 OpenAI，已决定不再测） | 钩子（hooks.json，要 `/hooks` 批准一次） | 出错结束（额度用完等）不报事件，看屏幕红色「■」行（v1.84.59~60） |
| OpenCode 1.19 | ✅ 实测 | ✅ 实测 | 插件 | |
| OpenCode 2.2 | ✅ 实测 | ✅ 实测 | 终端状态信号 OSC 7501 + 读屏幕 | 数据库换了 session_v2 表；插件接口全换了；后台服务约占 300MB 内存 |
| pi | ✅ 实测 | ✅ 实测 | 扩展 | Windows 上退出事件会丢，靠提示符认出退出 |
| Grok | ✅ 实测 | ✅ 实测 | 钩子 | Windows 版也会执行 Claude Code 的钩子，重复事件已去重（v1.84.56） |
| agy（Antigravity） | ✅ 切换、历史画面实测 | 测试机没登录，没测 | 钩子 | 回答要在 Google 支持的地区才能测 |

「实测」= 真的 SSH-WEB + 真的主机 + 真的 Agent：开起来、说一句、状态变化、会话历史、历史画面、退出、互相「继续」切换。

## 最近完成（v1.84.37 ~ v1.85.14）

- 加 pi 适配；六个 Agent 实机测试后的一批修复；常驻会话选择框里画各 Agent 的标志。
- Agent 之间互相「继续」切换的一系列修复（Linux 31 种切换、Windows 6 种切换实测通过）。
- Windows：OpenCode 会话列表和历史视图；agy 钩子改成 .cmd 小文件；OpenCode 1.x 退出会把 PowerShell 带走（OpenCode 的 bug），「继续」时自动新开常驻会话；watch.ps1 进程泄漏修复。
- OpenCode 2 适配（新表、`opencode session export`、OSC 7501 状态）；Windows 上 OpenCode 数据库按块同步。
- 端口预览先连 127.0.0.1，不通再试 ::1 和 localhost（Windows 的 sshd 把 localhost 解析成 ::1）。
- sshwebd 0.1.9：常驻会话里 Ctrl+C 能打断程序了（以前守护进程带着「忽略 Ctrl+C」的设置传给了会话里的程序）。
- Codex 额度用完等出错结束时，状态显示「报错」并写出原因（以前一直停在「运行中」）。
- 手机上快速滑历史画面不再闪出一大片空白：历史画面打开后马上把前面的历史一次补完，手指在历史画面上滑（含惯性）时不往上补（v1.84.61~63）。
- 安卓 App（私有仓库 SSH-WEB.Android，WebView 套 SSH-WEB）收推送：服务端加 `/api/push/stream`（SSE），内容和 Web Push 一样，断线重连按 Last-Event-ID 补发（v1.84.67）。
- 手机后台回来 / 点推送通知进来（v1.85.1）：常驻会话里程序没开鼠标（Claude Code）时，历史只走历史视图，还没连上、取历史在冷却时滑动吞掉并提示，不再交给 xterm 把它那份旧画面滚上去（以前滚上去就回不来、也没按钮）；终端滚动区往上翻着时显示「回到实时画面」，从输入栏发字也回到最底下；回到前台不再等 8 秒心跳 + 旧连接关闭握手：触屏设备在后台待了 10 秒以上直接换新连接，其余心跳 3 秒没回话就换；换连接时在等的历史作废、不进冷却；点推送通知切过去时关掉历史视图、回到最底下；网页在后台时输出先攒着不写进 xterm（后台定时器被压慢，xterm 处理不过来，回来时 Claude Code 状态行停在旧时间好一阵），回来攒得少直接写、超过 256KB 发 `sync` 要现在的画面（服务端 `sync` 不再只给 lite 连接用）。Alt+↑ / ↓ 切换标签（同 ← / →）。
- macOS 主机能用常驻会话（v1.85.2）：以前 `uname` 报 Darwin 就安静地开普通终端（用户反馈「Mac 上用不了常驻」）。Docker 镜像加编 `sshwebd-darwin-arm64` / `-amd64`；sshwebd 按会话找进程在 macOS 上用 sysctl（`proc_darwin.go`，Linux 的 /proc 版挪到 `proc_linux.go`），语言环境都没设时补 `LC_CTYPE=UTF-8`；服务端记 `os: 'mac'`，靠 /proc 的（选择框目录、tmux 里的历史、tmux 提示）同 Windows 跳过，读 ~/.claude/projects 的选择框标题照样用（`stat` 加了 macOS 写法）。测试用 Linux 版冒充 macOS 版跑通（daemonlinux），项目负责人 2026-11-07 在真 Mac 上确认常驻会话能用。
- 电脑上点推送通知进来很快是最新画面（v1.85.3，Windows + Edge 反馈「要等好久，还卡在旧消息」）：网页在后台被冻住（Edge 睡眠标签、Chrome 省电模式；冻着时 JS 不跑、连接还开着，输出在浏览器里排队，服务端积压超 1MB 还停读 SSH 卡住程序 15 秒），醒来一下子全写进 xterm。现在 `freeze` 时关掉各标签连接、`resume` 重连只补缺的；没收到 freeze、电脑睡眠过的靠定时器认出「JS 停过」（两分半没跑），醒来先到的旧输出不写、换新连接；醒来换连接时不在看的标签只要状态（`wakeLite`，切过去再 `sync`）；点推送切标签时也发心跳查连接（`wakeTab`）。无头 Chromium 冻不住页面（CDP 的 setWebLifecycleState 不生效），测试用派发 freeze / resume 事件、拨 Date.now 模拟（freeze 测试），真 Edge 睡眠标签没实测。
- 回到前台 / 连接可能死了时新旧连接一起试，谁先回话用谁（v1.85.4，手机反馈「点推送进来画面像加载好了，滑动提示历史没准备好」：那是在换新连接，旧连接其实好好的也要白等一次建连接）。旧连接上发带记号的心跳 (`raceTab` / `raceWin`，`public/app/10-session.js`)，同时开新连接；比的时候要发的排着 (`post`)，旧连接上的输出在新连接开始补之后先攒着，谁赢都不重复不缺。触发：手机后台 2 秒以上、网络变了 (`online`、`navigator.connection` 的 type)、JS 停过 → 马上；别的心跳 1.5 秒没回 → 再比；前台打字 / 要历史 2 秒、心跳 5 秒没收到东西 → 比。服务端：同一个页面 (pageId) 的两条连接算一个使用者（`lib/session/size.js` 的 `samePage`），没用上的那条关了使用者交回留下的；新连接赢了按连接编号 (cid) 让服务端马上断开旧连接 (`drop`，`Session.dropClient`)，普通重连的 attach 也带上 `drop`。超过 0.8 秒没好显示「正在连接…」(`syncConnHint`)，和其他提示同一个位置 (`.font-toast`，项目负责人要求提示都放一个地方)，那里有别的提示时先让它，有「重新连接」按钮、重试 3 次以上时交给按钮。v1.85.5~6：所有提示 (`.font-toast` / `.conn-hint`) 从 40% 高挪到终端正中 (项目负责人反馈手机、电脑上都偏上)，锁住的提示显示着时挪到它下面；历史视图里的「已复制」照旧右下角。顺手修了旧连接晚到的关闭事件把新连接的心跳定时器停掉。测试 race（模拟网络都在本机，真手机上的耗时没实测）。
- v1.85.7~8：会话历史去掉「复制」按钮（项目负责人说没什么用）。电脑上滚轮连着滚：浏览器把一串滚动锁在开头碰到的终端上，历史画面打开后剩下的几下滚不动它、要停下来再滚 —— 现在这一串剩下的由网页自己滚（`public/app/55-local-scroll.js` 的 `LS_WHEEL_SEQ`，两下之间 0.7 秒内算一串）。手机 / 平板上历史画面打开后一次补完前面的历史，挪到输入栏往下收完以后（以前正好卡在 0.2 秒的收起动画中间，平板上输入栏停在收了一半）。测试 lscroll（连续滚动用 `Input.synthesizeScrollGesture` 模拟，`mouse.wheel` 每下都是新的一串测不出来）；项目负责人 2026-11-08 在电脑上（真鼠标连着滚）、手机上、平板上（输入栏不再收一半卡住）都确认没问题。
- v1.85.9：没连上时滑动看历史只显示「正在连接…」（马上显示，`syncConnHint(s, true)`），不再另外提示「还没连上，连上后再滑就能看历史」（项目负责人觉得和「正在连接…」重复）；记下这一下（`s.lsWantAt`），10 秒内连上自动打开历史视图（`historyConnected`），往回滑、切标签、连接失败出了「重新连接」按钮就不算了。测试 wakescroll。
- v1.85.10：连接悄悄断了（锁屏、换网络回来，网页还以为连着）时按的键不再丢（项目负责人 iPhone 上「按 Esc 打断 Claude Code，按很多次都没反应、时好时坏」）。网页给打的字 / 按键编号（`postInput`，`ni` 每个标签一个、`n` 往上加），记 15 秒；换上新连接时（新旧连接比赛新的赢了、断了重连）把旧连接最后收到回话之后（再往前留 1 秒）发的补发（`resendInput`）；服务端按编号去重（`lib/ws.js` + `Session.seenInput`），旧连接其实送到了的不执行两次。测试 inresend。在测试机上用真的 Claude Code 2.1.319（假的 Anthropic API 慢慢回答）+ 真的 sshwebd + WebKit 模拟 iPhone 实测：连接正常时按键栏 Esc 0.1～0.25 秒就打断，连接假死时以前按一下丢掉、现在换上新连接后补上。真 iPhone 没实测；服务重启后重连可能把重启前已经执行过的最后一两个按键再执行一次（服务端不记编号），很少见，没处理。
- v1.85.11：手机按键栏手指抬起就算按了，不等浏览器的 click（`public/app/30-mobile-input.js` 的 touchend）。另一根手指搭在屏幕上（拿手机时拇指、手掌碰着）时浏览器不发 click，按钮亮了一下却没发出去 —— 项目负责人「在别的高性能主机上也要按好多次 Esc」，测试机上用真的 Claude Code + WebKit 模拟 iPhone 测过回答、思考、跑命令三种状态，连接正常时 Esc 都在 0.1～0.4 秒内停，只剩触摸这一种对得上。同一根手指按下抬起、没挪 10px、按键栏没被滑才算，算了就拦下之后的 click（不按两次）。测试 keytouch（用两根手指的触摸模拟）。真 iPhone 没实测。v1.85.12：输入栏的 ↵ 发送按钮也一样（`pressOnRelease`，按键栏和 ↵ 共用）；📎 要打开选文件的窗口，没改，还是 click。同版本：画面一直在刷新（连着几条消息间隔都不到 0.4 秒，`s.busyOut`；连接断了停在断之前的值）时按 Esc / Ctrl+C，0.8 秒（`URGENT_REPLY_MS`）没动静就新旧连接一起试，别的按键还是 2 秒；连接假死时 Esc 补到从 2.06 秒缩到 0.86 秒（测试 inresend）。
- v1.85.13：手机 / 平板回到实时画面时输入框不再被压扁（项目负责人平板上转屏、转回来，进历史画面再回来遇到）。窗口大小变了会重算输入框高度（`autosizeMobile`），历史画面开着时输入栏是 `display: none`，量出 0、输入框被设成 2px 高（加内边距 18px）；转屏、地址栏伸缩报的窗口变化正好赶上历史画面开着就会这样。现在输入栏藏着时不量，记下来，输入栏出来时（`ResizeObserver` 盯着 `#mobileBar`）再量。测试 lscroll（手机、平板各模拟一次：没修时 40px → 18px）。
- v1.85.14：手机 / 平板 / App 上没连上（锁屏回来、换网络、正在重连）时点 ↵，打的字不再丢：以前 `mobileEnter` 先清空输入框，`submitText` 没连上 (`!s.sid`) 不发，字就没了；打了字再点按键栏的键 (`takeText`) 也一样。现在字留在输入框里（同电脑输入框），马上显示「正在连接…」(`syncConnHint(s, true)`)；没连上时按的键 (`send` 里发不出去) 也马上显示。测试 inresend。测试机上逐个过了一遍：iPhone、iPad 竖横屏（WebKit），安卓手机、平板（Chromium，App 的 WebView 同内核），电脑 Chrome、Safari：按键栏、发送、输入栏藏着时窗口变化后的输入框高度、重连时字留着都正常。真 Claude Code 实测：连接悄悄断了时连按 Esc，补发后的效果和连接好时一样（连按 3 下都会打开 Claude Code 自己的 Rewind 回退菜单：第 1 下打断，后 2 下是闲着时的「连按两下 Esc」；2 下不会），连按 2 下 Ctrl+C 只打断、不退出。
- Windows 上第一次打开 OpenCode 会话历史不再等整个数据库拷完：列表走 OpenCode 2 后台服务的接口，历史画面先导出这一条，数据库在后台慢慢拷（v1.84.65）。
- OpenCode 2 在 Linux 上实测补全：插件新旧版都能加载、状态里写出你说的话和回复、认出打断、「继续」不再把命令打进还没退干净的 OpenCode（v1.84.64）。

## OpenCode 2 适配要点（2026-11-04 Linux 实测通过）

- **插件**：OpenCode 2 要求 `export default { id, setup }`，旧插件加载失败会弹「Plugin failed」、吞掉第一句话。现在插件写成 `export default { id, server, setup }`：OpenCode 1.x 用 `server()`（`readV1Plugin`），OpenCode 2 用 `id + setup()`（什么都不做）。连上装了钩子的主机时，SSH-WEB 自己装的旧版插件自动换成新版（`lib/hooks.js` 的 `refreshPlugins`）。
- **状态**：靠 OSC 7501（`lib/session/hooks.js` 的 `onProgramStatus`），信号里只有对话标题。你说的话、回复、是不是被打断从屏幕上读（`lib/agents/opencode.js` 的 `events.oscScreen`）：你说的话是和输入框同色的「┃」框（工具输出是暗色的「┃」框），回复在页脚「Build · 模型 · 4.7s · …」上面，页脚末尾「· interrupted」= 被打断。
- **时序**（实测）：开始干活的信号到的时候，对话区里还是上一轮；做完 / 打断的信号比页脚早几百毫秒，慢的机器上回复的字比页脚还晚。所以你说的话在整轮干活期间一直留意，做完 / 打断等页脚和回复画出来再报。
- **「继续」**：OpenCode 2 退出时先清界面、过几秒才清程序状态、真的退出。状态没清掉时，「安静 2 秒」不算回到 shell（免得命令被它吃掉）；光标那行认得出是 shell 提示符就马上发（Ctrl+C 退出时它不一定清状态）。认出它退出了，残留的状态一起清掉。

## 阶段状态

2026-11-04 这个阶段完结，公开库发版 v1.85.0（加了安卓 App 的推送流，版本号从 1.85 开始）。之后只修 bug 和点名的改动。

已知没测到的（风险低，有条件时再补）：

- Windows 上 OpenCode 2 的打断：识别逻辑和 Linux 同一套，Linux 上实测通过；Windows 上读屏幕（你说的话、回复）、旧插件自动换新、OpenCode 和 pi 互相「继续」切换、会话历史都已实测通过（v1.84.65）。
- agy 的回答、钩子通知没在真机上完整测过（测试机地区不支持 / 没登录）。
- 手机真机只靠自动化测试模拟；手机历史画面快滑空白已由项目负责人真机确认解决。
- macOS 常驻会话已在真 Mac 上确认能用（2026-11-07），没专门逐项测的：钩子 (hook.sh 在 macOS 上) 报状态、Claude Code 通过 SSH 读钥匙串里的登录信息、补上的 LC_CTYPE=UTF-8 下中文显示。
- PowerShell 5.1 不认 Ctrl+U：退出 Agent 时发的 Ctrl+U 是给 Agent 的，实际碰不到 PowerShell，不处理。

## 已经确定不做的

- 在线编辑器、分屏（已有终端搜索）。
- 元素点选、Docker 面板、Face ID 等对照同类项目推荐的功能。
- 切标签时保留 WebGL 渲染器（试过，会画面错乱，已撤回）。
