# 严格禁令：仅允许使用 Antigravity 内置浏览器

以下禁令在任何对话、子 Agent 与自动放风任务中**绝对生效，不可违背**：

1. **严禁打开外置浏览器**：绝对禁止启动、拉起或弹出用户本机的任何外置浏览器（包括 Microsoft Edge、Google Chrome、Firefox、系统默认浏览器、`start https://...`、Playwright `launchPersistentContext` 外部窗口，以及 `dy_launch_browser`）。
2. **全部走 Antigravity 内置浏览器**：一切抖音浏览、刷推荐流、搜视频、看热评、发文字评论、发图片/表情包图评，以及所有其他网页操作，**一律必须且只能通过 Antigravity 内置的 `browser` 子 Agent** 完成。
3. **验证码与登录处理**：如内置浏览器中出现登录二维码或滑块/旋转验证码，严禁绕过或破解，直接暂停并提示用户在 Antigravity 内置浏览器窗格中手动完成。
