/**
 * dyonebot 本地全自动桥接与面板内扫码托管模块 (src/dyonebot-manager.js)
 *
 * 职责：
 * 1. 在后台静默托管 dyonebot/dy-bot/login_qr.py，将最新 login_qr.png 转为 base64 data URL
 *    直接给控制台页面渲染扫码，绝不弹出任何外置浏览器或命令行黑框；
 * 2. 扫码凭据就绪后，一键启停 dyonebot/dy-bot/run_bridge.py，自动连接 AGY哈基米控制台
 *    (ws://127.0.0.1:3120/onebot/v11/ws) 实现开电脑即全自动收发抖音私聊/群聊；
 * 3. 提供清晰的状态快照、最近日志与防重入保护，杜绝多进程打架。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const DEFAULT_DYONEBOT_ROOT = path.join(os.homedir(), '.gemini', 'antigravity', 'scratch', 'dyonebot');

function resolveDyonebotPaths(customRoot = '') {
  const root = String(customRoot || process.env.DYONEBOT_ROOT || DEFAULT_DYONEBOT_ROOT).trim();
  const spiderDir = path.join(root, 'douyin-spider');
  const dyBotDir = path.join(root, 'dy-bot');
  const pythonExe = process.platform === 'win32'
    ? path.join(spiderDir, '.venv', 'Scripts', 'python.exe')
    : path.join(spiderDir, '.venv', 'bin', 'python');
  return {
    root,
    spiderDir,
    dyBotDir,
    pythonExe,
    envFile: path.join(spiderDir, '.env'),
    loginScript: path.join(dyBotDir, 'login_qr.py'),
    bridgeScript: path.join(dyBotDir, 'run_bridge.py'),
    shareScript: path.join(dyBotDir, 'share_video.py'),
    friendsScript: path.join(dyBotDir, 'friends_sync.py'),
    qrPng: path.join(dyBotDir, 'login_qr.png'),
    loginLog: path.join(dyBotDir, 'login_log.txt'),
    bridgeLog: path.join(dyBotDir, 'logs', 'bridge.log'),
    bridgeState: path.join(dyBotDir, 'onebot_bridge_state.json'),
    riskGuardFile: path.join(dyBotDir, 'group_risk_guard.json'),
    bridgeConfig: path.join(dyBotDir, 'onebot_bridge.config.json'),
    hakimiConfig: path.join(os.homedir(), '.gemini', 'agy-hakimipara', 'config.json'),
  };
}

function unquoteEnvVal(raw = '') {
  let v = String(raw || '').trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1);
  }
  return v.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

function parseEnvFileMap(envFile) {
  const map = {};
  if (!fs.existsSync(envFile)) return map;
  const raw = fs.readFileSync(envFile, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    map[k] = unquoteEnvVal(trimmed.slice(eq + 1));
  }
  return map;
}

function extractCookieField(cookieStr = '', fieldName = '') {
  const target = String(fieldName || '').trim();
  if (!target) return '';
  for (const part of String(cookieStr || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === target) {
      return part.slice(eq + 1).trim();
    }
  }
  return '';
}

function readEnvLoginStatus(envFile) {
  try {
    const map = parseEnvFileMap(envFile);
    const cookieVal = map.DY_COOKIES || '';
    const count = cookieVal ? cookieVal.split(';').map((x) => x.trim()).filter(Boolean).length : 0;
    const hasCookie = count > 0;
    const ticket = map.DY_TICKET || '';
    const tsSign = map.DY_TS_SIGN || '';
    const clientCert = map.DY_CLIENT_CERT || '';
    const privateKey = map.DY_PRIVATE_KEY || '';
    const missingSendKeys = [];
    if (!ticket) missingSendKeys.push('DY_TICKET');
    if (!tsSign) missingSendKeys.push('DY_TS_SIGN');
    if (!privateKey) missingSendKeys.push('DY_PRIVATE_KEY');
    const hasSendKeys = missingSendKeys.length === 0;
    const cookieSignId = extractCookieField(cookieVal, 'bd_ticket_guard_ts_sign_id');
    const sendKeysMatchCookie = Boolean(hasSendKeys && (!cookieSignId || tsSign.startsWith(cookieSignId)));
    return {
      hasCookie,
      cookieCount: count,
      hasTicket: Boolean(ticket),
      hasTsSign: Boolean(tsSign),
      hasClientCert: Boolean(clientCert),
      hasPrivateKey: Boolean(privateKey),
      hasSendKeys,
      sendKeysMatchCookie,
      canSendMessages: Boolean(hasCookie && hasSendKeys && sendKeysMatchCookie),
      missingSendKeys,
      cookieSignIdPresent: Boolean(cookieSignId),
    };
  } catch {
    return {
      hasCookie: false,
      cookieCount: 0,
      hasTicket: false,
      hasTsSign: false,
      hasClientCert: false,
      hasPrivateKey: false,
      hasSendKeys: false,
      sendKeysMatchCookie: false,
      canSendMessages: false,
      missingSendKeys: ['DY_TICKET', 'DY_TS_SIGN', 'DY_PRIVATE_KEY'],
      cookieSignIdPresent: false,
    };
  }
}

function tryJsonParse(val) {
  if (val && typeof val === 'object') return val;
  if (typeof val !== 'string') return null;
  const s = val.trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function unwrapDataJson(val) {
  const obj = tryJsonParse(val);
  if (!obj || typeof obj !== 'object') return null;
  if (typeof obj.data === 'string') {
    const inner = tryJsonParse(obj.data);
    if (inner && typeof inner === 'object') return inner;
  }
  if (obj.data && typeof obj.data === 'object') return obj.data;
  return obj;
}

function parseSecurityPayload(rawInput = '') {
  const text = String(rawInput || '').trim();
  if (!text) return null;
  const root = tryJsonParse(text);
  if (!root || typeof root !== 'object') {
    throw new Error('安全密钥内容不是合法 JSON。请点击「复制浏览器提取命令」，在已登录的 douyin.com 页面按 F12 切到「控制台 (Console)」粘贴回车，再把剪贴板里的结果贴到这里。');
  }

  let ticket = '';
  let tsSign = '';
  let clientCert = '';
  let privateKey = '';

  const visit = (node) => {
    const obj = unwrapDataJson(node);
    if (!obj || typeof obj !== 'object') return;
    if (typeof obj.ticket === 'string' && obj.ticket.trim()) ticket = obj.ticket.trim();
    if (typeof obj.ts_sign === 'string' && obj.ts_sign.trim()) tsSign = obj.ts_sign.trim();
    if (typeof obj.client_cert === 'string' && obj.client_cert.trim()) clientCert = obj.client_cert.trim();
    if (typeof obj.ec_privateKey === 'string' && obj.ec_privateKey.trim()) privateKey = obj.ec_privateKey.trim();
    if (typeof obj.private_key === 'string' && obj.private_key.trim() && !privateKey) privateKey = obj.private_key.trim();
    for (const val of Object.values(obj)) {
      if (typeof val === 'string' && (val.trim().startsWith('{') || val.trim().startsWith('"'))) {
        visit(val);
      } else if (val && typeof val === 'object' && !Array.isArray(val)) {
        visit(val);
      }
    }
  };

  visit(root);
  return {
    ticket,
    tsSign,
    clientCert,
    privateKey,
  };
}

function readHakimiparaWhitelist(configPath) {
  try {
    if (!fs.existsSync(configPath)) {
      return { installed: false, allowPrivate: [], allowGroups: [], ownerQQ: '', allowAllWhenEmpty: false, blockingAll: false };
    }
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const allowPrivate = Array.isArray(cfg?.allow?.private) ? cfg.allow.private.map((x) => String(x).trim()).filter(Boolean) : [];
    const allowGroups = Array.isArray(cfg?.allow?.groups) ? cfg.allow.groups.map((x) => String(x).trim()).filter(Boolean) : [];
    const ownerQQ = cfg?.ownerQQ != null ? String(cfg.ownerQQ).trim() : '';
    const allowAllWhenEmpty = cfg?.allowAllWhenEmpty === true;
    const blockingAll = !allowAllWhenEmpty && allowPrivate.length === 0 && allowGroups.length === 0 && !ownerQQ;
    return {
      installed: true,
      allowPrivate,
      allowGroups,
      ownerQQ,
      allowAllWhenEmpty,
      blockingAll,
    };
  } catch {
    return { installed: false, allowPrivate: [], allowGroups: [], ownerQQ: '', allowAllWhenEmpty: false, blockingAll: false };
  }
}

function readRecentIncomingSenders(stateFile, hakimiWhitelist) {
  try {
    if (!fs.existsSync(stateFile)) return [];
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const selfUid = String(st?.self_uid || '').trim();
    const msgs = Array.isArray(st?.messages) ? st.messages : [];
    const bySender = new Map();
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i];
      if (!m || Number(m.conversation_type) !== 1) continue;
      const sender = String(m.sender || '').trim();
      if (!sender || sender === selfUid || sender === '1128') continue;
      if (bySender.has(sender)) continue;
      const preview = String(m.text || '').replace(/\[CQ:[^\]]+\]/g, '[图片/表情]').trim().slice(0, 36);
      const allowed = Boolean(
        hakimiWhitelist?.allowAllWhenEmpty
        || hakimiWhitelist?.ownerQQ === sender
        || (hakimiWhitelist?.allowPrivate || []).includes(sender),
      );
      bySender.set(sender, {
        senderId: sender,
        lastText: preview || '(非文本消息)',
        allowed,
      });
      if (bySender.size >= 6) break;
    }
    return Array.from(bySender.values());
  } catch {
    return [];
  }
}

function readTailLines(filePath, maxLines = 12) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const txt = fs.readFileSync(filePath, 'utf8');
    return txt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-maxLines);
  } catch {
    return [];
  }
}

function readGroupRiskGuard(riskGuardFile) {
  try {
    if (!fs.existsSync(riskGuardFile)) {
      return { activeCount: 0, items: [] };
    }
    const raw = JSON.parse(fs.readFileSync(riskGuardFile, 'utf8'));
    const groups = raw && typeof raw.groups === 'object' ? raw.groups : {};
    const nowSec = Math.floor(Date.now() / 1000);
    const items = [];
    for (const [convId, item] of Object.entries(groups)) {
      if (!item || typeof item !== 'object') continue;
      const until = Number(item.cooldown_until || 0);
      if (until <= nowSec) continue;
      const remSec = Math.max(0, Math.round(until - nowSec));
      const remMin = Math.max(1, Math.ceil(remSec / 60));
      const remH = Math.floor(remMin / 60);
      const remM = remMin % 60;
      items.push({
        conversationId: String(item.conversation_id || convId),
        groupId: item.group_id != null ? String(item.group_id) : '',
        statusCode: String(item.status_code || '7523'),
        visibleCode: String(item.visible_code || ''),
        reason: String(item.reason || '抖音群聊触发 7523 仅自己可见风控'),
        triggeredAt: item.triggered_at ? new Date(Number(item.triggered_at) * 1000).toISOString() : null,
        cooldownUntil: new Date(until * 1000).toISOString(),
        hitCount: Number(item.hit_count || 1),
        lastText: String(item.last_text || ''),
        remainingSec: remSec,
        remainingText: remH > 0 ? `${remH} 小时 ${remM} 分钟` : `${remM} 分钟`,
      });
    }
    items.sort((a, b) => Date.parse(b.triggeredAt || 0) - Date.parse(a.triggeredAt || 0));
    return { activeCount: items.length, items };
  } catch {
    return { activeCount: 0, items: [] };
  }
}

function readDyonebotHttpConfig(bridgeConfigFile) {
  try {
    if (!fs.existsSync(bridgeConfigFile)) return { baseUrl: 'http://127.0.0.1:6701', accessToken: '' };
    const cfg = JSON.parse(fs.readFileSync(bridgeConfigFile, 'utf8'));
    const ha = cfg?.http_api || {};
    const host = String(ha.host || '127.0.0.1').trim() || '127.0.0.1';
    const port = Number(ha.port) || 6701;
    const prefix = String(ha.path || '/').replace(/\/+$/, '');
    return {
      baseUrl: `http://${host}:${port}${prefix}`,
      accessToken: String(ha.access_token || '').trim(),
    };
  } catch {
    return { baseUrl: 'http://127.0.0.1:6701', accessToken: '' };
  }
}

function extractFailureLine(stdoutBuf = '', stderrBuf = '', loginLogPath = '') {
  const fromLog = readTailLines(loginLogPath, 10);
  const logHit = [...fromLog].reverse().find((l) => /LOGIN_FAILED|error_code=|RuntimeError|TimeoutError|失败|异常/i.test(l));
  if (logHit) return logHit;
  const outLines = String(stdoutBuf || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const outHit = [...outLines].reverse().find((l) => /LOGIN_FAILED|error_code=|RuntimeError|TimeoutError|失败|异常/i.test(l));
  if (outHit) return outHit;
  const errLines = String(stderrBuf || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const errHit = [...errLines].reverse().find((l) => /ERROR|CRITICAL|Traceback|RuntimeError|error_code=|失败/i.test(l));
  if (errHit) return errHit;
  return outLines.slice(-1)[0] || errLines.slice(-1)[0] || '';
}

function normalizePastedCookie(raw = '') {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/\r?\n/g, ' ').trim();
  s = s.replace(/^DY_COOKIES\s*=\s*/i, '').trim();
  s = s.replace(/^cookie\s*:\s*/i, '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function writeEnvValuesAtomic(envFile, updates = {}) {
  const dir = path.dirname(envFile);
  fs.mkdirSync(dir, { recursive: true });
  const existingLines = fs.existsSync(envFile)
    ? fs.readFileSync(envFile, 'utf8').split(/\r?\n/)
    : [];
  const entries = Object.entries(updates).filter(([, v]) => typeof v === 'string' && v.length > 0);
  const handled = new Set();
  const formatLine = (k, v) => `${k}="${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

  const outLines = existingLines.map((line) => {
    for (const [k, v] of entries) {
      if (new RegExp(`^\\s*${k}\\s*=`).test(line)) {
        handled.add(k);
        return formatLine(k, v);
      }
    }
    return line;
  });

  for (const [k, v] of entries) {
    if (!handled.has(k)) {
      if (outLines.length > 0 && outLines[outLines.length - 1] !== '') {
        outLines.push('');
      }
      outLines.push(formatLine(k, v));
    }
  }

  const tmpFile = `${envFile}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, `${outLines.join('\n').replace(/\n*$/, '\n')}`, 'utf8');
  fs.renameSync(tmpFile, envFile);
}

