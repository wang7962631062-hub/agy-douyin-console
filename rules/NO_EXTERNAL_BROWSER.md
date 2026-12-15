# 抖音浏览器与后台巡检规范（持久化浏览器优先 + 零绕过验证码）

以下规范在任何对话、子 Agent 与自动放风/后台巡检任务中生效：

1. **优先使用插件自带的合规持久化浏览器**：
   - 当控制台未开启 `forbidExternalBrowser`（且 `browserChannel` 不是 `builtin_only`）时，一切抖音刷视频、划走、点赞、收藏、看热评、发文字/梗图评论操作，**一律通过 `agy-douyin-console_douyin` MCP 工具链**完成：`dy_launch_browser` → `dy_read_current_video` / `dy_next_video` / `dy_search_videos` / `dy_post_comment` / `dy_record_interaction`（底层使用独立资料目录 `~/.gemini/agy-douyin-console/browser-profile` 保活登录，不依赖 Antigravity Hub 窗口是否打开）。
   - **禁止**绕过工具自己用命令行 `start https://...` 或临时脚本乱拉系统默认浏览器。
   - 仅当用户在控制台显式切回 `builtin_only`（或开启 `forbidExternalBrowser: true`）时，才改走 Antigravity 内置 `browser` 子 Agent。
2. **后台定时任务与前台刷视频解耦**：
   - `dyonebot` 群聊 `@` 提及与私聊回复走本地 HTTP API，完全不依赖浏览器；任何放风或巡检任务必须**优先处理待回复的群聊 `@` 消息与私聊**。
   - 当配置开启 `roam.backgroundSocialOnly` 且为后台定时唤醒（`triggerSource === "scheduled"`）时，**只巡检并回复群聊 `@` 与私聊，不启动任何浏览器**；刷推荐流留给前台/手动触发（或在控制台关闭该开关后由持久化浏览器后台自动刷）。
3. **零逆向、零绕过验证码**：
   - 绝不伪造签名参数，绝不尝试破解或滑动任何滑块/旋转/点选验证码。
   - 一旦 `dy_launch_browser` / `dy_read_current_video` / `dy_next_video` / `dy_post_comment` 返回 `captchaRequired: true` 或 `loginRequired: true`，立即停止刷视频并调用 `dy_roam_finish(stopReason="captcha"|"login_required")`，等待用户在持久化浏览器窗口中手动扫码或完成验证。
