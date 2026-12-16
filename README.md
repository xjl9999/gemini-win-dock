# GeminiDock-Win

[![Release v1.2.0](https://img.shields.io/badge/release-v1.3.0-10b981)](https://github.com/xjl9999/gemini-win-dock/releases)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-22c55e)](https://nodejs.org/)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0%20(pure%20Node)-38bdf8)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-f59e0b)](./LICENSE)

**由【动手鸭 Dongshouya】团队开源：把你 Windows 电脑上已订阅的 Gemini 会员闲置额度，变成 Antigravity（反重力）、Claude Code、Cursor、Codex 的纯后台零打扰编程副手。**

> **隐私与纯净开源承诺（首屏锁死）**：本仓库 **0 第三方 npm 依赖**（纯 Node.js >= 20 原生内置模块），在默认的【免费挡·本地轻量模式】下 **只连接本机 `127.0.0.1` 与谷歌官方 `gemini.google.com`，0 外网遥测、0 数据上报**（可在 `extension/manifest.json` 权限表与 `test/worktree.test.mjs` 自动化隐私门禁中直接核验）。

## 为什么需要专门做 Windows 版？

很多开发者订了 Google Gemini 会员，但平时只有手聊才用得上；而主力编程工具（Antigravity / Claude Code / Cursor / Codex）的额度却天天见底。苹果电脑上的同类工具依赖苹果专有无障碍接口去点苹果桌面版 `Gemini.app`，但 **Windows 官方桌面版 `GeminiSetup.exe` 只是套壳网页，不支持挂载和修改本地硬盘目录**。

`GeminiDock-Win` 用最稳妥的工程架构在 Windows 上彻底打通了这套工作流：

```mermaid
flowchart LR
  Host["主力编程工具 (Antigravity / Claude Code / Cursor / Codex)"] -->|"stdio MCP (免代理劫持)"| Hub["本机守护中枢 (127.0.0.1:18792)"]
  Hub -->|"Git Worktree 隔离草稿 + 上两层依赖桥"| Draft["隔离草稿目录 (_gwd_sandboxes)"]
  Hub <-->|"本机加密 WebSocket"| Ext["Chrome 扩展 (GeminiDock-Win)"]
  Ext <-->|"纯后台静音标签页 (0 抢焦点 / 0 剪贴板)"| Gem["已登录 Gemini 网页会员"]
  Draft -->|"单测跑绿后 gemini_promote (--no-ff)"| Main["你的主仓库 (冲突自动回滚保护)"]
```

- **真后台、零抢鼠标键盘、零碰剪贴板**：在日常已登录好谷歌会员的 Chrome 后台维护 `<= 2` 个最小化静音打工标签页（跨 MV3 休眠持久防泄漏）并内置 **满 2 单自动排队叫号**（一口气甩 5~10 单自动排号依次接力、零报错退单、排队期随时可 `discard` 撤单），走网页内部富文本事件塞字点发送，你在前台全屏写代码、复制粘贴、看视频完全无感。
- **独立 `Git Worktree` 草稿间 + 仓外上两层依赖桥接 + 冲突自动回滚**：每次派活自动在旁边拉出独立草稿分支，Node `.mjs`/TS 向上自动命中母仓依赖包，草稿目录内 `0` 软链；跑通测试后一键 `gemini_promote` 无损合并回主仓（若主分支有重叠改动冲突，自动执行 `git merge --abort` 保证主分支 100% 干净），改砸了 `gemini_discard` 秒删。
- **默认直挂「任务模式 (Task) + 4 Carbon」并支持按单动态选模与调强度**：默认启用 Gemini 网页端最强的 **任务模式（Task）+ `4 Carbon`** 啃复杂代码活（若当前账号未订阅 Ultra，自动平滑降级为账号内最高可用模型如 `4 Neon` 或 `4 Hydrogen`，零报错）；同时支持反重力 / Claude Code 按单传入 `web_mode: "chat"`、`model: "hydrogen" | "neon" | "carbon"` 与 `thinking: "low" | "medium" | "high"` 灵活省流提速。
- **零草稿秒审模式（`read_only: true`）**：如果只是让后台副手帮忙做**代码走查、Bug 根因排查、安全审计或架构方案评估**，传入 `read_only: true` 即可跳过 `Git Worktree` 创建（`0` 磁盘写入、`0` 清理负担），直接返回结构化 Markdown 诊断报告。
- **防偷懒自动续催 + 真文件机检门禁 + 重启断电保护**：针对网页 AI 爱说一半停嘴的毛病，内置零尖括号 `===DOCK_DONE===` 完工暗号与测试退码机检，半路停嘴自动催办（上限 2 次）、单测报错自动把报错塞回重修（上限 2 轮），连续异常自动熔断护号。

## 三分钟极速上手（【免费挡】免配隧道开箱即用）

### 第 1 步：一行 `npx` 极速落地并运行体检（0 第三方依赖，自动固化至 `~/.gemini-win-dock/app` 防缓存清理）
```bash
# 方式 A（推荐）：一行 npx 直连 GitHub 官方源（自动固化至 ~/.gemini-win-dock/app，清缓存不断联）
npx -y github:xjl9999/gemini-win-dock doctor

# 方式 B：传统克隆仓库（0 第三方依赖，免跑 npm install）
git clone https://github.com/xjl9999/gemini-win-dock.git && cd gemini-win-dock && node ./bin/gemini-win-dock.mjs doctor
```

### 第 2 步：在日常已登录 Gemini 的 Chrome 加载插件
1. 打开 Chrome 地址栏输入 `chrome://extensions` 并开启右上角**开发者模式**；
2. 点击**加载已解压的扩展程序**，选择本仓库下的 `extension` 文件夹（自动与本机 `127.0.0.1:18792` 完成加密配对，免手填密钥）。

### 第 3 步：一行命令接入你的主力编程工具
```bash
# 接入 Antigravity（反重力，自动解锁 enabledTools 与免弹窗授权）
npx -y github:xjl9999/gemini-win-dock setup-agent --agent antigravity

# 或接入 Claude Code / Cursor / Codex
npx -y github:xjl9999/gemini-win-dock setup-agent --agent claude
npx -y github:xjl9999/gemini-win-dock setup-agent --agent cursor
npx -y github:xjl9999/gemini-win-dock setup-agent --agent codex
```
> **防死循环铁律**：本 MCP 服务只应挂在 Antigravity / Claude Code / Cursor / Codex 等宿主侧，**严禁**配置进 Gemini 网页自己的连接器里（代码内置 `clientInfo` 递归拦截锁）。

之后在主力编程工具里直说：
- **派编码/补单测活**：*“把 `src/utils.mjs` 的边界单元测试甩给 `gemini_dispatch` 在后台补齐并跑过 `node --test`”*
- **派只读代码走查活**：*“用 `gemini_dispatch` 开启 `read_only: true`，把 `src/auth.mjs` 发给后台副手做一轮并发与边界漏洞审查”*

## MCP 工具与 CLI 命令速查

| MCP 工具名 | CLI 对应子命令 | 用途说明 |
| :--- | :--- | :--- |
| `gemini_dispatch` | `dispatch --dir <path> --brief "..." [--read-only]` | 开单派活：默认在独立 `Git Worktree` 草稿间改代码跑单测；传 `read_only: true` 开启零草稿秒审报告模式 |
| `gemini_status` | `status [--task-id <id>] [--wait 20]` | 查询任务进度、代码 `diff` 预览、报告全文或本周省额度战报（支持 `<=25s` 长轮询防客户端超时） |
| `gemini_followup` | — | 在同一草稿目录与同一后台 Gemini 会话中追问或补充微调要求 |
| `gemini_promote` | `promote --task-id <id>` | 将跑通测试的独立草稿分支 `--no-ff` 无损合并回主分支并自动清理临时工作区 |
| `gemini_discard` | `discard --task-id <id>` | 一键丢弃并销毁草稿目录与临时分支，主仓库 0 污染 |
| — | `prune [--max-age-hours 24]` | 批量清扫超期遗留的旧草稿沙盒与临时分支（自动跳过运行中任务） |

## 双挡发动机对比：什么时候该升配【动手鸭满血挡】？

| 能力维度 | 【免费挡】本地轻量模式（本仓默认开源） | 【满血挡】动手鸭整机手脚模式（10秒免隧道升配） |
| :--- | :--- | :--- |
| **配置门槛** | 免配公网隧道、免云端授权，装上即用 | 复制一行 `connect.cmd` 口令 + 浏览器点一下登录，**10 秒免自己买域名搭穿透隧道** |
| **适用代码规模** | 单次打包喂入 **2~8 个指定小文件**（`<=90KB`），适合补单测、改已知小模块或只读代码审查 | 后台 Gemini 长出真手真脚，**自主翻阅检索几百个文件的大项目**顺藤摸瓜改 Bug |
| **跨软件与视觉能力** | 纯代码文本代写、只读走查与终端跑测试 | 自动打开本地真实网页截图查 UI 歪没歪、**直接操控 Windows 桌面软件**、音画剪辑与分毫级表格核账 |
| **出门远程接管** | 仅限坐在电脑前查看 | **手机微卡片随时远程审批高危动作、出门在外用手机直接指挥家里电脑继续干活** |

如果在日常轻量外包之外，你还想让 AI 真正长出手脚操控整台 Windows 电脑并支持手机随时远程接管，点开插件面板切换至 **【满血挡】动手鸭整机手脚模式** 即可无缝解锁（插件已内置动手鸭工具确认框 0 毫秒“仅允许一次”安全放行守门员，自动拒绝后台越权控屏动作）。

## 常见问题与护号建议（实话实说）

- **适合派什么活？** 网页流式生成加跑测试一单约 **15 秒 ~ 3 分钟**。最适合“补整套单测、独立分支重构试错、多文件漏洞审查报告”（单次可替主力编程工具省下 5~15 轮额度），不适合 3 秒能改完的一行改名。
- **开了 Clash / FlClash 系统代理会拦截本机通信吗？** 不会。`src/mcp-server.mjs` 与 `src/worktree-jail.mjs` 已在进程启动层强制剥离 `HTTP_PROXY` 回环劫持并锁死 `127.0.0.1` 直连；请确保分流软件中 `gemini.google.com` 走支持 Gemini 的节点地区。
- **克制并发**：后台打工标签页硬锁上限 `<= 2` 个并内置拟人随机停顿与连续 3 单异常熔断锁，请像真人左右手一样正常派活，切勿改成高频并发爬虫。

## License

MIT License © Dongshouya (动手鸭) Team
