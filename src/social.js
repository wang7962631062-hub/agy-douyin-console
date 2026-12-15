/**
 * 抖音主动社交与视频分享模块 (src/social.js)
 *
 * 通过 dyonebot 暴露的本地 OneBot v11 HTTP API (默认 127.0.0.1:6701)：
 * 1. 读取抖音好友列表 (get_friend_list) 与群聊列表 (get_group_list)；
 * 2. 读取群聊历史消息 (get_group_msg_history) 与单聊缓存上下文；
 * 3. 在安全闸门保护下（总开关、勿扰时段、单目标冷却、每日上限、敏感词审计），
 *    支持主动找好友/群聊说话，以及将刷到的好玩视频主动分享给好友/群聊。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteJson, readJsonSafe } from './runtime-paths.js';
import { localDateKey } from './store.js';
import { SENSITIVE_RE } from './sensitive.js';

function isTimeInWindowLocal(windowStr, dateObj = new Date()) {
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(String(windowStr || '').trim());
  if (!m) return false;
  const sh = Number(m[1]);
  const sm = Number(m[2]);
  const eh = Number(m[3]);
  const em = Number(m[4]);
  if (sh > 23 || sm > 59 || eh > 24 || (eh === 24 && em > 0) || em > 59) return false;
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  const curMin = dateObj.getHours() * 60 + dateObj.getMinutes();
  return startMin <= endMin ? (curMin >= startMin && curMin <= endMin) : (curMin >= startMin || curMin <= endMin);
}

const DEFAULT_DYONEBOT_ROOT = path.join(os.homedir(), '.gemini', 'antigravity', 'scratch', 'dyonebot');

export const DEFAULT_SOCIAL_CONFIG = Object.freeze({
  proactiveEnabled: false,
  allowPrivateProactive: true,
  allowGroupProactive: true,
  allowShareVideos: true,
  targetFriends: [],
  targetGroups: [],
  dailyProactiveLimit: 12,
  cooldownMinutesPerTarget: 60,
  quietHours: '23:30-08:30',
  onebotHttpUrl: '',
  onebotAccessToken: '',
});

function parseIdList(raw, fallback = []) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw.map((x) => String(x ?? '').trim()).filter(Boolean);
  } else if (typeof raw === 'string') {
    list = raw.split(/[,，;；\r\n\s]+/).map((x) => x.trim()).filter(Boolean);
  } else {
    list = [...fallback];
  }
  return [...new Set(list)].slice(0, 100);
}

export function normalizeSocialConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const clampInt = (val, def, min, max) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
  };
  const qhRaw = String(src.quietHours ?? DEFAULT_SOCIAL_CONFIG.quietHours).trim();
  const quietHours = !qhRaw
    ? ''
    : (/^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/.test(qhRaw) ? qhRaw.replace(/\s+/g, '') : DEFAULT_SOCIAL_CONFIG.quietHours);

  return {
    proactiveEnabled: Boolean(src.proactiveEnabled),
    allowPrivateProactive: src.allowPrivateProactive !== false,
    allowGroupProactive: src.allowGroupProactive !== false,
    allowShareVideos: src.allowShareVideos !== false,
    targetFriends: parseIdList(src.targetFriends, DEFAULT_SOCIAL_CONFIG.targetFriends),
    targetGroups: parseIdList(src.targetGroups, DEFAULT_SOCIAL_CONFIG.targetGroups),
    dailyProactiveLimit: clampInt(src.dailyProactiveLimit, DEFAULT_SOCIAL_CONFIG.dailyProactiveLimit, 0, 200),
    cooldownMinutesPerTarget: clampInt(src.cooldownMinutesPerTarget, DEFAULT_SOCIAL_CONFIG.cooldownMinutesPerTarget, 1, 1440),
    quietHours,
    onebotHttpUrl: String(src.onebotHttpUrl || '').trim().slice(0, 200),
    onebotAccessToken: String(src.onebotAccessToken || '').trim().slice(0, 200),
  };
}

function resolveDyonebotRuntimeFiles(rootDir = '') {
  const root = String(rootDir || process.env.DYONEBOT_ROOT || DEFAULT_DYONEBOT_ROOT).trim();
  const dyBotDir = path.join(root, 'dy-bot');
  return {
    root,
    configFile: path.join(dyBotDir, 'onebot_bridge.config.json'),
    stateFile: path.join(dyBotDir, 'onebot_bridge_state.json'),
  };
}

export function createSocialManager({ stateDir, store, rootDir = '' } = {}) {
  const socialStateFile = path.join(stateDir, 'social-state.json');
  const dyFiles = resolveDyonebotRuntimeFiles(rootDir);

  function readDyonebotHttpEndpoint() {
    const cfg = store.getConfig();
    const sCfg = normalizeSocialConfig(cfg.social);
    if (sCfg.onebotHttpUrl) {
      return {
        baseUrl: sCfg.onebotHttpUrl.replace(/\/+$/, ''),
        accessToken: sCfg.onebotAccessToken || '',
      };
    }
    const bridgeCfg = readJsonSafe(dyFiles.configFile, {});
    const ha = bridgeCfg?.http_api || {};
    const host = String(ha.host || '127.0.0.1').trim() || '127.0.0.1';
    const port = Number(ha.port) || 6701;
    const prefix = String(ha.path || '/').replace(/\/+$/, '');
    return {
      baseUrl: `http://${host}:${port}${prefix}`,
      accessToken: String(ha.access_token || sCfg.onebotAccessToken || ''),
    };
  }

  async function callOneBot(action, params = {}, { timeoutMs = 12_000 } = {}) {
    const ep = readDyonebotHttpEndpoint();
    const url = `${ep.baseUrl}/${String(action || '').replace(/^\/+/, '')}`;
    const headers = { 'content-type': 'application/json' };
    if (ep.accessToken) {
      headers.authorization = `Bearer ${ep.accessToken}`;
    }
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(params || {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let json = {};
      try { json = text ? JSON.parse(text) : {}; } catch { json = { status: 'failed', msg: text }; }
      if (!res.ok || json.status === 'failed' || (json.retcode !== undefined && Number(json.retcode) !== 0)) {
        return {
          ok: false,
          reachable: true,
          status: res.status,
          retcode: json.retcode,
          error: json.msg || json.message || `OneBot action ${action} 失败 (HTTP ${res.status})`,
          data: json.data ?? null,
        };
      }
      return { ok: true, reachable: true, data: json.data };
    } catch (err) {
      return {
        ok: false,
        reachable: false,
        error: `无法连接 dyonebot 本地接口 (${ep.baseUrl})：${err?.message || err}。请先在首页启动「全自动聊天桥」。`,
        data: null,
      };
    }
  }

  function readStateRaw() {
    const today = localDateKey();
    const raw = readJsonSafe(socialStateFile, null);
    const base = {
      date: today,
      dailySent: 0,
      dailyShares: 0,
      lastSentByTarget: {}, // `${type}:${id}` -> timestamp ms
      history: [],
    };
    if (!raw || typeof raw !== 'object') return base;
    const merged = {
      ...base,
      ...raw,
      lastSentByTarget: (raw.lastSentByTarget && typeof raw.lastSentByTarget === 'object') ? raw.lastSentByTarget : {},
      history: Array.isArray(raw.history) ? raw.history.slice(0, 150) : [],
    };
    if (merged.date !== today) {
      merged.date = today;
      merged.dailySent = 0;
      merged.dailyShares = 0;
      atomicWriteJson(socialStateFile, merged);
    }
    return merged;
  }

  function saveState(st) {
    atomicWriteJson(socialStateFile, {
      ...st,
      history: Array.isArray(st.history) ? st.history.slice(0, 150) : [],
    });
    return st;
  }

  function readBridgeStateCache() {
    try {
      if (!fs.existsSync(dyFiles.stateFile)) return {};
      return readJsonSafe(dyFiles.stateFile, {});
    } catch {
      return {};
    }
  }

  function getTargetCooldownRemainingMin(targetType, targetId, sCfg, st) {
    const key = `${targetType}:${String(targetId)}`;
    const lastMs = Number(st.lastSentByTarget?.[key]) || 0;
    if (!lastMs) return 0;
    const coolMs = sCfg.cooldownMinutesPerTarget * 60_000;
    const elapsed = Date.now() - lastMs;
    if (elapsed >= coolMs) return 0;
    return Math.ceil((coolMs - elapsed) / 60_000);
  }

  function getSocialSummary() {
    const cfg = store.getConfig();
    const sCfg = normalizeSocialConfig(cfg.social);
    const st = readStateRaw();
    const inQuietHours = Boolean(sCfg.quietHours && isTimeInWindowLocal(sCfg.quietHours, new Date()));
    return {
      config: sCfg,
      quota: {
        date: st.date,
        used: st.dailySent,
        sharesUsed: st.dailyShares,
        limit: sCfg.dailyProactiveLimit,
        remaining: Math.max(0, sCfg.dailyProactiveLimit - st.dailySent),
        inQuietHours,
      },
      recentHistory: st.history.slice(0, 20),
    };
  }

  async function listContacts() {
    const cfg = store.getConfig();
    const sCfg = normalizeSocialConfig(cfg.social);
    const st = readStateRaw();
    const cache = readBridgeStateCache();
    const cachedMsgs = Array.isArray(cache?.messages) ? cache.messages : [];
    const profiles = (cache?.profiles && typeof cache.profiles === 'object') ? cache.profiles : {};
    const selfUid = String(cache?.self_uid || '').trim();

    // 统计缓存中每个好友/群的最后一条消息
    const lastPrivateMsg = new Map();
    const lastGroupMsg = new Map();
    for (let i = cachedMsgs.length - 1; i >= 0; i -= 1) {
      const m = cachedMsgs[i];
      if (!m) continue;
      const ctype = Number(m.conversation_type);
      const preview = String(m.text || '').replace(/\[CQ:[^\]]+\]/g, '[图片/表情]').trim().slice(0, 60);
      if (ctype === 1) {
        const sender = String(m.sender || '').trim();
        if (sender && sender !== selfUid && !lastPrivateMsg.has(sender)) {
          lastPrivateMsg.set(sender, preview || '(非文本消息)');
        }
      } else if (ctype === 2) {
        const conv = String(m.conversation_id || '').trim();
        if (conv && !lastGroupMsg.has(conv)) {
          lastGroupMsg.set(conv, preview || '(非文本消息)');
        }
      }
    }

    const [friendsRes, groupsRes] = await Promise.all([
      callOneBot('get_friend_list', {}),
      callOneBot('get_group_list', {}),
    ]);

    const reachable = Boolean(friendsRes.reachable || groupsRes.reachable);
    const liveOk = Boolean(friendsRes.ok || groupsRes.ok);
    const warnParts = [];
    if (!friendsRes.ok && friendsRes.error) warnParts.push(friendsRes.error);
    if (!groupsRes.ok && groupsRes.error && groupsRes.error !== friendsRes.error) warnParts.push(groupsRes.error);
    let friends = [];
    let groups = [];

    if (friendsRes.ok && Array.isArray(friendsRes.data)) {
      friends = friendsRes.data.map((f) => {
        const uid = String(f.user_id || '').trim();
        const cooldownMin = getTargetCooldownRemainingMin('private', uid, sCfg, st);
        const selected = sCfg.targetFriends.includes(uid);
        return {
          userId: uid,
          nickname: String(f.nickname || f.remark || profiles[uid]?.nickname || `好友 ${uid}`).trim(),
          remark: String(f.remark || '').trim(),
          lastMessage: lastPrivateMsg.get(uid) || '',
          selected,
          cooldownRemainingMin: cooldownMin,
          canProactiveNow: cooldownMin === 0 && (sCfg.targetFriends.length === 0 || selected),
        };
      });
    } else {
      // 离线降级：从 onebot_bridge_state.json 提取最近私聊过的好友
      for (const [uid, lastMsg] of lastPrivateMsg.entries()) {
        const cooldownMin = getTargetCooldownRemainingMin('private', uid, sCfg, st);
        const selected = sCfg.targetFriends.includes(uid);
        friends.push({
          userId: uid,
          nickname: String(profiles[uid]?.nickname || `好友 ${uid}`).trim(),
          remark: '',
          lastMessage: lastMsg,
          selected,
          cooldownRemainingMin: cooldownMin,
          canProactiveNow: false,
          fromCache: true,
        });
      }
    }

    if (groupsRes.ok && Array.isArray(groupsRes.data)) {
      groups = groupsRes.data.map((g) => {
        const gid = String(g.group_id || '').trim();
        const cooldownMin = getTargetCooldownRemainingMin('group', gid, sCfg, st);
        const selected = sCfg.targetGroups.includes(gid);
        return {
          groupId: gid,
          groupName: String(g.group_name || `群聊 ${gid}`).trim(),
          memberCount: Number(g.member_count || 0),
          lastMessage: lastGroupMsg.get(gid) || '',
          selected,
          cooldownRemainingMin: cooldownMin,
          canProactiveNow: cooldownMin === 0 && (sCfg.targetGroups.length === 0 || selected),
        };
      });
    } else {
      for (const [gid, lastMsg] of lastGroupMsg.entries()) {
        const cooldownMin = getTargetCooldownRemainingMin('group', gid, sCfg, st);
        const selected = sCfg.targetGroups.includes(gid);
        groups.push({
          groupId: gid,
          groupName: `群聊 ${gid}`,
          memberCount: 0,
          lastMessage: lastMsg,
          selected,
          cooldownRemainingMin: cooldownMin,
          canProactiveNow: false,
          fromCache: true,
        });
      }
    }

    return {
      ok: true,
      online: liveOk,
      reachable,
      warning: warnParts.join('；') || (liveOk ? '' : 'dyonebot 聊天桥未就绪，当前展示本地缓存联系人'),
      friends,
      groups,
      summary: getSocialSummary(),
    };
  }

  async function getChatHistory({ targetType = 'group', targetId = '', limit = 20 } = {}) {
    const cleanType = targetType === 'private' ? 'private' : 'group';
    const cleanId = String(targetId || '').trim();
    const maxN = Math.max(1, Math.min(50, Number(limit) || 20));
    if (!cleanId) {
      return { ok: false, error: '请提供目标好友 user_id 或群聊 group_id' };
    }

    if (cleanType === 'group') {
      const res = await callOneBot('get_group_msg_history', {
        group_id: Number(cleanId) || cleanId,
        count: maxN,
      });
      if (res.ok && Array.isArray(res.data)) {
        const messages = res.data.slice(-maxN).map((m) => ({
          messageId: String(m.message_id || ''),
          senderId: String(m.sender?.user_id || ''),
          senderName: String(m.sender?.nickname || m.sender?.user_id || ''),
          time: m.time ? new Date(Number(m.time) * 1000).toISOString() : null,
          text: String(m.raw_message || '').trim(),
        }));
        return { ok: true, targetType: 'group', targetId: cleanId, source: 'onebot_live', messages };
      }
    }

    // 私聊或离线回退：从 onebot_bridge_state.json 提取缓存消息
    const cache = readBridgeStateCache();
    const msgs = Array.isArray(cache?.messages) ? cache.messages : [];
    const profiles = (cache?.profiles && typeof cache.profiles === 'object') ? cache.profiles : {};
    const filtered = msgs.filter((m) => {
      if (!m) return false;
      if (cleanType === 'group') {
        return Number(m.conversation_type) === 2 && String(m.conversation_id || '') === cleanId;
      }
      return Number(m.conversation_type) === 1 && (
        String(m.sender || '') === cleanId
        || String(m.conversation_id || '').includes(cleanId)
      );
    }).slice(-maxN).map((m) => {
      const sid = String(m.sender || '');
      return {
        messageId: String(m.id || m.server_message_id || ''),
        senderId: sid,
        senderName: String(profiles[sid]?.nickname || sid || '未知'),
        time: m.ts ? new Date(Number(m.ts)).toISOString() : null,
        text: String(m.text || '').trim(),
      };
    });

    return {
      ok: true,
      targetType: cleanType,
      targetId: cleanId,
      source: 'local_cache',
      messages: filtered,
      note: cleanType === 'private' ? '单聊上下文来自 dyonebot 本地最近消息缓存' : 'dyonebot 未在线，返回本地缓存历史',
    };
  }

  function validateProactiveGate({
    targetType,
    targetId,
    message,
    isShare = false,
    isAgentCall = false,
    bypassCooldown = false,
  }) {
    const cfg = store.getConfig();
    const sCfg = normalizeSocialConfig(cfg.social);
    const st = readStateRaw();
    const text = String(message || '').trim();

    if (!text) return { ok: false, status: 400, error: '发送消息内容不能为空' };
    if (text.length > 800) return { ok: false, status: 400, error: '消息内容过长（上限 800 字）' };
    if (SENSITIVE_RE.test(text)) {
      store.appendActivity({
        level: 'warn',
        category: 'safety',
        message: '安全审计拦截：主动社交消息命中疑似本机路径或凭据，已阻止发出',
      });
      return { ok: false, status: 403, error: '安全审计拦截：消息包含疑似敏感路径或凭据，已拒绝外发' };
    }

    if (isAgentCall) {
      if (isShare) {
        if (!sCfg.allowShareVideos) {
          return { ok: false, status: 403, blockedBy: 'allowShareVideos', error: '控制台「遇到好玩视频主动分享」开关当前已关闭。' };
        }
      } else if (!sCfg.proactiveEnabled) {
        return { ok: false, status: 403, blockedBy: 'proactiveEnabled', error: '控制台「主动找好友和群聊说话」开关当前已关闭，请在控制台「主动社交」页开启。' };
      }
      if (targetType === 'private' && !sCfg.allowPrivateProactive) {
        return { ok: false, status: 403, blockedBy: 'allowPrivateProactive', error: '当前禁止主动发起好友私聊。' };
      }
      if (targetType === 'group' && !sCfg.allowGroupProactive) {
        return { ok: false, status: 403, blockedBy: 'allowGroupProactive', error: '当前禁止主动在群聊里冒泡发言。' };
      }
      if (sCfg.quietHours && isTimeInWindowLocal(sCfg.quietHours, new Date())) {
        return { ok: false, status: 423, blockedBy: 'quietHours', error: `当前处于勿扰时段 (${sCfg.quietHours})，暂不主动打扰好友或群聊。` };
      }
      if (targetType === 'private' && sCfg.targetFriends.length > 0 && !sCfg.targetFriends.includes(String(targetId))) {
        return { ok: false, status: 403, blockedBy: 'targetFriends', error: `好友 ${targetId} 不在控制台勾选的主动聊天目标名单内。` };
      }
      if (targetType === 'group' && sCfg.targetGroups.length > 0 && !sCfg.targetGroups.includes(String(targetId))) {
        return { ok: false, status: 403, blockedBy: 'targetGroups', error: `群聊 ${targetId} 不在控制台勾选的主动聊天目标名单内。` };
      }
      if (st.dailySent >= sCfg.dailyProactiveLimit) {
        return { ok: false, status: 429, blockedBy: 'dailyProactiveLimit', error: `今日主动社交/分享配额已用尽 (${st.dailySent}/${sCfg.dailyProactiveLimit})。` };
      }
      if (!bypassCooldown) {
        const remMin = getTargetCooldownRemainingMin(targetType, targetId, sCfg, st);
        if (remMin > 0) {
          return { ok: false, status: 429, blockedBy: 'cooldown', error: `该对象刚互动过，冷却中（还需约 ${remMin} 分钟），避免刷屏打扰。` };
        }
      }
    }

    return { ok: true, sCfg, st };
  }

  async function sendProactiveMessage({
    targetType = 'private',
    targetId = '',
    targetName = '',
    message = '',
    reason = '',
    kind = 'chat', // 'chat' | 'share'
    videoUrl = '',
    videoTitle = '',
    isAgentCall = false,
    bypassCooldown = false,
  } = {}) {
    const cleanType = targetType === 'group' ? 'group' : 'private';
    const cleanId = String(targetId || '').trim();
    if (!cleanId) return { ok: false, status: 400, error: '缺少目标 ID (targetId)' };

    const gate = validateProactiveGate({
      targetType: cleanType,
      targetId: cleanId,
      message,
      isShare: kind === 'share',
      isAgentCall,
      bypassCooldown,
    });
    if (!gate.ok) return gate;

    const action = cleanType === 'group' ? 'send_group_msg' : 'send_private_msg';
    const idNum = /^\d+$/.test(cleanId) ? Number(cleanId) : cleanId;
    const payload = cleanType === 'group'
      ? { group_id: idNum, message: [{ type: 'text', data: { text: String(message).trim() } }] }
      : { user_id: idNum, message: [{ type: 'text', data: { text: String(message).trim() } }] };

    const sendRes = await callOneBot(action, payload);
    if (!sendRes.ok) {
      store?.appendActivity({
        level: 'error',
        category: 'social',
        message: `${kind === 'share' ? '分享视频' : '主动搭话'}失败 (${cleanType}:${cleanId})：${sendRes.error}`,
      });
      return { ok: false, status: sendRes.reachable ? 400 : 502, error: sendRes.error };
    }

    const st = readStateRaw();
    const nowMs = Date.now();
    st.dailySent += 1;
    if (kind === 'share') st.dailyShares += 1;
    st.lastSentByTarget[`${cleanType}:${cleanId}`] = nowMs;

    const entry = {
      id: `soc_${nowMs.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      at: new Date(nowMs).toISOString(),
      kind,
      targetType: cleanType,
      targetId: cleanId,
      targetName: String(targetName || cleanId).slice(0, 60),
      message: String(message).trim().slice(0, 300),
      reason: String(reason || '').slice(0, 120),
      videoUrl: String(videoUrl || '').slice(0, 300),
      videoTitle: String(videoTitle || '').slice(0, 160),
      messageId: sendRes.data?.message_id || null,
    };
    st.history.unshift(entry);
    saveState(st);

    store?.appendActivity({
      level: 'ok',
      category: kind === 'share' ? 'share' : 'social',
      message: kind === 'share'
        ? `已把好玩视频分享给${cleanType === 'group' ? '群聊' : '好友'}「${entry.targetName}」`
        : `已主动找${cleanType === 'group' ? '群聊' : '好友'}「${entry.targetName}」搭话：${entry.message.slice(0, 48)}`,
      detail: videoTitle ? `${videoTitle} | ${videoUrl}` : (reason || `今日主动额度 ${st.dailySent}/${gate.sCfg.dailyProactiveLimit}`),
    });

    return {
      ok: true,
      sent: true,
      entry,
      summary: getSocialSummary(),
    };
  }

  async function pickEligibleTarget(preferType = 'any') {
    const contacts = await listContacts();
    if (!contacts.online) {
      return { ok: false, error: contacts.warning || 'dyonebot 聊天桥未连接，无法自动挑选分享目标' };
    }
    const cfg = store.getConfig();
    const sCfg = normalizeSocialConfig(cfg.social);
    const pool = [];
    if ((preferType === 'any' || preferType === 'private') && sCfg.allowPrivateProactive) {
      for (const f of contacts.friends) {
        if (f.canProactiveNow) {
          pool.push({ targetType: 'private', targetId: f.userId, targetName: f.nickname });
        }
      }
    }
    if ((preferType === 'any' || preferType === 'group') && sCfg.allowGroupProactive) {
      for (const g of contacts.groups) {
        if (g.canProactiveNow) {
          pool.push({ targetType: 'group', targetId: g.groupId, targetName: g.groupName });
        }
      }
    }
    if (pool.length === 0) {
      return { ok: false, error: '当前没有冷却就绪且符合条件的好友或群聊可供分享。' };
    }
    const picked = pool[Math.floor(Math.random() * pool.length)];
    return { ok: true, target: picked };
  }

  async function shareVideo({
    targetType = '',
    targetId = '',
    targetName = '',
    autoPickTarget = false,
    videoUrl = '',
    videoTitle = '',
    author = '',
    commentary = '',
    isAgentCall = false,
  } = {}) {
    const cleanUrl = String(videoUrl || '').trim();
    if (!cleanUrl && !videoTitle) {
      return { ok: false, status: 400, error: '分享视频需要提供 videoUrl 或 videoTitle' };
    }

    let finalType = targetType === 'group' ? 'group' : (targetType === 'private' ? 'private' : '');
    let finalId = String(targetId || '').trim();
    let finalName = String(targetName || '').trim();

    if (!finalId && autoPickTarget) {
      const picked = await pickEligibleTarget(finalType || 'any');
      if (!picked.ok) return { ok: false, status: 400, error: picked.error };
      finalType = picked.target.targetType;
      finalId = picked.target.targetId;
      finalName = picked.target.targetName;
    }

    if (!finalId) {
      return { ok: false, status: 400, error: '请指定分享目标 targetId，或传 autoPickTarget: true 自动挑选好友/群聊' };
    }

    const parts = [];
    if (String(commentary || '').trim()) {
      parts.push(String(commentary).trim());
    } else {
      parts.push('刚刷到个笑死我的视频分享给你看');
    }
    if (videoTitle) {
      parts.push(`「${String(videoTitle).trim().slice(0, 80)}${author ? ` - @${String(author).trim().slice(0, 30)}` : ''}」`);
    }
    if (cleanUrl) {
      parts.push(cleanUrl);
    }

    return sendProactiveMessage({
      targetType: finalType || 'private',
      targetId: finalId,
      targetName: finalName,
      message: parts.join('\n'),
      reason: '刷到好玩视频主动分享',
      kind: 'share',
      videoUrl: cleanUrl,
      videoTitle,
      isAgentCall,
    });
  }

  return {
    callOneBot,
    getSocialSummary,
    listContacts,
    getChatHistory,
    sendProactiveMessage,
    shareVideo,
  };
}
