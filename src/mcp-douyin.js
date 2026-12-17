#!/usr/bin/env node
/**
 * AGY抖音猫猫控制台 抖音工具 MCP 服务 (src/mcp-douyin.js)
 *
 * 严格遵循合规方案 A：
 * - 所有动作经本地桥接服务 (src/bridge.js) 的可见浏览器与统一安全闸门执行；
 * - 携带 X-Agent-Call: 1 标识，确保 Agent 无法越权修改控制台开关或绕过草稿审批/配额/冷却；
 * - 任何检测到验证码的操作立即返回 captchaRequired: true 并停止，绝不绕过。
 */
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  CODE_ROOT,
  ensureRuntimeInitialized,
  readBridgePort,
  readConsoleToken,
  resolveDataDir,
} from './runtime-paths.js';

ensureRuntimeInitialized(resolveDataDir());

let spawnInFlight = null;

function isPortOpen(port, host = '127.0.0.1', timeoutMs = 350) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => done(true));
    sock.on('timeout', () => done(false));
    sock.on('error', () => done(false));
  });
}

async function ensureBridgeRunning() {
  const port = readBridgePort();
  if (await isPortOpen(port)) return port;
  if (spawnInFlight) return spawnInFlight;

  spawnInFlight = (async () => {
    try {
      const curDir = resolveDataDir();
      const bridgeScript = path.join(CODE_ROOT, 'src', 'bridge.js');
      const child = spawn(process.execPath, [bridgeScript], {
        cwd: curDir,
        env: { ...process.env, DY_CONSOLE_DATA_DIR: curDir },
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();

      for (let i = 0; i < 25; i += 1) {
        await new Promise((r) => setTimeout(r, 160));
        if (await isPortOpen(port)) return port;
      }
      return port;
    } finally {
      spawnInFlight = null;
    }
  })();

  return spawnInFlight;
}

async function callBridge(apiPath, method = 'GET', bodyObj = undefined) {
  const port = await ensureBridgeRunning();
  const token = readConsoleToken();
  const clean = String(apiPath || '').replace(/^\/+/, '');
  const url = `http://127.0.0.1:${port}/${clean}`;
  const headers = {
    'x-console-token': token,
    'x-agent-call': '1',
  };
  if (method !== 'GET' && method !== 'HEAD') {
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(url, {
    method,
    headers,
    body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
    signal: AbortSignal.timeout(45_000),
  });
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { ok: res.ok, raw: text };
  }
  return { ok: res.ok, status: res.status, data: json };
}

function toToolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function createDouyinMcpServer() {
  const server = new McpServer({
    name: 'agy-douyin-console-douyin',
    version: '1.2.0',
  });

  server.registerTool(
    'dy_status',
    {
      title: '查看抖音桥接与安全配额状态',
      description: '查询持久化抖音浏览器的连接状态、登录态、验证码告警、安全总开关、审批模式、今日评论配额、冷却倒计时以及草稿箱/热评库统计。',
      inputSchema: z.object({
        refresh: z.boolean().optional().describe('是否实时刷新检测浏览器页面中的登录与验证码弹窗状态（默认 true）'),
      }),
    },
    async ({ refresh = true } = {}) => {
      const r = await callBridge(`api/status?refresh=${refresh ? '1' : '0'}`, 'GET');
      return toToolResult(r.data, !r.ok);
    },
  );

  server.registerTool(
    'dy_launch_browser',
    {
      title: '启动或聚焦持久化抖音浏览器',
      description: '打开或置顶本地可见的 Edge/Chrome 持久化浏览器窗口（独立资料目录 ~/.gemini/agy-douyin-console/browser-profile），供用户扫码登录抖音或手动处理验证码。',
      inputSchema: z.object({
        url: z.string().optional().describe('可选初始打开的抖音页面 URL（默认 https://www.douyin.com/）'),
      }),
    },
    async ({ url } = {}) => {
      const r = await callBridge('api/browser/launch', 'POST', url ? { url } : {});
      return toToolResult(r.data, !r.ok);
    },
  );

  server.registerTool(
    'dy_read_current_video',
    {
      title: '读取当前抖音视频与可见热评',
      description: '读取可见浏览器中当前视频的标题、作者、URL、互动数据与可见高赞热评；若检测到验证码或登录拦阻，立即返回 captchaRequired/loginRequired 并停止，绝不绕过。默认同时将热评采集至 harvested.json。',
      inputSchema: z.object({
        maxComments: z.number().int().min(1).max(30).optional().describe('最多提取的可见评论条数（默认 10）'),
        openComments: z.boolean().optional().describe('如果评论区折叠，是否点击展开评论区（默认 true）'),
        harvest: z.boolean().optional().describe('是否将提取到的热评保存到 ~/.gemini/agy-douyin-console/state/harvested.json（默认 true）'),
      }),
    },
    async ({ maxComments = 10, openComments = true, harvest = true } = {}) => {
      const r = await callBridge('api/browser/read', 'POST', { maxComments, openComments, harvest });
      return toToolResult(r.data, !r.ok && !r.data?.captchaRequired);
    },
  );

  server.registerTool(
    'dy_next_video',
    {
      title: '切换到下一条抖音视频',
      description: '在可见浏览器推荐流中切换到下一条抖音视频并读取新视频基础信息；检测到验证码立即停止并返回 captchaRequired: true。',
      inputSchema: z.object({}),
    },
    async () => {
      const r = await callBridge('api/browser/next', 'POST', {});
      return toToolResult(r.data, !r.ok && !r.data?.captchaRequired);
    },
  );

  server.registerTool(
    'dy_search_videos',
    {
      title: '搜索抖音视频（仅主人明确要求搜索时使用）',
      description: '仅当主人明确口头要求搜索特定关键词时才调用；日常放风刷抖音请保持在推荐流里直接调用 dy_next_video 向下划切下一条视频，不要主动调用本工具去搜索页。',
      inputSchema: z.object({
        keyword: z.string().min(1).describe('搜索关键词'),
        limit: z.number().int().min(1).max(20).optional().describe('最多返回条数（默认 10）'),
      }),
    },
    async ({ keyword, limit = 10 }) => {
      const r = await callBridge('api/browser/search', 'POST', { keyword, limit });
      return toToolResult(r.data, !r.ok && !r.data?.captchaRequired);
    },
  );

  server.registerTool(
    'dy_draft_comment',
    {
      title: '提交评论草稿到审批队列',
      description: '将拟好的抖音评论（支持纯文字、纯图片表情包或图文组合）提交到控制台「草稿审批队列」，等待用户在控制台审核、微调后手动点击「通过并发布」。',
      inputSchema: z.object({
        commentText: z.string().max(300).optional().describe('拟发布的评论正文（附带 imagePath 时可留空发纯梗图）'),
        imagePath: z.string().optional().describe('可选本地图片/表情包绝对路径（png/jpg/jpeg/webp/gif，<=10MB）'),
        videoUrl: z.string().optional().describe('目标视频 URL（留空则自动关联最近读取的视频）'),
        videoTitle: z.string().optional().describe('视频标题或文案摘要'),
        author: z.string().optional().describe('视频作者昵称'),
        styleNote: z.string().optional().describe('风格/语感说明（如“冷幽默接梗”、“无字梗图暴击”）'),
      }),
    },
    async ({ commentText = '', imagePath = '', videoUrl, videoTitle, author, styleNote }) => {
      const r = await callBridge('api/drafts', 'POST', {
        commentText,
        imagePath,
        videoUrl,
        videoTitle,
        author,
        styleNote,
      });
      return toToolResult(r.data, !r.ok);
    },
  );

  server.registerTool(
    'dy_post_comment',
    {
      title: '发表抖音评论（支持文字与图片表情包）',
      description: '请求发表抖音评论（支持纯文字、纯无字梗图/表情包或图文组合）。强制校验：1) allowPublicComment 总开关；2) approvalMode（draft_approval 转草稿，auto_within_quota 自动发布）；3) 每日配额 dailyCommentLimit 与冷却间隔 minIntervalSec；4) 敏感信息审计；5) 验证码急停。',
      inputSchema: z.object({
        text: z.string().max(300).optional().describe('要发表的评论正文（提供 imagePath 时可留空发纯图片表情包）'),
        imagePath: z.string().optional().describe('可选本地图片/表情包绝对路径（png/jpg/jpeg/webp/gif，<=10MB）'),
        videoUrl: z.string().optional().describe('目标视频 URL（可选，默认当前打开的视频）'),
        videoTitle: z.string().optional().describe('视频标题（可选，用于记录日志与草稿上下文）'),
        author: z.string().optional().describe('视频作者（可选）'),
        styleNote: z.string().optional().describe('备注说明（可选）'),
      }),
    },
    async ({ text = '', imagePath = '', videoUrl, videoTitle, author, styleNote }) => {
      const r = await callBridge('api/comment/post', 'POST', {
        text,
        imagePath,
        videoUrl,
        videoTitle,
        author,
        styleNote,
      });
      return toToolResult(r.data, !r.ok && !r.data?.captchaRequired);
    },
  );

  server.registerTool(
    'dy_roam_check',
    {
      title: '检查并领取抖音自动放风任务',
      description: '检查控制台放风设置（去不去、当前是否在放风时段、间隔是否已到、是否有验证码暂停或主人点击的「立刻出发」）。若满足条件则领取本趟放风预算（durationMin/deadlineAt/maxVideos/maxComments/useMemes）。',
      inputSchema: z.object({
        force: z.boolean().optional().describe('是否忽略时段和间隔强制开始一趟（仅当主人主动喊你现在就去逛时传 true）'),
      }),
    },
    async ({ force = false } = {}) => {
      const r = await callBridge('api/roam/claim', 'POST', { force });
      return toToolResult(r.data, !r.ok);
    },
  );

  server.registerTool(
    'dy_roam_finish',
    {
      title: '结束当前抖音放风回合',
      description: '当放风时长到达、刷完目标条数、主人叫停或遇到验证码时调用，向控制台回报本趟见闻并恢复待命或验证码暂停状态。',
      inputSchema: z.object({
        summary: z.string().optional().describe('本趟刷到的有趣视频与发评简报'),
        stopReason: z.string().optional().describe('结束原因：completed / duration_reached / max_videos_reached / stopped_by_user / captcha / login_required'),
        videosSeen: z.number().int().min(0).optional().describe('本趟看过视频数'),
        commentsPosted: z.number().int().min(0).optional().describe('本趟发评数'),
      }),
    },
    async ({ summary = '', stopReason = 'completed', videosSeen, commentsPosted } = {}) => {
      const r = await callBridge('api/roam/finish', 'POST', {
        summary,
        stopReason,
        videosSeen,
        commentsPosted,
      });
      return toToolResult(r.data, !r.ok);
    },
  );

  server.registerTool(
    'dy_list_drafts',
    {
      title: '查看评论草稿队列',
      description: '列出控制台草稿审批队列中的评论草稿（支持按 pending / posted / rejected / all 过滤）。',
      inputSchema: z.object({
        status: z.enum(['all', 'pending', 'posted', 'rejected']).optional().describe('按状态筛选（默认 pending）'),
        limit: z.number().int().min(1).max(100).optional().describe('返回条数上限（默认 30）'),
      }),
    },
    async ({ status = 'pending', limit = 30 } = {}) => {
      const r = await callBridge(`api/drafts?status=${encodeURIComponent(status)}&limit=${limit}`, 'GET');
      return toToolResult(r.data, !r.ok);
    },
  );

  server.registerTool(
    'dy_list_harvested',
    {
      title: '查看已采集的高赞热评语料',
      description: '查询已保存到 ~/.gemini/agy-douyin-console/state/harvested.json 的抖音高赞热评与主题语料，方便分析热门梗或喂给 shuo-ren-hua 技能。',
      inputSchema: z.object({
        query: z.string().optional().describe('可选关键词搜索过滤'),
        limit: z.number().int().min(1).max(100).optional().describe('返回条数上限（默认 30）'),
      }),
    },
    async ({ query = '', limit = 30 } = {}) => {
      const r = await callBridge(`api/harvested?q=${encodeURIComponent(query)}&limit=${limit}`, 'GET');
      return toToolResult(r.data, !r.ok);
    },
  );

  // ── 新增：主动社交（读取好友/群聊、历史消息、主动搭话、分享好玩视频） ──────────
  server.registerTool(
    'dy_list_contacts',
    {
      title: '读取抖音好友列表与群聊列表',
      description: '通过本地 dyonebot 聊天桥读取当前抖音账号的好友列表与群聊列表（含昵称、群人数、最近一条消息、控制台勾选的主动聊天白名单状态与单目标冷却倒计时）。',
      inputSchema: z.object({}),
    },
    async () => {
      const r = await callBridge('api/social/contacts', 'GET');
      return toToolResult(r.data, !r.ok);
    },
  );

  server.registerTool(
    'dy_get_chat_history',
    {
      title: '读取好友或群聊最近聊天记录',
      description: '读取指定抖音群聊或好友的最近消息上下文，帮助猫猫看清大家刚才在聊什么再自然搭话，绝不突兀刷屏。',
      inputSchema: z.object({
        targetType: z.enum(['private', 'group']).describe('对象类型：private（好友私聊）或 group（群聊）'),
        targetId: z.string().min(1).describe('好友 userId 或群聊 groupId（从 dy_list_contacts 获取）'),
        limit: z.number().int().min(1).max(50).optional().describe('拉取最近消息条数（默认 15）'),
      }),
    },
    async ({ targetType, targetId, limit = 15 }) => {
      const r = await callBridge(
        `api/social/history?type=${encodeURIComponent(targetType)}&id=${encodeURIComponent(targetId)}&limit=${limit}`,
        'GET',
      );
      return toToolResult(r.data, !r.ok);
    },
  );

  server.registerTool(
    'dy_proactive_chat',
    {
      title: '主动找抖音好友或群聊说话',
      description: '以当前生效人设主动向抖音好友或群聊发一条自然聊天消息。强制校验控制台主动社交开关、勿扰时段、白名单目标、每日主动配额、单目标冷却时间与敏感信息审计。',
      inputSchema: z.object({
        targetType: z.enum(['private', 'group']).describe('对象类型：private（好友）或 group（群聊）'),
        targetId: z.string().min(1).describe('好友 userId 或群聊 groupId'),
        targetName: z.string().optional().describe('可选好友昵称或群名（便于日志可读）'),
        message: z.string().min(1).max(800).describe('要发送的自然聊天内容（绝不发 AI 客服问候）'),
        reason: z.string().optional().describe('主动找对方说话的由头（用于记录活动日志）'),
      }),
    },
    async ({ targetType, targetId, targetName = '', message, reason = '' }) => {
      const r = await callBridge('api/social/send', 'POST', {
        targetType,
        targetId,
        targetName,
        message,
        reason,
      });
      return toToolResult(r.data, !r.ok);
    },
  );

  server.registerTool(
    'dy_share_video',
    {
      title: '遇到好玩视频主动分享给好友或群聊',
      description: '刷到特别好笑、萌宠或抽象的抖音视频时，附上一句猫猫自己的自然安利/吐槽短句与视频链接，通过 dyonebot 主动分享给指定好友/群聊（或设置 autoPickTarget=true 自动挑选冷却就绪的目标）。',
      inputSchema: z.object({
        videoUrl: z.string().optional().describe('视频链接 URL'),
        videoTitle: z.string().optional().describe('视频标题或内容摘要'),
        author: z.string().optional().describe('视频作者昵称'),
        commentary: z.string().max(400).optional().describe('附带给好友/群聊的安利或吐槽短句（必填这个字段，不要用 message）'),
        message: z.string().max(400).optional().describe('commentary 的别名，二选一即可'),
        targetType: z.enum(['private', 'group']).optional().describe('目标类型：private 或 group（autoPickTarget=true 时可省略）'),
        targetId: z.string().optional().describe('好友 userId 或群聊 groupId（autoPickTarget=true 时可省略）'),
        targetName: z.string().optional().describe('好友昵称或群名'),
        autoPickTarget: z.boolean().optional().describe('未指定 targetId 时是否自动挑选一个冷却就绪的好友或群聊（默认 false）'),
      }),
    },
    async ({ videoUrl = '', videoTitle = '', author = '', commentary = '', message = '', targetType = '', targetId = '', targetName = '', autoPickTarget = false }) => {
      const r = await callBridge('api/social/share', 'POST', {
        videoUrl,
        videoTitle,
        author,
        commentary: commentary || message,
        targetType,
        targetId,
        targetName,
        autoPickTarget,
      });
      return toToolResult(r.data, !r.ok);
    },
  );

  // ── 新增：刷视频挑食与点赞/收藏/评论记录 ──────────────────────────────────
  server.registerTool(
    'dy_record_interaction',
    {
      title: '记录并执行抖音刷视频互动（划走/点赞/收藏/评论/分享）',
      description: '刷抖音时向控制台回报本条视频的处理结果：不好笑划走 (skip)、点赞 (like)、收藏 (favorite)、评论 (comment) 或分享 (share)，同步更新放风进度、评论配额与实时动态。在持久化浏览器已启动时，调用 like / favorite 会自动真实点击页面上的点赞/收藏图标。',
      inputSchema: z.object({
        action: z.enum(['view', 'skip', 'like', 'favorite', 'comment', 'share']).describe('动作类型'),
        videoUrl: z.string().optional().describe('视频 URL'),
        videoTitle: z.string().optional().describe('视频标题/文案摘要'),
        author: z.string().optional().describe('视频作者'),
        note: z.string().optional().describe('原因或简短评价（如“广告直接划走”、“小猫太抽象了点赞收藏”）'),
        commentText: z.string().optional().describe('如 action=comment，可记录发表的评论文本'),
        executeInBrowser: z.boolean().optional().describe('持久化浏览器打开时，like/favorite 是否同时执行页面点击（默认 true）'),
      }),
    },
    async ({ action, videoUrl = '', videoTitle = '', author = '', note = '', commentText = '', executeInBrowser = true }) => {
      const r = await callBridge('api/roam/interaction', 'POST', {
        action,
        videoUrl,
        videoTitle,
        author,
        note,
        commentText,
        executeInBrowser,
      });
      return toToolResult(r.data, !r.ok);
    },
  );

  server.registerTool(
    'dy_roam_progress',
    {
      title: '上报放风实时进度并检查是否叫停',
      description: '在放风刷视频过程中，每处理完未读消息、连续跳过一批无聊视频或完成互动后调用，实时刷新控制台已看/已评/已赞/已收藏数字，并确认主人是否点击了停止放风。',
      inputSchema: z.object({
        videosDelta: z.number().int().min(0).max(50).optional().describe('本次新增浏览/划过的视频数'),
        skippedDelta: z.number().int().min(0).max(50).optional().describe('本次新增划走的无聊视频数'),
        likesDelta: z.number().int().min(0).max(20).optional().describe('本次新增点赞数'),
        favoritesDelta: z.number().int().min(0).max(20).optional().describe('本次新增收藏数'),
        commentsDelta: z.number().int().min(0).max(10).optional().describe('本次新增评论数'),
        sharesDelta: z.number().int().min(0).max(10).optional().describe('本次新增分享数'),
        videoTitle: z.string().optional().describe('当前视频标题摘要'),
        videoUrl: z.string().optional().describe('当前视频链接'),
        commentText: z.string().optional().describe('发表的评论或消息摘要'),
        note: z.string().optional().describe('简短进度备注'),
      }),
    },
    async (args = {}) => {
      const r = await callBridge('api/roam/progress', 'POST', args);
      return toToolResult(r.data, !r.ok);
    },
  );

  // ── 新增：自定义人设读取、主动词库收集、自我迭代人设 ──────────────────────
  server.registerTool(
    'dy_get_persona',
    {
      title: '读取当前人设、自我迭代特征与热门词库',
      description: '获取主人在控制台设定的自定义人设、已自我迭代沉淀的表达习惯、收集的热门梗词库以及编译好的可直接遵循的人设提示词。',
      inputSchema: z.object({}),
    },
    async () => {
      const r = await callBridge('api/persona', 'GET');
      return toToolResult(r.data, !r.ok);
    },
  );

  server.registerTool(
    'dy_collect_lexicon',
    {
      title: '主动爬取收集抖音热词与梗句式进词库',
      description: '把刷视频、看热评或聊天时发现的新鲜梗词、反应短句、萌宠词、抽象表达写入持久化词库（自动去重并累加出现热度）。注意：遇到不完全确定出处或真实含义的网络新梗，请先联网搜索查明原意与适用场景后再填 meaning 入库，严禁望文生义瞎编释义。',
      inputSchema: z.object({
        entries: z.array(z.object({
          term: z.string().min(2).max(40).describe('词条或精短句式（2~40字）'),
          category: z.enum(['slang', 'reaction', 'meme_pattern', 'pet', 'abstract', 'social']).optional().describe('分类'),
          meaning: z.string().max(160).optional().describe('用法/释义'),
          example: z.string().max(200).optional().describe('来自视频或热评的原句例句'),
          tags: z.array(z.string()).optional().describe('标签'),
          weight: z.number().int().min(1).max(10).optional().describe('初始热度权重 1~10'),
        })).min(1).max(30).describe('要收集入库的词条列表'),
        source: z.string().optional().describe('来源标识（如 douyin_comment / douyin_video / chat）'),
        sourceTitle: z.string().optional().describe('来源视频标题或群聊名'),
      }),
    },
    async ({ entries, source = 'douyin_crawl', sourceTitle = '' }) => {
      const r = await callBridge('api/lexicon', 'POST', { entries, source, sourceTitle });
      return toToolResult(r.data, !r.ok);
    },
  );

  server.registerTool(
    'dy_evolve_persona',
    {
      title: '根据收集的词库与见闻自我迭代人设',
      description: '在开启 autoEvolve 时，将高频热词吸收进常用口癖、沉淀 1~2 条新的性格/表达微调特征并记录演进版本日志（主人随时可在控制台审核、开关或回滚）。',
      inputSchema: z.object({
        summary: z.string().max(240).optional().describe('本次自我迭代一句话摘要'),
        newTraits: z.array(z.object({
          trait: z.string().min(2).max(160).describe('新沉淀的表达习惯或兴趣微调'),
          reason: z.string().max(160).optional().describe('为什么产生这个微调'),
          evidence: z.string().max(160).optional().describe('触发该迭代的热评或视频例证'),
        })).max(5).optional().describe('新增的自我迭代特征列表'),
        adoptTerms: z.array(z.string()).max(8).optional().describe('要吸收进常用口癖的词库热词（留空则自动挑选高权重未吸收词条）'),
        dropTerms: z.array(z.string()).max(8).optional().describe('可选淘汰的过时口癖'),
      }),
    },
    async ({ summary = '', newTraits = [], adoptTerms = [], dropTerms = [] }) => {
      const r = await callBridge('api/persona/evolve', 'POST', {
        summary,
        newTraits,
        adoptTerms,
        dropTerms,
      });
      return toToolResult(r.data, !r.ok);
    },
  );

  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const server = createDouyinMcpServer();
  await server.connect(new StdioServerTransport());
}
