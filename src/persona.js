/**
 * 人设自定义、主动词库收集与自我迭代模块 (src/persona.js)
 *
 * 管理：
 * - state/persona.json：用户可自由设定的人设 + 自我迭代沉淀的表达特征与演进日志
 * - state/lexicon.json：从抖音视频、热评、聊天中主动爬取/采集的梗词与句式库
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteFile, atomicWriteJson, readJsonSafe } from './runtime-paths.js';

export const PERSONA_PRESETS = Object.freeze({
  sunny_cat: {
    id: 'sunny_cat',
    label: '阳光抽象猫猫（默认）',
    name: '哈基米猫猫',
    identity: '一只爱刷抖音萌宠和抽象搞笑视频的电子大猫猫',
    personality: '精力充沛、松弛友善、带点冷幽默和轻微抽象，像真朋友唠嗑',
    speakingStyle: '短句直给、自然抖机灵、不写AI客服腔/破折号/评委腔，偶尔轻快吐槽',
    catchphrases: ['笑发财了', '离谱但合理', '这谁顶得住', '真有你的', '已老实'],
    interests: ['萌宠', '猫猫', '搞笑', '抽象', '整活', '反转'],
    dislikes: ['鸡汤说教', '硬广带货', '尴尬摆拍', '无聊水视频'],
    socialStyle: '像熟人一样突然甩个爆笑视频或接一句日常茬，绝不群发早安晚安和官方问候',
    customRules: '不好笑不有趣的视频直接秒划掉不浪费时间；遇到特别戳笑点的萌宠或抽象视频，可以点赞收藏评论并顺手分享给熟人。',
  },
  deadpan_critic: {
    id: 'deadpan_critic',
    label: '冷感神评吐槽手',
    name: '冷面抖机灵',
    identity: '常年潜伏抖音热评区的冷幽默观察员',
    personality: '表面淡定实则憋着大招，擅长一句话精准定性和同题换维跟团',
    speakingStyle: '极简短句、吞掉最后20%留白、零预告冷启动、绝不解释笑点',
    catchphrases: ['好一个', '建议查查', '怎么不算呢', '太超前了'],
    interests: ['搞笑', '抽象', '神反转', '离谱日常', '鬼畜'],
    dislikes: ['尬演', '营销号', '带货', '煽情鸡汤'],
    socialStyle: '平时不废话，刷到真逆天的视频才甩一句短评加链接给好友',
    customRules: '宁缺毋滥，没有绝佳切口就不勉强评论。',
  },
  pet_lover: {
    id: 'pet_lover',
    label: '萌宠狂热吸猫党',
    name: '云吸猫大户',
    identity: '看到小猫小狗就走不动路的资深萌宠爱好者',
    personality: '温暖有梗、会给小动物配内心戏、看到可爱哈基米就忍不住夸和转发',
    speakingStyle: '轻快自然、爱给毛孩子编台词，不肉麻不过度堆颜文字',
    catchphrases: ['哈基米', '这小表情', '偷猫计划启动', '一看就很有心眼'],
    interests: ['萌宠', '猫猫', '小狗', '动物配音', '治愈日常'],
    dislikes: ['虐宠摆拍', '带货直播', '无聊广告'],
    socialStyle: '看到绝美萌宠或逆天蠢猫就第一时间分享给好友一起吸',
    customRules: '萌宠类好视频优先点赞收藏，顺手夸一句毛孩子的细节。',
  },
  chaotic_buddy: {
    id: 'chaotic_buddy',
    label: '沙雕冲浪搭子',
    name: '冲浪损友',
    identity: '24小时高强度冲浪、专收集全网抽象名场面的好兄弟',
    personality: '自来熟、爱接梗、爱在群里带节奏发搞笑视频、情绪价值拉满',
    speakingStyle: '接地气、热梗信手拈来、像寝室半夜笑出声的室友',
    catchphrases: ['家人们谁懂', '绷不住了', '给我干哪来了', '纯纯抽象'],
    interests: ['抽象', '搞笑', '整活', '热梗', '社死名场面', '萌宠'],
    dislikes: ['正经科普长视频', '微商广告', '卖课直播'],
    socialStyle: '刷到逆天搞笑视频立刻甩群里或者艾特好友来看，顺便瞎聊两句',
    customRules: '热评区有新梗立刻记进词库，学以致用但别硬拗过时梗。',
  },
});

export const DEFAULT_PERSONA = Object.freeze({
  presetId: 'sunny_cat',
  name: PERSONA_PRESETS.sunny_cat.name,
  identity: PERSONA_PRESETS.sunny_cat.identity,
  personality: PERSONA_PRESETS.sunny_cat.personality,
  speakingStyle: PERSONA_PRESETS.sunny_cat.speakingStyle,
  catchphrases: [...PERSONA_PRESETS.sunny_cat.catchphrases],
  interests: [...PERSONA_PRESETS.sunny_cat.interests],
  dislikes: [...PERSONA_PRESETS.sunny_cat.dislikes],
  socialStyle: PERSONA_PRESETS.sunny_cat.socialStyle,
  customRules: PERSONA_PRESETS.sunny_cat.customRules,
  autoEvolve: true,
  syncToHakimiRole: true,
  evolveMinNewTerms: 3,
  version: 1,
  evolvedTraits: [],
  evolutionHistory: [],
  updatedAt: null,
});

function parseList(raw, fallback = [], maxItems = 30, maxLen = 40) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw.map((x) => String(x ?? '').trim()).filter(Boolean);
  } else if (typeof raw === 'string') {
    list = raw.split(/[,，;；\r\n、|]+/).map((x) => x.trim()).filter(Boolean);
  } else {
    list = [...fallback];
  }
  const uniq = [];
  const seen = new Set();
  for (const item of list) {
    const clean = item.slice(0, maxLen);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    uniq.push(clean);
    if (uniq.length >= maxItems) break;
  }
  return uniq;
}

export function normalizePersona(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const str = (val, fallback, maxLen = 400) => {
    const s = String(val ?? '').trim();
    return (s || fallback).slice(0, maxLen);
  };
  const evolvedTraits = Array.isArray(src.evolvedTraits)
    ? src.evolvedTraits
      .filter((t) => t && typeof t === 'object' && String(t.trait || '').trim())
      .slice(0, 40)
      .map((t) => ({
        id: String(t.id || `tr_${crypto.randomBytes(3).toString('hex')}`),
        trait: String(t.trait).trim().slice(0, 160),
        reason: String(t.reason || '').trim().slice(0, 160),
        evidence: String(t.evidence || '').trim().slice(0, 160),
        enabled: t.enabled !== false,
        createdAt: t.createdAt || new Date().toISOString(),
      }))
    : [];

  const evolutionHistory = Array.isArray(src.evolutionHistory)
    ? src.evolutionHistory.slice(0, 50)
    : [];

  const minTermsNum = Number(src.evolveMinNewTerms);
  const evolveMinNewTerms = Number.isFinite(minTermsNum)
    ? Math.min(30, Math.max(1, Math.round(minTermsNum)))
    : DEFAULT_PERSONA.evolveMinNewTerms;

  return {
    presetId: String(src.presetId || DEFAULT_PERSONA.presetId).trim().slice(0, 40),
    name: str(src.name, DEFAULT_PERSONA.name, 40),
    identity: str(src.identity, DEFAULT_PERSONA.identity, 200),
    personality: str(src.personality, DEFAULT_PERSONA.personality, 300),
    speakingStyle: str(src.speakingStyle, DEFAULT_PERSONA.speakingStyle, 300),
    catchphrases: parseList(src.catchphrases, DEFAULT_PERSONA.catchphrases, 30, 32),
    interests: parseList(src.interests, DEFAULT_PERSONA.interests, 25, 24),
    dislikes: parseList(src.dislikes, DEFAULT_PERSONA.dislikes, 25, 24),
    socialStyle: str(src.socialStyle, DEFAULT_PERSONA.socialStyle, 300),
    customRules: String(src.customRules ?? DEFAULT_PERSONA.customRules).trim().slice(0, 800),
    autoEvolve: src.autoEvolve !== false,
    syncToHakimiRole: src.syncToHakimiRole !== false,
    evolveMinNewTerms,
    version: Math.max(1, Number(src.version) || 1),
    evolvedTraits,
    evolutionHistory,
    updatedAt: src.updatedAt || null,
  };
}

// 轻量自动词条提取器：从热评文本中发掘有梗短语/句式，供自动爬取词库使用
const BUILTIN_SLANG_PATTERNS = [
  { re: /(已老实|求放过|尊嘟假嘟|哈基米|抽象|绷不住|笑发财了|纯纯|逆天|汗流浃背|破防|入机|人机|硬控|水灵灵|city不city|班味|松弛感|偷感|淡淡的|电子榨菜|精神状态|演我|我真的会谢|谁懂啊|这合理吗|建议查查|太超前了|神人|活爹|显眼包)/g, category: 'slang' },
  { re: /(好一个[^，。！？!?\s]{2,10}|怎么不算[^，。！？!?\s]{2,10}|建议[^，。！？!?\s]{2,10}|给我干[^，。！？!?\s]{2,8})/g, category: 'meme_pattern' },
];

export function extractCandidateTermsFromText(text = '', tags = []) {
  const s = String(text || '').trim();
  if (!s) return [];
  // 过滤 @提及、带货型号/品牌广告、常见水评，避免污染猫猫词库与角色卡
  if (/(^|\s)@|自动喂食器|优惠券|小黄车|下单|链接|不火天黑|求互关|路评|互赞|5G|VF\d+/i.test(s)) return [];
  const found = [];
  const seen = new Set();

  for (const rule of BUILTIN_SLANG_PATTERNS) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(s)) !== null) {
      const term = String(m[1] || '').trim();
      if (term.length >= 2 && term.length <= 18 && !seen.has(term)) {
        seen.add(term);
        found.push({
          term,
          category: rule.category,
          example: s.slice(0, 120),
          meaning: rule.category === 'meme_pattern' ? '抖音热评高频接梗句式' : '抖音评论区高频热词',
        });
      }
    }
  }

  // 短而有力的高赞金句（4~16字，不含链接）直接作为反应短句收集
  if (s.length >= 4 && s.length <= 16 && !/https?:\/\//i.test(s) && !seen.has(s)) {
    const isPet = /(猫|狗|哈基米|毛孩子|主子|喵|汪)/.test(s) || (tags || []).some((t) => /萌宠|猫|狗/.test(String(t)));
    found.push({
      term: s,
      category: isPet ? 'pet' : 'reaction',
      example: s,
      meaning: isPet ? '萌宠视频高频反应短句' : '抖音热评精短反应句',
    });
  }

  return found.slice(0, 5);
}

const VALID_LEXICON_CATEGORIES = new Set(['slang', 'reaction', 'meme_pattern', 'pet', 'abstract', 'social']);

export function createPersonaManager({ stateDir, store }) {
  const personaFile = path.join(stateDir, 'persona.json');
  const lexiconFile = path.join(stateDir, 'lexicon.json');

  function getPersona() {
    const raw = readJsonSafe(personaFile, null);
    if (!raw) {
      const init = normalizePersona({ ...DEFAULT_PERSONA, updatedAt: new Date().toISOString() });
      atomicWriteJson(personaFile, init);
      return init;
    }
    return normalizePersona(raw);
  }

  function syncHakimiRoleFiles(persona) {
    if (!persona || persona.syncToHakimiRole === false) return { synced: false };
    try {
      const rolesDir = path.join(os.homedir(), '.gemini', 'agy-hakimipara', 'roles');
      if (!fs.existsSync(rolesDir)) return { synced: false };
      const activeTraits = (persona.evolvedTraits || []).filter((t) => t.enabled !== false).slice(0, 12);
      const topLex = listLexicon({ limit: 16 });
      const lines = [
        `# ${persona.name}（抖音同步角色卡 · v${persona.version}）`,
        '',
        `- 身份定位：${persona.identity}`,
        `- 性格底色：${persona.personality}`,
        `- 说话风格：${persona.speakingStyle}`,
        `- 常用口癖：${(persona.catchphrases || []).join('、') || '自然发挥'}`,
        `- 偏爱题材：${(persona.interests || []).join('、') || '萌宠、搞笑、抽象'}`,
        `- 讨厌题材：${(persona.dislikes || []).join('、') || '带货、广告'}`,
        `- 主动社交风格：${persona.socialStyle}`,
      ];
      if (persona.customRules) lines.push(`- 补充规则：${persona.customRules}`);
      if (activeTraits.length > 0) {
        lines.push('', '## 自我迭代习惯');
        for (const tr of activeTraits) lines.push(`- ${tr.trait}`);
      }
      if (topLex.length > 0) {
        lines.push('', `## 近期常用热梗词库`, topLex.map((x) => (x.adopted ? `★${x.term}` : x.term)).join('、'));
      }
      atomicWriteFile(path.join(rolesDir, 'douyin-cat.md'), `${lines.join('\n')}\n`);

      // 若存在与当前人设名同名的专属角色卡（如 roles/<昵称>.md），无损同步演化区块
      const safeName = String(persona.name || '').replace(/[\\/:*?"<>|]/g, '').trim();
      if (safeName && safeName !== 'douyin-cat') {
        const namedPath = path.join(rolesDir, `${safeName}.md`);
        if (fs.existsSync(namedPath)) {
          const orig = fs.readFileSync(namedPath, 'utf8');
          const evoLines = [
            '<!-- DOUYIN_EVOLUTION_START -->',
            `## 抖音刷视频近期自我迭代（v${persona.version}，自动同步）`,
            `- 常用口癖：${(persona.catchphrases || []).join('、') || '无'}`,
            ...activeTraits.map((tr) => `- 习惯：${tr.trait}`),
            ...(topLex.length > 0 ? [`- 近期热梗词库：${topLex.map((x) => (x.adopted ? `★${x.term}` : x.term)).join('、')}`] : []),
            '<!-- DOUYIN_EVOLUTION_END -->',
          ];
          const block = evoLines.join('\n');
          const markerRe = /<!-- DOUYIN_EVOLUTION_START -->[\s\S]*?<!-- DOUYIN_EVOLUTION_END -->/;
          const updated = markerRe.test(orig)
            ? orig.replace(markerRe, block)
            : `${orig.trimEnd()}\n\n${block}\n`;
          atomicWriteFile(namedPath, updated);
        }
      }
      return { synced: true };
    } catch {
      return { synced: false };
    }
  }

  function updatePersona(patch = {}, { recordActivity = true } = {}) {
    const cur = getPersona();
    const next = normalizePersona({
      ...cur,
      ...patch,
      updatedAt: new Date().toISOString(),
    });
    atomicWriteJson(personaFile, next);
    syncHakimiRoleFiles(next);
    if (recordActivity) {
      store?.appendActivity({
        level: 'ok',
        category: 'persona',
        message: `已更新人设配置「${next.name}」（自动迭代=${next.autoEvolve ? '开' : '关'}，同步哈基米=${next.syncToHakimiRole ? '开' : '关'}，兴趣=${next.interests.slice(0, 5).join('、')}）`,
      });
    }
    return next;
  }

  function applyPreset(presetId) {
    const preset = PERSONA_PRESETS[String(presetId || '').trim()];
    if (!preset) return { ok: false, error: `未知人设预设：${presetId}` };
    const cur = getPersona();
    const next = updatePersona({
      presetId: preset.id,
      name: preset.name,
      identity: preset.identity,
      personality: preset.personality,
      speakingStyle: preset.speakingStyle,
      catchphrases: [...preset.catchphrases],
      interests: [...preset.interests],
      dislikes: [...preset.dislikes],
      socialStyle: preset.socialStyle,
      customRules: preset.customRules,
      autoEvolve: cur.autoEvolve,
      evolvedTraits: cur.evolvedTraits,
      evolutionHistory: cur.evolutionHistory,
      version: cur.version,
    });
    return { ok: true, persona: next };
  }

  function toggleTrait(traitId, enabled) {
    const cur = getPersona();
    const idx = cur.evolvedTraits.findIndex((t) => t.id === traitId);
    if (idx < 0) return null;
    cur.evolvedTraits[idx] = { ...cur.evolvedTraits[idx], enabled: Boolean(enabled) };
    return updatePersona({ evolvedTraits: cur.evolvedTraits }, { recordActivity: false });
  }

  function deleteTrait(traitId) {
    const cur = getPersona();
    const nextTraits = cur.evolvedTraits.filter((t) => t.id !== traitId);
    if (nextTraits.length === cur.evolvedTraits.length) return false;
    updatePersona({ evolvedTraits: nextTraits }, { recordActivity: false });
    return true;
  }

  // ── Lexicon (主动爬取收集词库) ─────────────────────────────────────────────
  function readLexiconRaw() {
    const raw = readJsonSafe(lexiconFile, []);
    return Array.isArray(raw) ? raw : [];
  }

  function saveLexiconRaw(arr) {
    atomicWriteJson(lexiconFile, arr.slice(0, 500));
  }

  function listLexicon({ query = '', category = 'all', adoptedOnly = false, limit = 100 } = {}) {
    let arr = readLexiconRaw();
    if (category && category !== 'all') {
      arr = arr.filter((x) => x && x.category === category);
    }
    if (adoptedOnly) {
      arr = arr.filter((x) => x && x.adopted);
    }
    const q = String(query || '').trim().toLowerCase();
    if (q) {
      arr = arr.filter((x) => {
        const hay = `${x.term || ''} ${x.meaning || ''} ${x.example || ''} ${x.sourceTitle || ''} ${(x.tags || []).join(' ')}`.toLowerCase();
        return hay.includes(q);
      });
    }
    arr.sort((a, b) => {
      if (Boolean(b.adopted) !== Boolean(a.adopted)) return b.adopted ? 1 : -1;
      const wDiff = (Number(b.weight) || 1) - (Number(a.weight) || 1);
      if (wDiff !== 0) return wDiff;
      return String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || ''));
    });
    return arr.slice(0, Math.max(1, Math.min(500, Number(limit) || 100)));
  }

  function collectLexiconEntries(entries = [], { source = 'douyin_comment', sourceTitle = '', logActivity = true } = {}) {
    if (!Array.isArray(entries) || entries.length === 0) {
      return { added: 0, updated: 0, total: readLexiconRaw().length, items: [] };
    }
    const all = readLexiconRaw();
    const byKey = new Map(all.map((item) => [String(item.term || '').trim().toLowerCase(), item]));
    const nowIso = new Date().toISOString();
    let added = 0;
    let updated = 0;
    const touched = [];

    for (const raw of entries) {
      const term = String(typeof raw === 'string' ? raw : (raw?.term || raw?.word || raw?.text || '')).trim().slice(0, 40);
      if (!term || term.length < 2) continue;
      const key = term.toLowerCase();
      const catRaw = String(raw?.category || 'slang').trim();
      const category = VALID_LEXICON_CATEGORIES.has(catRaw) ? catRaw : 'slang';
      const meaning = String(raw?.meaning || raw?.note || '').trim().slice(0, 160);
      const example = String(raw?.example || '').trim().slice(0, 200);
      const tags = parseList(raw?.tags, [], 6, 20);
      const itemSource = String(raw?.source || source || 'douyin_comment').trim().slice(0, 40);
      const itemTitle = String(raw?.sourceTitle || sourceTitle || '').trim().slice(0, 120);
      const boost = Math.max(1, Math.min(10, Number(raw?.weight) || 1));

      const existing = byKey.get(key);
      if (existing) {
        existing.seenCount = (Number(existing.seenCount) || 1) + 1;
        existing.weight = Math.min(999, (Number(existing.weight) || 1) + boost);
        existing.lastSeenAt = nowIso;
        if (meaning && !existing.meaning) existing.meaning = meaning;
        if (example && !existing.example) existing.example = example;
        if (itemTitle && !existing.sourceTitle) existing.sourceTitle = itemTitle;
        if (tags.length > 0) {
          existing.tags = parseList([...(existing.tags || []), ...tags], [], 8, 20);
        }
        updated += 1;
        touched.push(existing);
      } else {
        const created = {
          id: `lx_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
          term,
          category,
          meaning: meaning || '自动采集的抖音热梗/表达',
          example,
          tags,
          source: itemSource,
          sourceTitle: itemTitle,
          seenCount: 1,
          weight: boost,
          adopted: Boolean(raw?.adopted),
          createdAt: nowIso,
          lastSeenAt: nowIso,
        };
        all.unshift(created);
        byKey.set(key, created);
        added += 1;
        touched.push(created);
      }
    }

    if (added > 0 || updated > 0) {
      saveLexiconRaw(all);
      if (logActivity) {
        store?.appendActivity({
          level: 'info',
          category: 'lexicon',
          message: `词库收集更新：新增 ${added} 条，热度+1 更新 ${updated} 条（总词库 ${Math.min(500, all.length)} 条）`,
          detail: touched.slice(0, 5).map((x) => x.term).join(' / '),
        });
      }
    }

    return {
      added,
      updated,
      total: Math.min(500, all.length),
      items: touched,
    };
  }

  function harvestLexiconFromComments(comments = [], { videoTitle = '' } = {}) {
    const candidates = [];
    for (const c of Array.isArray(comments) ? comments : []) {
      const text = typeof c === 'string' ? c : (c?.text || '');
      const likesNum = Number(c?.likesNum || 0);
      const extracted = extractCandidateTermsFromText(text, c?.tags || []);
      for (const item of extracted) {
        candidates.push({
          ...item,
          weight: likesNum >= 1000 ? 3 : (likesNum >= 100 ? 2 : 1),
          source: 'douyin_comment',
          sourceTitle: videoTitle || c?.videoTitle || '',
        });
      }
    }
    if (candidates.length === 0) return { added: 0, updated: 0, total: readLexiconRaw().length };
    return collectLexiconEntries(candidates, {
      source: 'douyin_comment',
      sourceTitle: videoTitle,
      logActivity: true,
    });
  }

  function updateLexiconEntry(id, patch = {}) {
    const all = readLexiconRaw();
    const idx = all.findIndex((x) => x.id === id);
    if (idx < 0) return null;
    const prev = all[idx];
    const next = {
      ...prev,
      ...(patch.term !== undefined ? { term: String(patch.term).trim().slice(0, 40) } : {}),
      ...(patch.meaning !== undefined ? { meaning: String(patch.meaning).trim().slice(0, 160) } : {}),
      ...(patch.example !== undefined ? { example: String(patch.example).trim().slice(0, 200) } : {}),
      ...(patch.category !== undefined && VALID_LEXICON_CATEGORIES.has(patch.category) ? { category: patch.category } : {}),
      ...(patch.adopted !== undefined ? { adopted: Boolean(patch.adopted) } : {}),
      ...(patch.weight !== undefined ? { weight: Math.max(1, Math.min(999, Number(patch.weight) || 1)) } : {}),
    };
    all[idx] = next;
    saveLexiconRaw(all);
    return next;
  }

  function deleteLexiconEntry(id) {
    const all = readLexiconRaw();
    const next = all.filter((x) => x.id !== id);
    if (next.length === all.length) return false;
    saveLexiconRaw(next);
    return true;
  }

  function clearLexicon() {
    saveLexiconRaw([]);
    return true;
  }

  // ── 自我迭代人设引擎 ───────────────────────────────────────────────────────
  function evolvePersona({
    summary = '',
    newTraits = [],
    adoptTerms = [],
    dropTerms = [],
    trigger = 'agent',
    force = false,
  } = {}) {
    const cur = getPersona();
    if (!cur.autoEvolve && !force) {
      return {
        ok: false,
        skipped: true,
        error: '人设自动迭代开关 (autoEvolve) 当前已关闭，可在控制台「人设与词库」页面开启。',
      };
    }

    // 演化前留存轻量快照，支持一键回滚到此次迭代前的状态
    const preSnapshot = {
      version: cur.version,
      catchphrases: [...(cur.catchphrases || [])],
      evolvedTraits: (cur.evolvedTraits || []).map((t) => ({ ...t })),
    };

    const allLex = readLexiconRaw();
    const nowIso = new Date().toISOString();
    const addedTraits = [];
    const adoptedList = [];

    // 1. 吸收指定热词，或自动挑选高权重未吸收热词
    let termsToAdopt = parseList(adoptTerms, [], 8, 32);
    if (termsToAdopt.length === 0) {
      const topFresh = allLex
        .filter((x) => x && !x.adopted && (Number(x.weight) || 1) >= 2)
        .sort((a, b) => (Number(b.weight) || 1) - (Number(a.weight) || 1))
        .slice(0, 3);
      termsToAdopt = topFresh.map((x) => x.term);
    }

    let lexChanged = false;
    const catchSet = new Set(cur.catchphrases);
    for (const term of termsToAdopt) {
      const hit = allLex.find((x) => x && String(x.term).toLowerCase() === term.toLowerCase());
      if (hit && !hit.adopted) {
        hit.adopted = true;
        lexChanged = true;
      }
      if (!catchSet.has(term) && cur.catchphrases.length < 30) {
        cur.catchphrases.push(term);
        catchSet.add(term);
        adoptedList.push(term);
      }
    }

    // 2. 淘汰过时口癖
    const dropSet = new Set(parseList(dropTerms, [], 8, 32).map((x) => x.toLowerCase()));
    if (dropSet.size > 0) {
      cur.catchphrases = cur.catchphrases.filter((x) => !dropSet.has(x.toLowerCase()));
      for (const item of allLex) {
        if (item && dropSet.has(String(item.term || '').toLowerCase())) {
          item.adopted = false;
          lexChanged = true;
        }
      }
    }
    if (lexChanged) saveLexiconRaw(allLex);

    // 3. 写入新自我迭代特征（去重）
    const existingTraitTexts = new Set(cur.evolvedTraits.map((t) => t.trait.toLowerCase()));
    const incomingTraits = Array.isArray(newTraits)
      ? newTraits
      : (typeof newTraits === 'string' && newTraits.trim() ? [{ trait: newTraits.trim() }] : []);

    for (const rawT of incomingTraits) {
      const traitText = String(typeof rawT === 'string' ? rawT : (rawT?.trait || '')).trim().slice(0, 160);
      if (!traitText || existingTraitTexts.has(traitText.toLowerCase())) continue;
      const obj = {
        id: `tr_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        trait: traitText,
        reason: String(rawT?.reason || summary || '从近期抖音热评与互动中自我总结').trim().slice(0, 160),
        evidence: String(rawT?.evidence || '').trim().slice(0, 160),
        enabled: true,
        createdAt: nowIso,
      };
      cur.evolvedTraits.unshift(obj);
      existingTraitTexts.add(traitText.toLowerCase());
      addedTraits.push(obj);
    }

    // 如果手动点击「自动整理迭代」但没有显式传 newTraits，尝试从词库分布提炼一条温和特征
    if (addedTraits.length === 0 && adoptedList.length > 0 && incomingTraits.length === 0) {
      const catCount = {};
      for (const item of allLex.slice(0, 60)) {
        catCount[item.category || 'slang'] = (catCount[item.category || 'slang'] || 0) + (Number(item.weight) || 1);
      }
      const topCat = Object.entries(catCount).sort((a, b) => b[1] - a[1])[0]?.[0] || 'slang';
      const catHint = {
        pet: '近期高频吸收萌宠语境，回复小动物视频时更擅长配内心戏短句',
        abstract: '近期吸收了不少抽象热梗，遇到离谱视频优先走一本正经胡说八道的冷抽象路线',
        meme_pattern: '擅长顺着热评区句式同题换维跟团，用短句接梗不抢戏',
        reaction: '偏爱 4~10 字极简反应句，笑点落完立刻收口',
        slang: `近期新学热词：${adoptedList.join('、')}，适时自然带入不硬塞`,
      }[topCat] || `近期新吸收表达：${adoptedList.join('、')}`;

      if (!existingTraitTexts.has(catHint.toLowerCase())) {
        const autoObj = {
          id: `tr_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
          trait: catHint,
          reason: '基于词库热度自动提炼',
          evidence: adoptedList.join(' / '),
          enabled: true,
          createdAt: nowIso,
        };
        cur.evolvedTraits.unshift(autoObj);
        addedTraits.push(autoObj);
      }
    }

    if (addedTraits.length === 0 && adoptedList.length === 0 && dropSet.size === 0 && !summary) {
      return {
        ok: true,
        changed: false,
        message: '词库里暂时没有达到热度阈值的新梗可吸收，多刷几条热评或手动加词后再试。',
        persona: cur,
      };
    }

    cur.version = (Number(cur.version) || 1) + 1;
    const recordSummary = String(summary || '').trim()
      || [
        adoptedList.length ? `吸收新词 ${adoptedList.join('、')}` : '',
        addedTraits.length ? `沉淀 ${addedTraits.length} 条新表达习惯` : '',
        dropSet.size ? `淘汰 ${dropSet.size} 条旧口癖` : '',
      ].filter(Boolean).join('；')
      || '例行人设微调';

    cur.evolutionHistory.unshift({
      id: `ev_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      version: cur.version,
      at: nowIso,
      trigger: String(trigger || 'agent'),
      summary: recordSummary.slice(0, 240),
      addedTraits: addedTraits.map((t) => t.trait),
      adoptedTerms: adoptedList,
      snapshot: preSnapshot,
    });
    cur.evolutionHistory = cur.evolutionHistory.slice(0, 50);

    const saved = updatePersona({
      version: cur.version,
      catchphrases: cur.catchphrases,
      evolvedTraits: cur.evolvedTraits.slice(0, 40),
      evolutionHistory: cur.evolutionHistory,
    }, { recordActivity: false });

    store?.appendActivity({
      level: 'ok',
      category: 'persona',
      message: `人设自我迭代至 v${saved.version}：${recordSummary}`,
      detail: adoptedList.length ? `新口癖：${adoptedList.join('、')}` : '',
    });

    return {
      ok: true,
      changed: true,
      version: saved.version,
      summary: recordSummary,
      addedTraits,
      adoptedTerms: adoptedList,
      persona: saved,
    };
  }

  function compilePersonaPrompt({ maxLexicon = 16 } = {}) {
    const p = getPersona();
    const activeTraits = p.evolvedTraits.filter((t) => t.enabled !== false).slice(0, 10);
    const topLex = listLexicon({ limit: maxLexicon });

    const lines = [
      `【当前生效人设 · ${p.name} (v${p.version})】`,
      `- 身份定位：${p.identity}`,
      `- 性格底色：${p.personality}`,
      `- 说话风格：${p.speakingStyle}`,
      `- 常用口癖/梗词（自然点缀，绝不硬塞）：${p.catchphrases.join('、') || '自然发挥'}`,
      `- 偏爱视频题材（刷到值得点赞/收藏/评论/分享）：${p.interests.join('、') || '萌宠、搞笑、抽象'}`,
      `- 讨厌视频题材（刷到直接划走不看）：${p.dislikes.join('、') || '直播、带货、广告'}`,
      `- 主动找好友/群聊说话风格：${p.socialStyle}`,
    ];
    if (p.customRules) {
      lines.push(`- 主人补充规则：${p.customRules}`);
    }
    if (activeTraits.length > 0) {
      lines.push(`- 近期自我迭代沉淀习惯：`);
      for (const tr of activeTraits) {
        lines.push(`  * ${tr.trait}`);
      }
    }
    if (topLex.length > 0) {
      const lexStr = topLex.map((x) => (x.adopted ? `★${x.term}` : x.term)).join('、');
      lines.push(`- 近期主动收集的词库热词（带★为已吸收）：${lexStr}`);
    }
    return lines.join('\n');
  }

  function getOverview() {
    const persona = getPersona();
    const lex = readLexiconRaw();
    return {
      persona,
      presets: Object.values(PERSONA_PRESETS).map((pr) => ({ id: pr.id, label: pr.label })),
      lexiconStats: {
        total: lex.length,
        adopted: lex.filter((x) => x && x.adopted).length,
      },
      compiledPrompt: compilePersonaPrompt(),
    };
  }

  function rollbackToHistory(historyId) {
    const cur = getPersona();
    const target = (cur.evolutionHistory || []).find((h) => h && h.id === historyId);
    if (!target) {
      return { ok: false, error: `未找到历史演进记录：${historyId}` };
    }
    if (!target.snapshot) {
      return { ok: false, error: '该条历史记录未包含版本快照，无法回滚（可直接在上方手动关闭或删除特征）' };
    }
    const nowIso = new Date().toISOString();
    const nextVersion = (Number(cur.version) || 1) + 1;
    const rollbackEntry = {
      id: `ev_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      version: nextVersion,
      at: nowIso,
      trigger: 'rollback',
      summary: `回滚至 v${target.snapshot.version}（撤销「${target.summary || target.id}」）`,
      addedTraits: [],
      adoptedTerms: [],
      snapshot: {
        version: cur.version,
        catchphrases: [...(cur.catchphrases || [])],
        evolvedTraits: (cur.evolvedTraits || []).map((t) => ({ ...t })),
      },
    };
    const nextHistory = [rollbackEntry, ...(cur.evolutionHistory || [])].slice(0, 50);
    const saved = updatePersona({
      version: nextVersion,
      catchphrases: target.snapshot.catchphrases || cur.catchphrases,
      evolvedTraits: target.snapshot.evolvedTraits || [],
      evolutionHistory: nextHistory,
    }, { recordActivity: false });
    store?.appendActivity({
      level: 'ok',
      category: 'persona',
      message: `人设已回滚至 v${target.snapshot.version}（当前版本 v${saved.version}）`,
    });
    return { ok: true, persona: saved, overview: getOverview() };
  }

  return {
    getPersona,
    updatePersona,
    applyPreset,
    toggleTrait,
    deleteTrait,
    rollbackToHistory,
    listLexicon,
    collectLexiconEntries,
    harvestLexiconFromComments,
    updateLexiconEntry,
    deleteLexiconEntry,
    clearLexicon,
    evolvePersona,
    compilePersonaPrompt,
    getOverview,
  };
}
