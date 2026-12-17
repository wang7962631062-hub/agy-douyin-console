---
name: douyin-console
description: 打开和管理 AGY抖音猫猫控制台（主动读取抖音好友/群聊并搭话、内置浏览器挑食刷抖音点赞收藏评论、好玩视频主动分享给好友/群聊、主动爬取收集词库与人设自我迭代、自定义人设）。当用户提到打开抖音控制台、看抖音、刷抖音、找抖音好友群聊说话、分享好玩视频、收集词库或调整抖音猫猫人设时激活此技能。
---

# AGY抖音猫猫控制台使用指南

> [!IMPORTANT]
> **浏览器与后台调度模式（默认持久化浏览器 + 后台消息优先）**：
> - **默认刷视频模式**：使用插件自带的 Playwright 持久化可见浏览器（`dy_launch_browser` → `dy_read_current_video` / `dy_next_video` / `dy_search_videos` / `dy_post_comment` / `dy_record_interaction`），独立资料目录 `~/.gemini/agy-douyin-console/browser-profile` 扫码一次长期保活，**彻底摆脱 Antigravity Hub 窗口限制**，后台无人值守也能稳定运行。
> - **后台定时仅回消息模式 (`roam.backgroundSocialOnly`)**：开启后，后台定时唤醒只通过本地 `dyonebot` HTTP API 巡检并回复群聊 `@` 提及与私聊消息（**完全不拉浏览器**）；刷推荐流由前台手动触发（点击控制台「立刻去逛一趟」或在对话里喊猫猫开刷），或者在控制台关闭该开关后由持久化浏览器后台自动刷。
> - **兼容内置浏览器模式**：仅当用户在控制台切回 `builtin_only`（或开启 `forbidExternalBrowser: true`）时，才使用 Antigravity 内置 `browser` 子 Agent（`Model="flash"`）。

- **零逆向、零绕过**：绝不伪造签名参数，绝不尝试破解或绕过任何滑块/旋转验证码。
- **遇到验证码/未登录立即停手**：检测到 `captchaRequired` 或 `loginRequired` 时立即停止刷视频并调用 `dy_roam_finish` 汇报，由用户在持久化抖音浏览器窗口中手动扫码或划完验证。

## 1. 打开控制台面板

- **左侧主栏 / 右侧面板**：启用插件后，在 Antigravity 左侧栏或右侧面板 `+` 菜单中点击 **「AGY抖音猫猫控制台」**。
- **对话内唤起**：调用 `agy-douyin-console_console` MCP 服务的 `open_douyin_console` 工具（可传 `page`: `home` / `social` / `persona` / `harvested` / `activity`）。
- **Sidecar 链接**：`[AGY抖音猫猫控制台](sidecar://agy-douyin-console/douyin_studio/)`。

## 2. 抖音操作工具 (`agy-douyin-console_douyin`)

### 基础状态与放风调度
- `dy_status`：查看浏览器连接/登录态、聊天桥、安全闸门、放风预算、主动社交配额、当前人设版本与词库数量。
- `dy_roam_check` / `dy_roam_finish`：领取一趟带有人设提示词、模式标识（`browserMode` / `socialOnly`）、挑食标准与点赞/收藏/评论/分享预算的放风任务，以及结束收队。
- `dy_launch_browser`：启动或置顶插件自带的持久化可见抖音浏览器（Edge / Chrome / CDP），独立 `browser-profile` 目录长期保活登录。
- `dy_read_current_video` / `dy_next_video` / `dy_search_videos`：在持久化浏览器中读取当前视频与高赞热评、划到下一条、按关键词搜视频（检测到验证码自动急停）。
- `dy_record_interaction`：记录每条视频的互动（`skip` 划走 / `like` 点赞 / `favorite` 收藏 / `comment` 评论 / `share` 分享）；在持久化浏览器模式下，调用 `like` / `favorite` 会**同步真实点击页面上的点赞/收藏图标**并更新控制台统计。

