/**
 * 抖音自动放风调度与生命周期管理模块 (src/roam.js)
 *
 * 用户只需控制三件事：
 * 1. 去不去：enabled 总开关 + 立刻出发 / 立刻叫停
 * 2. 啥时候去：window 活跃时间段 + intervalMin 间隔分钟
 * 3. 去多久：durationMin 单趟时长上限 + maxVideosPerRun / maxCommentsPerRun
 *
 * 验证码与登录态护栏：
 * - 任何阶段检测到 captchaRequired 立即将放风状态置为 paused_captcha 并停手叫主人来划；
 * - 唤醒 Agent 仅走官方公开的 ConversationService（当 ANTIGRAVITY_LS_ADDRESS 可用时）
 *   或由 Antigravity 官方定时自动化 (builtin: schedule) 通过 dy_roam_check 领任务执行，绝不探测未公开接口。
 */
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteJson, readJsonSafe } from './runtime-paths.js';
import { localDateKey } from './store.js';

export const DEFAULT_ROAM_CONFIG = Object.freeze({
  enabled: false,
  backgroundSocialOnly: false,
  window: '09:00-23:30',
  intervalMin: 60,
  durationMin: 10,
  maxVideosPerRun: 12,
  maxCommentsPerRun: 4,
  useMemes: true,
  allowLike: true,
  allowFavorite: true,
  allowShare: true,
  allowProactiveChat: true,
  autoCollectLexicon: true,
  maxLikesPerRun: 8,
  maxFavoritesPerRun: 4,
  maxSharesPerRun: 2,
  tasteProfile: '只看真好笑、萌宠、搞笑抽象、整活反转类视频；不好笑、无聊、鸡汤、摆拍、带货直播直接秒划掉不看',
  keywords: ['萌宠', '搞笑', '抽象', '猫猫'],
  skipKeywords: ['直播', '带货', '小黄车', '广告', '卖课', '鸡汤'],
  model: 'flash',
});

function parseTagList(raw, fallback = []) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 20);
  }
  if (typeof raw === 'string') {
    const arr = raw.split(/[,，;；\r\n]+/).map((x) => x.trim()).filter(Boolean);
    return [...new Set(arr)].slice(0, 20);
  }
  return [...fallback];
}

export function normalizeRoamConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const clampInt = (val, def, min, max) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
  };
  const winRaw = String(src.window ?? DEFAULT_ROAM_CONFIG.window).trim();
  const windowStr = /^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/.test(winRaw)
    ? winRaw.replace(/\s+/g, '')
    : DEFAULT_ROAM_CONFIG.window;
  const validModels = new Set(['flash', 'pro', 'flash_lite']);
  const modelRaw = String(src.model || DEFAULT_ROAM_CONFIG.model).trim();

  return {
    enabled: Boolean(src.enabled),
    backgroundSocialOnly: Boolean(src.backgroundSocialOnly),
    window: windowStr,
    intervalMin: clampInt(src.intervalMin, DEFAULT_ROAM_CONFIG.intervalMin, 5, 1440),
    durationMin: clampInt(src.durationMin, DEFAULT_ROAM_CONFIG.durationMin, 1, 120),
    maxVideosPerRun: clampInt(src.maxVideosPerRun, DEFAULT_ROAM_CONFIG.maxVideosPerRun, 1, 60),
    maxCommentsPerRun: clampInt(src.maxCommentsPerRun, DEFAULT_ROAM_CONFIG.maxCommentsPerRun, 0, 30),
    useMemes: src.useMemes !== false,
    allowLike: src.allowLike !== false,
    allowFavorite: src.allowFavorite !== false,
    allowShare: src.allowShare !== false,
    allowProactiveChat: src.allowProactiveChat !== false,
    autoCollectLexicon: src.autoCollectLexicon !== false,
    maxLikesPerRun: clampInt(src.maxLikesPerRun, DEFAULT_ROAM_CONFIG.maxLikesPerRun, 0, 50),
    maxFavoritesPerRun: clampInt(src.maxFavoritesPerRun, DEFAULT_ROAM_CONFIG.maxFavoritesPerRun, 0, 30),
    maxSharesPerRun: clampInt(src.maxSharesPerRun, DEFAULT_ROAM_CONFIG.maxSharesPerRun, 0, 10),
    tasteProfile: String(src.tasteProfile ?? DEFAULT_ROAM_CONFIG.tasteProfile).trim().slice(0, 300) || DEFAULT_ROAM_CONFIG.tasteProfile,
    keywords: parseTagList(src.keywords, DEFAULT_ROAM_CONFIG.keywords),
    skipKeywords: parseTagList(src.skipKeywords, DEFAULT_ROAM_CONFIG.skipKeywords),
    model: (validModels.has(modelRaw) || /^(?:claude|gemini|gpt)-[a-z0-9.-]{2,80}$/i.test(modelRaw)) ? modelRaw : DEFAULT_ROAM_CONFIG.model,
  };
}

