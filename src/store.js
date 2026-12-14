/**
 * 持久化状态与安全配额管理模块 (src/store.js)
 *
 * 管理：
 * - config.json：安全开关与配额参数
 * - state/quota.json：每日评论计数（按本地自然日自动归零）与冷却时间戳
 * - state/drafts.json：评论草稿审批队列
 * - state/harvested.json：高赞热评与主题语料库（方便喂给 shuo-ren-hua）
 * - state/activity.json：实时操作与安全审计日志
 */
import path from 'node:path';
import crypto from 'node:crypto';
import {
  atomicWriteJson,
  normalizeConfig,
  readJsonSafe,
} from './runtime-paths.js';

export function localDateKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseLikeCount(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw || '').trim().replace(/,/g, '');
  if (!s) return 0;
  const mWan = /^([\d.]+)\s*[wW万]/.exec(s);
  if (mWan) return Math.round(Number(mWan[1]) * 10000);
  const mK = /^([\d.]+)\s*[kK千]/.exec(s);
  if (mK) return Math.round(Number(mK[1]) * 1000);
  const n = Number(s.replace(/[^\d.]/g, ''));
  return Number.isFinite(n) ? Math.round(n) : 0;
}

export function createConsoleStore({ dataDir, stateDir }) {
  const configFile = path.join(dataDir, 'config.json');
  const quotaFile = path.join(stateDir, 'quota.json');
  const draftsFile = path.join(stateDir, 'drafts.json');
  const harvestedFile = path.join(stateDir, 'harvested.json');
  const activityFile = path.join(stateDir, 'activity.json');

  function getConfig() {
    return normalizeConfig(readJsonSafe(configFile, {}));
  }

  function updateConfig(patch = {}) {
    const current = getConfig();
    const next = normalizeConfig({ ...current, ...patch });
    atomicWriteJson(configFile, next);
    return next;
  }

  function readQuotaRaw() {
    const today = localDateKey();
    const raw = readJsonSafe(quotaFile, null);
    if (!raw || typeof raw !== 'object') {
      return { date: today, count: 0, lastCommentAt: 0, history: [] };
    }
    const lastCommentAt = Number(raw.lastCommentAt) || 0;
    const history = Array.isArray(raw.history) ? raw.history.slice(-100) : [];
    if (raw.date !== today) {
      const rolled = { date: today, count: 0, lastCommentAt, history };
      atomicWriteJson(quotaFile, rolled);
      return rolled;
    }
    return {
      date: today,
      count: Math.max(0, Number(raw.count) || 0),
      lastCommentAt,
      history,
    };
  }

  function getQuotaStatus(cfg = getConfig()) {
    const q = readQuotaRaw();
    const now = Date.now();
    const minMs = cfg.minIntervalSec * 1000;
    const elapsedMs = q.lastCommentAt > 0 ? Math.max(0, now - q.lastCommentAt) : minMs;
    const cooldownRemainingSec = q.lastCommentAt > 0 && elapsedMs < minMs
      ? Math.ceil((minMs - elapsedMs) / 1000)
      : 0;
    const remaining = Math.max(0, cfg.dailyCommentLimit - q.count);
    return {
      date: q.date,
      used: q.count,
      limit: cfg.dailyCommentLimit,
      remaining,
      minIntervalSec: cfg.minIntervalSec,
      lastCommentAt: q.lastCommentAt,
      cooldownRemainingSec,
      canCommentNow: remaining > 0 && cooldownRemainingSec === 0,
    };
  }

  function recordCommentPosted({ videoUrl = '', videoTitle = '', text = '', source = 'auto', draftId = '' } = {}) {
    const q = readQuotaRaw();
    const now = Date.now();
    q.count += 1;
    q.lastCommentAt = now;
    q.history.push({
      at: new Date(now).toISOString(),
      videoUrl: String(videoUrl || ''),
      videoTitle: String(videoTitle || '').slice(0, 120),
      text: String(text || '').slice(0, 200),
      source,
      draftId,
    });
    if (q.history.length > 100) q.history = q.history.slice(-100);
    atomicWriteJson(quotaFile, q);
    return getQuotaStatus();
  }

  // ── Draft Approval Queue ──────────────────────────────────────────────────
  function listDrafts({ status = 'all', limit = 100 } = {}) {
    const raw = readJsonSafe(draftsFile, []);
    const arr = Array.isArray(raw) ? raw : [];
    const filtered = status && status !== 'all'
      ? arr.filter((d) => d && d.status === status)
      : arr;
    return filtered.slice(0, Math.max(1, Math.min(200, Number(limit) || 100)));
  }

  function getDraft(id) {
    const arr = listDrafts({ status: 'all', limit: 200 });
    return arr.find((d) => d.id === id) || null;
  }

  function saveDrafts(arr) {
    atomicWriteJson(draftsFile, arr.slice(0, 200));
  }

  function createDraft({
    videoUrl = '',
    videoId = '',
    videoTitle = '',
    author = '',
    topComments = [],
    commentText = '',
    imagePath = '',
    styleNote = '',
    source = 'agent',
  } = {}) {
    const nowIso = new Date().toISOString();
    const draft = {
      id: `dr_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      status: 'pending',
      videoUrl: String(videoUrl || '').trim(),
      videoId: String(videoId || '').trim(),
      videoTitle: String(videoTitle || '').trim().slice(0, 200),
      author: String(author || '').trim().slice(0, 80),
      topComments: Array.isArray(topComments)
        ? topComments.slice(0, 8).map((c) => (typeof c === 'string' ? c.slice(0, 180) : {
          author: String(c?.author || '').slice(0, 50),
          text: String(c?.text || '').slice(0, 180),
          likes: String(c?.likes ?? ''),
        }))
        : [],
      commentText: String(commentText || '').trim().slice(0, 300),
      imagePath: String(imagePath || '').trim(),
      styleNote: String(styleNote || '').trim().slice(0, 120),
      source: String(source || 'agent'),
      createdAt: nowIso,
      updatedAt: nowIso,
      postedAt: null,
      error: '',
    };
    const arr = listDrafts({ status: 'all', limit: 200 });
    arr.unshift(draft);
    saveDrafts(arr);
    return draft;
  }

  function updateDraft(id, patch = {}) {
    const arr = listDrafts({ status: 'all', limit: 200 });
    const idx = arr.findIndex((d) => d.id === id);
    if (idx < 0) return null;
    const prev = arr[idx];
    const next = {
      ...prev,
      ...(patch.commentText !== undefined ? { commentText: String(patch.commentText).trim().slice(0, 300) } : {}),
      ...(patch.styleNote !== undefined ? { styleNote: String(patch.styleNote).trim().slice(0, 120) } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.postedAt !== undefined ? { postedAt: patch.postedAt } : {}),
      ...(patch.error !== undefined ? { error: String(patch.error || '') } : {}),
      updatedAt: new Date().toISOString(),
    };
    arr[idx] = next;
    saveDrafts(arr);
    return next;
  }

  function deleteDraft(id) {
    const arr = listDrafts({ status: 'all', limit: 200 });
    const next = arr.filter((d) => d.id !== id);
    if (next.length === arr.length) return false;
    saveDrafts(next);
    return true;
  }

  // ── Harvested High-Upvote Comments (for shuo-ren-hua) ─────────────────────
  function listHarvested({ query = '', limit = 80 } = {}) {
    const raw = readJsonSafe(harvestedFile, []);
    let arr = Array.isArray(raw) ? raw : [];
    const q = String(query || '').trim().toLowerCase();
    if (q) {
      arr = arr.filter((item) => {
        const hay = `${item.text || ''} ${item.videoTitle || ''} ${item.author || ''} ${item.commentAuthor || ''} ${(item.tags || []).join(' ')}`.toLowerCase();
        return hay.includes(q);
      });
    }
    return arr.slice(0, Math.max(1, Math.min(300, Number(limit) || 80)));
  }

  function addHarvestedComments(items = []) {
    if (!Array.isArray(items) || items.length === 0) return { added: 0, total: listHarvested({ limit: 300 }).length };
    const existing = listHarvested({ limit: 300 });
    const seen = new Set(existing.map((x) => `${x.videoId || x.videoUrl || ''}|${String(x.text || '').trim()}`));
    let added = 0;
    const nowIso = new Date().toISOString();
    for (const raw of items) {
      const text = String(raw?.text || '').trim();
      if (!text || text.length < 2) continue;
      const videoUrl = String(raw?.videoUrl || '').trim();
      const videoId = String(raw?.videoId || '').trim();
      const key = `${videoId || videoUrl}|${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const likesNum = parseLikeCount(raw?.likesNum ?? raw?.likes);
      existing.unshift({
        id: `hv_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        videoUrl,
        videoId,
        videoTitle: String(raw?.videoTitle || '').trim().slice(0, 180),
        author: String(raw?.author || '').trim().slice(0, 80),
        commentAuthor: String(raw?.commentAuthor || '').trim().slice(0, 60),
        text: text.slice(0, 400),
        likes: String(raw?.likes ?? likesNum),
        likesNum,
        tags: Array.isArray(raw?.tags) ? raw.tags.map((t) => String(t).slice(0, 30)).slice(0, 6) : [],
        harvestedAt: nowIso,
      });
      added += 1;
    }
    if (added > 0) {
      atomicWriteJson(harvestedFile, existing.slice(0, 300));
    }
    return { added, total: Math.min(300, existing.length) };
  }

  function deleteHarvested(id) {
    const arr = listHarvested({ limit: 300 });
    const next = arr.filter((x) => x.id !== id);
    if (next.length === arr.length) return false;
    atomicWriteJson(harvestedFile, next);
    return true;
  }

  function clearHarvested() {
    atomicWriteJson(harvestedFile, []);
    return true;
  }

  // ── Live Activity Log ─────────────────────────────────────────────────────
  function listActivity(limit = 80) {
    const raw = readJsonSafe(activityFile, []);
    const arr = Array.isArray(raw) ? raw : [];
    return arr.slice(0, Math.max(1, Math.min(200, Number(limit) || 80)));
  }

  function appendActivity({ level = 'info', category = 'system', message = '', detail = '' } = {}) {
    const arr = listActivity(200);
    const entry = {
      id: `act_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      at: new Date().toISOString(),
      level,
      category,
      message: String(message || '').slice(0, 300),
      detail: String(detail || '').slice(0, 500),
    };
    arr.unshift(entry);
    atomicWriteJson(activityFile, arr.slice(0, 200));
    return entry;
  }

  function clearActivity() {
    atomicWriteJson(activityFile, []);
    return true;
  }

  return {
    getConfig,
    updateConfig,
    getQuotaStatus,
    recordCommentPosted,
    listDrafts,
    getDraft,
    createDraft,
    updateDraft,
    deleteDraft,
    listHarvested,
    addHarvestedComments,
    deleteHarvested,
    clearHarvested,
    listActivity,
    appendActivity,
    clearActivity,
  };
}
