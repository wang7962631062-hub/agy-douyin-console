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
    qrPng: path.join(dyBotDir, 'login_qr.png'),
    loginLog: path.join(dyBotDir, 'login_log.txt'),
    bridgeLog: path.join(dyBotDir, 'logs', 'bridge.log'),
  };
}

function readEnvLoginStatus(envFile) {
  try {
    if (!fs.existsSync(envFile)) return { hasCookie: false, cookieCount: 0 };
    const raw = fs.readFileSync(envFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('DY_COOKIES=')) {
        const val = trimmed.slice('DY_COOKIES='.length).trim().replace(/^['"]|['"]$/g, '');
        const count = val ? val.split(';').map((x) => x.trim()).filter(Boolean).length : 0;
        return { hasCookie: count > 0, cookieCount: count };
      }
    }
    return { hasCookie: false, cookieCount: 0 };
  } catch {
    return { hasCookie: false, cookieCount: 0 };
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

function writeEnvCookieAtomic(envFile, cookieStr) {
  const dir = path.dirname(envFile);
  fs.mkdirSync(dir, { recursive: true });
  const existingLines = fs.existsSync(envFile)
    ? fs.readFileSync(envFile, 'utf8').split(/\r?\n/)
    : [];
  const safeVal = cookieStr.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const nextLine = `DY_COOKIES="${safeVal}"`;
  let replaced = false;
  const outLines = existingLines.map((line) => {
    if (/^\s*DY_COOKIES\s*=/.test(line)) {
      replaced = true;
      return nextLine;
    }
    return line;
  });
  if (!replaced) {
    if (outLines.length > 0 && outLines[outLines.length - 1] !== '') {
      outLines.push('');
    }
    outLines.push(nextLine);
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

    let phase = 'not_installed';
    let phaseText = '未检测到 dyonebot';
    if (installed) {
      if (bridgeRunning) {
        phase = 'running';
        phaseText = '全自动聊天运行中';
      } else if (qrRunning) {
        phase = 'scanning';
        phaseText = '等待抖音扫码确认';
      } else if (envSt.hasCookie) {
        phase = 'ready';
        phaseText = '已扫码登录（待启动聊天桥）';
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

  function saveCookie(rawCookie = '') {
    if (!isInstalled()) {
      return { ok: false, error: `未找到 dyonebot 环境（${p.root}）` };
    }
    const normalized = normalizePastedCookie(rawCookie);
    if (!normalized) {
      return { ok: false, error: '请先粘贴从网页版抖音复制的完整 Cookie 字符串' };
    }
    const hasSession = /(?:^|;\s*)(?:sessionid|sessionid_ss|sid_tt)=[^;\s]+/i.test(normalized);
    if (!hasSession) {
      return {
        ok: false,
        error: '这份 Cookie 里缺少 sessionid / sid_tt（说明还没登录，或复制的不完整）。请在已登录的 douyin.com 页面按 F12 → 网络(Network) → 复制任意接口的 Request Header 里的完整 cookie。',
      };
    }

    stopQr();
    writeEnvCookieAtomic(p.envFile, normalized);
    qrLastError = '';
    bridgeLastError = '';

    const envNow = readEnvLoginStatus(p.envFile);
    store?.appendActivity({
      level: 'ok',
      category: 'dyonebot',
      message: `已保存抖音 Cookie 凭据（${envNow.cookieCount} 项），正在自动拉起全自动聊天桥...`,
    });

    if (isBridgeRunning()) {
      stopBridge();
    }
    const started = startBridge();
    return {
      ok: true,
      saved: true,
      cookieCount: envNow.cookieCount,
      bridgeStarted: Boolean(started?.ok),
      status: getStatus({ includeQr: false }),
    };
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
    startBridge,
    stopBridge,
    shutdown,
  };
}