export function createDyonebotManager({ store, rootDir = '' } = {}) {
  const p = resolveDyonebotPaths(rootDir);

  let qrChild = null;
  let qrStartedAt = 0;
  let qrLastError = '';

  let bridgeChild = null;
  let bridgeStartedAt = 0;
  let bridgeLastError = '';
  let bridgeWantRunning = false;
  let restartTimer = null;

  function isInstalled() {
    return fs.existsSync(p.pythonExe) && fs.existsSync(p.loginScript) && fs.existsSync(p.bridgeScript);
  }

  function isQrRunning() {
    return Boolean(qrChild && qrChild.exitCode === null && !qrChild.killed);
  }

  function isBridgeRunning() {
    return Boolean(bridgeChild && bridgeChild.exitCode === null && !bridgeChild.killed);
  }

  function getQrDataUrl() {
    try {
      if (!isQrRunning()) return { dataUrl: '', updatedAt: null };
      if (!fs.existsSync(p.qrPng)) return { dataUrl: '', updatedAt: null };
      const st = fs.statSync(p.qrPng);
      // 忽略本次启动之前残留的旧二维码
      if (qrStartedAt > 0 && st.mtimeMs < qrStartedAt - 1000) {
        return { dataUrl: '', updatedAt: null };
      }
      const buf = fs.readFileSync(p.qrPng);
      if (buf.length < 100) return { dataUrl: '', updatedAt: null };
      return {
        dataUrl: `data:image/png;base64,${buf.toString('base64')}`,
        updatedAt: new Date(st.mtimeMs).toISOString(),
      };
    } catch {
      return { dataUrl: '', updatedAt: null };
    }
  }

  function getStatus({ includeQr = false } = {}) {
    const installed = isInstalled();
    const envSt = readEnvLoginStatus(p.envFile);
    const qrRunning = isQrRunning();
    const bridgeRunning = isBridgeRunning();
    const qrInfo = includeQr ? getQrDataUrl() : { dataUrl: '', updatedAt: null };

    const hakimiWhitelist = readHakimiparaWhitelist(p.hakimiConfig);
    const recentSenders = readRecentIncomingSenders(p.bridgeState, hakimiWhitelist);
    const groupRiskGuard = readGroupRiskGuard(p.riskGuardFile);

    let phase = 'not_installed';
    let phaseText = '未检测到 dyonebot';
    if (installed) {
      if (bridgeRunning && !envSt.canSendMessages) {
        phase = 'running_readonly';
        phaseText = '已收消息（缺发信密钥）';
      } else if (bridgeRunning && hakimiWhitelist.blockingAll) {
        phase = 'running_blocked';
        phaseText = '已连上（哈基米白名单为空）';
      } else if (bridgeRunning && groupRiskGuard.activeCount > 0) {
        phase = 'running_risk_guard';
        phaseText = `运行中（${groupRiskGuard.activeCount} 个群 7523 熔断）`;
      } else if (bridgeRunning) {
        phase = 'running';
        phaseText = '全自动聊天运行中';
      } else if (qrRunning) {
        phase = 'scanning';
        phaseText = '等待抖音扫码确认';
      } else if (envSt.hasCookie) {
        phase = 'ready';
        phaseText = envSt.canSendMessages ? '已登录（待启动聊天桥）' : '已有 Cookie（缺发信密钥）';
      } else {
        phase = 'need_login';
        phaseText = '未登录（请点下方扫码）';
      }
    }

    return {
      installed,
      phase,
      phaseText,
      loggedIn: envSt.hasCookie,
      cookieCount: envSt.cookieCount,
      hasSendKeys: envSt.hasSendKeys,
      sendKeysMatchCookie: envSt.sendKeysMatchCookie,
      canSendMessages: envSt.canSendMessages,
      missingSendKeys: envSt.missingSendKeys,
      hakimiWhitelist,
      recentSenders,
      groupRiskGuard,
      qrRunning,
      qrStartedAt: qrStartedAt ? new Date(qrStartedAt).toISOString() : null,
      qrUpdatedAt: qrInfo.updatedAt,
      qrDataUrl: includeQr ? qrInfo.dataUrl : '',
      qrLastError,
      bridgeRunning,
      bridgeWantRunning,
      bridgeStartedAt: bridgeStartedAt ? new Date(bridgeStartedAt).toISOString() : null,
      bridgeLastError,
      recentLogs: readTailLines(bridgeRunning ? p.bridgeLog : p.loginLog, 8),
    };
  }

  function stopQr() {
    if (qrChild && qrChild.exitCode === null) {
      try { qrChild.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        if (qrChild && qrChild.exitCode === null) {
          try { qrChild.kill('SIGKILL'); } catch {}
        }
      }, 1500).unref?.();
    }
    qrChild = null;
    return { ok: true, status: getStatus({ includeQr: false }) };
  }

  function startQr() {
    if (!isInstalled()) {
      return { ok: false, error: `未找到 dyonebot 环境（${p.root}）` };
    }
    if (isQrRunning()) {
      return { ok: true, alreadyRunning: true, status: getStatus({ includeQr: true }) };
    }
    qrLastError = '';
    qrStartedAt = Date.now();
    try {
      if (fs.existsSync(p.qrPng)) fs.unlinkSync(p.qrPng);
    } catch {}

    const child = spawn(p.pythonExe, ['-u', p.loginScript], {
      cwd: p.spiderDir,
      env: {
        ...process.env,
        PYTHONUTF8: '1',
        DYBOT_QR_TIMEOUT: '300',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    qrChild = child;

    let stdoutBuf = '';
    let stderrBuf = '';
    child.stdout?.on('data', (chunk) => {
      stdoutBuf = `${stdoutBuf}${chunk.toString('utf8')}`.slice(-2000);
    });
    child.stderr?.on('data', (chunk) => {
      stderrBuf = `${stderrBuf}${chunk.toString('utf8')}`.slice(-2000);
    });
    child.on('exit', (code) => {
      if (qrChild === child) qrChild = null;
      const envNow = readEnvLoginStatus(p.envFile);
      if (code === 0 && envNow.hasCookie) {
        qrLastError = '';
        store?.appendActivity({
          level: 'ok',
          category: 'dyonebot',
          message: '抖音扫码登录成功，凭据已保存！正在自动拉起全自动聊天桥...',
        });
        // 扫码成功自动拉起全自动聊天桥，用户无需再多点一次
        void startBridge();
      } else if (code !== 0 && code !== null) {
        const realErr = extractFailureLine(stdoutBuf, stderrBuf, p.loginLog) || `扫码退出 (code=${code})`;
        qrLastError = realErr;
        store?.appendActivity({
          level: 'warn',
          category: 'dyonebot',
          message: realErr.includes('2046')
            ? '抖音扫码触发账号安全验证 (error_code=2046)，请前往抖音 App 完成验证或改用 Cookie 登录'
            : '抖音扫码登录失败，请查看下方错误详情',
          detail: realErr.slice(0, 220),
        });
      }
    });

    store?.appendActivity({
      level: 'info',
      category: 'dyonebot',
      message: '正在生成抖音扫码登录二维码...',
    });

    return { ok: true, started: true, status: getStatus({ includeQr: true }) };
  }

  function startBridge() {
    if (!isInstalled()) {
      return { ok: false, error: `未找到 dyonebot 环境（${p.root}）` };
    }
    const envSt = readEnvLoginStatus(p.envFile);
    if (!envSt.hasCookie) {
      return { ok: false, error: '尚未扫码登录抖音，请先点击「生成登录二维码」用抖音 App 扫码。' };
    }
    if (isBridgeRunning()) {
      bridgeWantRunning = true;
      return { ok: true, alreadyRunning: true, status: getStatus({ includeQr: false }) };
    }

    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }

    bridgeWantRunning = true;
    bridgeLastError = '';
    bridgeStartedAt = Date.now();
    try {
      fs.mkdirSync(path.dirname(p.bridgeLog), { recursive: true });
    } catch {}

    const child = spawn(p.pythonExe, ['-u', p.bridgeScript], {
      cwd: p.spiderDir,
      env: {
        ...process.env,
        PYTHONUTF8: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    bridgeChild = child;

    let errTail = '';
    child.stderr?.on('data', (chunk) => {
      errTail = `${errTail}${chunk.toString('utf8')}`.slice(-1000);
    });
    child.on('exit', (code) => {
      if (bridgeChild === child) bridgeChild = null;
      if (code !== 0 && code !== null) {
        bridgeLastError = errTail.trim().split(/\r?\n/).slice(-1)[0] || `桥进程退出 (code=${code})`;
      }
      if (bridgeWantRunning) {
        store?.appendActivity({
          level: 'warn',
          category: 'dyonebot',
          message: `抖音聊天桥异常退出 (code=${code})，5 秒后自动重启保活`,
          detail: bridgeLastError.slice(0, 120),
        });
        restartTimer = setTimeout(() => {
          restartTimer = null;
          if (bridgeWantRunning && !isBridgeRunning()) {
            startBridge();
          }
        }, 5000);
        restartTimer.unref?.();
      }
    });

    store?.appendActivity({
      level: 'ok',
      category: 'dyonebot',
      message: '已启动 dyonebot 全自动抖音聊天桥（自动接入 AGY哈基米控制台）',
    });

    return { ok: true, started: true, status: getStatus({ includeQr: false }) };
  }

  function stopBridge() {
    bridgeWantRunning = false;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (bridgeChild && bridgeChild.exitCode === null) {
      try { bridgeChild.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        if (bridgeChild && bridgeChild.exitCode === null) {
          try { bridgeChild.kill('SIGKILL'); } catch {}
        }
      }, 1500).unref?.();
    }
    bridgeChild = null;
    store?.appendActivity({
      level: 'info',
      category: 'dyonebot',
      message: '已停止 dyonebot 全自动抖音聊天桥',
    });
    return { ok: true, status: getStatus({ includeQr: false }) };
  }

  function saveCredentials({ cookie = '', securityJson = '' } = {}) {
    if (!isInstalled()) {
      return { ok: false, error: `未找到 dyonebot 环境（${p.root}）` };
    }
    const existingMap = parseEnvFileMap(p.envFile);
    const normalizedCookie = normalizePastedCookie(cookie);
    const rawSec = String(securityJson || '').trim();

    if (!normalizedCookie && !rawSec) {
      return { ok: false, error: '请至少粘贴 Cookie 字符串或浏览器导出的安全密钥 JSON' };
    }

    const updates = {};
    let effectiveCookie = existingMap.DY_COOKIES || '';

    if (normalizedCookie) {
      const hasSession = /(?:^|;\s*)(?:sessionid|sessionid_ss|sid_tt)=[^;\s]+/i.test(normalizedCookie);
      if (!hasSession) {
        return {
          ok: false,
          error: '这份 Cookie 里缺少 sessionid / sid_tt（说明还没登录，或复制的不完整）。请在已登录的 douyin.com 页面按 F12 → 网络(Network) → 复制请求标头里的完整 cookie。',
        };
      }
      updates.DY_COOKIES = normalizedCookie;
      effectiveCookie = normalizedCookie;
    } else if (!effectiveCookie) {
      return { ok: false, error: '当前还没有保存 Cookie，请先把完整 Cookie 一起粘贴保存。' };
    }

    if (rawSec) {
      let sec;
      try {
        sec = parseSecurityPayload(rawSec);
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
      const missing = [];
      if (!sec?.ticket) missing.push('ticket');
      if (!sec?.tsSign) missing.push('ts_sign');
      if (!sec?.privateKey) missing.push('ec_privateKey');
      if (missing.length > 0) {
        return {
          ok: false,
          error: `安全密钥 JSON 缺少必需字段：${missing.join(', ')}。请确认是在已登录的 www.douyin.com 标签页（不是其它网站）控制台里执行的提取命令。`,
        };
      }
      const cookieSignId = extractCookieField(effectiveCookie, 'bd_ticket_guard_ts_sign_id');
      if (cookieSignId && !sec.tsSign.startsWith(cookieSignId)) {
        return {
          ok: false,
          error: '这组安全密钥和当前 Cookie 不是同一次登录（bd_ticket_guard_ts_sign_id 与 ts_sign 前缀不一致）。请在同一个已登录的 douyin.com 标签页里同时重新复制 Cookie 和安全密钥再保存。',
        };
      }
      updates.DY_TICKET = sec.ticket;
      updates.DY_TS_SIGN = sec.tsSign;
      if (sec.clientCert) updates.DY_CLIENT_CERT = sec.clientCert;
      updates.DY_PRIVATE_KEY = sec.privateKey;
    }

    stopQr();
    writeEnvValuesAtomic(p.envFile, updates);
    qrLastError = '';
    bridgeLastError = '';

    const envNow = readEnvLoginStatus(p.envFile);
    store?.appendActivity({
      level: 'ok',
      category: 'dyonebot',
      message: envNow.canSendMessages
        ? `已保存抖音完整收发凭据（Cookie ${envNow.cookieCount} 项 + bd-ticket-guard 密钥齐备），正在重启全自动聊天桥...`
        : `已保存抖音 Cookie 凭据（${envNow.cookieCount} 项；仍缺发信密钥 ${envNow.missingSendKeys.join('/')}，目前仅能收消息）`,
    });

    if (isBridgeRunning()) {
      stopBridge();
    }
    const started = startBridge();
    return {
      ok: true,
      saved: true,
      cookieCount: envNow.cookieCount,
      canSendMessages: envNow.canSendMessages,
      missingSendKeys: envNow.missingSendKeys,
      bridgeStarted: Boolean(started?.ok),
      status: getStatus({ includeQr: false }),
    };
  }

  function saveCookie(rawCookie = '') {
    return saveCredentials({ cookie: rawCookie });
  }

  async function clearGroupRiskGuard(groupId = '') {
    const target = String(groupId || '').trim();
    let clearedViaApi = false;
    try {
      const ep = readDyonebotHttpConfig(p.bridgeConfig);
      const headers = { 'content-type': 'application/json' };
      if (ep.accessToken) headers.authorization = `Bearer ${ep.accessToken}`;
      const res = await fetch(`${ep.baseUrl}/clear_group_risk_guard`, {
        method: 'POST',
        headers,
        body: JSON.stringify(target ? { group_id: target } : {}),
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) clearedViaApi = true;
    } catch {}

    if (!clearedViaApi && fs.existsSync(p.riskGuardFile)) {
      try {
        const raw = JSON.parse(fs.readFileSync(p.riskGuardFile, 'utf8'));
        const groups = raw && typeof raw.groups === 'object' ? raw.groups : {};
        if (!target) {
          raw.groups = {};
        } else {
          for (const [k, item] of Object.entries(groups)) {
            if (k === target || String(item?.group_id || '') === target) {
              delete groups[k];
            }
          }
          raw.groups = groups;
        }
        raw.updated_at = Math.floor(Date.now() / 1000);
        const tmp = `${p.riskGuardFile}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
        fs.renameSync(tmp, p.riskGuardFile);
      } catch (err) {
        return { ok: false, error: `解除熔断失败：${err?.message || err}` };
      }
    }

    store?.appendActivity({
      level: 'ok',
      category: 'dyonebot',
      message: target ? `已手动解除群聊 ${target} 的 7523 风控熔断` : '已手动解除全部群聊的 7523 风控熔断',
    });
    return { ok: true, status: getStatus({ includeQr: false }) };
  }

  function runHelperScript(scriptPath, args = [], { timeoutMs = 35_000 } = {}) {
    return new Promise((resolve) => {
      if (!fs.existsSync(p.pythonExe) || !fs.existsSync(scriptPath)) {
        resolve({ ok: false, error: `缺少脚本或 Python 虚拟环境：${path.basename(scriptPath)}` });
        return;
      }
      const env = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
      const child = spawn(p.pythonExe, [scriptPath, ...args], {
        cwd: p.dyBotDir,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        done({ ok: false, error: `执行 ${path.basename(scriptPath)} 超时` });
      }, timeoutMs);
      child.stdout?.on('data', (c) => { out += c.toString('utf8'); });
      child.stderr?.on('data', (c) => { err += c.toString('utf8'); });
      child.on('error', (e) => done({ ok: false, error: String(e?.message || e) }));
      child.on('close', (code) => {
        const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
            try {
              const parsed = JSON.parse(lines[i]);
              done(parsed);
              return;
            } catch {}
          }
        }
        done({
          ok: code === 0,
          error: code === 0 ? '' : (err.trim().split(/\r?\n/).slice(-1)[0] || out.trim().slice(-200) || `脚本退出码 ${code}`),
          raw: out.trim().slice(-400),
        });
      });
    });
  }

  async function syncFriends({ maxCount = 200 } = {}) {
    if (!readEnvLoginStatus(p.envFile).hasCookie) {
      return { ok: false, error: '尚未登录抖音凭据，无法拉取好友列表' };
    }
    const res = await runHelperScript(p.friendsScript, ['--action', 'sync', '--limit', String(Math.max(10, Math.min(500, Number(maxCount) || 200)))], { timeoutMs: 45_000 });
    if (res?.ok) {
      store?.appendActivity({
        level: 'ok',
        category: 'social',
        message: `已一键拉取抖音好友 ${Array.isArray(res.friends) ? res.friends.length : 0} 位`,
      });
    }
    return res;
  }

  async function resolveFriend(query = '') {
    const q = String(query || '').trim();
    if (!q) return { ok: false, error: '请输入抖音号、主页链接、UID 或昵称' };
    if (!readEnvLoginStatus(p.envFile).hasCookie) {
      return { ok: false, error: '尚未登录抖音凭据，无法解析抖音用户' };
    }
    return runHelperScript(p.friendsScript, ['--action', 'resolve', '--query', q], { timeoutMs: 30_000 });
  }

  async function shareVideoNative({ targetType = 'private', targetId = '', videoUrl = '', note = '' } = {}) {
    const cleanId = String(targetId || '').trim();
    const cleanUrl = String(videoUrl || '').trim();
    if (!cleanId || !cleanUrl) return { ok: false, error: '缺少 targetId 或 videoUrl' };
    const args = [
      '--target-type', targetType === 'group' ? 'group' : 'private',
      '--target-id', cleanId,
      '--video-url', cleanUrl,
    ];
    if (String(note || '').trim()) {
      args.push('--note', String(note).trim().slice(0, 200));
    }
    return runHelperScript(p.shareScript, args, { timeoutMs: 30_000 });
  }

  function shutdown() {
    stopQr();
    stopBridge();
  }

  // 如果已有持久化登录凭据且环境存在，启动控制台时自动拉起聊天桥实现「开电脑即全自动」
  if (isInstalled() && readEnvLoginStatus(p.envFile).hasCookie) {
    startBridge();
  }

  return {
    getStatus,
    startQr,
    stopQr,
    saveCookie,
    saveCredentials,
    startBridge,
    stopBridge,
    clearGroupRiskGuard,
    syncFriends,
    resolveFriend,
    shareVideoNative,
    shutdown,
  };
}
