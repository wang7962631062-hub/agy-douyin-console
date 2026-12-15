/**
 * 抖音合规可见浏览器桥接模块 (src/douyin-browser.js)
 *
 * 严格遵循方案 A（合规可见浏览器）：
 * - 零签名逆向，绝不伪造 a_bogus / X-Bogus 等私有接口签名；
 * - 零验证码绕过，绝不尝试滑动、点击或破解任何滑块/旋转/点选验证码；
 * - 使用本机已安装的 Edge / Chrome 配合独立持久化 userDataDir (~/.gemini/agy-douyin-console/browser-profile)
 *   或显式配置的 CDP 地址，让用户在真实可见窗口中扫码一次即可长期保活。
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const DOUYIN_HOME = 'https://www.douyin.com/';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function detectLocalBrowserExecutable(preferredChannel = 'auto') {
  const candidatesByChannel = {
    msedge: [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/usr/bin/microsoft-edge',
    ],
    chrome: [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
    ],
  };

  const order = preferredChannel === 'chrome'
    ? ['chrome', 'msedge']
    : ['msedge', 'chrome'];

  for (const ch of order) {
    for (const p of candidatesByChannel[ch]) {
      try {
        if (fs.existsSync(p)) {
          return { channel: ch, executablePath: p };
        }
      } catch {}
    }
  }
  return { channel: preferredChannel === 'chrome' ? 'chrome' : 'msedge', executablePath: '' };
}

export function isAllowedDouyinUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase();
    return h === 'douyin.com' || h.endsWith('.douyin.com') || h === 'iesdouyin.com' || h.endsWith('.iesdouyin.com');
  } catch {
    return false;
  }
}

export function extractVideoIdFromUrl(rawUrl) {
  const s = String(rawUrl || '');
  const mModal = /[?&]modal_id=(\d{10,24})/.exec(s);
  if (mModal) return mModal[1];
  const mVid = /\/video\/(\d{10,24})/.exec(s);
  if (mVid) return mVid[1];
  const mNote = /\/note\/(\d{10,24})/.exec(s);
  if (mNote) return mNote[1];
  return '';
}

export function createDouyinBrowserBridge({ browserProfileDir, store }) {
  let context = null;
  let cdpBrowser = null;
  let activePage = null;
  let launchMode = '';
  let detectedExecutable = '';
  let lastSnapshot = null;
  let gateState = {
    captchaRequired: false,
    captchaReason: '',
    captchaDetectedAt: null,
    loginRequired: false,
    loggedIn: false,
    accountName: '',
    lastCheckedAt: null,
  };

  function isBrowserOpen() {
    if (!context) return false;
    try {
      return context.pages().length > 0;
    } catch {
      return false;
    }
  }

  function pickDouyinPage() {
    if (!context) return null;
    let pages = [];
    try {
      pages = context.pages().filter((p) => !p.isClosed());
    } catch {
      return null;
    }
    if (pages.length === 0) return null;
    if (activePage && !activePage.isClosed()) {
      const u = activePage.url();
      if (isAllowedDouyinUrl(u)) return activePage;
    }
    const dyPage = pages.find((p) => isAllowedDouyinUrl(p.url()));
    activePage = dyPage || pages[0];
    return activePage;
  }

  async function inspectPageGates(page) {
    if (!page || page.isClosed()) {
      gateState = {
        ...gateState,
        captchaRequired: false,
        loginRequired: false,
        loggedIn: false,
        lastCheckedAt: new Date().toISOString(),
      };
      return gateState;
    }

    let domInfo = null;
    try {
      domInfo = await page.evaluate(() => {
        const isVisible = (el) => {
          if (!el) return false;
          const style = window.getComputedStyle(el);
          if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
            return false;
          }
          const rect = el.getBoundingClientRect();
          return rect.width > 12 && rect.height > 12;
        };

        // 1. 严格检测验证码 / 安全验证弹窗（绝不绕过）
        const captchaSelectors = [
          '#captcha_container',
          '.captcha_verify_container',
          '.vc-captcha-verify-container',
          '[id*="captcha"]',
          '[class*="captcha-verify"]',
          '[class*="secsdk-captcha"]',
          'iframe[src*="captcha"]',
          'iframe[src*="verify"]',
          'iframe[src*="secsdk"]',
        ];
        let captchaReason = '';
        for (const sel of captchaSelectors) {
          const els = Array.from(document.querySelectorAll(sel));
          if (els.some(isVisible)) {
            captchaReason = `检测到验证码容器 (${sel})`;
            break;
          }
        }

        const bodyText = (document.body?.innerText || '').slice(0, 6000);
        if (!captchaReason) {
          const captchaKeywords = [
            '请完成下列验证',
            '拖动滑块完成拼图',
            '请拖动滑块',
            '旋转图片完成验证',
            '安全验证',
            '请按顺序点击',
            '验证码验证',
            '完成拼图验证',
          ];
          const hit = captchaKeywords.find((kw) => bodyText.includes(kw));
          if (hit) captchaReason = `页面出现人机验证提示「${hit}」`;
        }

        // 2. 检测登录弹窗与已登录状态
        const loginModalSelectors = [
          '#login-pannel',
          '[class*="login-mask"]',
          '[class*="login-guide"]',
          '[data-e2e="login-modal"]',
        ];
        let loginModalVisible = false;
        for (const sel of loginModalSelectors) {
          const els = Array.from(document.querySelectorAll(sel));
          if (els.some(isVisible)) {
            loginModalVisible = true;
            break;
          }
        }
        if (!loginModalVisible && /扫码登录|验证码登录|登录后即可/.test(bodyText)) {
          const modalCandidates = Array.from(document.querySelectorAll('div[role="dialog"], [class*="modal"], [class*="login"]'));
          loginModalVisible = modalCandidates.some((el) => isVisible(el) && /扫码登录|验证码登录|登录后/.test(el.innerText || ''));
        }

        // 3. 检测登录按钮 vs 用户头像/个人主页入口
        let hasLoginButton = false;
        const headerButtons = Array.from(document.querySelectorAll('header button, header a, [data-e2e="login-button"]'));
        for (const el of headerButtons) {
          if (!isVisible(el)) continue;
          const t = (el.innerText || '').trim();
          if (t === '登录' || t === '登录/注册' || t === '立即登录') {
            hasLoginButton = true;
            break;
          }
        }

        let accountName = '';
        const profileLink = document.querySelector('header a[href*="/user/self"], a[href*="/user/self"], [data-e2e="user-avatar"]');
        if (profileLink && isVisible(profileLink)) {
          const img = profileLink.querySelector('img[alt]');
          accountName = (img?.getAttribute('alt') || profileLink.getAttribute('title') || '').trim();
        }
        const avatarCandidates = Array.from(document.querySelectorAll('header img[alt], [data-e2e="user-info"] img[alt]'));
        if (!accountName) {
          for (const img of avatarCandidates) {
            if (!isVisible(img)) continue;
            const alt = (img.getAttribute('alt') || '').trim();
            if (alt && !/抖音|douyin|logo/i.test(alt)) {
              accountName = alt;
              break;
            }
          }
        }

        const loggedIn = Boolean(!hasLoginButton && (profileLink || accountName || (!loginModalVisible && document.cookie.includes('passport_csrf_token'))));
        return {
          url: window.location.href,
          title: document.title || '',
          captchaRequired: Boolean(captchaReason),
          captchaReason,
          loginModalVisible,
          hasLoginButton,
          loggedIn,
          accountName,
        };
      });
    } catch (err) {
      return {
        ...gateState,
        lastCheckedAt: new Date().toISOString(),
        checkError: err?.message || String(err),
      };
    }

    const prevCaptcha = gateState.captchaRequired;
    const nowIso = new Date().toISOString();
    gateState = {
      captchaRequired: Boolean(domInfo.captchaRequired),
      captchaReason: domInfo.captchaReason || '',
      captchaDetectedAt: domInfo.captchaRequired ? (gateState.captchaDetectedAt || nowIso) : null,
      loginRequired: Boolean(domInfo.loginModalVisible || (!domInfo.loggedIn && domInfo.hasLoginButton)),
      loggedIn: Boolean(domInfo.loggedIn),
      accountName: domInfo.accountName || '',
      lastCheckedAt: nowIso,
      currentUrl: domInfo.url || '',
      pageTitle: domInfo.title || '',
    };

    if (gateState.captchaRequired && !prevCaptcha) {
      store.appendActivity({
        level: 'warn',
        category: 'safety',
        message: '检测到抖音人机验证 / 验证码弹窗，已自动暂停自动化操作',
        detail: gateState.captchaReason,
      });
    } else if (!gateState.captchaRequired && prevCaptcha) {
      store.appendActivity({
        level: 'ok',
        category: 'safety',
        message: '抖音人机验证告警已解除，恢复正常状态',
      });
    }

    return gateState;
  }

  async function launchBrowser({ url = DOUYIN_HOME } = {}) {
    const targetUrl = isAllowedDouyinUrl(url) ? String(url).trim() : DOUYIN_HOME;
    const cfg = store.getConfig();

    if (cfg.forbidExternalBrowser === true || cfg.browserChannel === 'builtin_only') {
      store.appendActivity({
        level: 'warn',
        category: 'safety',
        message: '已拦截持久化浏览器启动：当前配置为仅限内置浏览器模式 (builtin_only)',
      });
      return {
        ok: false,
        forbiddenExternalBrowser: true,
        error: '当前配置为「仅限内置浏览器」(builtin_only / forbidExternalBrowser=true)。如需启用持久化浏览器，请在控制台切换浏览器模式后再试。',
      };
    }

    if (isBrowserOpen()) {
      const page = pickDouyinPage();
      if (page) {
        try { await page.bringToFront(); } catch {}
        if (url && isAllowedDouyinUrl(url) && page.url() !== targetUrl) {
          await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
          await sleep(1200);
        }
        const gates = await inspectPageGates(page);
        return {
          ok: true,
          alreadyOpen: true,
          mode: launchMode,
          executablePath: detectedExecutable,
          profileDir: browserProfileDir,
          url: page.url(),
          ...gates,
        };
      }
    }

    if (cfg.browserChannel === 'cdp' && cfg.cdpUrl) {
      cdpBrowser = await chromium.connectOverCDP(cfg.cdpUrl);
      const contexts = cdpBrowser.contexts();
      context = contexts[0] || await cdpBrowser.newContext({ viewport: null });
      launchMode = 'cdp';
      detectedExecutable = cfg.cdpUrl;
    } else {
      const detected = detectLocalBrowserExecutable(cfg.browserChannel);
      detectedExecutable = detected.executablePath || detected.channel;
      const launchOptions = {
        headless: false,
        viewport: null,
        args: [
          '--start-maximized',
          '--disable-blink-features=AutomationControlled',
        ],
      };
      if (detected.executablePath) {
        launchOptions.executablePath = detected.executablePath;
      } else {
        launchOptions.channel = detected.channel;
      }
      context = await chromium.launchPersistentContext(browserProfileDir, launchOptions);
      launchMode = `persistent:${detected.channel}`;
    }

    context.on('close', () => {
      context = null;
      cdpBrowser = null;
      activePage = null;
      gateState = {
        ...gateState,
        captchaRequired: false,
        loggedIn: false,
        lastCheckedAt: new Date().toISOString(),
      };
      store.appendActivity({
        level: 'info',
        category: 'browser',
        message: '抖音可见浏览器窗口已关闭',
      });
    });

    const pages = context.pages();
    activePage = pages[0] || await context.newPage();
    try { await activePage.bringToFront(); } catch {}

    if (!isAllowedDouyinUrl(activePage.url()) || (url && targetUrl !== activePage.url())) {
      await activePage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
      await sleep(1500);
    }

    const gates = await inspectPageGates(activePage);
    store.appendActivity({
      level: 'ok',
      category: 'browser',
      message: `已启动持久化可见抖音浏览器 (${launchMode})`,
      detail: activePage.url(),
    });

    return {
      ok: true,
      alreadyOpen: false,
      mode: launchMode,
      executablePath: detectedExecutable,
      profileDir: browserProfileDir,
      url: activePage.url(),
      ...gates,
    };
  }

  async function closeBrowser() {
    if (!context && !cdpBrowser) {
      return { ok: true, closed: false, message: '浏览器当前未运行' };
    }
    try {
      if (cdpBrowser) {
        await cdpBrowser.close();
      } else if (context) {
        await context.close();
      }
    } catch {}
    context = null;
    cdpBrowser = null;
    activePage = null;
    return { ok: true, closed: true, message: '已关闭抖音浏览器窗口' };
  }

  async function getBrowserStatus({ refreshDom = false } = {}) {
    const open = isBrowserOpen();
    const page = open ? pickDouyinPage() : null;
    if (open && page && refreshDom) {
      await inspectPageGates(page);
    }
    const cfg = store.getConfig();
    const detected = detectLocalBrowserExecutable(cfg.browserChannel);
    return {
      open,
      mode: launchMode || (cfg.browserChannel === 'cdp' ? 'cdp' : `persistent:${detected.channel}`),
      executablePath: detectedExecutable || detected.executablePath || detected.channel,
      profileDir: browserProfileDir,
      currentUrl: page && !page.isClosed() ? page.url() : '',
      loggedIn: open ? gateState.loggedIn : false,
      accountName: open ? gateState.accountName : '',
      loginRequired: open ? gateState.loginRequired : false,
      captchaRequired: open ? gateState.captchaRequired : false,
      captchaReason: open ? gateState.captchaReason : '',
      captchaDetectedAt: open ? gateState.captchaDetectedAt : null,
      lastCheckedAt: gateState.lastCheckedAt,
      lastVideo: lastSnapshot,
    };
  }

  async function ensureOpenAndCleanPage() {
    if (!isBrowserOpen()) {
      return {
        ok: false,
        browserNotOpen: true,
        error: '抖音可见浏览器尚未启动。请先在控制台点击「启动抖音浏览器」或调用 dy_launch_browser。',
      };
    }
    const page = pickDouyinPage();
    if (!page) {
      return { ok: false, browserNotOpen: true, error: '未找到活动的抖音标签页，请重新启动浏览器。' };
    }
    const gates = await inspectPageGates(page);
    if (gates.captchaRequired) {
      return {
        ok: false,
        captchaRequired: true,
        loginRequired: gates.loginRequired,
        captchaReason: gates.captchaReason,
        error: `检测到抖音人机验证/滑块验证码（${gates.captchaReason}），已自动暂停！请切到可见浏览器窗口手动完成验证后重试。`,
      };
    }
    return { ok: true, page, gates };
  }

  async function readCurrentVideo({ maxComments = 10, openComments = true, harvest = true } = {}) {
    const check = await ensureOpenAndCleanPage();
    if (!check.ok) return check;
    const { page, gates } = check;

    // 如尚未处于抖音域名，先打开首页
    if (!isAllowedDouyinUrl(page.url())) {
      await page.goto(DOUYIN_HOME, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(1500);
      const recheck = await inspectPageGates(page);
      if (recheck.captchaRequired) {
        return {
          ok: false,
          captchaRequired: true,
          captchaReason: recheck.captchaReason,
          error: `检测到抖音人机验证（${recheck.captchaReason}），已暂停。请先在浏览器窗口手动完成验证。`,
        };
      }
    }

    // 尝试展开评论区以读取热评（仅在无验证码时点击可见评论图标）
    if (openComments) {
      try {
        const hasVisibleComments = await page.evaluate(() => {
          const items = document.querySelectorAll('[data-e2e="comment-item"], [class*="comment-item"], [data-e2e="comment-list"]');
          return Array.from(items).some((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 80 && r.height > 20;
          });
        });
        if (!hasVisibleComments) {
          const btn = page.locator('[data-e2e="feed-comment-icon"]').first();
          if (await btn.isVisible({ timeout: 800 }).catch(() => false)) {
            await btn.click({ timeout: 1500 }).catch(() => {});
            await sleep(1000);
          }
        }
      } catch {}
    }

    // 展开评论区后再次检查是否触发了验证码或登录拦阻
    const afterGates = await inspectPageGates(page);
    if (afterGates.captchaRequired) {
      return {
        ok: false,
        captchaRequired: true,
        loginRequired: afterGates.loginRequired,
        captchaReason: afterGates.captchaReason,
        error: `打开评论区时触发了抖音人机验证（${afterGates.captchaReason}），已立即暂停！请在可见浏览器中手动完成验证后重试。`,
      };
    }

    const limitComments = Math.max(1, Math.min(30, Number(maxComments) || 10));
    const extracted = await page.evaluate((maxC) => {
      const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      const isInViewport = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 10 && r.height > 10 && r.bottom > 0 && r.top < window.innerHeight;
      };

      // 选择当前活跃视频卡片（兼容推荐流全屏播放器与详情页）
      const activeSlide = document.querySelector('[data-e2e="feed-active-video"]')
        || document.querySelector('.swiper-slide-active')
        || document.querySelector('[data-e2e="video-detail"]')
        || document.body;

      const pickFirstText = (root, selectors) => {
        for (const sel of selectors) {
          const els = Array.from(root.querySelectorAll(sel));
          for (const el of els) {
            if (!isInViewport(el)) continue;
            const txt = clean(el.innerText);
            if (txt) return txt;
          }
        }
        return '';
      };

      const author = pickFirstText(activeSlide, [
        '[data-e2e="feed-video-nickname"]',
        '[data-e2e="video-author-name"]',
        '.account-name',
        'a[href*="/user/"] span',
      ]) || pickFirstText(document, [
        '[data-e2e="feed-video-nickname"]',
        '[data-e2e="video-author-name"]',
      ]);

      const title = pickFirstText(activeSlide, [
        '[data-e2e="video-desc"]',
        '[data-e2e="detail-video-info"] h1',
        '.video-info-detail',
        'h1',
      ]) || pickFirstText(document, ['[data-e2e="video-desc"]', 'h1']);

      const diggCount = pickFirstText(activeSlide, ['[data-e2e="video-player-digg"] span', '[data-e2e="feed-digg-count"]']);
      const commentCount = pickFirstText(activeSlide, ['[data-e2e="feed-comment-icon"] span', '[data-e2e="video-player-comment"] span']);
      const collectCount = pickFirstText(activeSlide, ['[data-e2e="video-player-collect"] span']);
      const shareCount = pickFirstText(activeSlide, ['[data-e2e="video-player-share"] span']);

      // 尝试解析更精确的视频链接
      let videoUrl = window.location.href;
      const vidAttr = activeSlide.getAttribute?.('data-e2e-vid')
        || activeSlide.querySelector?.('[data-e2e-vid]')?.getAttribute('data-e2e-vid')
        || '';
      if (vidAttr && /^\d{10,24}$/.test(vidAttr) && !videoUrl.includes(vidAttr)) {
        videoUrl = `https://www.douyin.com/video/${vidAttr}`;
      }

      // 提取可见热评
      const comments = [];
      const seenText = new Set();
      const itemSelectors = [
        '[data-e2e="comment-item"]',
        '[data-e2e="comment-list"] > div > div',
      ];
      let nodes = [];
      for (const sel of itemSelectors) {
        const found = Array.from(document.querySelectorAll(sel));
        if (found.length > 0) {
          nodes = found;
          break;
        }
      }

      for (const node of nodes) {
        if (comments.length >= maxC) break;
        const rect = node.getBoundingClientRect();
        if (rect.width < 80 || rect.height < 18) continue;

        const cAuthorEl = node.querySelector('a[href*="/user/"], [data-e2e="comment-user-name"]');
        const cAuthor = clean(cAuthorEl?.innerText || '').replace(/^@/, '');

        // 评论正文：优先找显式内容节点，其次回退段落文本
        let cText = '';
        const textCandidates = Array.from(node.querySelectorAll('p, [data-e2e="comment-text"], span'));
        for (const el of textCandidates) {
          if (cAuthorEl && (cAuthorEl === el || cAuthorEl.contains(el))) continue;
          const t = clean(el.innerText);
          if (t.length >= 2 && t !== cAuthor && !/^(回复|赞|分享|展开\d+条回复|\d+[分钟小时天周月]前|昨天|刚刚|IP属地)/.test(t)) {
            if (t.length > cText.length) cText = t;
          }
        }
        if (!cText || seenText.has(cText)) continue;
        seenText.add(cText);

        let likes = '';
        const likeCandidates = Array.from(node.querySelectorAll('p, span, button'));
        for (const el of likeCandidates) {
          const t = clean(el.innerText);
          if (/^\d+(?:\.\d+)?[wW万kK]?$/.test(t)) {
            likes = t;
            break;
          }
        }

        comments.push({
          author: cAuthor || '抖音网友',
          text: cText.slice(0, 320),
          likes: likes || '0',
        });
      }

      const hashtags = Array.from(title.matchAll(/#([^\s#]{1,24})/g)).map((m) => m[1]).slice(0, 6);

      return {
        url: videoUrl,
        vidAttr,
        pageTitle: clean(document.title),
        title: title || clean(document.title),
        author: author.replace(/^@/, ''),
        stats: {
          likes: diggCount,
          comments: commentCount,
          collects: collectCount,
          shares: shareCount,
        },
        hashtags,
        comments,
      };
    }, limitComments);

    const videoId = extracted.vidAttr || extractVideoIdFromUrl(extracted.url);
    const snapshot = {
      url: extracted.url,
      videoId,
      title: extracted.title,
      author: extracted.author,
      stats: extracted.stats,
      hashtags: extracted.hashtags,
      comments: extracted.comments,
      readAt: new Date().toISOString(),
    };
    lastSnapshot = snapshot;

    let harvestSummary = { added: 0, total: store.listHarvested({ limit: 300 }).length };
    const cfg = store.getConfig();
    if (harvest && cfg.autoHarvestComments && extracted.comments.length > 0) {
      harvestSummary = store.addHarvestedComments(
        extracted.comments.map((c) => ({
          videoUrl: snapshot.url,
          videoId: snapshot.videoId,
          videoTitle: snapshot.title,
          author: snapshot.author,
          commentAuthor: c.author,
          text: c.text,
          likes: c.likes,
          tags: snapshot.hashtags,
        })),
      );
    }

    store.appendActivity({
      level: 'info',
      category: 'browser',
      message: `读取当前抖音视频：${(snapshot.title || '(无标题)').slice(0, 48)}`,
      detail: `作者: ${snapshot.author || '未知'} | 读取热评 ${snapshot.comments.length} 条 | 新采集 ${harvestSummary.added} 条`,
    });

    return {
      ok: true,
      captchaRequired: false,
      loginRequired: afterGates.loginRequired || gates.loginRequired,
      loggedIn: afterGates.loggedIn,
      video: snapshot,
      harvested: harvestSummary,
    };
  }

  async function nextVideo() {
    const check = await ensureOpenAndCleanPage();
    if (!check.ok) return check;
    const { page } = check;

    try { await page.bringToFront(); } catch {}
    // 点击视频居中偏左区域避免焦点留在评论输入框，再按 ArrowDown 切换下一条
    try {
      const nextBtn = page.locator('[data-e2e="video-switch-next-arrow"], .xgplayer-playswitch-next').first();
      if (await nextBtn.isVisible({ timeout: 600 }).catch(() => false)) {
        await nextBtn.click({ timeout: 1500 });
      } else {
        await page.keyboard.press('ArrowDown');
      }
    } catch {
      await page.keyboard.press('ArrowDown').catch(() => {});
    }

    await sleep(1400);
    const gates = await inspectPageGates(page);
    if (gates.captchaRequired) {
      return {
        ok: false,
        captchaRequired: true,
        loginRequired: gates.loginRequired,
        captchaReason: gates.captchaReason,
        error: `切换视频后检测到抖音人机验证（${gates.captchaReason}），已自动暂停！请在浏览器中手动完成验证后重试。`,
      };
    }

    store.appendActivity({
      level: 'info',
      category: 'browser',
      message: '已切换到下一条抖音视频',
    });

    return readCurrentVideo({ maxComments: 8, openComments: false, harvest: false });
  }

  async function searchVideos({ keyword = '', limit = 10 } = {}) {
    const kw = String(keyword || '').trim();
    if (!kw) {
      return { ok: false, error: '请提供搜索关键词 keyword' };
    }
    const check = await ensureOpenAndCleanPage();
    if (!check.ok) return check;
    const { page } = check;

    const searchUrl = `https://www.douyin.com/search/${encodeURIComponent(kw)}?type=video`;
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(2000);

    const gates = await inspectPageGates(page);
    if (gates.captchaRequired) {
      return {
        ok: false,
        captchaRequired: true,
        loginRequired: gates.loginRequired,
        captchaReason: gates.captchaReason,
        error: `搜索「${kw}」时检测到抖音人机验证（${gates.captchaReason}），已自动暂停！请在可见浏览器中手动完成验证后再试。`,
      };
    }

    const maxItems = Math.max(1, Math.min(20, Number(limit) || 10));
    const results = await page.evaluate((maxN) => {
      const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      const out = [];
      const seen = new Set();

      const cards = Array.from(document.querySelectorAll('li[id^="waterfall_item"], [data-e2e="scroll-list"] li, a[href*="/video/"]'));
      for (const el of cards) {
        if (out.length >= maxN) break;
        const link = el.tagName === 'A' ? el : el.querySelector('a[href*="/video/"]');
        const href = link?.getAttribute('href') || '';
        const m = /\/video\/(\d{10,24})/.exec(href);
        const videoId = m ? m[1] : '';
        const url = videoId ? `https://www.douyin.com/video/${videoId}` : (href.startsWith('http') ? href : '');
        if (!url || seen.has(url)) continue;
        seen.add(url);

        const cardText = clean(el.innerText || link?.innerText || '');
        const lines = (el.innerText || '').split('\n').map(clean).filter(Boolean);
        const title = lines.find((l) => l.length >= 4 && !/^\d{2}:\d{2}$/.test(l) && !/^\d+(?:\.\d+)?[wW万]?$/.test(l)) || cardText.slice(0, 100);
        const authorEl = el.querySelector('a[href*="/user/"], [class*="author"]');
        const author = clean(authorEl?.innerText || '').replace(/^@/, '');
        const likes = lines.find((l) => /^\d+(?:\.\d+)?[wW万kK]?$/.test(l)) || '';

        out.push({
          videoId,
          url,
          title: title.slice(0, 140),
          author: author.slice(0, 60),
          likes,
        });
      }
      return out;
    }, maxItems);

    store.appendActivity({
      level: 'info',
      category: 'browser',
      message: `抖音搜索「${kw}」，找到 ${results.length} 条视频结果`,
    });

    return {
      ok: true,
      captchaRequired: false,
      loginRequired: gates.loginRequired,
      keyword: kw,
      searchUrl,
      results,
    };
  }

  let commentPostQueue = Promise.resolve();

  async function postCommentInBrowser({ text = '', imagePath = '', videoUrl = '' } = {}) {
    const run = async () => _postCommentInBrowserImpl({ text, imagePath, videoUrl });
    const next = commentPostQueue.then(run, run);
    commentPostQueue = next.catch(() => {});
    return next;
  }

  async function _postCommentInBrowserImpl({ text = '', imagePath = '', videoUrl = '' } = {}) {
    const commentText = String(text || '').trim();
    const rawImg = String(imagePath || '').trim();
    let resolvedImagePath = '';
    if (rawImg) {
      const candidate = path.resolve(rawImg);
      const ext = path.extname(candidate).toLowerCase();
      if (!['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) {
        return { ok: false, error: `不支持的图片表情包格式：${ext || '无扩展名'}（仅支持 png/jpg/jpeg/webp/gif）` };
      }
      if (!fs.existsSync(candidate)) {
        return { ok: false, error: '指定的图片/表情包文件不存在' };
      }
      const stat = fs.statSync(candidate);
      if (!stat.isFile() || stat.size <= 0 || stat.size > 10 * 1024 * 1024) {
        return { ok: false, error: '图片/表情包文件无效或超过 10MB 上限' };
      }
      resolvedImagePath = candidate;
    }
    if (!commentText && !resolvedImagePath) {
      return { ok: false, error: '评论正文与图片表情包不能同时为空' };
    }
    const check = await ensureOpenAndCleanPage();
    if (!check.ok) return check;
    const { page } = check;

    if (videoUrl) {
      if (!isAllowedDouyinUrl(videoUrl)) {
        return { ok: false, error: '目标视频链接不是合法的抖音域名 URL' };
      }
      if (page.url() !== videoUrl) {
        await page.goto(videoUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await sleep(2400);
      }
    }

    const preGates = await inspectPageGates(page);
    if (preGates.captchaRequired) {
      return {
        ok: false,
        captchaRequired: true,
        captchaReason: preGates.captchaReason,
        error: `发表评论前检测到抖音人机验证（${preGates.captchaReason}），已中止！请先在可见浏览器中手动完成验证。`,
      };
    }
    if (preGates.loginRequired && !preGates.loggedIn) {
      return {
        ok: false,
        loginRequired: true,
        error: '检测到抖音尚未登录或出现登录弹窗，请先在可见浏览器窗口中扫码登录后再试。',
      };
    }

    const editableSelectors = [
      '[data-e2e="comment-input"] [contenteditable="true"]',
      '.comment-input-inner-container [contenteditable="true"]',
      '.public-DraftEditor-content[contenteditable="true"]',
      '.DraftEditor-root [contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]',
      '[contenteditable="true"]',
      'textarea[placeholder*="评论"]',
    ];

    const placeholderSelectors = [
      '[data-e2e="comment-input"]',
      '.comment-input-inner-container',
      '.DraftEditor-root',
      'div:has-text("留下你的精彩评论吧"):not(:has(div:has-text("留下你的精彩评论吧")))',
      'span:has-text("留下你的精彩评论吧")',
      'div:has-text("善语结善缘"):not(:has(div:has-text("善语结善缘")))',
    ];

    const findVisibleLocator = async (selectors, perTimeout = 450) => {
      for (const sel of selectors) {
        const loc = page.locator(sel).first();
        try {
          if (await loc.count() === 0) continue;
          await loc.scrollIntoViewIfNeeded({ timeout: 800 }).catch(() => {});
          if (await loc.isVisible({ timeout: perTimeout })) {
            const box = await loc.boundingBox().catch(() => null);
            if (box && box.width >= 40 && box.height >= 16) {
              return loc;
            }
          }
        } catch {}
      }
      return null;
    };

    const revealCommentArea = async () => {
      const isDetailPage = /\/video\/\d+/.test(page.url());
      if (isDetailPage) {
        // 抖音详情页评论区通常位于播放器下方，先滚动让「全部评论 / 留下你的精彩评论吧」进入视口
        await page.evaluate(() => {
          const anchor = Array.from(document.querySelectorAll('div, span, h2, h3'))
            .find((el) => {
              const t = (el.textContent || '').trim();
              return t === '全部评论' || t === '留下你的精彩评论吧';
            });
          if (anchor) {
            anchor.scrollIntoView({ behavior: 'instant', block: 'center' });
          } else {
            window.scrollBy(0, 650);
          }
        }).catch(() => {});
        await sleep(800);
      } else {
        const commentBtn = page.locator('[data-e2e="feed-comment-icon"]').first();
        if (await commentBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
          await commentBtn.click({ timeout: 1500 }).catch(() => {});
          await sleep(1000);
        }
      }
    };

    try { await page.bringToFront(); } catch {}

    let inputLoc = await findVisibleLocator(editableSelectors, 400);
    if (!inputLoc) {
      await revealCommentArea();
      inputLoc = await findVisibleLocator(editableSelectors, 500);
    }
    if (!inputLoc) {
      // 若评论框处于未聚焦占位状态（例如“留下你的精彩评论吧”），先点击占位区激活编辑器
      const placeholderLoc = await findVisibleLocator(placeholderSelectors, 600);
      if (placeholderLoc) {
        await placeholderLoc.click({ timeout: 2500 }).catch(() => {});
        await sleep(500);
        inputLoc = await findVisibleLocator(editableSelectors, 600) || placeholderLoc;
      }
    }

    const midGates = await inspectPageGates(page);
    if (midGates.captchaRequired) {
      return {
        ok: false,
        captchaRequired: true,
        captchaReason: midGates.captchaReason,
        error: `展开评论框时检测到抖音人机验证（${midGates.captchaReason}），已中止！请手动完成验证。`,
      };
    }

    if (!inputLoc) {
      return {
        ok: false,
        error: '当前页面未找到可见的抖音评论输入框。请确认浏览器正停留在具体视频页面且已展开评论区。',
      };
    }

    await inputLoc.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
    await inputLoc.click({ timeout: 3000 });
    await sleep(350);
    // 若附带图片/表情包，先通过评论区文件选择器上传
    let imageAttached = false;
    if (resolvedImagePath) {
      const fileInputSelectors = [
        '[data-e2e="comment-input"] input[type="file"]',
        '.comment-input-inner-container input[type="file"]',
        'input[type="file"][accept*="image"]',
        'input[type="file"]',
      ];
      for (const sel of fileInputSelectors) {
        const loc = page.locator(sel).first();
        try {
          if (await loc.count() > 0) {
            await loc.setInputFiles(resolvedImagePath, { timeout: 3000 });
            imageAttached = true;
            break;
          }
        } catch {}
      }

      if (!imageAttached) {
        const imageBtnSelectors = [
          '[data-e2e="comment-image-upload"]',
          '.comment-input-inner-container [class*="image"]',
          '.comment-input-inner-container [class*="picture"]',
          '.comment-input-inner-container [class*="upload"]',
          '[data-e2e="comment-input"] [class*="image"]',
        ];
        for (const sel of imageBtnSelectors) {
          const btn = page.locator(sel).first();
          try {
            if (await btn.isVisible({ timeout: 500 })) {
              const [chooser] = await Promise.all([
                page.waitForEvent('filechooser', { timeout: 3000 }),
                btn.click({ timeout: 2000 }),
              ]);
              await chooser.setFiles(resolvedImagePath);
              imageAttached = true;
              break;
            }
          } catch {}
        }
      }

      if (!imageAttached) {
        return {
          ok: false,
          error: '未能找到当前抖音评论区的图片/表情包上传入口（可能该视频关闭了图评或页面未完成展开）',
        };
      }
      await sleep(1400);
    }

    if (commentText) {
      const activeEditable = await findVisibleLocator(editableSelectors, 300);
      if (activeEditable && activeEditable !== inputLoc) {
        await activeEditable.click({ timeout: 1500 }).catch(() => {});
        await sleep(200);
      }
      await page.keyboard.insertText(commentText);
      await sleep(450);
    }

    // 优先点击发送按钮，否则按 Enter
    const sendSelectors = [
      '[data-e2e="comment-submit"]',
      '.comment-input-inner-container span:has-text("发送")',
      'button:has-text("发送")',
      '.comment-input-inner-container [class*="submit"]',
      '.comment-input-inner-container .comment-submit',
    ];
    let clickedSend = false;
    for (const sel of sendSelectors) {
      const btn = page.locator(sel).first();
      if (await btn.isVisible({ timeout: 500 }).catch(() => false)) {
        await btn.click({ timeout: 2000 });
        clickedSend = true;
        break;
      }
    }
    if (!clickedSend) {
      await page.keyboard.press('Enter');
    }

    await sleep(1600);
    const postGates = await inspectPageGates(page);
    if (postGates.captchaRequired) {
      return {
        ok: false,
        captchaRequired: true,
        captchaReason: postGates.captchaReason,
        error: `提交评论后触发了抖音人机验证（${postGates.captchaReason}），评论可能尚未生效。请在浏览器中手动完成验证后确认。`,
      };
    }
    if (postGates.loginRequired && !postGates.loggedIn) {
      return {
        ok: false,
        loginRequired: true,
        error: '提交评论时弹出了抖音登录框，请先在可见浏览器中完成扫码登录。',
      };
    }

    return {
      ok: true,
      posted: true,
      url: page.url(),
      text: commentText,
      imageAttached,
      postedAt: new Date().toISOString(),
    };
  }

  async function interactCurrentVideo(action = 'like') {
    const act = String(action || '').trim().toLowerCase();
    if (act !== 'like' && act !== 'favorite') {
      return { ok: false, error: `不支持的浏览器点赞/收藏动作：${act}` };
    }
    const check = await ensureOpenAndCleanPage();
    if (!check.ok) return check;
    const { page, gates } = check;
    if (gates.loginRequired && !gates.loggedIn) {
      return {
        ok: false,
        loginRequired: true,
        error: '检测到抖音尚未登录，请先在持久化浏览器窗口中扫码后再点赞/收藏。',
      };
    }

    const selectors = act === 'like'
      ? [
        '[data-e2e="feed-active-video"] [data-e2e="video-player-digg"]',
        '.swiper-slide-active [data-e2e="video-player-digg"]',
        '[data-e2e="video-player-digg"]',
      ]
      : [
        '[data-e2e="feed-active-video"] [data-e2e="video-player-collect"]',
        '.swiper-slide-active [data-e2e="video-player-collect"]',
        '[data-e2e="video-player-collect"]',
      ];

    let targetLoc = null;
    for (const sel of selectors) {
      const loc = page.locator(sel).first();
      if (await loc.isVisible({ timeout: 600 }).catch(() => false)) {
        targetLoc = loc;
        break;
      }
    }
    if (!targetLoc) {
      return { ok: false, error: `当前页面未找到可见的${act === 'like' ? '点赞' : '收藏'}按钮` };
    }

    const stateAttr = await targetLoc.getAttribute('data-e2e-state').catch(() => '');
    const alreadyActive = /digged|collected|active|true/i.test(String(stateAttr || ''));
    if (!alreadyActive) {
      await targetLoc.click({ timeout: 2500 });
      await sleep(500);
    }

    const afterGates = await inspectPageGates(page);
    if (afterGates.captchaRequired) {
      return {
        ok: false,
        captchaRequired: true,
        captchaReason: afterGates.captchaReason,
        error: `执行${act === 'like' ? '点赞' : '收藏'}后检测到抖音验证码（${afterGates.captchaReason}），已暂停！请手动划完验证。`,
      };
    }
    return {
      ok: true,
      action: act,
      clicked: !alreadyActive,
      alreadyActive,
      url: page.url(),
    };
  }

  return {
    isBrowserOpen,
    launchBrowser,
    closeBrowser,
    getBrowserStatus,
    readCurrentVideo,
    nextVideo,
    searchVideos,
    interactCurrentVideo,
    postCommentInBrowser,
  };
}
