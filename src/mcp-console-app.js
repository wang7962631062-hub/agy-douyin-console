#!/usr/bin/env node
/**
 * AGY抖音猫猫控制台 MCP App 服务 (src/mcp-console-app.js)
 *
 * 提供客户端一等公民 UI 入口：
 * 1. Global 全屏入口 (`type: "global"`)：常驻客户端左侧主导航栏；
 * 2. Aux Pane 入口 (`type: "aux_pane"`)：出现在对话右侧面板 "+" 菜单及对话内调用 `open_douyin_console`；
 * 3. 纯 JSON-RPC 代理 (`dy_console_api_proxy`, `visibility: ["app"]`)：前端所有 API 请求通过 MCP postMessage
 *    转发至本地 127.0.0.1:3140，零 CORS/CSP 阻碍；若后端尚未启动则自动拉起。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  CODE_ROOT,
  ensureRuntimeInitialized,
  readBridgePort,
  readConsoleToken,
  resolveDataDir,
} from './runtime-paths.js';
import { launchSystemBrowserUrl } from './bridge.js';

const require = createRequire(import.meta.url);
export const CONSOLE_APP_URI = 'ui://douyin-console/console.html';

ensureRuntimeInitialized(resolveDataDir());

let cachedExtAppsIife = null;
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

export async function ensureBridgeRunning() {
  const port = readBridgePort();
  if (await isPortOpen(port)) return port;
  if (spawnInFlight) return spawnInFlight;

  spawnInFlight = (async () => {
    try {
      const curDir = resolveDataDir();
      const bridgeScript = path.join(CODE_ROOT, 'src', 'bridge.js');
      const child = spawn(process.execPath, [bridgeScript], {
        cwd: curDir,
        env: {
          ...process.env,
          DY_CONSOLE_DATA_DIR: curDir,
        },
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

export function getExtAppsInlineIife() {
  if (cachedExtAppsIife) return cachedExtAppsIife;
  const bundlePath = require.resolve('@modelcontextprotocol/ext-apps/app-with-deps');
  const rawCode = fs.readFileSync(bundlePath, 'utf8');
  const exportMatch = rawCode.match(/export\s*\{([^}]+)\}\s*;?\s*$/);
  if (!exportMatch) {
    throw new Error('Unexpected @modelcontextprotocol/ext-apps/app-with-deps export footer');
  }
  const mappings = exportMatch[1].split(',').map((item) => {
    const parts = item.trim().split(/\s+as\s+/);
    return parts.length === 2
      ? `${JSON.stringify(parts[1].trim())}:${parts[0].trim()}`
      : `${JSON.stringify(parts[0].trim())}:${parts[0].trim()}`;
  });
  const body = rawCode.slice(0, exportMatch.index).replace(/<\/script/gi, '<\\/script');
  cachedExtAppsIife = `(function(){${body}\nglobalThis.__MCP_EXT_APPS__={${mappings.join(',')}};})();`;
  return cachedExtAppsIife;
}

export function buildMcpConsoleHtml() {
  const htmlPath = path.join(CODE_ROOT, 'public', 'console.html');
  const rawHtml = fs.readFileSync(htmlPath, 'utf8');
  const extAppsIife = getExtAppsInlineIife();

  const adapterScript = `
<script>${extAppsIife}</script>
<script>
(function () {
  window.__DY_MCP_APP__ = true;
  window.__DY_SIDECAR__ = { embedded: true, mcpApp: true, bridgePort: ${readBridgePort()} };

  var ext = window.__MCP_EXT_APPS__ || {};
  var AppClass = ext.App;
  var applyDocumentTheme = ext.applyDocumentTheme;
  var applyHostStyleVariables = ext.applyHostStyleVariables;
  if (!AppClass) return;

  var app = new AppClass({ name: 'AGY抖音猫猫控制台', version: '1.0.0' }, {}, { autoResize: false });
  window.__dyMcpAppInstance = app;

  function syncTheme(ctx) {
    if (ctx && ctx.styles && ctx.styles.variables && typeof applyHostStyleVariables === 'function') {
      try { applyHostStyleVariables(ctx.styles.variables); } catch (_) {}
    }
    if (!window.__dyUserPickedTheme && !document.documentElement.dataset.theme) {
      var t = (ctx && ctx.theme === 'light') ? 'light' : 'dark';
      document.documentElement.dataset.theme = t;
      document.documentElement.style.colorScheme = t;
      if (typeof applyDocumentTheme === 'function') {
        try { applyDocumentTheme(t); } catch (_) {}
      }
    }
  }

  app.ontoolinput = function (params) {
    var page = params && params.arguments && params.arguments.page;
    if (page && typeof window.setConsolePage === 'function') {
      window.setConsolePage(page);
    }
  };
  app.ontoolresult = function (res) {
    var sc = res && res.structuredContent;
    if (sc && sc.page && typeof window.setConsolePage === 'function') {
      window.setConsolePage(sc.page);
    }
  };
  app.onhostcontextchanged = function (ctx) { syncTheme(ctx); };

  var readyPromise = app.connect().then(function () {
    syncTheme(app.getHostContext());
    return app;
  }).catch(function (err) {
    console.error('[agy-douyin-console] MCP App connect failed:', err);
    throw err;
  });

  var MAX_CONCURRENT = 3;
  var inFlight = 0;
  var queue = [];

  function pumpQueue() {
    while (inFlight < MAX_CONCURRENT && queue.length > 0) {
      var task = queue.shift();
      inFlight += 1;
      runTask(task);
    }
  }

  function runTask(task) {
    readyPromise.then(function () {
      return app.callServerTool({
        name: task.toolName,
        arguments: task.args,
      });
    }).then(function (res) {
      var sc = res && res.structuredContent;
      if (!sc && res && Array.isArray(res.content) && res.content[0] && res.content[0].text) {
        try { sc = JSON.parse(res.content[0].text); } catch (_) {}
      }
      task.resolve(sc || { ok: false, status: 500, json: { ok: false, error: 'Empty MCP tool response' } });
    }).catch(function (err) {
      task.reject(err);
    }).finally(function () {
      inFlight -= 1;
      pumpQueue();
    });
  }

  window.__dyMcpApiCall = function (reqPath, method, bodyObj) {
    return new Promise(function (resolve, reject) {
      queue.push({
        toolName: 'dy_console_api_proxy',
        args: {
          path: String(reqPath || ''),
          method: String(method || 'GET').toUpperCase(),
          body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
        },
        resolve: resolve,
        reject: reject,
      });
      pumpQueue();
    });
  };

  window.__dyMcpOpenBrowser = function () {
    return new Promise(function (resolve, reject) {
      queue.push({
        toolName: 'dy_console_open_browser',
        args: {},
        resolve: resolve,
        reject: reject,
      });
      pumpQueue();
    });
  };
})();
</script>`;

  let outHtml = rawHtml.replace('<head>', () => `<head>\n${adapterScript}`);
  try {
    const svgBuf = fs.readFileSync(path.join(CODE_ROOT, 'assets', 'logo.svg'));
    const dataUri = `data:image/svg+xml;base64,${svgBuf.toString('base64')}`;
    outHtml = outHtml.replaceAll('"/logo.svg"', `"${dataUri}"`);
  } catch {}
  return outHtml;
}

async function forwardToLocalBridge({ reqPath, method = 'GET', rawBody }) {
  const port = await ensureBridgeRunning();
  const token = readConsoleToken();
  const cleanPath = String(reqPath || '').replace(/^\/+/, '');
  const url = `http://127.0.0.1:${port}/${cleanPath}`;
  const upperMethod = String(method || 'GET').toUpperCase();
  const headers = {};
  if (token) headers['x-console-token'] = token;
  if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
    headers['content-type'] = 'application/json';
  }

  try {
    const res = await fetch(url, {
      method: upperMethod,
      headers,
      body: (upperMethod !== 'GET' && upperMethod !== 'HEAD' && rawBody !== undefined) ? rawBody : undefined,
      signal: AbortSignal.timeout(45_000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { ok: res.ok, raw: text };
    }
    return { ok: res.ok, status: res.status, json };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      json: { ok: false, error: `连接本地抖音控制台后端 (127.0.0.1:${port}) 失败: ${err?.message || err}` },
    };
  }
}

function getConsoleUiHash() {
  try {
    const h = crypto.createHash('sha256');
    h.update(fs.readFileSync(path.join(CODE_ROOT, 'public', 'console.html')));
    return h.digest('hex').slice(0, 8);
  } catch {
    return 'v1';
  }
}

export function createConsoleMcpServer() {
  let logoIcons = undefined;
  try {
    const svgBuf = fs.readFileSync(path.join(CODE_ROOT, 'assets', 'logo.svg'));
    logoIcons = [
      { src: `data:image/svg+xml;base64,${svgBuf.toString('base64')}`, mimeType: 'image/svg+xml', sizes: ['128x128'] },
    ];
  } catch {}

  const uiHash = getConsoleUiHash();
  const versionedAppUri = `ui://douyin-console/console-${uiHash}.html`;
  const uiResourceMeta = {
    ui: { prefersBorder: false },
    'com.google.antigravity/ui': { appOrigin: 'agy-mcp-app' },
  };

  const server = new McpServer({
    name: 'agy-douyin-console-app',
    version: '1.2.0',
    ...(logoIcons ? { icons: logoIcons } : {}),
  });

  for (const [resName, resUri] of [
    ['douyin-console-ui', CONSOLE_APP_URI],
    [`douyin-console-ui-${uiHash}`, versionedAppUri],
  ]) {
    server.registerResource(
      resName,
      resUri,
      {
        title: 'AGY抖音猫猫控制台',
        description: 'AGY抖音猫猫控制台 —— 可视化管理持久化抖音浏览器、安全闸门、草稿审批队列与热评语料库。',
        mimeType: 'text/html;profile=mcp-app',
        _meta: uiResourceMeta,
      },
      async () => ({
        contents: [
          {
            uri: resUri,
            mimeType: 'text/html;profile=mcp-app',
            text: buildMcpConsoleHtml(),
            _meta: uiResourceMeta,
          },
        ],
      }),
    );
  }

  server.registerResource(
    'douyin-console-ui-wildcard',
    new ResourceTemplate('ui://douyin-console/{entry}', { list: undefined }),
    {
      title: 'AGY抖音猫猫控制台 (兼容路由)',
      description: '兼容历史版本缓存的控制台 URI。',
      mimeType: 'text/html;profile=mcp-app',
      _meta: uiResourceMeta,
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/html;profile=mcp-app',
          text: buildMcpConsoleHtml(),
          _meta: uiResourceMeta,
        },
      ],
    }),
  );

  server.registerTool(
    'open_douyin_console',
    {
      title: 'AGY抖音猫猫控制台',
      description: '在客户端打开 AGY抖音猫猫控制台（管理抖音聊天桥、主动找好友和群聊说话、刷抖音挑食与点赞收藏评论分享、自定义人设、词库爬取与自我迭代、热评语料库与实时动态日志）。',
      inputSchema: z.object({
        page: z.string().optional().describe('可选初始页签：home / social / persona / harvested / activity（兼容 overview / safety / drafts）'),
      }),
      _meta: {
        ui: {
          resourceUri: CONSOLE_APP_URI,
          visibility: ['model', 'app'],
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: 'AGY抖音猫猫控制台' },
            { type: 'aux_pane', title: 'AGY抖音猫猫控制台' },
          ],
        },
      },
    },
    async ({ page } = {}) => {
      const validPages = ['home', 'overview', 'safety', 'drafts', 'social', 'persona', 'harvested', 'activity'];
      const resolvedPage = validPages.includes(String(page || '').trim())
        ? String(page).trim()
        : 'home';
      const stRes = await forwardToLocalBridge({ reqPath: 'api/status', method: 'GET' });
      const st = stRes.json || {};
      const summary = {
        opened: true,
        page: resolvedPage,
        browserOpen: Boolean(st.browser?.open),
        loggedIn: Boolean(st.browser?.loggedIn),
        captchaRequired: Boolean(st.browser?.captchaRequired),
        allowPublicComment: Boolean(st.config?.allowPublicComment),
        approvalMode: st.config?.approvalMode || 'draft_approval',
        proactiveSocialEnabled: Boolean(st.social?.config?.proactiveEnabled),
        personaName: st.persona?.persona?.name || '哈基米猫猫',
        personaVersion: Number(st.persona?.persona?.version || 1),
        lexiconCount: Number(st.counts?.lexicon || 0),
        pendingDrafts: Number(st.counts?.pendingDrafts || 0),
        quotaUsed: Number(st.quota?.used || 0),
        quotaLimit: Number(st.quota?.limit ?? 5),
      };
      return {
        content: [
          {
            type: 'text',
            text: `已打开 AGY抖音猫猫控制台（人设: ${summary.personaName} v${summary.personaVersion}，词库: ${summary.lexiconCount} 条，主动社交: ${summary.proactiveSocialEnabled ? '开' : '关'}，公开发评: ${summary.allowPublicComment ? '开' : '关'}，今日评论配额: ${summary.quotaUsed}/${summary.quotaLimit}）。`,
          },
        ],
        structuredContent: summary,
      };
    },
  );

  server.registerTool(
    'dy_console_api_proxy',
    {
      title: 'Douyin Console Internal API Proxy',
      description: 'Internal app-only RPC bridge for the Douyin Console UI.',
      inputSchema: z.object({
        path: z.string(),
        method: z.string().optional(),
        body: z.string().optional(),
      }),
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async ({ path: reqPath, method, body }) => {
      const res = await forwardToLocalBridge({ reqPath, method, rawBody: body });
      return {
        content: [{ type: 'text', text: JSON.stringify(res) }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'dy_console_open_browser',
    {
      title: 'Open Douyin Console in System Browser',
      description: 'Internal app-only helper to open the full-screen console in the system browser.',
      inputSchema: z.object({}),
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    async () => {
      const port = await ensureBridgeRunning();
      const res = await forwardToLocalBridge({ reqPath: 'api/open-browser', method: 'POST', rawBody: '{}' });
      if (res.ok && res.json?.ok) {
        return {
          content: [{ type: 'text', text: JSON.stringify(res.json) }],
          structuredContent: res.json,
        };
      }
      const token = readConsoleToken();
      const url = `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`;
      launchSystemBrowserUrl(url);
      const out = { ok: true, port, url, openedByServer: true };
      return {
        content: [{ type: 'text', text: JSON.stringify(out) }],
        structuredContent: out,
      };
    },
  );

  if (logoIcons) {
    server.setToolRequestHandlers();
    const origListTools = server.server._requestHandlers.get('tools/list');
    if (typeof origListTools === 'function') {
      server.server._requestHandlers.set('tools/list', async (req, extra) => {
        const out = await origListTools(req, extra);
        if (out && Array.isArray(out.tools)) {
          for (const t of out.tools) {
            if (t && t.name === 'open_douyin_console') {
              t.icons = logoIcons;
            }
          }
        }
        return out;
      });
    }
  }

  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const server = createConsoleMcpServer();
  await server.connect(new StdioServerTransport());
}
