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
    version: '1.0.0',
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
      title: '搜索抖音视频',
      description: '在可见浏览器中按关键词搜索抖音视频并返回可见视频卡片列表（标题、作者、点赞数、URL）；若触发验证码则立即停止并返回 captchaRequired: true。',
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

  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const server = createDouyinMcpServer();
  await server.connect(new StdioServerTransport());
}
