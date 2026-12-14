---
name: douyin-console
description: 打开和管理 AGY抖音猫猫控制台（合规持久化可见浏览器桥接、抖音视频与热评读取、热评语料采集、评论草稿审批队列与限额保护）。当用户提到打开抖音控制台、看抖音、刷抖音、采集抖音热评、给抖音视频起草或发表评论时激活此技能。
---

# AGY抖音猫猫控制台使用指南

> [!CAUTION]
> **最高禁令（不可违背）**：严禁启动用户本机的任何外置浏览器（禁止调用 `dy_launch_browser`，禁止打开 Edge / Chrome / 系统默认浏览器）。所有抖音刷视频、看热评、发文字评论、发图片表情包操作，**一律必须通过 Antigravity 内置 `browser` 子 Agent（`Model="flash"`）完成**！

- **零逆向、零绕过**：绝不伪造签名参数，绝不尝试破解或绕过任何滑块/旋转验证码。
- **遇到验证码立即停手**：内置浏览器检测到登录二维码或验证弹窗时立即停止并汇报，由用户在 Antigravity 内置浏览器窗格中手动完成。

## 1. 打开控制台面板

- **左侧主栏 / 右侧面板**：启用插件后，在 Antigravity 左侧栏或右侧面板 `+` 菜单中点击 **「AGY抖音猫猫控制台」**。
- **对话内唤起**：调用 `agy-douyin-console_console` MCP 服务的 `open_douyin_console` 工具（可传 `page`: `overview` / `safety` / `drafts` / `harvested` / `activity`）。
- **Sidecar 链接**：`[AGY抖音猫猫控制台](sidecar://agy-douyin-console/douyin_studio/)`。

## 2. 抖音操作工具 (`agy-douyin-console_douyin`)

- `dy_status`：查看浏览器连接状态、登录态、验证码告警、安全闸门配置、今日配额与草稿队列统计。
- `dy_launch_browser`：启动或聚焦持久化可见抖音浏览器窗口（可指定初始抖音 URL）。
- `dy_read_current_video`：读取当前视频的标题、作者、URL、互动数据和可见热评，默认可将有价值的热评采集到 `~/.gemini/agy-douyin-console/state/harvested.json`。
- `dy_next_video`：在推荐流中切换到下一条视频并返回新视频摘要。
- `dy_search_videos`：在可见浏览器中搜索抖音视频并返回结果列表。
- `dy_draft_comment`：向控制台草稿审批队列提交评论草稿（支持 `commentText` 与可选 `imagePath` 图片表情包）。
- `dy_post_comment`：发表评论（支持纯文字、纯无字梗图/表情包 `imagePath` 或图文组合）；强制校验 `allowPublicComment` 总开关、`approvalMode`、每日配额 `dailyCommentLimit`、冷却间隔 `minIntervalSec`、敏感信息过滤以及验证码状态。
- `dy_list_drafts` / `dy_list_harvested`：查询草稿箱与已采集的高赞热评语料库。

## 3. 安全与互动策略

- **克制挑食、宁缺毋滥**：刷抖音时**不要逢视频必回**，只挑热评区有明确母题、自己真有绝妙切口或贴题梗图的视频出手，没感觉直接划下一条。
- **图文双修（联动 `shuo-ren-hua`）**：
  - 适合一句话定性的场景，用「同题换维跟团」写短句；
  - 画面感极强、一句话反而啰嗦的场景，直接用 `image-generator` 现搓一张**无字、写实抽象、死扣视频具体元素**的纯梗图（保存到 `~/.gemini/agy-douyin-console/memes/`），通过 `imagePath` 发纯图评或配 4–8 字短句。
- 验证码仍保持严格红线：任何滑块/旋转验证绝不绕过，立即暂停提醒主人手动处理。
