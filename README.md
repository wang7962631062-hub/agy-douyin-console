# AGY抖音猫猫控制台 (`agy-douyin-console`)

独立 **Antigravity** 插件（支持左侧主栏全屏视图 + 对话右侧 Aux Pane + Sidecar 本地代理），把「抖音私聊 / 群聊全自动接入（dyonebot）」与「内置浏览器自动刷抖音放风」整合在一个极简控制台里。

## 核心功能

- **严格仅限 Antigravity 内置浏览器（零外置弹窗）**：内置 `rules/NO_EXTERNAL_BROWSER.md` 禁令，所有刷视频、看热评、发图文评论操作一律通过 Antigravity 内置 `browser` 子 Agent 完成，绝不拉起本机 Edge / Chrome。
- **抖音私聊 / 群聊全自动接入（dyonebot 托管）**：
  - 面板内直接生成扫码登录二维码，实时展示扫码状态与底层日志；
  - 完整透出抖音风控错误（如 `error_code=2046` 安全验证），不再误报超时；
  - 内置 **Cookie + 发信安全密钥（`bd-ticket-guard`）导入**：遇到 `2046` 扫码风控时，可粘贴网页版 `douyin.com` 的完整 Cookie（收消息）并用面板内置的一键 Console 提取命令补齐 `DY_TICKET / DY_TS_SIGN / DY_CLIENT_CERT / DY_PRIVATE_KEY`（发私信必需），自动校验是否同一次登录并原子写入 `.env`；
  - 内置 **收发自检与哈基米白名单联动体检**：自动检查收发凭据是否齐备、检测 `AGY哈基米控制台` 白名单是否为空，并列出最近收到私信的抖音好友 ID 支持一键复制放行。
- **自动刷抖音放风（极简三控）**：
  - 只控 3 件事：去不去（开关）、啥时候去（允许时段 & 间隔）、去多久（单趟时长 & 最多看/评条数）；
  - 支持每日评论上限、最小冷却间隔、出站敏感路径/凭据过滤、无字梗图表情包与热评语料自动采集；
  - **零绕过验证码**：检测到人机验证弹窗立刻暂停并提示人工处理。
- **热评语料库 & 实时动态日志**：自动沉淀高赞热评到 `~/.gemini/agy-douyin-console/state/harvested.json`，方便搭配 `shuo-ren-hua` 技能使用。

## 安装与使用

### 方式一：下载 Release 压缩包（推荐）

1. 在本仓库 [Releases](https://github.com/wang7962631062-hub/agy-douyin-console/releases) 页面下载最新的 `agy-douyin-console-v1.0.0.zip`。
2. 解压到 Antigravity 插件目录：
   - Windows: `%USERPROFILE%\.gemini\config\plugins\agy-douyin-console`
   - macOS / Linux: `~/.gemini/config/plugins/agy-douyin-console`
3. 进入该目录安装依赖（需要 Node.js >= 20）：
   ```bash
   cd ~/.gemini/config/plugins/agy-douyin-console
   npm install
   ```
4. 重启 Antigravity 并在插件管理中启用 **AGY抖音猫猫控制台**，即可从左侧栏、右侧面板 `+` 菜单或对话中直接打开。

### 方式二：Git 克隆

```bash
git clone https://github.com/wang7962631062-hub/agy-douyin-console.git ~/.gemini/config/plugins/agy-douyin-console
cd ~/.gemini/config/plugins/agy-douyin-console
npm install
```

### 可选：私聊 / 群聊全自动桥接（dyonebot）

如需使用面板「第一步：抖音私聊 / 群聊全自动接入」，请将 `dyonebot` 部署在 `~/.gemini/antigravity/scratch/dyonebot`（或通过环境变量 `DYONEBOT_ROOT` 指定路径）。扫码或粘贴 Cookie 登录成功后，控制台会自动保活拉起聊天桥。

## MCP 服务与工具

- `agy-douyin-console_console`：`open_douyin_console`（注册客户端左侧主栏与右侧面板入口）
- `agy-douyin-console_douyin`：`dy_status`、`dy_read_current_video`、`dy_next_video`、`dy_search_videos`、`dy_draft_comment`、`dy_post_comment`、`dy_roam_check`、`dy_roam_finish`、`dy_list_drafts`、`dy_list_harvested`

## 隐私与安全说明

- 本仓库仅包含插件源码与配置模板，**不包含**任何个人 Cookie、登录凭据、会话日志或浏览器资料。
- 所有运行态数据（令牌、草稿箱、热评库、活动日志等）均保存在用户本机 `~/.gemini/agy-douyin-console/`，本地桥接服务仅监听 `127.0.0.1` 并启用 Host/Origin 白名单与高熵令牌校验。
