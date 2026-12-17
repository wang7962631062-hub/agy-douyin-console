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

export function createSocialManager({ stateDir, store, rootDir = '', dyonebot = null, browserShare = null } = {}) {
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
      contactNotes: {}, // `${type}:${id}` -> { nickname, relation, tastes, douyinId, isMutual, updatedAt }
      history: [],
    };
    if (!raw || typeof raw !== 'object') return base;
    const merged = {
      ...base,
      ...raw,
      lastSentByTarget: (raw.lastSentByTarget && typeof raw.lastSentByTarget === 'object') ? raw.lastSentByTarget : {},
      contactNotes: (raw.contactNotes && typeof raw.contactNotes === 'object') ? raw.contactNotes : {},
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

  function cleanTastesList(raw) {
    let items = [];
    if (Array.isArray(raw)) items = raw;
    else if (typeof raw === 'string') items = raw.split(/[,，;；、\r\n]+/);
    const uniq = [];
    const seen = new Set();
    for (const item of items) {
      const s = String(item ?? '').trim().slice(0, 24);
      if (!s || seen.has(s)) continue;
      seen.add(s);
      uniq.push(s);
      if (uniq.length >= 12) break;
    }
    return uniq;
  }

  function upsertContactNote({
    targetType = 'private',
    targetId = '',
    nickname = '',
    relation = '',
    tastes = undefined,
    douyinId = '',
    isMutual = undefined,
    select = undefined,
  } = {}) {
    const cleanType = targetType === 'group' ? 'group' : 'private';
    const cleanId = String(targetId || '').trim();
    if (!cleanId) return { ok: false, error: '缺少目标 ID (targetId)' };
    const st = readStateRaw();
    const key = `${cleanType}:${cleanId}`;
    const prev = st.contactNotes[key] || {};
    st.contactNotes[key] = {
      targetType: cleanType,
      targetId: cleanId,
      nickname: String(nickname || prev.nickname || '').trim().slice(0, 60),
      relation: String(relation !== '' ? relation : (prev.relation || '')).trim().slice(0, 40),
      tastes: tastes !== undefined ? cleanTastesList(tastes) : (Array.isArray(prev.tastes) ? prev.tastes : []),
      douyinId: String(douyinId || prev.douyinId || '').trim().slice(0, 40),
      isMutual: isMutual !== undefined ? Boolean(isMutual) : Boolean(prev.isMutual),
      updatedAt: new Date().toISOString(),
    };
    saveState(st);

    if (select !== undefined) {
      const cfg = store.getConfig();
      const sCfg = normalizeSocialConfig(cfg.social);
      const listKey = cleanType === 'group' ? 'targetGroups' : 'targetFriends';
      const set = new Set(sCfg[listKey]);
      if (select) set.add(cleanId);
      else set.delete(cleanId);
      store.updateConfig({ social: { ...sCfg, [listKey]: [...set] } });
    }
    return { ok: true, note: st.contactNotes[key] };
  }

  function importSyncedFriends(items = []) {
    if (!Array.isArray(items) || items.length === 0) {
      return { ok: true, imported: 0, totalNotes: Object.keys(readStateRaw().contactNotes).length };
    }
    const st = readStateRaw();
    let imported = 0;
    const nowIso = new Date().toISOString();
    for (const item of items) {
      const uid = String(item?.uid || item?.user_id || item?.id || '').trim();
      if (!uid) continue;
      const key = `private:${uid}`;
      const prev = st.contactNotes[key] || {};
      st.contactNotes[key] = {
        targetType: 'private',
        targetId: uid,
        nickname: String(item?.nickname || item?.name || prev.nickname || `好友 ${uid}`).trim().slice(0, 60),
        relation: prev.relation || (item?.is_mutual || item?.isMutual ? '抖音互关好友' : '抖音关注好友'),
        tastes: Array.isArray(prev.tastes) ? prev.tastes : [],
        douyinId: String(item?.douyin_id || item?.douyinId || prev.douyinId || '').trim().slice(0, 40),
        isMutual: Boolean(item?.is_mutual ?? item?.isMutual ?? prev.isMutual),
        updatedAt: nowIso,
      };
      imported += 1;
    }
    saveState(st);
    return { ok: true, imported, totalNotes: Object.keys(st.contactNotes).length };
  }

  function renderTastesHintBlock() {
    const st = readStateRaw();
    const entries = Object.values(st.contactNotes || {}).filter((n) => n && ((n.tastes && n.tastes.length > 0) || n.relation));
    if (entries.length === 0) return '';
    const lines = ['【好友/群聊口味备注（优先把合胃口的视频分享给对应的人）】'];
    for (const n of entries.slice(0, 18)) {
      const tagStr = (n.tastes && n.tastes.length > 0) ? n.tastes.join('、') : '搞笑/有趣';
      lines.push(`- ${n.nickname || n.targetId}（${n.targetType}:${n.targetId}${n.relation ? `, ${n.relation}` : ''}）：爱看「${tagStr}」`);
    }
    return lines.join('\n');
  }

  async function syncHakimiWhitelist() {
    try {
      const cfg = store.getConfig();
      const sCfg = normalizeSocialConfig(cfg.social);
      const hakimiDir = path.join(os.homedir(), '.gemini', 'agy-hakimipara');
      const hakimiCfgPath = path.join(hakimiDir, 'config.json');
      if (!fs.existsSync(hakimiCfgPath)) {
        return { ok: false, skipped: true, reason: '未检测到 AGY哈基米控制台配置' };
      }
      const hCfg = readJsonSafe(hakimiCfgPath, {});
      const curPrivate = Array.isArray(hCfg?.allow?.private) ? hCfg.allow.private.map((x) => String(x).trim()).filter(Boolean) : [];
      const curGroups = Array.isArray(hCfg?.allow?.groups) ? hCfg.allow.groups.map((x) => String(x).trim()).filter(Boolean) : [];
      const mergedPrivate = [...new Set([...curPrivate, ...sCfg.targetFriends])];
      const mergedGroups = [...new Set([...curGroups, ...sCfg.targetGroups])];

      const port = Number(hCfg?.port || hCfg?.httpPort || 3120) || 3120;
      const tokenPath = path.join(hakimiDir, 'runtime-token');
      const token = fs.existsSync(tokenPath) ? fs.readFileSync(tokenPath, 'utf8').trim() : '';
      const headers = { 'content-type': 'application/json' };
      if (token) headers['x-hakimi-token'] = token;

      let hotSynced = false;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/whitelist`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ private: mergedPrivate, groups: mergedGroups }),
          signal: AbortSignal.timeout(3000),
        });
        if (res.ok) hotSynced = true;
      } catch {}

      if (!hotSynced) {
        const nextCfg = {
          ...hCfg,
          allow: {
            ...(hCfg.allow || {}),
            private: mergedPrivate,
            groups: mergedGroups,
          },
        };
        atomicWriteJson(hakimiCfgPath, nextCfg);
      }

      store?.appendActivity({
        level: 'ok',
        category: 'social',
        message: `已${hotSynced ? '热同步' : '写入'}哈基米白名单（私聊 ${mergedPrivate.length} / 群聊 ${mergedGroups.length}）`,
      });
      return { ok: true, hotSynced, privateCount: mergedPrivate.length, groupCount: mergedGroups.length };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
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
        const note = st.contactNotes?.[`private:${uid}`] || {};
        return {
          userId: uid,
          nickname: String(f.nickname || f.remark || note.nickname || profiles[uid]?.nickname || `好友 ${uid}`).trim(),
          remark: String(f.remark || '').trim(),
          relation: note.relation || '',
          tastes: Array.isArray(note.tastes) ? note.tastes : [],
          douyinId: note.douyinId || '',
          isMutual: Boolean(note.isMutual),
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
        const note = st.contactNotes?.[`private:${uid}`] || {};
        friends.push({
          userId: uid,
          nickname: String(note.nickname || profiles[uid]?.nickname || `好友 ${uid}`).trim(),
          remark: '',
          relation: note.relation || '',
          tastes: Array.isArray(note.tastes) ? note.tastes : [],
          douyinId: note.douyinId || '',
          isMutual: Boolean(note.isMutual),
          lastMessage: lastMsg,
          selected,
          cooldownRemainingMin: cooldownMin,
          canProactiveNow: false,
          fromCache: true,
        });
      }
    }

    // 合并已一键拉取/手动添加/备注的好友（即使聊天桥暂未返回也完整展示）
    const friendSeen = new Set(friends.map((f) => f.userId));
    for (const note of Object.values(st.contactNotes || {})) {
      if (!note || note.targetType !== 'private' || !note.targetId || friendSeen.has(note.targetId)) continue;
      const uid = String(note.targetId);
      const cooldownMin = getTargetCooldownRemainingMin('private', uid, sCfg, st);
      const selected = sCfg.targetFriends.includes(uid);
      friends.push({
        userId: uid,
        nickname: String(note.nickname || profiles[uid]?.nickname || `好友 ${uid}`).trim(),
        remark: '',
        relation: note.relation || '',
        tastes: Array.isArray(note.tastes) ? note.tastes : [],
        douyinId: note.douyinId || '',
        isMutual: Boolean(note.isMutual),
        lastMessage: lastPrivateMsg.get(uid) || '',
        selected,
        cooldownRemainingMin: cooldownMin,
        canProactiveNow: liveOk && cooldownMin === 0 && (sCfg.targetFriends.length === 0 || selected),
        fromSynced: true,
      });
      friendSeen.add(uid);
    }

    if (groupsRes.ok && Array.isArray(groupsRes.data)) {
      groups = groupsRes.data.map((g) => {
        const gid = String(g.group_id || '').trim();
        const cooldownMin = getTargetCooldownRemainingMin('group', gid, sCfg, st);
        const selected = sCfg.targetGroups.includes(gid);
        const note = st.contactNotes?.[`group:${gid}`] || {};
        return {
          groupId: gid,
          groupName: String(g.group_name || note.nickname || `群聊 ${gid}`).trim(),
          memberCount: Number(g.member_count || 0),
          relation: note.relation || '',
          tastes: Array.isArray(note.tastes) ? note.tastes : [],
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
        const note = st.contactNotes?.[`group:${gid}`] || {};
        groups.push({
          groupId: gid,
          groupName: String(note.nickname || `群聊 ${gid}`).trim(),
          memberCount: 0,
          relation: note.relation || '',
          tastes: Array.isArray(note.tastes) ? note.tastes : [],
          lastMessage: lastMsg,
          selected,
          cooldownRemainingMin: cooldownMin,
          canProactiveNow: false,
          fromCache: true,
        });
      }
    }

    const groupSeen = new Set(groups.map((g) => g.groupId));
    for (const note of Object.values(st.contactNotes || {})) {
      if (!note || note.targetType !== 'group' || !note.targetId || groupSeen.has(note.targetId)) continue;
      const gid = String(note.targetId);
      const cooldownMin = getTargetCooldownRemainingMin('group', gid, sCfg, st);
      const selected = sCfg.targetGroups.includes(gid);
      groups.push({
        groupId: gid,
        groupName: String(note.nickname || `群聊 ${gid}`).trim(),
        memberCount: 0,
        relation: note.relation || '',
        tastes: Array.isArray(note.tastes) ? note.tastes : [],
        lastMessage: lastGroupMsg.get(gid) || '',
        selected,
        cooldownRemainingMin: cooldownMin,
        canProactiveNow: liveOk && cooldownMin === 0 && (sCfg.targetGroups.length === 0 || selected),
        fromSynced: true,
      });
      groupSeen.add(gid);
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
    if (!cleanUrl && !videoTitle && !browserShare) {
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

    const finalCleanType = finalType || 'private';
    const noteText = String(commentary || '').trim() || '刚刷到个笑死我的视频分享给你看';

    // 0. 最优先：在持久化浏览器里点视频下方「分享」按钮发给好友/群（捎句话附言），失败再走接口
    let shareMode = 'native_card';
    let nativeOk = false;
    let nativeMsgId = null;
    if (browserShare) {
      const gate0 = validateProactiveGate({ targetType: finalCleanType, targetId: finalId, message: noteText, isShare: true, isAgentCall });
      if (!gate0.ok) return gate0;
      let shareName = finalName;
      if (!shareName) {
        try {
          const c = await listContacts();
          const hit = finalCleanType === 'group'
            ? (c.groups || []).find((g) => String(g.groupId) === finalId)
            : (c.friends || []).find((f) => String(f.userId) === finalId);
          shareName = hit ? String(hit.groupName || hit.nickname || '').trim() : '';
          if (/^(群聊|好友) \d+$/.test(shareName)) shareName = '';
        } catch {}
      }
      try {
        const br = await browserShare({ targetType: finalCleanType, targetId: finalId, targetName: shareName, videoUrl: cleanUrl, commentary: noteText });
        if (br?.ok) {
          nativeOk = true;
          shareMode = br.commentarySent === false ? 'browser_button_no_note' : 'browser_button';
          if (shareName && !finalName) finalName = shareName;
        } else if (br?.error) {
          store?.appendActivity({ level: 'warn', category: 'share', message: '点分享按钮没成功，改走接口分享', detail: String(br.error).slice(0, 200) });
        }
      } catch {}
    }

    // 1. 优先尝试抖音原生视频卡片分享（先走 OneBot /send_share_aweme，再试 share_video.py），失败自动优雅降级文本链接
    if (cleanUrl || nativeOk) {
      const gate = nativeOk ? { ok: true } : validateProactiveGate({
        targetType: finalCleanType,
        targetId: finalId,
        message: noteText,
        isShare: true,
        isAgentCall,
      });
      if (!gate.ok) return gate;

      const obRes = nativeOk ? { ok: false, skipped: true } : await callOneBot('send_share_aweme', {
        target_type: finalCleanType,
        target_id: finalId,
        video_url: cleanUrl,
        note: noteText,
      });
      if (obRes.ok) {
        nativeOk = true;
        nativeMsgId = obRes.data?.message_id || null;
      } else if (!nativeOk && dyonebot?.shareVideoNative) {
        const scriptRes = await dyonebot.shareVideoNative({
          targetType: finalCleanType,
          targetId: finalId,
          videoUrl: cleanUrl,
          note: noteText,
        });
        if (scriptRes?.ok && scriptRes?.mode === 'native_card') {
          nativeOk = true;
        }
      }

      if (nativeOk) {
        const st = readStateRaw();
        const nowMs = Date.now();
        st.dailySent += 1;
        st.dailyShares += 1;
        st.lastSentByTarget[`${finalCleanType}:${finalId}`] = nowMs;
        const entry = {
          id: `soc_${nowMs.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
          at: new Date(nowMs).toISOString(),
          kind: 'share',
          shareMode,
          targetType: finalCleanType,
          targetId: finalId,
          targetName: String(finalName || finalId).slice(0, 60),
          message: noteText.slice(0, 300),
          reason: '刷到好玩视频主动原生卡片分享',
          videoUrl: cleanUrl.slice(0, 300),
          videoTitle: String(videoTitle || '').slice(0, 160),
          messageId: nativeMsgId,
        };
        st.history.unshift(entry);
        saveState(st);
        store?.appendActivity({
          level: 'ok',
          category: 'share',
          message: `${shareMode.startsWith('browser') ? '分享记录已入账' : '已用原生视频卡片把视频分享给'}${finalCleanType === 'group' ? '群聊' : '好友'}「${entry.targetName}」`,
          detail: videoTitle ? `${videoTitle} | ${cleanUrl}` : cleanUrl,
        });
        return { ok: true, sent: true, shareMode, entry, summary: getSocialSummary() };
      }
    }

    const parts = [noteText];
    if (videoTitle) {
      parts.push(`「${String(videoTitle).trim().slice(0, 80)}${author ? ` - @${String(author).trim().slice(0, 30)}` : ''}」`);
    }
    if (cleanUrl) {
      parts.push(cleanUrl);
    }

    return sendProactiveMessage({
      targetType: finalCleanType,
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
    upsertContactNote,
    importSyncedFriends,
    renderTastesHintBlock,
    syncHakimiWhitelist,
  };
}