export function isTimeInWindow(windowStr, dateObj = new Date()) {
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
  if (startMin <= endMin) {
    return curMin >= startMin && curMin <= endMin;
  }
  return curMin >= startMin || curMin <= endMin;
}

export function buildRoamPrompt(run, cfg, { personaPrompt = '', socialSummary = null, tastesHint = '' } = {}) {
  const roam = normalizeRoamConfig(cfg?.roam);
  // 主人（私信发来的视频最优先看）：只从本地 config.json 的 ownerUserId / ownerName 读，不写死在代码里
  const ownerId = String(cfg?.ownerUserId || '').trim();
  const ownerName = String(cfg?.ownerName || '主人').trim();
  const kwNote = roam.keywords.length > 0
    ? `挑食加分偏好（仅用于刷推荐流时判断喜好，绝不要拿去搜索框搜）：${roam.keywords.join('、')}`
    : '全程只在抖音推荐流里向下划刷视频，不要主动去搜索页';
  const skipNote = roam.skipKeywords.length > 0
    ? `遇到以下无聊/营销类型直接秒划掉不看：${roam.skipKeywords.join('、')}`
    : '遇到不好笑、无聊广告或直播直接划走跳过';
  const memeRule = roam.useMemes
    ? '图文双修：遇到画面感极强、纯文字反而啰嗦的视频时，可用 image-generator 现搓一张无字、写实抽象、死扣视频具体元素的梗图，先暂存到本对话 <Artifact Directory Path>/browser_sandbox/uploads/<filename> 并交由内置 browser 子 Agent 上传发纯图评或配极短一句。'
    : '本趟以精短文字评论为主。';

  const interactCaps = [
    roam.allowLike ? `点赞（最多 ${roam.maxLikesPerRun} 条）` : '不点赞',
    roam.allowFavorite ? `收藏（最多 ${roam.maxFavoritesPerRun} 条）` : '不收藏',
    cfg?.allowPublicComment ? `评论（最多 ${run.maxComments} 条，间隔 >= ${cfg.minIntervalSec} 秒）` : '仅看不发公开评论',
    roam.allowShare ? `分享给好友/群聊（最多 ${roam.maxSharesPerRun} 条）` : '不主动分享',
  ].join(' / ');

  const socialEnabled = Boolean(socialSummary?.config?.proactiveEnabled);
  const shareEnabled = Boolean(socialSummary?.config?.allowShareVideos && roam.allowShare);
  const isBackgroundSocialOnly = Boolean(roam.backgroundSocialOnly && run.triggerSource === 'scheduled');
  const usePersistentBrowser = Boolean(cfg?.forbidExternalBrowser !== true && cfg?.browserChannel !== 'builtin_only');

  if (isBackgroundSocialOnly) {
    const socialLines = [
      `【抖音猫猫后台消息巡检 · runId=${run.runId} · 仅走 dyonebot 本地 HTTP API（不启动浏览器）】`,
      `本趟为后台定时消息巡检（已开启「后台定时仅回群聊/私聊，刷视频改为前台触发」）：**禁止启动任何浏览器、禁止调用内置 browser 子 Agent，也不要调用 dy_launch_browser**。`,
      `请先读取说人话技能（兼容路径 ~/.gemini/config/skills/shuo-ren-hua/SKILL.md 或 ~/.gemini/config/plugins/gemini-cat-persona/skills/shuo-ren-hua/SKILL.md），回复自然像真朋友，绝不写 AI 客服腔、破折号或早安晚安群发。`,
    ];
    if (personaPrompt) {
      socialLines.push('', personaPrompt, '');
    }
    socialLines.push(
      `执行步骤（严格按优先级）：`,
      ownerId ? `0. 【最最高优先级 · 主人私信发的视频必须先看】调用 dy_get_chat_history(targetType="private", targetId="${ownerId}") 检查主人「${ownerName}」（抖音 uid ${ownerId}）有没有发来还没看过的视频：在私聊记录里找形如「[分享视频 <数字ID>] 标题」的消息，ID 拼成 https://www.douyin.com/video/<数字ID>，调用 dy_launch_browser(url=该链接) 打开，再 dy_read_current_video 看内容和热评；看完按真实感受点赞/收藏，并用 dy_proactive_chat 在私聊里回一句看完的真实反应（像朋友刷到对方分享那样接话，不要复述标题、不要汇报「已观看」）。已经回过反应的视频不要重复看。（这是本巡检里唯一允许调用 dy_launch_browser 的例外，看完就回到消息巡检，不要顺势刷推荐流。）` : '',
      `1. 调用 dy_get_persona 确认最新人设，调用 dy_list_contacts 拉取白名单好友与群聊列表。`,
      `2. 【最高优先级】对所有已勾选的白名单群聊调用 dy_get_chat_history，优先找出所有尚未回复的群聊「@机器人/自己」消息，调用 dy_proactive_chat 第一时间自然回复。`,
      `3. 【第二优先级】对所有已勾选的白名单好友调用 dy_get_chat_history，检查对方发来的未回复私聊消息并及时用 dy_proactive_chat 自然回复。`,
      (socialEnabled && roam.allowProactiveChat)
        ? `4. 若群聊和私聊都没有未回复消息，且存在冷却就绪、聊天上下文正好有话可接的对象，可顺手自然接一句（没话可说就直接跳过，绝不硬聊）。`
        : `4. 没有待回复消息时直接收队，不主动硬发消息。`,
      `5. 巡检完成后立刻调用 dy_roam_finish(stopReason="social_patrol_completed", videosSeen=0, commentsPosted=0, summary=...) 收队汇报。`,
    );
    return socialLines.join('\n');
  }

  const lines = usePersistentBrowser
    ? [
      `【抖音猫猫自动放风任务 · runId=${run.runId} · 插件持久化可见浏览器模式】`,
      `浏览器规范：统一通过插件自带的 Playwright 持久化可见浏览器工具链（dy_launch_browser / dy_read_current_video / dy_next_video / dy_post_comment / dy_record_interaction）在推荐流里一路下滑刷视频，独立资料目录保活登录，不依赖 Antigravity Hub 窗口；**严禁主动调用 dy_search_videos 去搜索页**（只靠 dy_next_video 下滑切换下一条视频），也不要调用内置 browser 子 Agent。`,
      `请先读取说人话技能（兼容路径 ~/.gemini/config/skills/shuo-ren-hua/SKILL.md 或 ~/.gemini/config/plugins/gemini-cat-persona/skills/shuo-ren-hua/SKILL.md），严格遵循「同题换维跟团」「冷启动零预告」「吞掉最后20%」，绝不写 AI 客服腔、破折号、弯引号或评委腔。`,
    ]
    : [
      `【抖音猫猫自动放风任务 · runId=${run.runId} · Antigravity 内置浏览器模式】`,
      `⚠️ 当前控制台设置为仅限内置浏览器模式（builtin_only）：严禁调用 dy_launch_browser 或启动外置浏览器，所有抖音浏览与互动一律通过 Antigravity 内置 browser 子 Agent（Model="flash"）完成！`,
      `请先读取说人话技能（兼容路径 ~/.gemini/config/skills/shuo-ren-hua/SKILL.md 或 ~/.gemini/config/plugins/gemini-cat-persona/skills/shuo-ren-hua/SKILL.md），严格遵循「同题换维跟团」「冷启动零预告」「吞掉最后20%」，绝不写 AI 客服腔、破折号、弯引号或评委腔。`,
    ];

  if (personaPrompt) {
    lines.push('', personaPrompt, '');
  }
  if (tastesHint) {
    lines.push('', tastesHint, '');
  }

  const effectiveMemeRule = usePersistentBrowser && roam.useMemes
    ? '图文双修：遇到画面感极强、纯文字反而啰嗦的视频时，可用 image-generator 现搓一张无字、写实抽象、死扣视频具体元素的梗图，然后直接把生成图片的本地绝对路径传给 dy_post_comment(imagePath=...) 发纯图评或配极短一句。'
    : memeRule;

  lines.push(
    `本趟预算：最多逛 ${run.durationMin} 分钟（截止时间 ${run.deadlineAt}）、最多刷 ${run.maxVideos} 条视频。`,
    `本趟互动权限：${interactCaps}。`,
    `挑食品味准则：${roam.tasteProfile}`,
    kwNote,
    skipNote,
    effectiveMemeRule,
    `执行步骤（严格按优先级：主人私信发的视频 > 消息回复 > 刷推荐流）：`,
    ownerId ? `0. 【最最高优先级 · 主人私信发的视频必须先看】出发后第一件事：调用 dy_get_chat_history(targetType="private", targetId="${ownerId}") 检查主人「${ownerName}」（抖音 uid ${ownerId}）有没有发来还没看过的视频，逐个处理完再做下面的步骤：在私聊记录里找形如「[分享视频 <数字ID>] 标题」的消息，ID 拼成 https://www.douyin.com/video/<数字ID>，调用 dy_launch_browser(url=该链接) 打开，再 dy_read_current_video 看内容和热评；看完按真实感受点赞/收藏，并用 dy_proactive_chat 在私聊里回一句看完的真实反应（像朋友刷到对方分享那样接话，不要复述标题、不要汇报「已观看」）。已经回过反应的视频不要重复看。` : '',
    `1. 先调用 dy_get_persona 确认最新人设与词库；调用 dy_list_contacts + dy_get_chat_history 先检查白名单群聊里所有未回复的「@机器人/自己」消息，再检查白名单好友的未回复私聊消息，优先用 dy_proactive_chat 自然回复（该步骤走 dyonebot，不依赖浏览器）。**回完未读消息后绝不可滞留在消息/个人主页发呆或提前结束**，立刻进入下一步刷推荐流！`,
    usePersistentBrowser
      ? `2. 调用 dy_launch_browser(url="https://www.douyin.com/?recommend=1") 启动或复用插件持久化抖音浏览器进入推荐流；之后全程只用 dy_next_video 向下划切下一条视频，**不要调用 dy_search_videos 去搜索**。`
      : `2. 立即调用 invoke_subagent(TypeName="browser", Model="flash", Role="Douyin Roam Browser", Prompt=...) 在 Antigravity 内置浏览器中打开 https://www.douyin.com/?recommend=1 ，全程只通过下滑/按 ArrowDown 刷推荐流，**不要去搜索框搜索**。`,
    usePersistentBrowser
      ? `3. 若 dy_launch_browser 或后续读取返回 captchaRequired=true，绝不绕过或破解，立刻停止刷视频并调用 dy_roam_finish(stopReason="captcha") 汇报等待主人手动划完；若返回 loginRequired=true 且未登录，立刻调用 dy_roam_finish(stopReason="login_required") 提示主人在弹出的持久化浏览器窗口里扫码一次（后续自动保活）。`
      : `3. 若内置浏览器出现登录二维码或滑块/旋转验证码，绝不绕过或破解，立刻停止浏览并调用 dy_roam_finish(stopReason="captcha") 汇报等待主人手动处理。`,
    usePersistentBrowser
      ? `4. 逐条刷视频并严格挑食（通过 dy_read_current_video 读取当前视频与热评，用正负反馈养算法飞轮）：\n`
        + `   - 不好笑、无聊、鸡汤、带货、广告：不点赞不停留，调用 dy_record_interaction(action="skip") 并立刻调用 dy_next_video 划走下一条。\n`
        + `   - 遇到真好笑、萌宠、抽象、神反转视频：按真实品味调用 dy_record_interaction(action="like") 点赞、极品神作再调 dy_record_interaction(action="favorite") 收藏（工具会在持久化浏览器里真实点击对应图标并记账）；评论前先观察前 5-10 条高赞热评摸清集体母题与说话风格，有绝妙切口才用「同题换维反差接梗」（如全区聊老时冷不丁丢一句「神龟虽寿，犹有竟时」）或发无字抽象梗图调用 dy_post_comment，没灵感绝不硬凑，随后调用 dy_next_video 继续。`
      : `4. 逐条刷视频并严格挑食（用正负反馈养算法飞轮）：\n`
        + `   - 不好笑、无聊、鸡汤、带货、广告：连评论区都不用点开，不点赞不停留，直接按方向键下/滚轮秒划走（可批量调用 dy_roam_progress 或 dy_record_interaction(action="skip") 上报进度）。\n`
        + `   - 遇到真好笑、萌宠、抽象、神反转视频：自然点赞/收藏并观察前 5-10 条热评风格，有绝妙切口才用「同题换维反差接梗」（如全区聊老时丢一句「神龟虽寿，犹有竟时」）或无字抽象梗图发评，随后调用 dy_record_interaction / dy_roam_progress 实时同步控制台进度并继续往下刷。`,
    roam.autoCollectLexicon
      ? `5. 主动查梗并收集词库（先查懂再入库，严禁望文生义）：看到热评区里新鲜好笑的梗词、反应短句、抽象表达，若拿不准出处或真实含义，**先用联网搜索（search_web / web_search / qq_slang_query）查清这个梗的来历、准确意思与适用语境**，绝不瞎编释义；查明白后再调用 dy_collect_lexicon 带着准确 meaning 与适用场景收入词库。本趟结束前若攒到通用顺口的新表达，可调用 dy_evolve_persona 轻量自我迭代（特定场景双关梗只留在词库按语境用，绝不硬塞进日常口癖）。`
      : `5. 本趟无需自动采集词库。`,
    shareEnabled
      ? `6. 好玩视频主动分享（原生卡片优先）：刷到特别爆笑或符合某位好友/群聊口味备注的视频，记下视频链接与标题，调用 dy_share_video（优先发原生抖音视频卡片，失败自动降级文本链接；可传 autoPickTarget=true 或指定好友/群聊）附一句自然吐槽分享出去（吐槽文案必须放在 commentary 参数里，不要用 message；videoUrl 也要传。系统会直接点视频下方的分享按钮发给对方并捎上这句话，所以一定要在这条视频还在播放、调用 dy_next_video 划走之前分享）（最多 ${roam.maxSharesPerRun} 条）。`
      : `6. 本趟关闭自动分享视频。`,
    (socialEnabled && roam.allowProactiveChat)
      ? `7. 主动找好友/群聊说话：放风间隙可再看看有没有冷却就绪且有话可接的好友或群聊，调用 dy_proactive_chat 像真朋友一样自然搭一句话（绝不群发早安晚安）。`
      : `7. 主动找好友/群聊搭话当前未开启或不在本趟计划内。`,
    `8. 一旦时间到达 ${run.deadlineAt}、刷满 ${run.maxVideos} 条或主人叫停，立刻调用 dy_roam_finish 收队并简短汇报本趟见闻。`,
  );

  return lines.join('\n');
}

