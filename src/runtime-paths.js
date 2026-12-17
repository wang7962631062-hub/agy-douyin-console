/**
 * 运行时数据目录与状态路径解析模块 (src/runtime-paths.js)
 *
 * 将代码目录 (~/.gemini/config/plugins/agy-douyin-console) 与用户运行数据目录
 * (~/.gemini/agy-douyin-console) 彻底分离，保证升级插件不会丢失浏览器登录态、
 * 草稿箱、热评语料库与安全配置。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ROAM_CONFIG, normalizeRoamConfig } from './roam.js';
import { DEFAULT_SOCIAL_CONFIG, normalizeSocialConfig } from './social.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const CODE_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_CONFIG = Object.freeze({
  consolePort: 3140,
  allowPublicComment: false,
  approvalMode: 'draft_approval', // 'draft_approval' | 'auto_within_quota'
  dailyCommentLimit: 5,
  minIntervalSec: 60,
  forbidExternalBrowser: false,
  browserChannel: 'auto', // 'auto' | 'msedge' | 'chrome' | 'cdp' | 'builtin_only'
  cdpUrl: '',
  autoHarvestComments: true,
  backgroundWindow: false,
  ownerUserId: '',
  ownerName: '',
  roam: DEFAULT_ROAM_CONFIG,
  social: DEFAULT_SOCIAL_CONFIG,
});

export function resolveDataDir(explicitDir = '') {
  const fromArg = String(explicitDir || '').trim();
  if (fromArg) return path.resolve(fromArg);
  const fromEnv = String(process.env.DY_CONSOLE_DATA_DIR || '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), '.gemini', 'agy-douyin-console');
}

export function normalizeConfig(raw = {}) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const portNum = Number(src.consolePort);
  const consolePort = Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535
    ? portNum
    : DEFAULT_CONFIG.consolePort;
  const dailyNum = Number(src.dailyCommentLimit);
  const dailyCommentLimit = Number.isInteger(dailyNum) && dailyNum >= 0 && dailyNum <= 200
    ? dailyNum
    : DEFAULT_CONFIG.dailyCommentLimit;
  const intervalNum = Number(src.minIntervalSec);
  const minIntervalSec = Number.isInteger(intervalNum) && intervalNum >= 5 && intervalNum <= 86400
    ? intervalNum
    : DEFAULT_CONFIG.minIntervalSec;
  const approvalMode = src.approvalMode === 'auto_within_quota' ? 'auto_within_quota' : 'draft_approval';
  const validChannels = new Set(['builtin_only', 'auto', 'msedge', 'chrome', 'cdp']);
  const browserChannel = validChannels.has(String(src.browserChannel || ''))
    ? String(src.browserChannel)
    : 'auto';
  const forbidExternalBrowser = src.forbidExternalBrowser === true;
  const cdpUrl = String(src.cdpUrl || '').trim();
  const consoleToken = String(src.consoleToken || '').trim();

  return {
    consolePort,
    allowPublicComment: src.allowPublicComment === true,
    approvalMode,
    dailyCommentLimit,
    minIntervalSec,
    forbidExternalBrowser,
    browserChannel,
    cdpUrl,
    autoHarvestComments: src.autoHarvestComments !== false,
    backgroundWindow: src.backgroundWindow === true,
    ownerUserId: String(src.ownerUserId || '').trim().slice(0, 40),
    ownerName: String(src.ownerName || '').trim().slice(0, 40),
    roam: normalizeRoamConfig(src.roam),
    social: normalizeSocialConfig(src.social),
    ...(consoleToken ? { consoleToken } : {}),
  };
}

export function atomicWriteFile(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  fs.renameSync(tmpPath, filePath);
}

export function atomicWriteJson(filePath, data, mode = 0o600) {
  atomicWriteFile(filePath, `${JSON.stringify(data, null, 2)}\n`, mode);
}

export function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function ensureRuntimeInitialized(dataDir = resolveDataDir()) {
  const stateDir = path.join(dataDir, 'state');
  const browserProfileDir = path.join(dataDir, 'browser-profile');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(browserProfileDir, { recursive: true });

  const configPath = path.join(dataDir, 'config.json');
  if (!fs.existsSync(configPath)) {
    atomicWriteJson(configPath, DEFAULT_CONFIG, 0o600);
  }

  const tokenPath = path.join(stateDir, 'console-token');
  let consoleToken = '';
  try {
    consoleToken = fs.readFileSync(tokenPath, 'utf8').trim();
  } catch {}
  if (!/^[A-Za-z0-9_-]{24,128}$/.test(consoleToken)) {
    consoleToken = crypto.randomBytes(24).toString('hex');
    atomicWriteFile(tokenPath, `${consoleToken}\n`, 0o600);
  }

  return {
    dataDir,
    stateDir,
    browserProfileDir,
    configPath,
    tokenPath,
    consoleToken,
  };
}

export function readConsoleToken(dataDir = resolveDataDir()) {
  const cfg = readJsonSafe(path.join(dataDir, 'config.json'), {});
  const explicit = String(cfg?.consoleToken || '').trim();
  if (/^[A-Za-z0-9_-]{16,128}$/.test(explicit)) return explicit;
  try {
    return fs.readFileSync(path.join(dataDir, 'state', 'console-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

export function readBridgePort(dataDir = resolveDataDir()) {
  const cfg = readJsonSafe(path.join(dataDir, 'config.json'), {});
  const p = Number(cfg?.consolePort);
  return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : DEFAULT_CONFIG.consolePort;
}
