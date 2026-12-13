# GeminiDock-Win

**由【动手鸭 Dongshouya】团队开源：把你 Windows 电脑上已订阅的 Gemini 会员闲置额度，变成 Antigravity（反重力）、Claude Code、Cursor、Codex 的纯后台零打扰编程副手。**

> **隐私与纯净开源承诺（首屏锁死）**：本仓库 **0 第三方 npm 依赖**（纯 Node.js >= 20 原生内置模块），在默认的【免费挡·本地轻量模式】下 **只连接本机 `127.0.0.1` 与谷歌官方 `gemini.google.com`，0 外网遥测、0 数据上报**（可在 `extension/manifest.json` 权限表直接核验）。

## 为什么需要专门做 Windows 版？

很多开发者订了 Google Gemini 会员，但平时只有手聊才用得上；而主力编程工具（Antigravity / Claude Code / Cursor / Codex）的额度却天天见底。苹果电脑上的 `GeminiDock` 依赖苹果专有无障碍接口去点苹果桌面版 `Gemini.app`，但 **Windows 官方桌面版 `GeminiSetup.exe` 只是套壳网页，不支持挂载和修改本地硬盘目录**。

`GeminiDock-Win` 用最稳妥的工程方案在 Windows 上彻底打通了这套工作流：

- **真后台、零抢鼠标键盘、零碰剪贴板**：在日常已登录好谷歌会员的 Chrome 后台开 1~2 个最小化静音打工标签页，走网页内部富文本事件塞字点发送，你在前台全屏写代码、复制粘贴、看视频完全无感。
- **独立 `Git Worktree` 草稿间 + 仓外上两层依赖桥接**：每次派活自动在旁边拉出独立草稿分支，Node `.mjs`/TS 向上自动命中依赖包，草稿目录内 `0` 软链，跑通测试后再一键 `gemini_promote` 无损合并回主仓，改砸了 `gemini_discard` 秒删，主目录零污染。
- **防偷懒自动续催 + 真文件机检门禁**：针对网页 AI 爱说一半停嘴的毛病，内置完工暗号与测试退码机检，半路停嘴自动催办（上限 2 次），连续异常自动熔断护号。

## 三分钟极速上手（【免费挡】免配隧道开箱即用）

### 第 1 步：克隆仓库并运行体检（0 第三方依赖，免跑 `npm install`，自动生成本机配对令牌）
```bash
git clone https://github.com/xjl9999/gemini-win-dock.git
cd gemini-win-dock
node ./bin/gemini-win-dock.mjs doctor
```

### 第 2 步：在日常已登录 Gemini 的 Chrome 加载插件
1. 打开 Chrome 地址栏输入 `chrome://extensions` 并开启右上角**开发者模式**；
2. 点击**加载已解压的扩展程序**，选择本仓库下的 `extension` 文件夹（自动与本机 `127.0.0.1:18792` 完成加密配对，免手填密钥）。

### 第 3 步：一行命令接入你的主力编程工具
```bash
# 接入 Antigravity（反重力）
node ./bin/gemini-win-dock.mjs setup-agent --agent antigravity

# 或接入 Claude Code / Cursor / Codex
node ./bin/gemini-win-dock.mjs setup-agent --agent claude
node ./bin/gemini-win-dock.mjs setup-agent --agent cursor
node ./bin/gemini-win-dock.mjs setup-agent --agent codex
```
> **防死循环铁律**：本 MCP 服务只应挂在 Antigravity / Claude Code / Cursor / Codex 等宿主侧，**严禁**配置进 Gemini 自己的工具列表里。

之后在主力编程工具里直说：*“把 `src/utils.mjs` 的边界单元测试甩给 `gemini_dispatch` 在后台补齐并跑过 `node --test`”*，即可派完不管、坐等收菜！

## 双挡发动机对比：什么时候该升配【动手鸭满血挡】？

| 能力维度 | 【免费挡】本地轻量模式（本仓默认开源） | 【满血挡】动手鸭整机手脚模式（10秒免隧道升配） |
| :--- | :--- | :--- |
| **配置门槛** | 免配公网隧道、免云端授权，装上即用 | 复制一行 `connect.cmd` 口令 + 浏览器点一下登录，**10 秒免自己买域名搭穿透隧道** |
| **适用代码规模** | 单次打包喂入 **2~8 个指定小文件**（`<=90KB`），适合补单测、改已知小模块 | 后台 Gemini 长出真手真脚，**自主翻阅检索几百个文件的大项目**顺藤摸瓜改 Bug |
| **跨软件与视觉能力** | 纯代码文本代写与终端跑测试 | 自动打开本地真实网页截图查 UI 歪没歪、**直接操控 Windows 桌面软件**、音画剪辑与分毫级表格核账 |
| **出门远程接管** | 仅限坐在电脑前查看 | **手机微卡片随时远程审批高危动作、出门在外用手机直接指挥家里电脑继续干活** |

如果在日常轻量外包之外，你还想让 AI 真正长出手脚操控整台 Windows 电脑并支持手机随时远程接管，点开插件面板切换至 **【满血挡】动手鸭整机手脚模式** 即可无缝解锁（插件已内置动手鸭工具确认框 0 毫秒单次安全放行守门员）。

## 适用边界与护号建议（实话实说）

- **适合派“分钟级整块独立活”**：网页流式生成加跑测试一单约 **1.5 ~ 4.5 分钟**。适合“补整套单测、独立分支重构试错、多文件核对报告”，不适合几秒钟的查单个函数。
- **克制并发**：后台打工标签页硬锁上限 `<= 2` 个并内置拟人随机停顿，请像真人左右手一样正常派活，切勿改成高频并发爬虫。

## License

MIT License © Dongshouya (动手鸭) Team
