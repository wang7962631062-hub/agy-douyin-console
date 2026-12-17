#!/usr/bin/env node
/**
 * AGY抖音猫猫控制台本地桥接与可视化 HTTP 服务 (src/bridge.js)
 *
 * 默认监听 127.0.0.1:3140（可在 ~/.gemini/agy-douyin-console/config.json 调整）。
 * - 强制仅绑定本机回环 + Host/Origin 校验 + consoleToken 令牌鉴权；
 * - 管理持久化可见抖音浏览器桥接 (src/douyin-browser.js)；
 * - 统一执行安全总开关、审批队列、每日限额、冷却间隔、敏感词拦截与验证码急停。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CODE_ROOT,
  ensureRuntimeInitialized,
  resolveDataDir,
} from './runtime-paths.js';
import { SENSITIVE_RE } from './sensitive.js';
import { createConsoleStore } from './store.js';
import { createDouyinBrowserBridge } from './douyin-browser.js';
import { createRoamManager, normalizeRoamConfig } from './roam.js';
import { createDyonebotManager } from './dyonebot-manager.js';
import { createPersonaManager } from './persona.js';
import { createSocialManager, normalizeSocialConfig } from './social.js';

function safeTokenEq(expected, provided) {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(provided || ''), 'utf8');
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readCookieValue(req, name) {
  const raw = String(req?.headers?.cookie || '');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return part.slice(eq + 1).trim();
      }
    }
  }
  return '';
}

function isAllowedHost(hostHeader, port) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return false;
  const re = new RegExp(`^(?:127\\.0\\.0\\.1|localhost|\\[::1\\])(?::${Number(port)})?$`, 'i');
  return re.test(raw);
}

function isAllowedOrigin(originHeader, port) {
  const raw = String(originHeader || '').trim();
  if (!raw) return true;
  if (raw === 'null') return false;
  if (/^(?:plugin:\/\/agy-douyin-console(?:--|$|[/:])|vscode-webview:\/\/[a-z0-9._-]+$)/i.test(raw)) {
    return true;
  }
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) return false;
    const p = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    return p === Number(port);
  } catch {
    return false;
  }
}

export function launchSystemBrowserUrl(url) {
  const target = String(url || '').trim();
  if (!/^https?:\/\//i.test(target)) return false;
  if (process.platform === 'win32') {
    const safeCmdUrl = target.replace(/"/g, '%22');
    spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"start "" "${safeCmdUrl}""`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [target], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
  }
  return true;
}

const SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'self' data: blob:; img-src 'self' data: blob: https: http:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self' plugin: vscode-webview: http://127.0.0.1:* http://localhost:*;",
});

function readJsonBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function createDouyinBridgeServer({ dataDir = resolveDataDir(), portOverride = 0 } = {}) {
  const paths = ensureRuntimeInitialized(dataDir);
  const store = createConsoleStore({ dataDir: paths.dataDir, stateDir: paths.stateDir });
  const browser = createDouyinBrowserBridge({ browserProfileDir: paths.browserProfileDir, store });
  const dyonebot = createDyonebotManager({ store });
  const persona = createPersonaManager({ stateDir: paths.stateDir, store });
  const social = createSocialManager({
    stateDir: paths.stateDir, store, dyonebot,
    browserShare: (opts) => (browser.isBrowserOpen() ? browser.shareCurrentVideoViaBrowser(opts) : Promise.resolve({ ok: false, error: '浏览器未打开' })),
  });
  const roam = createRoamManager({ stateDir: paths.stateDir, store, browser, persona, social });
  const consoleToken = paths.consoleToken;
  const initialCfg = store.getConfig();
  const listenPort = Number(portOverride) > 0 ? Number(portOverride) : initialCfg.consolePort;

  function validateCommentSafety({ text = '', imagePath = '', isAgentCall = false, bypassApprovalMode = false } = {}) {
    const cfg = store.getConfig();
    const quota = store.getQuotaStatus(cfg);
    const trimmed = String(text || '').trim();
    const imgPath = String(imagePath || '').trim();

    if (!trimmed && !imgPath) {
      return { ok: false, status: 400, error: '评论正文与图片表情包不能同时为空' };
    }
    if (trimmed.length > 300) {
      return { ok: false, status: 400, error: '评论内容过长（上限 300 字）' };
    }
    if (trimmed && SENSITIVE_RE.test(trimmed)) {
      store.appendActivity({
        level: 'warn',
        category: 'safety',
        message: '安全审计拦截：待发送评论命中本机路径或疑似凭据，已拒绝外发',
      });
      return { ok: false, status: 403, error: '安全审计拦截：评论包含疑似本机路径或敏感凭据，已拒绝发送' };
    }
    if (imgPath) {
      const resolved = path.resolve(imgPath);
      const ext = path.extname(resolved).toLowerCase();
      if (!['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext) || !fs.existsSync(resolved)) {
        return { ok: false, status: 400, error: '指定的图片/表情包文件不存在或格式不受支持（需 png/jpg/jpeg/webp/gif）' };
      }
    }
    if (isAgentCall && !cfg.allowPublicComment) {
      store.appendActivity({
        level: 'warn',
        category: 'safety',
        message: '已拦截 Agent 直接发评：总开关 allowPublicComment 当前为关闭状态',
      });
      return {
        ok: false,
        status: 403,
        blockedBy: 'allowPublicComment',
        error: '控制台安全总开关「允许公开发表评论」(allowPublicComment) 当前已关闭。请改用 dy_draft_comment 提交草稿，或在控制台开启开关后再试。',
      };
    }
    if (isAgentCall && !bypassApprovalMode && cfg.approvalMode === 'draft_approval') {
      return { ok: true, queueAsDraft: true, cfg, quota };
    }
    if (quota.remaining <= 0) {
      store.appendActivity({
        level: 'warn',
        category: 'safety',
        message: `已拦截发评：今日配额已用尽 (${quota.used}/${quota.limit})`,
      });
      return {
        ok: false,
        status: 429,
        blockedBy: 'dailyCommentLimit',
        quota,
        error: `今日抖音评论配额已用尽（${quota.used}/${quota.limit}），明日 00:00 自动重置或可在控制台调整上限。`,
      };
    }
    if (quota.cooldownRemainingSec > 0) {
      store.appendActivity({
        level: 'warn',
        category: 'safety',
        message: `已拦截发评：评论冷却中（还需等待 ${quota.cooldownRemainingSec}s）`,
      });
      return {
        ok: false,
        status: 429,
        blockedBy: 'minIntervalSec',
        quota,
        error: `评论冷却保护生效中，请等待 ${quota.cooldownRemainingSec} 秒后再发表下一条评论。`,
      };
    }
    return { ok: true, queueAsDraft: false, cfg, quota };
  }

  const server = http.createServer(async (req, res) => {
    const actualPort = server.address()?.port || listenPort;
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
      res.end(JSON.stringify({ ok: false, error: '无效请求地址' }));
      return;
    }

    if (!isAllowedHost(req.headers.host, actualPort)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
      res.end(JSON.stringify({ ok: false, error: '拒绝非本机回环 Host 访问' }));
      return;
    }

    const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (reqOrigin && !isAllowedOrigin(reqOrigin, actualPort)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
      res.end(JSON.stringify({ ok: false, error: 'Origin 不在允许白名单内' }));
      return;
    }

    const corsHeaders = reqOrigin ? { 'access-control-allow-origin': reqOrigin, vary: 'Origin' } : {};
    const sendJson = (payload, status = 200, extraHeaders = {}) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        ...SECURITY_HEADERS,
        ...corsHeaders,
        ...extraHeaders,
      });
      res.end(JSON.stringify(payload));
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...SECURITY_HEADERS,
        ...corsHeaders,
        'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'access-control-allow-headers': 'Content-Type, X-Console-Token, X-Agent-Call',
      });
      res.end();
      return;
    }

    const pathname = urlObj.pathname;

    // 静态资源：控制台页面与 Logo
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      try {
        const html = fs.readFileSync(path.join(CODE_ROOT, 'public', 'console.html'), 'utf8');
        const headers = {
          'content-type': 'text/html; charset=utf-8',
          ...SECURITY_HEADERS,
          ...corsHeaders,
        };
        const urlTok = String(urlObj.searchParams.get('token') || '').trim();
        if (urlTok && safeTokenEq(consoleToken, urlTok)) {
          headers['set-cookie'] = `__dy_console_tok=${encodeURIComponent(consoleToken)}; HttpOnly; SameSite=Strict; Path=/`;
        }
        res.writeHead(200, headers);
        res.end(html);
      } catch (err) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
        res.end(`加载控制台页面失败: ${err?.message || err}`);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/logo.svg') {
      try {
        const svg = fs.readFileSync(path.join(CODE_ROOT, 'assets', 'logo.svg'));
        res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' });
        res.end(svg);
      } catch {
        res.writeHead(404, SECURITY_HEADERS);
        res.end();
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204, SECURITY_HEADERS);
      res.end();
      return;
    }

    if (req.method === 'GET' && pathname === '/healthz') {
      sendJson({ ok: true, service: 'agy-douyin-console', port: actualPort });
      return;
    }

    // 所有 /api/* 强制校验 consoleToken（来自 Header 或 HttpOnly Cookie）
    if (pathname.startsWith('/api/')) {
      const providedTok = String(
        req.headers['x-console-token']
        ?? readCookieValue(req, '__dy_console_tok')
        ?? '',
      ).trim();
      if (!safeTokenEq(consoleToken, providedTok)) {
        sendJson({ ok: false, error: '未授权请求：缺少或无效的 X-Console-Token' }, 401);
        return;
      }

      const isAgentCall = req.headers['x-agent-call'] === '1';

      try {
        // 1. 状态总览
        if (req.method === 'GET' && pathname === '/api/status') {
          const refreshDom = urlObj.searchParams.get('refresh') === '1';
          const cfg = store.getConfig();
          const quota = store.getQuotaStatus(cfg);
          const browserStatus = await browser.getBrowserStatus({ refreshDom });
          const pendingDrafts = store.listDrafts({ status: 'pending', limit: 200 }).length;
          const allDrafts = store.listDrafts({ status: 'all', limit: 200 }).length;
          const harvestedCount = store.listHarvested({ limit: 300 }).length;
          const personaOverview = persona.getOverview();
          const socialSummary = social.getSocialSummary();
          sendJson({
            ok: true,
            service: 'agy-douyin-console',
            port: actualPort,
            dataDir: paths.dataDir,
            browser: browserStatus,
            config: {
              consolePort: cfg.consolePort,
              allowPublicComment: cfg.allowPublicComment,
              approvalMode: cfg.approvalMode,
              dailyCommentLimit: cfg.dailyCommentLimit,
              minIntervalSec: cfg.minIntervalSec,
              forbidExternalBrowser: cfg.forbidExternalBrowser,
              browserChannel: cfg.browserChannel,
              cdpUrl: cfg.cdpUrl,
              autoHarvestComments: cfg.autoHarvestComments,
              roam: cfg.roam,
              social: cfg.social,
            },
            quota,
            roam: roam.getStatus(browserStatus),
            dyonebot: dyonebot.getStatus({ includeQr: urlObj.searchParams.get('qr') === '1' }),
            social: socialSummary,
            persona: personaOverview,
            counts: {
              pendingDrafts,
              totalDrafts: allDrafts,
              harvested: harvestedCount,
              lexicon: personaOverview.lexiconStats.total,
              evolvedTraits: (personaOverview.persona.evolvedTraits || []).filter((t) => t.enabled !== false).length,
            },
          });
          return;
        }

        // 2. 安全配置读取与修改（仅控制台管理员可修改）
        if (req.method === 'GET' && pathname === '/api/config') {
          const cfg = store.getConfig();
          const { consoleToken: _hidden, ...publicCfg } = cfg;
          sendJson({ ok: true, config: publicCfg, quota: store.getQuotaStatus(cfg) });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/config') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '安全拦截：Agent 无权修改控制台安全开关与配额配置' }, 403);
            return;
          }
          const body = await readJsonBody(req);
          const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
          const { consoleToken: _ignoreToken, ...safePatch } = incoming || {};
          const next = store.updateConfig(safePatch);
          const { consoleToken: _hidden, ...publicCfg } = next;
          store.appendActivity({
            level: 'ok',
            category: 'safety',
            message: `已更新安全与配额配置 (公开发评=${next.allowPublicComment ? '开' : '关'}, 模式=${next.approvalMode}, 限额=${next.dailyCommentLimit}/天, 冷却=${next.minIntervalSec}s)`,
          });
          sendJson({ ok: true, config: publicCfg, quota: store.getQuotaStatus(next) });
          return;
        }

        // 3. 浏览器控制接口
        if (req.method === 'POST' && pathname === '/api/browser/launch') {
          const body = await readJsonBody(req);
          const result = await browser.launchBrowser({ url: body?.url });
          sendJson(result, result.ok ? 200 : 400);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/browser/close') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '关闭浏览器请由用户在控制台操作' }, 403);
            return;
          }
          const result = await browser.closeBrowser();
          sendJson(result);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/browser/check') {
          const st = await browser.getBrowserStatus({ refreshDom: true });
          if (!st.captchaRequired) {
            roam.resumeAfterCaptcha(st);
          } else {
            roam.recordCaptchaPause(st.captchaReason);
          }
          sendJson({ ok: true, browser: st, roam: roam.getStatus(st) });
          return;
        }

        // 3.5 自动放风控制接口（去不去 / 啥时候去 / 去多久 / 验证码暂停与恢复）
        if (req.method === 'GET' && pathname === '/api/roam/status') {
          const st = await browser.getBrowserStatus({ refreshDom: false });
          sendJson({ ok: true, roam: roam.getStatus(st) });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/roam/config') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '安全拦截：自动放风计划仅允许由主人在控制台修改' }, 403);
            return;
          }
          const body = await readJsonBody(req);
          const incoming = (body && typeof body.roam === 'object' && body.roam) ? body.roam : body;
          const cur = store.getConfig();
          const nextRoam = normalizeRoamConfig({ ...cur.roam, ...incoming });
          const next = store.updateConfig({ roam: nextRoam });
          store.appendActivity({
            level: 'ok',
            category: 'roam',
            message: `已保存抖音放风计划 (开关=${nextRoam.enabled ? '开' : '关'}, 时段=${nextRoam.window}, 每 ${nextRoam.intervalMin} 分钟逛 ${nextRoam.durationMin} 分钟, 最多看 ${nextRoam.maxVideosPerRun} 条 / 评 ${nextRoam.maxCommentsPerRun} 条)`,
          });
          const bSt = await browser.getBrowserStatus({ refreshDom: false });
          sendJson({ ok: true, config: next, roam: roam.getStatus(bSt) });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/roam/start-now') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '请通过 dy_roam_check 领取放风任务' }, 403);
            return;
          }
          const resStart = await roam.triggerStartNow();
          const bSt = await browser.getBrowserStatus({ refreshDom: false });
          sendJson({ ...resStart, roam: roam.getStatus(bSt) }, resStart.ok ? 200 : (resStart.captchaRequired ? 423 : 400));
          return;
        }

        if (req.method === 'POST' && pathname === '/api/roam/stop') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '停止放风请由控制台触发或调用 dy_roam_finish' }, 403);
            return;
          }
          roam.requestStop('stopped_by_user');
          const bSt = await browser.getBrowserStatus({ refreshDom: false });
          sendJson({ ok: true, roam: roam.getStatus(bSt) });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/roam/resume-captcha') {
          const bSt = await browser.getBrowserStatus({ refreshDom: true });
          const resResume = roam.resumeAfterCaptcha(bSt);
          sendJson({ ...resResume, browser: bSt, roam: roam.getStatus(bSt) }, resResume.ok ? 200 : 423);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/roam/claim') {
          const body = await readJsonBody(req);
          const force = Boolean(body?.force);
          const bSt = await browser.getBrowserStatus({ refreshDom: true });
          if (bSt.captchaRequired) {
            roam.recordCaptchaPause(bSt.captchaReason);
            sendJson({
              ok: true,
              shouldRoam: false,
              captchaRequired: true,
              reason: 'paused_captcha',
              message: '检测到抖音验证码，已暂停放风，请等待主人手动完成验证。',
              roam: roam.getStatus(bSt),
            });
            return;
          }
          const decision = roam.evaluateDecision(bSt);
          if (!force && !decision.shouldRoam) {
            sendJson({
              ok: true,
              shouldRoam: false,
              ...decision,
              roam: roam.getStatus(bSt),
            });
            return;
          }
          const { run, cfg } = roam.startRunRecord({
            triggerSource: force ? 'agent_force' : (decision.triggerSource || 'scheduled'),
          });
          const browserMode = (cfg.forbidExternalBrowser === true || cfg.browserChannel === 'builtin_only')
            ? 'builtin_only'
            : 'persistent';
          const socialOnly = Boolean(cfg.roam?.backgroundSocialOnly && run.triggerSource === 'scheduled');
          const personaPrompt = persona.compilePersonaPrompt();
          const socialSummary = social.getSocialSummary();
          sendJson({
            ok: true,
            shouldRoam: true,
            browserMode,
            socialOnly,
            run,
            prompt: roam.buildRoamPrompt(run, cfg, {
              personaPrompt,
              socialSummary,
              tastesHint: social.renderTastesHintBlock(),
            }),
            budget: {
              durationMin: run.durationMin,
              deadlineAt: run.deadlineAt,
              maxVideos: run.maxVideos,
              maxComments: run.maxComments,
              maxLikes: run.maxLikes,
              maxFavorites: run.maxFavorites,
              maxShares: run.maxShares,
              minIntervalSec: cfg.minIntervalSec,
              useMemes: run.useMemes,
              allowLike: cfg.roam?.allowLike !== false,
              allowFavorite: cfg.roam?.allowFavorite !== false,
              allowShare: cfg.roam?.allowShare !== false,
              allowProactiveChat: cfg.roam?.allowProactiveChat !== false,
              autoCollectLexicon: cfg.roam?.autoCollectLexicon !== false,
              backgroundSocialOnly: Boolean(cfg.roam?.backgroundSocialOnly),
              tasteProfile: cfg.roam?.tasteProfile || '',
              keywords: cfg.roam?.keywords || [],
              skipKeywords: cfg.roam?.skipKeywords || [],
            },
            personaPrompt,
            social: socialSummary,
            roam: roam.getStatus(bSt),
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/roam/finish') {
          const body = await readJsonBody(req);
          roam.finishRun({
            summary: body?.summary || '',
            stopReason: body?.stopReason || 'completed',
            videosSeen: body?.videosSeen,
            commentsPosted: body?.commentsPosted,
          });
          const bSt = await browser.getBrowserStatus({ refreshDom: false });
          sendJson({ ok: true, roam: roam.getStatus(bSt) });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/roam/interaction') {
          const body = await readJsonBody(req);
          const action = String(body?.action || '').trim().toLowerCase();
          const validActions = new Set(['skip', 'like', 'favorite', 'comment', 'share', 'view']);
          if (!validActions.has(action)) {
            sendJson({ ok: false, error: '无效的互动类型 action（支持 view/skip/like/favorite/comment/share）' }, 400);
            return;
          }
          const videoTitle = String(body?.videoTitle || '').trim().slice(0, 140);
          const videoUrl = String(body?.videoUrl || '').trim().slice(0, 300);
          const author = String(body?.author || '').trim().slice(0, 60);
          const note = String(body?.note || body?.reason || '').trim().slice(0, 200);
          const commentText = String(body?.commentText || '').trim().slice(0, 200);

          let browserActionResult = null;
          const cfgNow = store.getConfig();
          const usePersistent = cfgNow.forbidExternalBrowser !== true && cfgNow.browserChannel !== 'builtin_only';
          if ((action === 'like' || action === 'favorite') && usePersistent && body?.executeInBrowser !== false && browser.isBrowserOpen()) {
            browserActionResult = await browser.interactCurrentVideo(action);
            if (!browserActionResult.ok) {
              if (browserActionResult.captchaRequired) {
                roam.recordCaptchaPause(browserActionResult.captchaReason);
              }
              sendJson(browserActionResult, browserActionResult.captchaRequired ? 423 : 400);
              return;
            }
          }

          const progressDelta = {
            incrementVideos: (action === 'view' || action === 'skip') ? 1 : 0,
            incrementSkipped: action === 'skip' ? 1 : 0,
            incrementLikes: action === 'like' ? 1 : 0,
            incrementFavorites: action === 'favorite' ? 1 : 0,
            incrementComments: action === 'comment' ? 1 : 0,
            incrementShares: action === 'share' ? 1 : 0,
          };
          const roamStatus = roam.recordProgress(progressDelta);
          let quota = null;
          if (action === 'comment' && body?.countQuota !== false) {
            quota = store.recordCommentPosted({
              videoUrl,
              videoTitle,
              text: commentText || note || '[浏览器评论]',
              source: usePersistent ? 'persistent_browser' : 'builtin_browser',
            });
          }

          const labelMap = {
            skip: '划走无聊视频',
            like: '点赞了喜欢的好玩视频',
            favorite: '收藏了宝藏视频',
            comment: '发表了抖音评论',
            share: '分享了爆笑视频',
            view: '观看了视频',
          };
          store.appendActivity({
            level: action === 'skip' ? 'info' : 'ok',
            category: 'roam',
            message: `${labelMap[action]}：${videoTitle || videoUrl || '(未命名视频)'}${author ? ` (@${author})` : ''}`,
            detail: commentText || note || videoUrl,
          });
          sendJson({
            ok: true,
            action,
            ...(browserActionResult ? { browserAction: browserActionResult } : {}),
            roamStatus,
            ...(quota ? { quota } : {}),
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/roam/progress') {
          const body = await readJsonBody(req);
          const roamStatus = roam.recordProgress({
            incrementVideos: Math.max(0, Number(body?.videosDelta) || 0),
            incrementSkipped: Math.max(0, Number(body?.skippedDelta) || 0),
            incrementLikes: Math.max(0, Number(body?.likesDelta) || 0),
            incrementFavorites: Math.max(0, Number(body?.favoritesDelta) || 0),
            incrementComments: Math.max(0, Number(body?.commentsDelta) || 0),
            incrementShares: Math.max(0, Number(body?.sharesDelta) || 0),
          });
          if (body?.note || body?.videoTitle || body?.commentText) {
            store.appendActivity({
              level: 'info',
              category: 'roam',
              message: String(body?.note || `放风进度：${body?.videoTitle || '浏览更新'}`).slice(0, 140),
              detail: String(body?.commentText || body?.videoUrl || '').slice(0, 200),
            });
          }
          sendJson({ ok: true, roamStatus, shouldStop: Boolean(roamStatus?.state !== 'running') });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/browser/read') {
          const body = await readJsonBody(req);
          const result = await browser.readCurrentVideo({
            maxComments: body?.maxComments ?? 10,
            openComments: body?.openComments !== false,
            harvest: body?.harvest !== false,
          });
          if (result.captchaRequired) {
            roam.recordCaptchaPause(result.captchaReason);
          }
          const roamStatus = roam.recordProgress({ incrementVideos: result.ok ? 1 : 0 });
          const readComments = Array.isArray(result.video?.comments)
            ? result.video.comments
            : (Array.isArray(result.comments) ? result.comments : []);
          const readTitle = result.video?.title || result.title || '';
          if (result.ok && readComments.length > 0 && store.getConfig()?.roam?.autoCollectLexicon !== false) {
            persona.harvestLexiconFromComments(readComments, { videoTitle: readTitle });
          }
          sendJson({ ...result, roamStatus }, result.ok ? 200 : (result.captchaRequired ? 423 : 400));
          return;
        }

        if (req.method === 'POST' && pathname === '/api/browser/next') {
          const result = await browser.nextVideo();
          if (result.captchaRequired) {
            roam.recordCaptchaPause(result.captchaReason);
          }
          const roamStatus = roam.recordProgress({ incrementVideos: 0 });
          sendJson({ ...result, roamStatus }, result.ok ? 200 : (result.captchaRequired ? 423 : 400));
          return;
        }

        if (req.method === 'POST' && pathname === '/api/browser/search') {
          const body = await readJsonBody(req);
          const result = await browser.searchVideos({
            keyword: body?.keyword,
            limit: body?.limit ?? 10,
          });
          sendJson(result, result.ok ? 200 : (result.captchaRequired ? 423 : 400));
          return;
        }

        if (req.method === 'POST' && pathname === '/api/browser/send-im') {
          const body = await readJsonBody(req);
          const text = String(body?.text ?? body?.message ?? '').trim();
          const imagePath = String(body?.imagePath ?? body?.image_path ?? '').trim();
          const useFavoriteSticker = Boolean(body?.useFavoriteSticker ?? body?.use_favorite_sticker);
          if (!text && !imagePath && !useFavoriteSticker) {
            sendJson({ ok: false, error: '消息正文、图片与收藏表情不能同时为空' }, 400);
            return;
          }
          if (text && SENSITIVE_RE.test(text)) {
            sendJson({ ok: false, error: '安全审计拦截：消息包含疑似敏感路径或凭据' }, 403);
            return;
          }
          const result = await browser.sendImMessageViaBrowser({
            targetType: body?.targetType === 'group' ? 'group' : 'private',
            targetId: String(body?.targetId || ''),
            targetName: String(body?.targetName || ''),
            matchText: String(body?.matchText || ''),
            text,
            imagePath,
            useFavoriteSticker,
          });
          sendJson(result, result.ok ? 200 : (result.captchaRequired ? 423 : 400));
          return;
        }

        // 3.6 dyonebot 面板内扫码登录 & 全自动聊天桥控制
        if (req.method === 'GET' && pathname === '/api/dyonebot/status') {
          const includeQr = urlObj.searchParams.get('qr') !== '0';
          sendJson({ ok: true, dyonebot: dyonebot.getStatus({ includeQr }) });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/dyonebot/qr/start') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '扫码登录请由用户在控制台触发' }, 403);
            return;
          }
          const r = dyonebot.startQr();
          sendJson(r, r.ok ? 200 : 400);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/dyonebot/qr/stop') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '取消扫码请由用户在控制台触发' }, 403);
            return;
          }
          sendJson(dyonebot.stopQr());
          return;
        }

        if (req.method === 'POST' && (pathname === '/api/dyonebot/cookie' || pathname === '/api/dyonebot/credentials')) {
          if (isAgentCall) {
            sendJson({ ok: false, error: '导入登录凭据请由用户在控制台手动提交' }, 403);
            return;
          }
          const body = await readJsonBody(req);
          const r = dyonebot.saveCredentials({
            cookie: body?.cookie ?? body?.cookies ?? '',
            securityJson: body?.securityJson ?? body?.security ?? '',
          });
          sendJson(r, r.ok ? 200 : 400);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/dyonebot/bridge/start') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '启动聊天桥请由用户在控制台触发' }, 403);
            return;
          }
          const r = dyonebot.startBridge();
          sendJson(r, r.ok ? 200 : 400);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/dyonebot/bridge/stop') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '停止聊天桥请由用户在控制台触发' }, 403);
            return;
          }
          sendJson(dyonebot.stopBridge());
          return;
        }

        if (req.method === 'POST' && pathname === '/api/dyonebot/risk-guard/clear') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '解除 7523 群聊熔断请由主人在控制台手动触发' }, 403);
            return;
          }
          const body = await readJsonBody(req);
          const r = await dyonebot.clearGroupRiskGuard(body?.groupId ?? body?.group_id ?? '');
          sendJson(r, r.ok ? 200 : 400);
          return;
        }

        // 3.7 统一保存首页所有设置（放风 + 限额一次保存，告别双按钮遗漏）
        if (req.method === 'POST' && pathname === '/api/settings') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '安全拦截：设置仅允许由主人在控制台修改' }, 403);
            return;
          }
          const body = await readJsonBody(req);
          const cur = store.getConfig();
          const patch = {};
          if (body?.allowPublicComment !== undefined) patch.allowPublicComment = Boolean(body.allowPublicComment);
          if (body?.approvalMode !== undefined) patch.approvalMode = body.approvalMode;
          if (body?.dailyCommentLimit !== undefined) patch.dailyCommentLimit = Number(body.dailyCommentLimit);
          if (body?.minIntervalSec !== undefined) patch.minIntervalSec = Number(body.minIntervalSec);
          if (body?.autoHarvestComments !== undefined) patch.autoHarvestComments = Boolean(body.autoHarvestComments);
          if (body?.browserChannel !== undefined) {
            patch.browserChannel = String(body.browserChannel || 'auto').trim();
            patch.forbidExternalBrowser = patch.browserChannel === 'builtin_only';
          }
          if (body?.forbidExternalBrowser !== undefined) {
            patch.forbidExternalBrowser = Boolean(body.forbidExternalBrowser);
          }
          if (body?.cdpUrl !== undefined) {
            patch.cdpUrl = String(body.cdpUrl || '').trim();
          }
          if (body?.roam && typeof body.roam === 'object') {
            patch.roam = normalizeRoamConfig({ ...cur.roam, ...body.roam });
          }
          if (body?.social && typeof body.social === 'object') {
            patch.social = normalizeSocialConfig({ ...cur.social, ...body.social });
          }
          const next = store.updateConfig(patch);
          store.appendActivity({
            level: 'ok',
            category: 'roam',
            message: `已保存设置（自动放风=${next.roam.enabled ? '开' : '关'}, 后台仅回消息=${next.roam.backgroundSocialOnly ? '开' : '关'}, 浏览器=${next.forbidExternalBrowser ? 'builtin_only' : next.browserChannel}, 主动社交=${next.social.proactiveEnabled ? '开' : '关'}）`,
          });
          const bSt = await browser.getBrowserStatus({ refreshDom: false });
          sendJson({
            ok: true,
            config: next,
            quota: store.getQuotaStatus(next),
            roam: roam.getStatus(bSt),
            social: social.getSocialSummary(),
          });
          return;
        }

        // 3.8 主动社交与视频分享接口（好友/群聊读取、历史消息、主动搭话、分享视频）
        if (req.method === 'GET' && pathname === '/api/social/status') {
          sendJson({ ok: true, social: social.getSocialSummary() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/social/config') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '安全拦截：主动社交开关与目标白名单仅允许主人在控制台修改' }, 403);
            return;
          }
          const body = await readJsonBody(req);
          const incoming = (body && typeof body.social === 'object' && body.social) ? body.social : body;
          const cur = store.getConfig();
          const nextSocial = normalizeSocialConfig({ ...cur.social, ...incoming });
          const next = store.updateConfig({ social: nextSocial });
          let hakimiSync = null;
          if (body?.syncHakimi !== false) {
            hakimiSync = await social.syncHakimiWhitelist();
          }
          store.appendActivity({
            level: 'ok',
            category: 'social',
            message: `已保存主动社交配置（主动发言=${nextSocial.proactiveEnabled ? '开' : '关'}，自动分享=${nextSocial.allowShareVideos ? '开' : '关'}，每日上限=${nextSocial.dailyProactiveLimit}，单对象冷却=${nextSocial.cooldownMinutesPerTarget}分）`,
          });
          sendJson({ ok: true, config: next, social: social.getSocialSummary(), hakimiSync });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/social/sync-friends') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '一键拉取抖音好友请由主人在控制台触发' }, 403);
            return;
          }
          const body = await readJsonBody(req);
          const syncRes = await dyonebot.syncFriends({ maxCount: body?.maxCount ?? 200 });
          if (!syncRes?.ok) {
            sendJson({ ok: false, error: syncRes?.error || '拉取抖音好友失败' }, 400);
            return;
          }
          const imported = social.importSyncedFriends(syncRes.friends || []);
          const contacts = await social.listContacts();
          sendJson({ ok: true, imported: imported.imported, total: (syncRes.friends || []).length, contacts });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/social/resolve') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '解析添加抖音好友请由主人在控制台触发' }, 403);
            return;
          }
          const body = await readJsonBody(req);
          const query = String(body?.query || '').trim();
          const resObj = await dyonebot.resolveFriend(query);
          if (!resObj?.ok) {
            sendJson({ ok: false, error: resObj?.error || '未找到对应抖音用户' }, 400);
            return;
          }
          const u = resObj.user || resObj;
          const uid = String(u.uid || u.user_id || '').trim();
          if (uid && body?.autoSave !== false) {
            social.upsertContactNote({
              targetType: 'private',
              targetId: uid,
              nickname: String(body?.nickname || u.nickname || '').trim(),
              relation: String(body?.relation || '').trim(),
              tastes: body?.tastes,
              douyinId: String(u.douyin_id || u.douyinId || '').trim(),
              isMutual: Boolean(u.is_mutual || u.isMutual),
              select: body?.select !== undefined ? Boolean(body.select) : true,
            });
            if (body?.syncHakimi !== false) {
              await social.syncHakimiWhitelist();
            }
          }
          const contacts = await social.listContacts();
          sendJson({ ok: true, user: u, contacts });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/social/contact-note') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '编辑好友口味备注仅控制台管理员可用' }, 403);
            return;
          }
          const body = await readJsonBody(req);
          const r = social.upsertContactNote({
            targetType: body?.targetType || 'private',
            targetId: body?.targetId || '',
            nickname: body?.nickname || '',
            relation: body?.relation || '',
            tastes: body?.tastes,
            douyinId: body?.douyinId || '',
            select: body?.select,
          });
          if (!r.ok) {
            sendJson(r, 400);
            return;
          }
          const contacts = await social.listContacts();
          sendJson({ ok: true, note: r.note, contacts });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/social/sync-hakimi') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '同步哈基米白名单仅控制台管理员可用' }, 403);
            return;
          }
          const r = await social.syncHakimiWhitelist();
          sendJson(r, r.ok ? 200 : 400);
          return;
        }

        if (req.method === 'GET' && pathname === '/api/social/contacts') {
          const contacts = await social.listContacts();
          sendJson(contacts);
          return;
        }

        if (req.method === 'GET' && pathname === '/api/social/history') {
          const targetType = urlObj.searchParams.get('type') || 'group';
          const targetId = urlObj.searchParams.get('id') || '';
          const limit = Number(urlObj.searchParams.get('limit')) || 20;
          const hist = await social.getChatHistory({ targetType, targetId, limit });
          sendJson(hist, hist.ok ? 200 : 400);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/social/send') {
          const body = await readJsonBody(req);
          const result = await social.sendProactiveMessage({
            targetType: body?.targetType || (body?.groupId ? 'group' : 'private'),
            targetId: body?.targetId ?? body?.groupId ?? body?.userId ?? '',
            targetName: body?.targetName || '',
            message: body?.message ?? body?.text ?? '',
            reason: body?.reason || '',
            kind: 'chat',
            isAgentCall,
            bypassCooldown: !isAgentCall && Boolean(body?.bypassCooldown),
          });
          sendJson(result, result.ok ? 200 : (result.status || 400));
          return;
        }

        if (req.method === 'POST' && pathname === '/api/social/share') {
          const body = await readJsonBody(req);
          const result = await social.shareVideo({
            targetType: body?.targetType || '',
            targetId: body?.targetId ?? body?.groupId ?? body?.userId ?? '',
            targetName: body?.targetName || '',
            autoPickTarget: Boolean(body?.autoPickTarget),
            videoUrl: body?.videoUrl || '',
            videoTitle: body?.videoTitle || '',
            author: body?.author || '',
            commentary: body?.commentary ?? body?.message ?? '',
            isAgentCall,
          });
          if (result.ok) {
            roam.recordProgress({ incrementShares: 1 });
          }
          sendJson(result, result.ok ? 200 : (result.status || 400));
          return;
        }

        // 3.9 人设自定义、词库收集与自我迭代接口
        if (req.method === 'GET' && pathname === '/api/persona') {
          sendJson({ ok: true, ...persona.getOverview() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/persona') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '安全拦截：基础人设配置请由主人在控制台修改，Agent 自我迭代请调用 dy_evolve_persona' }, 403);
            return;
          }
          const body = await readJsonBody(req);
          const incoming = (body && typeof body.persona === 'object' && body.persona) ? body.persona : body;
          const next = persona.updatePersona(incoming);
          sendJson({ ok: true, persona: next, ...persona.getOverview() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/persona/preset') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '切换人设预设仅控制台管理员可用' }, 403);
            return;
          }
          const body = await readJsonBody(req);
          const r = persona.applyPreset(body?.presetId);
          sendJson(r.ok ? { ok: true, ...persona.getOverview() } : r, r.ok ? 200 : 400);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/persona/evolve') {
          const body = await readJsonBody(req);
          const r = persona.evolvePersona({
            summary: body?.summary || '',
            newTraits: body?.newTraits || [],
            adoptTerms: body?.adoptTerms || [],
            dropTerms: body?.dropTerms || [],
            trigger: isAgentCall ? 'agent_auto' : 'manual_console',
            force: !isAgentCall && Boolean(body?.force !== false),
          });
          sendJson({ ...r, overview: persona.getOverview() }, r.ok ? 200 : 403);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/persona/rollback') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '回滚人设历史版本仅控制台管理员可用' }, 403);
            return;
          }
          const body = await readJsonBody(req);
          const r = persona.rollbackToHistory(String(body?.historyId || '').trim());
          sendJson(r, r.ok ? 200 : 400);
          return;
        }

        const traitMatch = /^\/api\/persona\/traits\/([a-zA-Z0-9_-]+)$/.exec(pathname);
        if (traitMatch) {
          if (isAgentCall) {
            sendJson({ ok: false, error: '管理已演进人设特征仅控制台管理员可用' }, 403);
            return;
          }
          const traitId = traitMatch[1];
          if (req.method === 'PATCH') {
            const body = await readJsonBody(req);
            const updated = persona.toggleTrait(traitId, body?.enabled);
            if (!updated) {
              sendJson({ ok: false, error: '特征不存在' }, 404);
              return;
            }
            sendJson({ ok: true, ...persona.getOverview() });
            return;
          }
          if (req.method === 'DELETE') {
            const ok = persona.deleteTrait(traitId);
            sendJson({ ok, ...(ok ? persona.getOverview() : {}) }, ok ? 200 : 404);
            return;
          }
        }

        if (req.method === 'GET' && pathname === '/api/lexicon') {
          const query = urlObj.searchParams.get('q') || '';
          const category = urlObj.searchParams.get('category') || 'all';
          const adoptedOnly = urlObj.searchParams.get('adopted') === '1';
          const limit = Number(urlObj.searchParams.get('limit')) || 100;
          sendJson({
            ok: true,
            items: persona.listLexicon({ query, category, adoptedOnly, limit }),
            stats: persona.getOverview().lexiconStats,
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/lexicon') {
          const body = await readJsonBody(req);
          const entries = Array.isArray(body?.entries)
            ? body.entries
            : (Array.isArray(body?.items) ? body.items : (body?.term || body?.text ? [body] : []));
          const r = persona.collectLexiconEntries(entries, {
            source: body?.source || (isAgentCall ? 'douyin_crawl' : 'manual'),
            sourceTitle: body?.sourceTitle || '',
          });
          if (r.added > 0) {
            roam.recordProgress({ incrementLexicon: r.added });
          }
          sendJson({ ok: true, ...r }, 201);
          return;
        }

        if (req.method === 'DELETE' && pathname === '/api/lexicon') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '清空词库仅控制台管理员可用' }, 403);
            return;
          }
          persona.clearLexicon();
          sendJson({ ok: true });
          return;
        }

        const lexiconItemMatch = /^\/api\/lexicon\/([a-zA-Z0-9_-]+)$/.exec(pathname);
        if (lexiconItemMatch) {
          if (isAgentCall) {
            sendJson({ ok: false, error: '编辑或删除词条仅控制台管理员可用' }, 403);
            return;
          }
          const lexId = lexiconItemMatch[1];
          if (req.method === 'PATCH') {
            const body = await readJsonBody(req);
            const updated = persona.updateLexiconEntry(lexId, body);
            if (!updated) {
              sendJson({ ok: false, error: '词条不存在' }, 404);
              return;
            }
            sendJson({ ok: true, item: updated });
            return;
          }
          if (req.method === 'DELETE') {
            const ok = persona.deleteLexiconEntry(lexId);
            sendJson({ ok }, ok ? 200 : 404);
            return;
          }
        }

        // 4. 草稿审批队列接口
        if (req.method === 'GET' && pathname === '/api/drafts') {
          const status = urlObj.searchParams.get('status') || 'all';
          const limit = Number(urlObj.searchParams.get('limit')) || 100;
          sendJson({ ok: true, drafts: store.listDrafts({ status, limit }) });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/drafts') {
          const body = await readJsonBody(req);
          const commentText = String(body?.commentText ?? body?.text ?? '').trim();
          const imagePath = String(body?.imagePath ?? '').trim();
          if (!commentText && !imagePath) {
            sendJson({ ok: false, error: '草稿评论正文与图片不能同时为空' }, 400);
            return;
          }
          if (commentText && SENSITIVE_RE.test(commentText)) {
            sendJson({ ok: false, error: '安全审计拦截：草稿内容包含疑似本机路径或敏感凭据' }, 403);
            return;
          }
          const browserSt = await browser.getBrowserStatus({ refreshDom: false });
          const snap = browserSt.lastVideo || {};
          const draft = store.createDraft({
            videoUrl: body?.videoUrl || snap.url || browserSt.currentUrl || '',
            videoId: body?.videoId || snap.videoId || '',
            videoTitle: body?.videoTitle || snap.title || '',
            author: body?.author || snap.author || '',
            topComments: body?.topComments || snap.comments || [],
            commentText,
            imagePath,
            styleNote: body?.styleNote || body?.reason || '',
            source: isAgentCall ? 'agent' : 'manual',
          });
          store.appendActivity({
            level: 'info',
            category: 'draft',
            message: `新增待审批评论草稿：${(draft.commentText || '[图片表情包]').slice(0, 48)}`,
            detail: draft.videoTitle || draft.videoUrl,
          });
          sendJson({ ok: true, draft }, 201);
          return;
        }

        const draftApproveMatch = /^\/api\/drafts\/([a-zA-Z0-9_-]+)\/approve$/.exec(pathname);
        if (req.method === 'POST' && draftApproveMatch) {
          if (isAgentCall) {
            sendJson({ ok: false, error: '安全拦截：草稿审批与发布仅允许用户在控制台手动触发' }, 403);
            return;
          }
          const draftId = draftApproveMatch[1];
          const draft = store.getDraft(draftId);
          if (!draft) {
            sendJson({ ok: false, error: '草稿不存在' }, 404);
            return;
          }
          const body = await readJsonBody(req);
          const finalText = body?.commentText !== undefined ? String(body.commentText).trim() : draft.commentText;
          if (finalText !== draft.commentText) {
            store.updateDraft(draftId, { commentText: finalText });
          }

          const gate = validateCommentSafety({
            text: finalText,
            imagePath: draft.imagePath || '',
            isAgentCall: false,
            bypassApprovalMode: true,
          });
          if (!gate.ok) {
            sendJson(gate, gate.status || 400);
            return;
          }

          const postRes = await browser.postCommentInBrowser({
            text: finalText,
            imagePath: draft.imagePath || '',
            videoUrl: draft.videoUrl,
          });
          if (!postRes.ok) {
            store.updateDraft(draftId, { error: postRes.error || '发送失败' });
            store.appendActivity({
              level: postRes.captchaRequired ? 'warn' : 'error',
              category: 'comment',
              message: `草稿发布失败：${postRes.error || '未知错误'}`,
              detail: finalText.slice(0, 60),
            });
            sendJson(postRes, postRes.captchaRequired ? 423 : 400);
            return;
          }

          const updated = store.updateDraft(draftId, {
            status: 'posted',
            postedAt: postRes.postedAt,
            error: '',
          });
          const quota = store.recordCommentPosted({
            videoUrl: postRes.url || draft.videoUrl,
            videoTitle: draft.videoTitle,
            text: finalText,
            source: 'draft_approved',
            draftId,
          });
          store.appendActivity({
            level: 'ok',
            category: 'comment',
            message: `草稿已审核并通过浏览器发布：${finalText.slice(0, 48)}`,
            detail: `今日配额 ${quota.used}/${quota.limit}`,
          });
          sendJson({ ok: true, posted: true, draft: updated, quota });
          return;
        }

        const draftRejectMatch = /^\/api\/drafts\/([a-zA-Z0-9_-]+)\/reject$/.exec(pathname);
        if (req.method === 'POST' && draftRejectMatch) {
          if (isAgentCall) {
            sendJson({ ok: false, error: '草稿驳回仅控制台管理员可用' }, 403);
            return;
          }
          const draftId = draftRejectMatch[1];
          const updated = store.updateDraft(draftId, { status: 'rejected' });
          if (!updated) {
            sendJson({ ok: false, error: '草稿不存在' }, 404);
            return;
          }
          store.appendActivity({
            level: 'info',
            category: 'draft',
            message: `已驳回评论草稿：${updated.commentText.slice(0, 48)}`,
          });
          sendJson({ ok: true, draft: updated });
          return;
        }

        const draftItemMatch = /^\/api\/drafts\/([a-zA-Z0-9_-]+)$/.exec(pathname);
        if (draftItemMatch) {
          const draftId = draftItemMatch[1];
          if (req.method === 'PATCH') {
            if (isAgentCall) {
              sendJson({ ok: false, error: '修改已有草稿请由控制台操作' }, 403);
              return;
            }
            const body = await readJsonBody(req);
            if (body?.commentText !== undefined && SENSITIVE_RE.test(String(body.commentText))) {
              sendJson({ ok: false, error: '安全审计拦截：评论包含疑似敏感信息' }, 403);
              return;
            }
            const updated = store.updateDraft(draftId, body);
            if (!updated) {
              sendJson({ ok: false, error: '草稿不存在' }, 404);
              return;
            }
            sendJson({ ok: true, draft: updated });
            return;
          }
          if (req.method === 'DELETE') {
            if (isAgentCall) {
              sendJson({ ok: false, error: '删除草稿请由控制台操作' }, 403);
              return;
            }
            const removed = store.deleteDraft(draftId);
            sendJson({ ok: removed }, removed ? 200 : 404);
            return;
          }
        }

        // 5. 发表评论接口（Agent / 控制台统一走安全闸门）
        if (req.method === 'POST' && pathname === '/api/comment/post') {
          const body = await readJsonBody(req);
          const commentText = String(body?.text ?? body?.commentText ?? '').trim();
          const imagePath = String(body?.imagePath ?? '').trim();
          const gate = validateCommentSafety({ text: commentText, imagePath, isAgentCall });
          if (!gate.ok) {
            sendJson(gate, gate.status || 400);
            return;
          }

          // 若处于 draft_approval 模式，绝不直接发送，自动转入待审批草稿箱
          if (gate.queueAsDraft) {
            const browserSt = await browser.getBrowserStatus({ refreshDom: false });
            const snap = browserSt.lastVideo || {};
            const draft = store.createDraft({
              videoUrl: body?.videoUrl || snap.url || browserSt.currentUrl || '',
              videoId: body?.videoId || snap.videoId || '',
              videoTitle: body?.videoTitle || snap.title || '',
              author: body?.author || snap.author || '',
              topComments: body?.topComments || snap.comments || [],
              commentText,
              imagePath,
              styleNote: body?.styleNote || '来自 dy_post_comment（草稿审批模式自动转存）',
              source: 'agent',
            });
            store.appendActivity({
              level: 'info',
              category: 'draft',
              message: `当前为草稿审批模式，评论已转入待审批队列：${(commentText || '[图片表情包]').slice(0, 48)}`,
            });
            sendJson({
              ok: true,
              posted: false,
              queuedForApproval: true,
              approvalMode: 'draft_approval',
              draft,
              message: '当前控制台处于「草稿审批模式 (draft_approval)」，该评论已安全存入待审批草稿箱，请在控制台审核后点击「通过并发布」。',
            });
            return;
          }

          // auto_within_quota 模式：已通过总开关、限额、冷却与敏感词校验，执行浏览器发评
          const postRes = await browser.postCommentInBrowser({
            text: commentText,
            imagePath,
            videoUrl: body?.videoUrl || '',
          });
          if (!postRes.ok) {
            if (postRes.captchaRequired) {
              roam.recordCaptchaPause(postRes.captchaReason);
            }
            store.appendActivity({
              level: postRes.captchaRequired ? 'warn' : 'error',
              category: 'comment',
              message: `自动发评失败：${postRes.error || '未知错误'}`,
            });
            sendJson(postRes, postRes.captchaRequired ? 423 : 400);
            return;
          }

          const browserSt = await browser.getBrowserStatus({ refreshDom: false });
          const roamStatus = roam.recordProgress({ incrementComments: 1 });
          const displayLabel = commentText
            ? (postRes.imageAttached ? `${commentText} [附图]` : commentText)
            : '[纯图片表情包]';
          const quota = store.recordCommentPosted({
            videoUrl: postRes.url || body?.videoUrl || '',
            videoTitle: body?.videoTitle || browserSt.lastVideo?.title || '',
            text: displayLabel,
            source: isAgentCall ? 'auto_within_quota' : 'manual',
          });
          store.appendActivity({
            level: 'ok',
            category: 'comment',
            message: `已通过浏览器发表抖音评论：${displayLabel.slice(0, 48)}`,
            detail: `今日配额 ${quota.used}/${quota.limit}`,
          });
          sendJson({
            ok: true,
            posted: true,
            url: postRes.url,
            text: commentText,
            imageAttached: Boolean(postRes.imageAttached),
            postedAt: postRes.postedAt,
            quota,
            roamStatus,
          });
          return;
        }

        // 6. 热评采集库接口（saved to state/harvested.json）
        if (req.method === 'GET' && pathname === '/api/harvested') {
          const query = urlObj.searchParams.get('q') || '';
          const limit = Number(urlObj.searchParams.get('limit')) || 80;
          sendJson({ ok: true, items: store.listHarvested({ query, limit }) });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/harvested') {
          const body = await readJsonBody(req);
          const items = Array.isArray(body?.items) ? body.items : (body?.text ? [body] : []);
          const resAdd = store.addHarvestedComments(items);
          let lexiconSync = null;
          if (items.length > 0 && store.getConfig()?.roam?.autoCollectLexicon !== false) {
            lexiconSync = persona.harvestLexiconFromComments(items, { videoTitle: body?.videoTitle || '' });
          }
          sendJson({ ok: true, ...resAdd, ...(lexiconSync ? { lexiconSync } : {}) }, 201);
          return;
        }

        if (req.method === 'DELETE' && pathname === '/api/harvested') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '清空语料库仅控制台管理员可用' }, 403);
            return;
          }
          store.clearHarvested();
          sendJson({ ok: true });
          return;
        }

        const harvestItemMatch = /^\/api\/harvested\/([a-zA-Z0-9_-]+)$/.exec(pathname);
        if (req.method === 'DELETE' && harvestItemMatch) {
          if (isAgentCall) {
            sendJson({ ok: false, error: '删除语料仅控制台管理员可用' }, 403);
            return;
          }
          const ok = store.deleteHarvested(harvestItemMatch[1]);
          sendJson({ ok }, ok ? 200 : 404);
          return;
        }

        // 7. 实时活动日志
        if (req.method === 'GET' && pathname === '/api/activity') {
          const limit = Number(urlObj.searchParams.get('limit')) || 80;
          sendJson({ ok: true, entries: store.listActivity(limit) });
          return;
        }

        if (req.method === 'DELETE' && pathname === '/api/activity') {
          if (isAgentCall) {
            sendJson({ ok: false, error: '清空日志仅控制台管理员可用' }, 403);
            return;
          }
          store.clearActivity();
          sendJson({ ok: true });
          return;
        }

        // 8. 系统浏览器打开免密控制台（受外置浏览器禁令保护）
        if (req.method === 'POST' && pathname === '/api/open-browser') {
          const cfg = store.getConfig();
          if (cfg.forbidExternalBrowser === true || cfg.browserChannel === 'builtin_only') {
            sendJson({
              ok: false,
              forbiddenExternalBrowser: true,
              error: '已启用严格禁令：禁止弹出系统外置浏览器，请直接在 Antigravity 客户端内使用控制台。',
            }, 403);
            return;
          }
          const url = `http://127.0.0.1:${actualPort}/?token=${encodeURIComponent(consoleToken)}`;
          launchSystemBrowserUrl(url);
          sendJson({ ok: true, port: actualPort, url, openedByServer: true });
          return;
        }

        sendJson({ ok: false, error: `未知接口: ${req.method} ${pathname}` }, 404);
      } catch (err) {
        sendJson({ ok: false, error: err?.message || String(err) }, 500);
      }
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    res.end('Not Found');
  });

  return {
    server,
    port: listenPort,
    consoleToken,
    paths,
    store,
    browser,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listenPort, '127.0.0.1', () => {
          server.off('error', reject);
          const addr = server.address();
          store.appendActivity({
            level: 'ok',
            category: 'system',
            message: `AGY抖音猫猫控制台后端已启动 (127.0.0.1:${addr.port})`,
          });
          resolve({ port: addr.port, consoleToken });
        });
      });
    },
    async stop() {
      roam.stopTimer();
      dyonebot.shutdown();
      await browser.closeBrowser().catch(() => {});
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const portEnv = Number(process.env.DY_CONSOLE_PORT || 0);
  const bridge = createDouyinBridgeServer({ portOverride: Number.isInteger(portEnv) && portEnv > 0 ? portEnv : 0 });
  bridge.start().then(({ port }) => {
    console.log(`[agy-douyin-console] HTTP 控制台已就绪: http://127.0.0.1:${port}/`);
  }).catch((err) => {
    console.error('[agy-douyin-console] 启动失败:', err?.message || err);
    process.exit(1);
  });

  const shutdown = async () => {
    await bridge.stop();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