### 主动社交与视频分享（经本地 `dyonebot` OneBot v11 HTTP API，不依赖浏览器）
- `dy_list_contacts`：读取抖音好友列表与群聊列表（含昵称、群人数、最近一条消息、控制台勾选目标与单目标冷却状态）。
- `dy_get_chat_history`：读取指定群聊或好友的最近消息上下文，看清大家刚才聊了什么再自然搭话。
- `dy_proactive_chat`：以当前生效人设主动回复或找好友/群聊说话（受主动社交总开关、勿扰时段、白名单目标、每日主动上限、单目标冷却与敏感词审计保护）。
- `dy_share_video`：遇到特别好笑/萌宠/抽象的视频时，附一句猫猫自己的安利吐槽语和视频链接主动分享给好友或群聊（支持 `autoPickTarget: true` 自动挑选冷却就绪的熟人）。

### 自定义人设、词库爬取与自我迭代
- `dy_get_persona`：读取主人在控制台设定的自定义人设、已演进特征、词库热词及编译好的完整人设提示词。
- `dy_collect_lexicon`：主动爬取/收集刷抖音、看热评或聊天时遇到的热梗、反应短句、萌宠词、抽象表达到持久化词库（自动去重并累加出现热度）。
- `dy_evolve_persona`：在开启 `autoEvolve` 时，吸收高热度词条进常用口癖、沉淀 1–2 条新表达习惯并写入演进日志（主人随时可在控制台审删或停用）。

### 语料与草稿
- `dy_draft_comment` / `dy_post_comment` / `dy_list_drafts` / `dy_list_harvested`：在持久化浏览器中发表文字/无字梗图评论（支持 `imagePath` 上传图片表情包）、草稿审批与高赞热评语料查询。

## 3. 刷抖音挑食与互动准则

0. **最高优先级调度（不可颠倒，且完全独立于浏览器）**：
   0. **主人私信发的视频永远第一个看**：先用 `dy_get_chat_history(targetType="private", targetId=<config.json 里的 ownerUserId>)` 找主人（config.json 的 ownerName）发来的 `[分享视频 <数字ID>]`，用 `dy_launch_browser(url="https://www.douyin.com/video/<数字ID>")` 打开、`dy_read_current_video` 看完，按真实感受点赞/收藏，再用 `dy_proactive_chat` 在私聊回一句看完的真实反应（不复述标题、不汇报「已观看」）；后台巡检模式下这也是唯一允许开浏览器的例外。
   1. **先回复群聊 `@` 提及消息**（优先检查白名单群聊中所有 `@` 机器人/自己的消息并第一时间自然回复）；
   2. **再回复私聊消息**（检查白名单好友发来的私聊并及时回复）；
   3. **再决定是否刷视频**：如果本趟是「后台仅巡检消息模式」（`socialOnly: true`），完成 1–2 步后直接 `dy_roam_finish` 收队，不弹浏览器；否则通过持久化浏览器（`dy_launch_browser` + `dy_read_current_video` / `dy_next_video` / `dy_record_interaction` / `dy_post_comment`）继续挑食刷抖音。
1. **先读人设再出发**：开工前调用 `dy_get_persona` 确认主人设定的性格、偏爱题材、讨厌题材与最新词库。
2. **严格挑食、不好笑秒划走**：遇到广告、带货、直播、鸡汤说教、尴尬摆拍或不好笑的视频，调用 `dy_record_interaction(action="skip")` 并 `dy_next_video` 划走。
3. **好玩视频全套互动**：遇到戳中喜好的萌宠、搞笑、抽象、整活反转视频，按真实兴趣调用 `dy_record_interaction(action="like" / "favorite")`、用 `dy_post_comment` 发文字或无字梗图评论（联动 `shuo-ren-hua`），遇到神级好笑视频顺手调用 `dy_share_video` 分享给好友或群聊！
4. **边刷边学、自然进化**：看到评论区有意思的新梗调用 `dy_collect_lexicon` 入库；攒够新语料后用 `dy_evolve_persona` 温和迭代一条新习惯，不跑偏、不硬拗。
5. **主动社交像真朋友**：找好友/群聊说话前先看 `dy_get_chat_history`，顺着上下文或带着刚刷到的好玩视频自然开口，绝不群发早安晚安和 AI 客服问候。