export function createRoamManager({ stateDir, store, browser, persona = null, social = null }) {
  const roamFile = path.join(stateDir, 'roam-state.json');

  function isLsWakeReady() {
    return Boolean(
      String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim()
      && String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim(),
    );
  }

  function readStateRaw() {
    const today = localDateKey();
    const raw = readJsonSafe(roamFile, null);
    const base = {
      state: 'idle',
      pendingTrigger: false,
      pendingTriggerAt: null,
      currentRun: null,
      lastRunAt: null,
      lastFinishedAt: null,
      lastStopReason: '',
      lastSummary: '',
      lastWakeError: '',
      todayRuns: { date: today, count: 0 },
    };
    if (!raw || typeof raw !== 'object') return base;
    const merged = { ...base, ...raw };
    if (!merged.todayRuns || merged.todayRuns.date !== today) {
      merged.todayRuns = { date: today, count: 0 };
    }
    // 自动清理超时失联的孤儿 run（超过 deadline + 5 分钟仍未 finish）
    if (merged.currentRun && merged.currentRun.deadlineAt) {
      const dl = Date.parse(merged.currentRun.deadlineAt);
      if (Number.isFinite(dl) && Date.now() > dl + 5 * 60_000) {
        merged.lastFinishedAt = new Date().toISOString();
        merged.lastStopReason = 'timeout_cleanup';
        merged.currentRun = null;
        if (merged.state === 'running') merged.state = 'idle';
        atomicWriteJson(roamFile, merged);
      }
    }
    return merged;
  }

  function saveState(next) {
    atomicWriteJson(roamFile, next);
    return next;
  }

  function computeNextEligibleAt(st, roamCfg) {
    if (!st.lastRunAt) return null;
    const lastMs = Date.parse(st.lastRunAt);
    if (!Number.isFinite(lastMs)) return null;
    return new Date(lastMs + roamCfg.intervalMin * 60_000).toISOString();
  }

  function evaluateDecision(browserStatus = null) {
    const cfg = store.getConfig();
    const roam = normalizeRoamConfig(cfg.roam);
    const st = readStateRaw();
    const now = new Date();
    const nextEligibleAt = computeNextEligibleAt(st, roam);

    const isScheduledSocialOnly = Boolean(roam.backgroundSocialOnly && !st.pendingTrigger);
    if (!isScheduledSocialOnly && (browserStatus?.captchaRequired || st.state === 'paused_captcha')) {
      return {
        shouldRoam: false,
        reason: 'paused_captcha',
        message: '检测到抖音验证码，放风已自动暂停，等待主人手动划完后恢复。',
        nextEligibleAt,
      };
    }

    if (st.currentRun && !st.currentRun.stopRequested) {
      const remainingSec = Math.max(0, Math.round((Date.parse(st.currentRun.deadlineAt) - Date.now()) / 1000));
      if (remainingSec > 0) {
        return {
          shouldRoam: false,
          reason: 'already_running',
          message: `正在放风中（剩余约 ${Math.ceil(remainingSec / 60)} 分钟）`,
          remainingSec,
          nextEligibleAt,
        };
      }
    }

    if (st.pendingTrigger) {
      return {
        shouldRoam: true,
        triggerSource: 'manual_now',
        reason: 'manual_trigger_pending',
        message: '主人点击了「立刻出发」，准备开始本趟放风',
        nextEligibleAt,
      };
    }

    if (!roam.enabled) {
      return {
        shouldRoam: false,
        reason: 'disabled',
        message: '自动放风总开关已关闭',
        nextEligibleAt,
      };
    }

    if (!isTimeInWindow(roam.window, now)) {
      return {
        shouldRoam: false,
        reason: 'outside_window',
        message: `当前时间不在允许放风时段 (${roam.window}) 内`,
        nextEligibleAt,
      };
    }

    if (nextEligibleAt && Date.now() < Date.parse(nextEligibleAt)) {
      const waitMin = Math.ceil((Date.parse(nextEligibleAt) - Date.now()) / 60_000);
      return {
        shouldRoam: false,
        reason: 'interval_wait',
        message: `距上次放风间隔未满，约 ${waitMin} 分钟后可再次出发`,
        nextEligibleAt,
      };
    }

    return {
      shouldRoam: true,
      triggerSource: 'scheduled',
      reason: 'eligible',
      message: '已满足放风时段与间隔条件，可以出发',
      nextEligibleAt,
    };
  }

  function startRunRecord({ triggerSource = 'scheduled', conversationId = '' } = {}) {
    const cfg = store.getConfig();
    const roam = normalizeRoamConfig(cfg.roam);
    const st = readStateRaw();
    const nowMs = Date.now();
    const run = {
      runId: `rm_${nowMs.toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      startedAt: new Date(nowMs).toISOString(),
      deadlineAt: new Date(nowMs + roam.durationMin * 60_000).toISOString(),
      durationMin: roam.durationMin,
      maxVideos: roam.maxVideosPerRun,
      maxComments: roam.maxCommentsPerRun,
      maxLikes: roam.maxLikesPerRun,
      maxFavorites: roam.maxFavoritesPerRun,
      maxShares: roam.maxSharesPerRun,
      useMemes: roam.useMemes,
      videosSeen: 0,
      videosSkipped: 0,
      likesDone: 0,
      favoritesDone: 0,
      commentsPosted: 0,
      sharesDone: 0,
      lexiconAdded: 0,
      stopRequested: false,
      triggerSource,
      conversationId: String(conversationId || ''),
    };
    st.state = 'running';
    st.pendingTrigger = false;
    st.pendingTriggerAt = null;
    st.currentRun = run;
    st.lastRunAt = run.startedAt;
    st.lastWakeError = '';
    st.todayRuns.count = (st.todayRuns.count || 0) + 1;
    saveState(st);
    store.appendActivity({
      level: 'ok',
      category: 'roam',
      message: `开始一趟抖音自动放风（时长 ${run.durationMin} 分钟，最多看 ${run.maxVideos} 条 / 评 ${run.maxComments} 条）`,
      detail: `来源: ${triggerSource} | runId=${run.runId}`,
    });
    return { run, cfg, state: st };
  }

  function finishRun({ summary = '', stopReason = 'completed', videosSeen = undefined, commentsPosted = undefined } = {}) {
    const st = readStateRaw();
    const run = st.currentRun;
    const finalSeen = videosSeen !== undefined ? Number(videosSeen) : (run?.videosSeen || 0);
    const finalPosted = commentsPosted !== undefined ? Number(commentsPosted) : (run?.commentsPosted || 0);
    st.currentRun = null;
    st.lastFinishedAt = new Date().toISOString();
    st.lastStopReason = String(stopReason || 'completed');
    st.lastSummary = String(summary || '').slice(0, 300);
    if (stopReason === 'captcha' || stopReason === 'paused_captcha') {
      st.state = 'paused_captcha';
    } else if (stopReason === 'login_required') {
      st.state = 'paused_login';
    } else {
      st.state = 'idle';
    }
    saveState(st);
    store.appendActivity({
      level: st.state === 'paused_captcha' ? 'warn' : 'ok',
      category: 'roam',
      message: `本趟抖音放风已结束（看了 ${finalSeen} 条，发评 ${finalPosted} 条，原因：${st.lastStopReason}）`,
      detail: st.lastSummary,
    });
    return st;
  }

  function recordCaptchaPause(reason = '') {
    const st = readStateRaw();
    st.state = 'paused_captcha';
    st.pendingTrigger = false;
    if (st.currentRun) {
      st.currentRun.stopRequested = true;
    }
    st.lastStopReason = `captcha:${reason || 'verification'}`;
    saveState(st);
    store.appendActivity({
      level: 'warn',
      category: 'roam',
      message: '⚠️ 放风途中检测到抖音验证码，已自动暂停！等你手动划完后继续。',
      detail: String(reason || ''),
    });
    return st;
  }

  function resumeAfterCaptcha(browserStatus) {
    const st = readStateRaw();
    if (browserStatus?.captchaRequired) {
      return { ok: false, state: st, error: '页面上仍然存在验证码弹窗，请先在可见浏览器里划完后再点恢复。' };
    }
    if (st.state === 'paused_captcha' || st.state === 'paused_login') {
      st.state = 'idle';
      st.lastStopReason = 'resumed_by_user';
      saveState(st);
      store.appendActivity({
        level: 'ok',
        category: 'roam',
        message: '主人已完成验证码核验，自动放风已恢复待命状态',
      });
    }
    return { ok: true, state: st };
  }

  function requestStop(reason = 'stopped_by_user') {
    const st = readStateRaw();
    st.pendingTrigger = false;
    st.pendingTriggerAt = null;
    if (st.currentRun) {
      st.currentRun.stopRequested = true;
      st.state = 'stopped';
      st.lastStopReason = reason;
    } else {
      st.state = 'idle';
      st.lastStopReason = reason;
    }
    saveState(st);
    store.appendActivity({
      level: 'warn',
      category: 'roam',
      message: '主人已点击「立刻叫停」，正在收队停止放风',
    });
    return st;
  }

  function recordProgress({
    incrementVideos = 0,
    incrementSkipped = 0,
    incrementLikes = 0,
    incrementFavorites = 0,
    incrementComments = 0,
    incrementShares = 0,
    incrementLexicon = 0,
  } = {}) {
    const st = readStateRaw();
    const run = st.currentRun;
    if (!run) {
      return { active: false, shouldStop: false, reason: '' };
    }
    if (incrementVideos > 0) run.videosSeen = (run.videosSeen || 0) + incrementVideos;
    if (incrementSkipped > 0) run.videosSkipped = (run.videosSkipped || 0) + incrementSkipped;
    if (incrementLikes > 0) run.likesDone = (run.likesDone || 0) + incrementLikes;
    if (incrementFavorites > 0) run.favoritesDone = (run.favoritesDone || 0) + incrementFavorites;
    if (incrementComments > 0) run.commentsPosted = (run.commentsPosted || 0) + incrementComments;
    if (incrementShares > 0) run.sharesDone = (run.sharesDone || 0) + incrementShares;
    if (incrementLexicon > 0) run.lexiconAdded = (run.lexiconAdded || 0) + incrementLexicon;
    saveState(st);

    const remainingSec = Math.max(0, Math.round((Date.parse(run.deadlineAt) - Date.now()) / 1000));
    if (st.state === 'paused_captcha') {
      return { active: true, shouldStop: true, reason: 'paused_captcha', remainingSec, run };
    }
    if (run.stopRequested) {
      return { active: true, shouldStop: true, reason: 'stopped_by_user', remainingSec, run };
    }
    if (remainingSec <= 0) {
      finishRun({ stopReason: 'duration_reached', videosSeen: run.videosSeen, commentsPosted: run.commentsPosted });
      return { active: false, shouldStop: true, reason: 'duration_reached', remainingSec: 0, run };
    }
    if (run.videosSeen >= run.maxVideos) {
      finishRun({ stopReason: 'max_videos_reached', videosSeen: run.videosSeen, commentsPosted: run.commentsPosted });
      return { active: false, shouldStop: true, reason: 'max_videos_reached', remainingSec, run };
    }
    return {
      active: true,
      shouldStop: false,
      reason: '',
      remainingSec,
      commentsLimitReached: run.commentsPosted >= run.maxComments,
      run,
    };
  }

  async function tryWakeViaConversationService(run, cfg) {
    const lsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
    if (!lsAddr || !csrf) {
      return { ok: false, skipped: true, reason: 'no_ls_env' };
    }
    const roam = normalizeRoamConfig(cfg.roam);
    const isBackgroundSocialOnly = Boolean(roam.backgroundSocialOnly && run.triggerSource === 'scheduled');
    const promptText = buildRoamPrompt(run, cfg, {
      personaPrompt: persona?.compilePersonaPrompt?.() || '',
      socialSummary: social?.getSocialSummary?.() || null,
      tastesHint: social?.renderTastesHintBlock?.() || '',
    });
    const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/CreateConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({
        title: isBackgroundSocialOnly ? '抖音后台消息巡检' : `抖音自动放风 (${run.durationMin}m)`,
        model: roam.model || 'flash',
        tags: isBackgroundSocialOnly ? ['douyin-social-patrol', 'automation'] : ['douyin-roam', 'automation'],
        prompt: [{ text: promptText }],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch {}
    if (!res.ok) {
      return { ok: false, status: res.status, error: json?.message || text || `HTTP ${res.status}` };
    }
    const convId = json?.conversation?.id || '';
    const st = readStateRaw();
    if (st.currentRun && st.currentRun.runId === run.runId) {
      st.currentRun.conversationId = convId;
      saveState(st);
    }
    return { ok: true, conversationId: convId };
  }

  async function triggerStartNow() {
    const browserSt = await browser.getBrowserStatus({ refreshDom: true });
    if (browserSt.captchaRequired) {
      recordCaptchaPause(browserSt.captchaReason);
      return {
        ok: false,
        captchaRequired: true,
        error: '当前抖音浏览器有验证码未处理，请先手动划完后再出发！',
      };
    }

    const st = readStateRaw();
    if (st.currentRun && !st.currentRun.stopRequested && Date.now() < Date.parse(st.currentRun.deadlineAt)) {
      return { ok: false, error: '已经有一趟放风正在跑了，请先点「立刻叫停」或等它结束。' };
    }

    if (isLsWakeReady()) {
      const { run, cfg } = startRunRecord({ triggerSource: 'manual_now' });
      const wake = await tryWakeViaConversationService(run, cfg);
      if (wake.ok) {
        return {
          ok: true,
          mode: 'direct_wake',
          run,
          conversationId: wake.conversationId,
          message: `已立刻唤醒猫猫出发逛抖音（最长 ${run.durationMin} 分钟）`,
        };
      }
      // 唤醒失败则退回排队模式
      const cur = readStateRaw();
      cur.currentRun = null;
      cur.state = 'queued';
      cur.pendingTrigger = true;
      cur.pendingTriggerAt = new Date().toISOString();
      cur.lastWakeError = wake.error || 'direct_wake_failed';
      saveState(cur);
      return {
        ok: true,
        mode: 'queued_for_automation',
        message: '已加入「立刻出发」队列，等待 Antigravity 定时自动化领单启动（也可直接在聊天里喊我「现在按控制台计划逛一趟抖音」）。',
        wakeError: wake.error,
      };
    }

    st.state = 'queued';
    st.pendingTrigger = true;
    st.pendingTriggerAt = new Date().toISOString();
    st.lastWakeError = '';
    saveState(st);
    store.appendActivity({
      level: 'info',
      category: 'roam',
      message: '主人点击了「立刻出发」，已排队等待自动放风调度器领单',
    });
    return {
      ok: true,
      mode: 'queued_for_automation',
      message: '已排队待命！开启 Antigravity「抖音猫猫自动放风」定时任务后会自动领单开跑；你也可以直接回聊天跟我说「现在出发逛抖音」。',
    };
  }

  function getStatus(browserStatus = null) {
    const cfg = store.getConfig();
    const roamCfg = normalizeRoamConfig(cfg.roam);
    const st = readStateRaw();
    const decision = evaluateDecision(browserStatus);
    const remainingSec = st.currentRun
      ? Math.max(0, Math.round((Date.parse(st.currentRun.deadlineAt) - Date.now()) / 1000))
      : 0;
    return {
      config: roamCfg,
      runtime: {
        ...st,
        remainingSec,
      },
      decision,
      lsWakeReady: isLsWakeReady(),
    };
  }

  // 当 Web Sidecar 环境内直接具备官方 ConversationService 环境变量时，启用本地 0-Token 定时检查
  const timer = setInterval(async () => {
    try {
      if (!isLsWakeReady()) return;
      const browserSt = await browser.getBrowserStatus({ refreshDom: false });
      const decision = evaluateDecision(browserSt);
      if (!decision.shouldRoam) return;
      const { run, cfg } = startRunRecord({ triggerSource: decision.triggerSource || 'scheduled' });
      const wake = await tryWakeViaConversationService(run, cfg);
      if (!wake.ok) {
        finishRun({ stopReason: `wake_error:${wake.error || 'unknown'}` });
      }
    } catch {}
  }, 60_000);
  timer.unref?.();

  return {
    getStatus,
    evaluateDecision,
    startRunRecord,
    finishRun,
    recordCaptchaPause,
    resumeAfterCaptcha,
    requestStop,
    recordProgress,
    triggerStartNow,
    buildRoamPrompt,
    stopTimer: () => clearInterval(timer),
  };
}
