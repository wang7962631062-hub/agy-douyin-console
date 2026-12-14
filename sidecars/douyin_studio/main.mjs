#!/usr/bin/env node
/**
 * Antigravity 常驻无状态 Sidecar 代理守护壳 (sidecars/douyin_studio/main.mjs)
 *
 * 复刻 agy-hakimipara 的稳健 Sidecar 代理模式：
 * 1. 绑定 ANTIGRAVITY_SIDECAR_WEB_PORT 永不退出，后台拉起并看护 src/bridge.js；
 * 2. 校验 Host 与 Origin 白名单，阻断 DNS Rebinding 与外站探测；
 * 3. API 强制校验 Sidecar/Console 高熵令牌后再转发到本地桥接服务。
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CODE_ROOT,
  ensureRuntimeInitialized,
  readBridgePort,
  readConsoleToken,
  resolveDataDir,
} from '../../src/runtime-paths.js';

function isTcpPortOpen(port, timeoutMs = 350) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
  });
}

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

function isAllowedSidecarHost(hostHeader, expectedPort = 0) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return false;
  if (/^agy-douyin-console--douyin_studio(?:-\d+)?$/i.test(raw)) return true;
  const portPart = expectedPort > 0 ? `:${Number(expectedPort)}` : '(?::\\d+)?';
  const hostRe = new RegExp(`^(?:127\\.0\\.0\\.1|localhost|\\[::1\\])${portPart}$`, 'i');
  return hostRe.test(raw);
}

function isAllowedSidecarOrigin(originHeader, sidecarPort = 0, bridgePort = 0) {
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
    return (sidecarPort > 0 && p === Number(sidecarPort))
      || (bridgePort > 0 && p === Number(bridgePort));
  } catch {
    return false;
  }
}

const PRELOAD_SHIM = `(function(){var p=new URLSearchParams(window.location.search);var tok=p.get('token')||p.get('sidecarToken')||'';if(!window.sidecar){window.sidecar={fetch:function(u,o){var init=Object.assign({},o||{});var h=new Headers(init.headers||{});if(tok&&!h.has('X-Sidecar-Token'))h.set('X-Sidecar-Token',tok);if(init.body&&typeof init.body==='string'&&!h.has('Content-Type'))h.set('Content-Type','application/json');init.headers=h;return window.fetch(u,init);}};}})();`;

const BASE_SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'self' data: blob:; img-src 'self' data: blob: https: http:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self' plugin: vscode-webview: file: http://127.0.0.1:* http://localhost:*;",
});

function startImmortalSidecarProxy(sidecarPort, sidecarToken) {
  let managedChild = null;
  let shuttingDown = false;
  let bootPromise = null;
  const effectiveToken = String(sidecarToken || '').trim() || crypto.randomBytes(24).toString('hex');

  const ensureBackendAlive = async () => {
    const port = readBridgePort();
    if (await isTcpPortOpen(port)) return port;
    if (shuttingDown) return port;
    if (bootPromise) return bootPromise;

    bootPromise = (async () => {
      try {
        if (!managedChild || managedChild.exitCode !== null) {
          const curDir = resolveDataDir();
          const bridgeScript = path.join(CODE_ROOT, 'src', 'bridge.js');
          managedChild = spawn(process.execPath, [bridgeScript], {
            cwd: curDir,
            env: {
              ...process.env,
              DY_CONSOLE_DATA_DIR: curDir,
            },
            stdio: ['ignore', 'inherit', 'inherit'],
            windowsHide: true,
          });
          managedChild.on('exit', () => {
            managedChild = null;
          });
        }
        for (let i = 0; i < 30; i += 1) {
          await new Promise((r) => setTimeout(r, 150));
          if (await isTcpPortOpen(port)) return port;
        }
        return port;
      } finally {
        bootPromise = null;
      }
    })();

    return bootPromise;
  };

  void ensureBackendAlive();
  const watchdog = setInterval(() => {
    if (!shuttingDown) void ensureBackendAlive();
  }, 5000);
  watchdog.unref?.();

  const proxyServer = http.createServer(async (req, res) => {
    const bridgePort = Number(readBridgePort()) || 3140;
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://127.0.0.1:${sidecarPort || bridgePort}`);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', ...BASE_SECURITY_HEADERS });
      res.end(JSON.stringify({ ok: false, error: '无效请求地址' }));
      return;
    }
    const pathname = urlObj.pathname;

    if (!isAllowedSidecarHost(req.headers.host, sidecarPort)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', ...BASE_SECURITY_HEADERS });
      res.end(JSON.stringify({ ok: false, error: 'Host 头不被允许' }));
      return;
    }

    const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (reqOrigin && !isAllowedSidecarOrigin(reqOrigin, sidecarPort, bridgePort)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', ...BASE_SECURITY_HEADERS });
      res.end(JSON.stringify({ ok: false, error: 'Origin 不在允许白名单内' }));
      return;
    }

    const trustedCorsHeaders = reqOrigin ? { 'access-control-allow-origin': reqOrigin, vary: 'Origin' } : {};

    if (req.method === 'OPTIONS') {
      const optHeaders = {
        ...BASE_SECURITY_HEADERS,
        ...trustedCorsHeaders,
        'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'access-control-allow-headers': 'Content-Type, X-Sidecar-Token, X-Console-Token',
      };
      if (reqOrigin && /^(?:plugin:\/\/|vscode-webview:\/\/)/i.test(reqOrigin)) {
        optHeaders['access-control-allow-private-network'] = 'true';
      }
      res.writeHead(204, optHeaders);
      res.end();
      return;
    }

    if (req.method === 'GET' && pathname === '/preload.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', ...BASE_SECURITY_HEADERS, ...trustedCorsHeaders });
      res.end(PRELOAD_SHIM);
      return;
    }

    if (req.method === 'GET' && pathname === '/logo.svg') {
      try {
        const buf = fs.readFileSync(path.join(CODE_ROOT, 'assets', 'logo.svg'));
        res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400' });
        res.end(buf);
      } catch {
        res.writeHead(404, BASE_SECURITY_HEADERS);
        res.end();
      }
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      try {
        let html = fs.readFileSync(path.join(CODE_ROOT, 'public', 'console.html'), 'utf8');
        const bootPayload = JSON.stringify({ embedded: true, bridgePort }).replace(/</g, '\\u003c');
        const bootScript = `<script src="/preload.js"></script>\n<script>window.__DY_SIDECAR__=${bootPayload};</script>`;
        html = html.replace('<head>', () => `<head>\n${bootScript}`);
        const htmlHeaders = {
          'content-type': 'text/html; charset=utf-8',
          ...BASE_SECURITY_HEADERS,
          ...trustedCorsHeaders,
        };
        const urlTok = String(urlObj.searchParams.get('sidecarToken') ?? urlObj.searchParams.get('token') ?? '').trim();
        if (urlTok && safeTokenEq(effectiveToken, urlTok)) {
          htmlHeaders['set-cookie'] = `__dy_sidecar_tok=${encodeURIComponent(effectiveToken)}; HttpOnly; SameSite=Strict; Path=/`;
        }
        res.writeHead(200, htmlHeaders);
        res.end(html);
      } catch (err) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', ...BASE_SECURITY_HEADERS });
        res.end(`Failed to load console.html: ${err?.message || err}`);
      }
      return;
    }

    const targetPort = Number(await ensureBackendAlive()) || 3140;
    const consoleToken = readConsoleToken();
    const providedSidecarTok = String(
      req.headers['x-sidecar-token']
      ?? urlObj.searchParams.get('sidecarToken')
      ?? urlObj.searchParams.get('token')
      ?? readCookieValue(req, '__dy_sidecar_tok')
      ?? '',
    ).trim();
    const providedConsoleTok = String(req.headers['x-console-token'] ?? '').trim();

    const authPass = safeTokenEq(effectiveToken, providedSidecarTok)
      || (consoleToken && safeTokenEq(consoleToken, providedConsoleTok));
    if (!authPass) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', ...BASE_SECURITY_HEADERS, ...trustedCorsHeaders });
      res.end(JSON.stringify({ ok: false, error: '未授权的 Sidecar 请求' }));
      return;
    }

    const fwdHeaders = { ...req.headers };
    fwdHeaders.host = `127.0.0.1:${targetPort}`;
    delete fwdHeaders.origin;
    delete fwdHeaders.cookie;
    if (consoleToken) fwdHeaders['x-console-token'] = consoleToken;

    const upReq = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        path: `${pathname}${urlObj.search}`,
        method: req.method,
        headers: fwdHeaders,
        agent: false,
      },
      (upRes) => {
        const outHeaders = { ...upRes.headers };
        delete outHeaders['x-frame-options'];
        delete outHeaders['access-control-allow-origin'];
        Object.assign(outHeaders, BASE_SECURITY_HEADERS, trustedCorsHeaders);
        res.writeHead(upRes.statusCode || 200, outHeaders);
        upRes.pipe(res);
      },
    );

    upReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', ...BASE_SECURITY_HEADERS, ...trustedCorsHeaders });
        res.end(JSON.stringify({ ok: false, error: `抖音桥接后端启动中 (${err?.message || err})` }));
      }
    });

    req.pipe(upReq);
  });

  proxyServer.listen(sidecarPort, '127.0.0.1', () => {
    console.log(`[douyin_studio] Sidecar 代理已启动: http://127.0.0.1:${sidecarPort} -> 127.0.0.1:${readBridgePort()}`);
  });

  const cleanup = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(watchdog);
    if (managedChild && managedChild.exitCode === null) {
      try { managedChild.kill('SIGTERM'); } catch {}
    }
    try { proxyServer.close(() => process.exit(0)); } catch { process.exit(0); }
    setTimeout(() => process.exit(0), 800).unref?.();
  };
  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
}

const isMainEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMainEntry) {
  ensureRuntimeInitialized(resolveDataDir());
  const sidecarPortRaw = parseInt(
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
      || process.env.ANTIGRAVITY_SIDECAR_PORT
      || process.env.PORT
      || '',
    10,
  );
  const sidecarPort = Number.isFinite(sidecarPortRaw) && sidecarPortRaw > 0 ? sidecarPortRaw : 0;
  const sidecarToken = String(
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN
      || process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN
      || process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN
      || '',
  ).trim();

  if (!sidecarPort) {
    await import('../../src/bridge.js');
  } else {
    startImmortalSidecarProxy(sidecarPort, sidecarToken);
  }
}
