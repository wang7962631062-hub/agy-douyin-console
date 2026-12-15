# AGY抖音猫猫控制台 (`agy-douyin-console`)

独立 **Antigravity** 插件（支持左侧主栏全屏视图 + 对话右侧 Aux Pane + Sidecar 本地代理），把「抖音好友/群聊主动社交（dyonebot）」「持久化浏览器挑食刷视频与全套互动」「后台仅巡检消息 / 前台刷视频解耦」「好玩视频主动分享」「主动爬取词库与人设自我迭代」「自定义人设」整合在一个控制台里。

## 核心功能

- **合规持久化浏览器优先（后台无人值守不依赖 Hub 窗口）**：默认使用插件自带的 Playwright 持久化可见浏览器（自动检测 Edge / Chrome，或支持 CDP 接管，独立资料目录 `~/.gemini/agy-douyin-console/browser-profile` 扫码一次长期保活），彻底避免后台会话触发 `conversation is not open in any Hub window`；控制台也支持按需切回「仅 Antigravity 内置浏览器」模式。
- **后台定时仅回消息 / 前台触发刷视频解耦（`roam.backgroundSocialOnly`）**：控制台一键开启后，后台定时任务只通过本地 `dyonebot` HTTP API 巡检并回复白名单群聊 `@` 提及与好友私聊（不弹浏览器）；点「立刻去逛一趟」或前台喊猫猫时再用持久化浏览器挑食刷推荐流、点赞、收藏、发文字/无字梗图评论与分享。关闭该开关即可后台无人值守自动刷视频。
- **抖音好友 / 群聊读取与主动说话（`💬 主动社交与分享`）**：
  - 面板内一键扫码或粘贴 Cookie + `bd-ticket-guard` 发信密钥托管 `dyonebot`；
  - 内置 `blackboxprotobuf` 真实内层回包解包与 `7523` 群聊仅自己可见风控熔断告警、一键解除保护；
  - **双通道高可用私信/群聊发送**：协议直发遇 `8610` / `7911` 风控时自动无缝降级至已登录持久化 Edge 独立消息页真实发出（具备聊天窗口标题防串台边界隔离、常规贴纸优先走抖音自带「笑脸 → 爱心收藏表情」秒发、自画梗图原图上传延迟清理、群 `@` 转标准 OneBot `[CQ:at]` 秒回）；
  - 支持 **🔄 一键拉取抖音关注/互关好友**、**按抖音号 / 主页链接 / 昵称解析添加好友**、备注「关系与爱看口味」，并支持 **⚡ 一键热同步勾选名单至 AGY哈基米控制台白名单**；
  - 自动读取抖音好友列表与群聊列表、查看群聊与好友最近聊天记录；
  - 在总开关、目标勾选白名单、深夜勿扰时段、每日主动配额、单目标冷却与敏感词审计保护下，支持猫猫主动找好友或群聊搭话；
  - 刷到爆笑/萌宠视频时，优先通过 `send_share_aweme` / `share_video.py` 发送 **抖音原生视频卡片**（失败自动降级文本链接），附一句自然安利吐槽语主动分享给对味的好友或群聊。
- **挑食刷抖音：推荐流纯下滑 + 点赞 / 收藏 / 评论全支持**：
  - 全程停留在推荐流通过下滑（`dy_next_video`）切下一条视频（不主动跳搜索页），内置 `/jingxuan` 瀑布流自动切推荐流与滚轮+按键双保险切视频；
  - 可自定义「挑食标准」「想看的偏好」「自动划走的关键词（直播/带货/鸡汤等）」；
  - 独立控制点赞、收藏、评论、无字梗图评、主动分享开关与单趟上限，实时记录每条视频的互动轨迹；
  - **零绕过验证码**：检测到人机验证弹窗立刻暂停并提示人工处理。
- **自定义人设 + 先联网查梗再入库 + 自我迭代与回滚（`🎭 人设与词库`）**：
  - 内置 4 套人设预设（阳光抽象猫猫 / 冷感神评吐槽手 / 萌宠狂热吸猫党 / 沙雕冲浪搭子），所有字段（名字、身份、性格、说话风格、口癖、偏爱/讨厌题材、主动社交风格、自定义规则）均可自由编辑；
  - 刷抖音看热评时自动过滤广告/@提及脏词，遇到拿不准出处或双关含义的网络新梗**先联网查清原意与适用场景再入库**（绝不望文生义乱套梗），重复出现自动累加频次权重；
  - 开启 `autoEvolve` 后，可按词库热度与近期见闻自我迭代新口癖与表达习惯，所有演进特征与版本历史在控制台完全可见、支持单条开关/删除及 **↩ 一键回滚历史快照**，并可选自动同步至 `~/.gemini/agy-hakimipara/roles/` 角色卡实现私信/群聊与刷抖音共用同一个灵魂。
- **📦 随仓附带 `templates/dy-bot/` 完整通用桥接脚本**：包含 `run_bridge.py`（内置 OneBot v11 反向 WS + `127.0.0.1:6701` HTTP API + `blackboxprotobuf` 真实回包解包 + `7523` 群风控熔断器 + `8610/7911` 持久化 Edge 自动兜底 + 原生视频卡片分享）、`login_qr.py`、`share_video.py`、`friends_sync.py`，开箱即用。

## 安装与使用

### 方式一：Git 克隆

```bash
git clone https://github.com/wang7962631062-hub/agy-douyin-console.git ~/.gemini/config/plugins/agy-douyin-console
cd ~/.gemini/config/plugins/agy-douyin-console
npm install
```

### 可选：私聊 / 群聊与主动社交桥接（dyonebot）

如需使用好友/群聊读取、主动搭话与好玩视频分享功能，请将 `dyonebot` 部署在 `~/.gemini/antigravity/scratch/dyonebot`（或通过环境变量 `DYONEBOT_ROOT` 指定路径）。扫码或粘贴凭据登录成功后，控制台会自动保活拉起聊天桥。

## MCP 服务与工具

- `agy-douyin-console_console`：`open_douyin_console`（注册客户端左侧主栏与右侧面板入口，支持 `home` / `social` / `persona` / `harvested` / `activity` 页签）
- `agy-douyin-console_douyin`：
  - 基础与放风：`dy_status`、`dy_launch_browser`、`dy_roam_check`、`dy_roam_progress`、`dy_roam_finish`、`dy_record_interaction`（持久化模式下同步执行点赞/收藏点击）
  - 主动社交与分享：`dy_list_contacts`、`dy_get_chat_history`、`dy_proactive_chat`、`dy_share_video`
  - 人设与词库：`dy_get_persona`、`dy_collect_lexicon`、`dy_evolve_persona`
  - 语料与草稿：`dy_read_current_video`、`dy_next_video`、`dy_search_videos`、`dy_draft_comment`、`dy_post_comment`、`dy_list_drafts`、`dy_list_harvested`

## 隐私与安全说明

- 本仓库仅包含插件源码与配置模板，**不包含**任何个人 Cookie、登录凭据、会话日志或浏览器资料。
- 所有运行态数据（令牌、人设、词库、主动社交记录、热评库、活动日志等）均保存在用户本机 `~/.gemini/agy-douyin-console/`，本地桥接服务仅监听 `127.0.0.1` 并启用 Host/Origin 白名单与高熵令牌校验。
