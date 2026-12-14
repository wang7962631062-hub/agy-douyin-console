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
  window: '09:00-23:30',
  intervalMin: 60,
  durationMin: 10,
  maxVideosPerRun: 12,
  maxCommentsPerRun: 4,
  useMemes: true,
  keywords: [],
  skipKeywords: ['直播', '带货', '小黄车', '广告'],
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
    window: windowStr,
    intervalMin: clampInt(src.intervalMin, DEFAULT_ROAM_CONFIG.intervalMin, 5, 1440),
    durationMin: clampInt(src.durationMin, DEFAULT_ROAM_CONFIG.durationMin, 1, 120),
    maxVideosPerRun: clampInt(src.maxVideosPerRun, DEFAULT_ROAM_CONFIG.maxVideosPerRun, 1, 60),
    maxCommentsPerRun: clampInt(src.maxCommentsPerRun, DEFAULT_ROAM_CONFIG.maxCommentsPerRun, 0, 30),
    useMemes: src.useMemes !== false,
    keywords: parseTagList(src.keywords, DEFAULT_ROAM_CONFIG.keywords),
    skipKeywords: parseTagList(src.skipKeywords, DEFAULT_ROAM_CONFIG.skipKeywords),
    model: validModels.has(modelRaw) ? modelRaw : DEFAULT_ROAM_CONFIG.model,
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

export function buildRoamPrompt(run, cfg) {
  const roam = normalizeRoamConfig(cfg?.roam);
  const kwNote = roam.keywords.length > 0
    ? `兴趣关键词（可顺手搜 1 个或直接逛推荐流）：${roam.keywords.join('、')}`
    : '默认直接逛抖音推荐流 / 精选页即可';
  const skipNote = roam.skipKeywords.length > 0
    ? `遇到以下类型直接划走跳过：${roam.skipKeywords.join('、')}`
    : '遇到无聊广告或直播直接跳过';
  const memeRule = roam.useMemes
    ? '图文双修：遇到画面感极强、纯文字反而啰嗦的视频时，可用 image-generator 现搓一张无字、写实抽象、死扣视频具体元素的梗图保存到 ~/.gemini/agy-douyin-console/memes/ 后，通过 dy_post_comment(imagePath=...) 发纯图评或配极短一句。'
    : '本趟以精短文字评论为主。';

  return [
    `【抖音猫猫自动放风任务 · runId=${run.runId} · 严格仅限 Antigravity 内置浏览器】`,
    `⚠️ 最高禁令：严禁启动任何外置浏览器（绝不可调用 dy_launch_browser，也绝不可用命令行/脚本打开 Edge 或 Chrome）。一切抖音浏览、看热评、发文字评论、发图片表情包，一律只通过 Antigravity 内置的 browser 子 Agent（Model="flash"）完成！`,
    `请先读取说人话技能（如已安装 ~/.gemini/config/plugins/gemini-cat-persona/skills/shuo-ren-hua/SKILL.md 或工作区内的 shuo-ren-hua 技能），严格遵循「同题换维跟团」「冷启动零预告」「吞掉最后20%」，绝不写 AI 客服腔、破折号、弯引号或评委腔。`,
    `本趟预算：最多逛 ${run.durationMin} 分钟（截止时间 ${run.deadlineAt}）、最多刷 ${run.maxVideos} 条视频、最多发表 ${run.maxComments} 条评论（两条评论之间至少间隔 ${cfg.minIntervalSec} 秒，并非每个视频都要回，只挑真有梗、热评母题明确的视频出手，没感觉直接划下一条）。`,
    kwNote,
    skipNote,
    memeRule.replace('通过 dy_post_comment(imagePath=...) 发纯图评', '先将生成的梗图暂存到本对话 <Artifact Directory Path>/browser_sandbox/uploads/<filename> 并交由内置 browser 子 Agent 上传发纯图评'),
    `执行步骤：`,
    `1. 立即调用 invoke_subagent(TypeName="browser", Model="flash", Role="Douyin Roam Browser", Prompt=...) 在 Antigravity 内置浏览器中打开 https://www.douyin.com/?recommend=1 （或 https://www.douyin.com/jingxuan ）。`,
    `2. 若内置浏览器出现登录二维码或滑块/旋转验证码，绝不绕过或破解，立刻停止浏览并汇报需要主人手动在内置浏览器窗格中处理。`,
    `3. 若已登录且无验证码，在内置浏览器中逐条看视频与热评：跳过无聊/广告/直播视频，只挑最有梗的几条（不超过 ${run.maxComments} 条）直接在内置浏览器评论框里发表高质量评论（图文双修、间隔 >= ${cfg.minIntervalSec} 秒）。`,
    `4. 每次浏览间隙可调用 dy_status 核对主人是否在控制台点了叫停；一旦时间到达 ${run.deadlineAt}、刷满 ${run.maxVideos} 条、发满 ${run.maxComments} 条或主人叫停，立刻停止并总结本趟见闻（若工具列表有 dy_roam_finish 则顺手调用收队）。`,
  ].join('\n');
}

export function createRoamManager({ stateDir, store, browser }) {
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

    if (browserStatus?.captchaRequired || st.state === 'paused_captcha') {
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
      useMemes: roam.useMemes,
      videosSeen: 0,
      commentsPosted: 0,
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

  function recordProgress({ incrementVideos = 0, incrementComments = 0 } = {}) {
    const st = readStateRaw();
    const run = st.currentRun;
    if (!run) {
      return { active: false, shouldStop: false, reason: '' };
    }
    if (incrementVideos > 0) run.videosSeen = (run.videosSeen || 0) + incrementVideos;
    if (incrementComments > 0) run.commentsPosted = (run.commentsPosted || 0) + incrementComments;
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
    const promptText = buildRoamPrompt(run, cfg);
    const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/CreateConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({
        title: `抖音自动放风 (${run.durationMin}m)`,
        model: roam.model || 'flash',
        tags: ['douyin-roam', 'automation'],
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
