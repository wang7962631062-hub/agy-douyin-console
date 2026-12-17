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
  let imPage = null;
  let imSendLock = Promise.resolve();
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

  async function ensureRecommendFeedView(page) {
    if (!page || page.isClosed()) return;
    try {
      const curUrl = page.url() || '';
      if (!/\/jingxuan(?:[/?#]|$)/i.test(curUrl)) return;
      const hasPlayer = await page.evaluate(() => Boolean(
        document.querySelector('[data-e2e="feed-active-video"]')
        || document.querySelector('[data-e2e="video-desc"]'),
      )).catch(() => false);
      if (hasPlayer) return;

      // 抖音首页常自动跳转到 /jingxuan 瀑布流，优先点击左侧导航「推荐」进入上下划全屏推荐流
      const clicked = await page.evaluate(() => {
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 8 && r.height > 8 && r.left < 280;
        };
        const navs = Array.from(document.querySelectorAll('a, button, div[role="button"], span, li'));
        for (const el of navs) {
          if (!isVis(el)) continue;
          const txt = (el.innerText || '').trim();
          if (txt === '推荐') {
            el.click();
            return 'nav_recommend';
          }
        }
        const firstCard = document.querySelector('a[href*="/video/"], [data-e2e="scroll-list"] a');
        if (firstCard) {
          firstCard.click();
          return 'first_card';
        }
        return '';
      }).catch(() => '');

      if (clicked) {
        await sleep(1800);
      }
    } catch {}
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
        if (store.getConfig().backgroundWindow !== true) { try { await page.bringToFront(); } catch {} }
        if (url && isAllowedDouyinUrl(url) && page.url() !== targetUrl) {
          await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
          await sleep(1200);
        }
        if (/recommend=1|douyin\.com\/?$/i.test(targetUrl)) {
          await ensureRecommendFeedView(page);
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
      const bgWindow = cfg.backgroundWindow === true;
      const launchOptions = {
        headless: false,
        // 后台窗口模式：真实有头浏览器，但放到屏幕外、不最大化、不抢焦点，避免打扰主人
        viewport: bgWindow ? { width: 1280, height: 780 } : null,
        args: bgWindow
          ? [
            '--window-position=-32000,-32000',
            '--window-size=1280,860',
            '--disable-blink-features=AutomationControlled',
            '--disable-backgrounding-occluded-windows',
            '--disable-renderer-backgrounding',
            '--disable-background-timer-throttling',
          ]
          : [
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
      imPage = null;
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
    if (store.getConfig().backgroundWindow !== true) { try { await activePage.bringToFront(); } catch {} }

    if (!isAllowedDouyinUrl(activePage.url()) || (url && targetUrl !== activePage.url())) {
      await activePage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
      await sleep(1500);
    }
    if (/recommend=1|douyin\.com\/?$/i.test(targetUrl)) {
      await ensureRecommendFeedView(activePage);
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

    // 如果落在了 /jingxuan 瀑布流页，自动切进推荐流全屏播放器
    await ensureRecommendFeedView(page);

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

    if (store.getConfig().backgroundWindow !== true) { try { await page.bringToFront(); } catch {} }

    // 发完评论后焦点常停在评论输入框 / 评论侧栏，方向键会被吞掉导致一直卡在同一条：
    // 先回到推荐流（若停在单条视频页），再让输入框失焦并按 Esc 关掉评论面板。
    try {
      const curUrl = page.url();
      if (/\/video\/\d+/.test(curUrl) && !/recommend=1/.test(curUrl)) {
        await page.goto('https://www.douyin.com/?recommend=1', { waitUntil: 'domcontentloaded', timeout: 30000 });
        await sleep(2500);
      }
      await page.evaluate(() => {
        const a = document.activeElement;
        if (a && a !== document.body && typeof a.blur === 'function') a.blur();
      }).catch(() => {});
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(300);
    } catch {}

    const prevKey = await page.evaluate(() => {
      const el = document.querySelector('[data-e2e="feed-active-video"] [data-e2e="video-desc"], [data-e2e="video-desc"]');
      return (el?.innerText || '').trim().slice(0, 40);
    }).catch(() => '');

    const checkChanged = async () => {
      if (!prevKey) return true;
      const curKey = await page.evaluate(() => {
        const el = document.querySelector('[data-e2e="feed-active-video"] [data-e2e="video-desc"], [data-e2e="video-desc"]');
        return (el?.innerText || '').trim().slice(0, 40);
      }).catch(() => '');
      return Boolean(curKey && curKey !== prevKey);
    };

    try {
      const nextBtn = page.locator('[data-e2e="video-switch-next-arrow"], .xgplayer-playswitch-next').first();
      if (await nextBtn.isVisible({ timeout: 600 }).catch(() => false)) {
        await nextBtn.click({ timeout: 1500 }).catch(() => {});
      } else {
        await page.keyboard.press('ArrowDown');
      }
    } catch {
      await page.keyboard.press('ArrowDown').catch(() => {});
    }
    await sleep(900);

    // 若按钮未触发切换（例如焦点在侧栏），用视口滚轮 + ArrowDown 兜底确保切到下一条
    if (!(await checkChanged())) {
      try {
        await page.mouse.move(380, 380);
        await page.mouse.wheel(0, 500);
        await sleep(500);
        if (!(await checkChanged())) {
          await page.keyboard.press('ArrowDown');
        }
      } catch {}
    }

    await sleep(900);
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

    if (store.getConfig().backgroundWindow !== true) { try { await page.bringToFront(); } catch {} }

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
    // 抖音未点赞时的状态通常是 video-player-no-digged / no-collect，旧正则会把 no-digged 误判成已点赞而从不点击
    const stateStr = String(stateAttr || '');
    const alreadyActive = /digged|collected|active|true/i.test(stateStr) && !/(?:^|[-_\s])(?:no|not|un)[-_]?(?:digg|collect|active)|false/i.test(stateStr);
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

  async function ensureImPage() {
    if (!isBrowserOpen()) {
      const launched = await launchBrowser({ url: 'https://www.douyin.com/user/self' });
      if (!launched.ok) return { ok: false, error: launched.error || '无法启动持久化浏览器' };
    }
    if (!context) return { ok: false, error: '浏览器上下文未就绪' };
    if (imPage && !imPage.isClosed()) {
      const curUrl = imPage.url() || '';
      if (!isAllowedDouyinUrl(curUrl)) {
        await imPage.goto('https://www.douyin.com/user/self', { waitUntil: 'domcontentloaded', timeout: 30000 });
        await sleep(1200);
      }
      return { ok: true, page: imPage };
    }
    imPage = await context.newPage();
    await imPage.goto('https://www.douyin.com/user/self', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await imPage.getByText('私信', { exact: true }).first().waitFor({ state: 'visible', timeout: 9000 }).catch(() => {});
    await sleep(800);
    return { ok: true, page: imPage };
  }

  async function _sendImMessageViaBrowserImpl({
    targetType = 'private',
    targetId = '',
    targetName = '',
    matchText = '',
    text = '',
    imagePath = '',
    useFavoriteSticker = false,
  } = {}) {
    const cleanText = String(text || '').trim();
    const cleanImg = String(imagePath || '').trim();
    if (!cleanText && !cleanImg && !useFavoriteSticker) return { ok: false, error: '消息文本、图片或表情参数不能同时为空' };
    let resolvedImg = '';
    if (cleanImg) {
      resolvedImg = path.resolve(cleanImg);
      const ext = path.extname(resolvedImg).toLowerCase();
      if (!['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext) || !fs.existsSync(resolvedImg)) {
        return { ok: false, error: '待发送图片不存在或格式不支持（仅支持 png/jpg/jpeg/webp/gif）' };
      }
    }

    const ensured = await ensureImPage();
    if (!ensured.ok) return ensured;
    const page = ensured.page;

    const gates = await inspectPageGates(page);
    if (gates.captchaRequired) {
      return { ok: false, captchaRequired: true, error: `消息页面检测到验证码（${gates.captchaReason}），已暂停发送` };
    }
    if (gates.loginRequired && !gates.loggedIn) {
      return { ok: false, loginRequired: true, error: '持久化浏览器尚未登录抖音，无法通过网页发送消息' };
    }

    // 1. 确保顶部「私信」浮层已展开
    const isImOpen = async () => page.evaluate(() => {
      const isVis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 120 && r.height > 120 && r.bottom > 0 && r.top < window.innerHeight;
      };
      const inputs = Array.from(document.querySelectorAll('textarea, [contenteditable="true"], [placeholder*="发送消息"]'));
      if (inputs.some((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 100 && r.height > 18 && (/发送消息|输入/.test(el.getAttribute('placeholder') || '') || el.closest('[class*="im"], [class*="chat"], [class*="message"], [data-e2e*="im"]'));
      })) return true;
      const panels = Array.from(document.querySelectorAll('[class*="im-"], [class*="chat-"], [data-e2e*="im"], [class*="conversation"]'));
      return panels.some((el) => isVis(el) && /私信|全部消息|发送消息|刚刚|分钟前|小时前|昨天/.test(el.innerText || ''));
    }).catch(() => false);

    if (!(await isImOpen())) {
      // 抖音网页版右上角「私信」浮层依赖真实鼠标 hover / click 事件
      let opened = false;
      const entryLocators = [
        page.locator('[data-e2e="im-entry"]').first(),
        page.locator('[data-e2e="top-im-icon"]').first(),
        page.locator('header').getByText('私信', { exact: true }).first(),
        page.getByText('私信', { exact: true }).first(),
      ];
      for (const loc of entryLocators) {
        if (await loc.isVisible({ timeout: 600 }).catch(() => false)) {
          await loc.hover({ timeout: 2000 }).catch(() => {});
          await sleep(450);
          await loc.click({ timeout: 2000 }).catch(() => {});
          await sleep(1400);
          opened = true;
          break;
        }
      }
      if (!opened) {
        return { ok: false, error: '未在抖音页面顶部找到可见的「私信」入口按钮' };
      }
    }

    // 2. 在消息列表中精准匹配目标会话（基于头像 img / 时间戳定位会话行，兼容抖音混淆 class 名）
    const cleanName = String(targetName || '').replace(/^抖音(?:用户|群)_\d+$/, '').trim();
    const cleanHint = String(matchText || '')
      .replace(/\[CQ:[^\]]+\]/g, ' ')
      .replace(/\[分享抖音视频[^\]]*\]/g, '分享')
      .replace(/@[^\s\u2005]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 20);

    const pickRes = await page.evaluate(({ name, hint }) => {
      const isVis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 120 && r.height >= 40 && r.height <= 130 && r.bottom > 0 && r.top < window.innerHeight && r.top >= 50;
      };
      // 抖音私信弹窗使用混淆类名，最稳定特征是：每个会话行内都包含头像 <img>，高度 44~120px，宽度 160~440px，且位于右侧弹窗区域
      const cards = [];
      const seen = new Set();
      const imgs = Array.from(document.querySelectorAll('img'));
      for (const img of imgs) {
        const ir = img.getBoundingClientRect();
        if (ir.width < 24 || ir.width > 72 || ir.height < 24 || ir.height > 72) continue;
        if (ir.top < 60 || ir.bottom > window.innerHeight) continue;
        // 向上找 1~4 层对应的会话行容器
        let cur = img.parentElement;
        for (let depth = 0; depth < 5 && cur; depth += 1) {
          const r = cur.getBoundingClientRect();
          if (r.width >= 170 && r.width <= 460 && r.height >= 44 && r.height <= 120 && r.left > window.innerWidth * 0.35) {
            const txt = (cur.innerText || '').trim();
            if (txt && txt.length >= 2 && txt.length <= 220 && !cur.querySelector('textarea, input, [contenteditable="true"]')) {
              const key = `${Math.round(r.left)}:${Math.round(r.top)}`;
              if (!seen.has(key)) {
                seen.add(key);
                cards.push({ el: cur, txt, top: r.top, left: r.left, area: r.width * r.height });
              }
              break;
            }
          }
          cur = cur.parentElement;
        }
      }
      // 备选：如果侧边有独立列表节点也一并纳入
      if (cards.length === 0) {
        const all = Array.from(document.querySelectorAll('li, div[role="listitem"], div'));
        for (const el of all) {
          if (!isVis(el)) continue;
          const r = el.getBoundingClientRect();
          if (r.width > 460 || r.left < window.innerWidth * 0.35) continue;
          const txt = (el.innerText || '').trim();
          if (!txt || txt.length > 180 || !/刚刚|分钟前|小时前|昨天|\d{1,2}:\d{2}/.test(txt)) continue;
          if (el.querySelector('textarea, input, [contenteditable="true"]')) continue;
          const key = `${Math.round(r.left)}:${Math.round(r.top)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          cards.push({ el, txt, top: r.top, left: r.left, area: r.width * r.height });
        }
      }
      cards.sort((a, b) => a.top - b.top || a.area - b.area);

      const makeHit = (c, matchedBy) => {
        const r = c.el.getBoundingClientRect();
        return {
          ok: true,
          matchedBy,
          preview: c.txt.slice(0, 60),
          x: r.left + Math.min(90, r.width * 0.35),
          y: r.top + r.height / 2,
          cardLeft: r.left,
          cardRight: r.right,
        };
      };

      if (name) {
        // 优先精确匹配首行昵称，避免误命中别人消息正文里提到的词
        const hitFirstLine = cards.find((c) => {
          const firstLine = c.txt.split(/\r?\n/)[0]?.trim() || '';
          return firstLine === name || firstLine.includes(name);
        });
        if (hitFirstLine) return makeHit(hitFirstLine, 'name');
        const hitName = cards.find((c) => c.txt.includes(name));
        if (hitName) return makeHit(hitName, 'name');
      }
      if (hint && hint.length >= 2) {
        const hitHint = cards.find((c) => c.txt.includes(hint));
        if (hitHint) return makeHit(hitHint, 'recent_text');
      }
      // 有明确目标名但列表里完全没找到时，绝不乱点第一条（防止串台发错人！）
      if (name) {
        return { ok: false, count: cards.length, sample: cards.slice(0, 5).map((c) => c.txt.slice(0, 40)) };
      }
      const topConv = cards.find((c) => /刚刚|分钟前|小时前|昨天|\d{1,2}:\d{2}/.test(c.txt)) || cards[0];
      if (topConv) return makeHit(topConv, 'top_recent');
      return { ok: false, count: cards.length, sample: cards.slice(0, 4).map((c) => c.txt.slice(0, 40)) };
    }, { name: cleanName, hint: cleanHint });

    if (!pickRes.ok) {
      return {
        ok: false,
        error: `未在抖音网页私信面板中找到匹配会话（name=${cleanName || '-'}, hint=${cleanHint || '-'}, cards=${pickRes.count || 0}）`,
        sample: pickRes.sample || [],
      };
    }

    // 3. 点击目标会话 -> 找到聊天输入框（确定聊天窗口真实水平范围 [chatLeft, chatRight]）-> 强校验聊天窗口顶部标题必须包含目标昵称（防串台铁律！）
    const findChatInputBox = async () => page.evaluate(() => {
      const pickVisBox = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width < 60 || r.height < 14 || r.bottom <= 0 || r.top >= window.innerHeight) return null;
        return {
          x: r.left + Math.min(r.width / 2, 120),
          y: r.top + r.height / 2,
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          tag: el.tagName,
          w: Math.round(r.width),
          h: Math.round(r.height),
        };
      };
      const editables = Array.from(document.querySelectorAll('div[contenteditable="true"], textarea, [role="textbox"]'))
        .map((el) => ({ el, box: pickVisBox(el) }))
        .filter((x) => x.box && x.box.y > window.innerHeight * 0.4);
      if (editables.length > 0) {
        editables.sort((a, b) => b.box.y - a.box.y || b.box.x - a.box.x);
        return { found: 'editable', ...editables[0].box };
      }
      const allNodes = Array.from(document.querySelectorAll('div, span, p, textarea, input'));
      for (const el of allNodes.reverse()) {
        const ph = (el.getAttribute && (el.getAttribute('placeholder') || el.getAttribute('data-placeholder'))) || '';
        const txt = (el.innerText || '').trim();
        if (ph.includes('发送消息') || txt === '发送消息') {
          const box = pickVisBox(el);
          if (box && box.y > window.innerHeight * 0.4) {
            return { found: 'placeholder_text', ...box };
          }
        }
      }
      return { found: '', url: window.location.href };
    });

    const verifyChatHeaderMatches = async (expectedName, box) => {
      if (!expectedName || !box || !box.found) return { matched: !expectedName, header: '' };
      return page.evaluate(({ name, bLeft, bRight, maxTop, cardLeft, cardRight }) => {
        // 严格把会话列表所在的 X 坐标区间剔除，绝不允许越界扫到会话列表里的名字！
        const listIsOnRight = Number.isFinite(cardLeft) && cardLeft >= bRight - 40;
        const listIsOnLeft = Number.isFinite(cardRight) && cardRight <= bLeft + 40;
        const cLeft = listIsOnLeft ? (cardRight + 8) : Math.max(0, bLeft - 50);
        const cRight = listIsOnRight ? (cardLeft - 8) : (bRight + 120);

        const nodes = Array.from(document.querySelectorAll('div, span, p, a, h1, h2, h3'));
        const headers = [];
        for (const el of nodes) {
          const r = el.getBoundingClientRect();
          if (r.width < 12 || r.height < 12 || r.height > 48) continue;
          if (r.top < 40 || r.top > maxTop) continue;
          // 必须完全落在纯聊天窗口的 X 区间内
          if (r.left < cLeft || r.right > cRight) continue;
          const t = (el.innerText || '').trim();
          if (!t || t.length > 48 || /\r?\n/.test(t)) continue;
          if (/刚刚|分钟前|小时前|昨天|\d{1,2}:\d{2}/.test(t)) continue;
          if (t === name || t.includes(name)) {
            return { matched: true, header: t, bounds: [Math.round(cLeft), Math.round(cRight)] };
          }
          if (headers.length < 6) headers.push(t);
        }
        return { matched: false, header: headers.join(' | '), bounds: [Math.round(cLeft), Math.round(cRight)] };
      }, {
        name: expectedName,
        bLeft: box.left,
        bRight: box.right,
        maxTop: Math.min(260, box.top - 120),
        cardLeft: Number(pickRes.cardLeft),
        cardRight: Number(pickRes.cardRight),
      }).catch(() => ({ matched: false, header: '' }));
    };

    // 先检查当前已经打开的聊天窗口是否恰好就是目标好友（是则免切；不是则确保关掉可能遮挡的浮层再切换）
    let inputBox = await findChatInputBox();
    let headerCheck = inputBox.found ? await verifyChatHeaderMatches(cleanName, inputBox) : { matched: false, header: '' };
    if (!inputBox.found || !headerCheck.matched) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt === 1) {
          // 若第一次点击被表情浮层吃掉，先点一次顶部空白/按 Escape 收起浮层再重点击卡片
          await page.keyboard.press('Escape').catch(() => {});
          await sleep(250);
        }
        if (Number.isFinite(pickRes.x) && Number.isFinite(pickRes.y)) {
          await page.mouse.click(pickRes.x, pickRes.y);
          await sleep(attempt === 0 ? 1000 : 1300);
        }
        inputBox = await findChatInputBox();
        if (inputBox.found) {
          headerCheck = await verifyChatHeaderMatches(cleanName, inputBox);
          if (headerCheck.matched) break;
        }
      }
    }

    if (!inputBox.found) {
      return { ok: false, error: `已点击会话（${pickRes.preview || pickRes.matchedBy}），但未找到聊天窗口内可见的「发送消息」输入框`, debug: { pickRes, inputBox } };
    }
    if (!headerCheck.matched) {
      return {
        ok: false,
        error: `防串台拦截：点击「${cleanName}」3 次后聊天窗口标题仍未切换成功（当前纯聊天区标题：${headerCheck.header || '未检测到'}），已坚决中止发送`,
      };
    }

    const listIsOnRight = Number.isFinite(pickRes.cardLeft) && pickRes.cardLeft >= inputBox.right - 40;
    const listIsOnLeft = Number.isFinite(pickRes.cardRight) && pickRes.cardRight <= inputBox.left + 40;
    const chatMinLeft = listIsOnLeft ? (pickRes.cardRight + 8) : Math.max(0, inputBox.left - 50);
    const chatMaxRight = listIsOnRight ? (pickRes.cardLeft - 8) : (inputBox.right + 160);

    let sentText = '';
    if (cleanText) {
      await page.mouse.click(inputBox.x, inputBox.y);
      await sleep(220);
      sentText = cleanText.replace(/\r?\n+/g, ' ').trim();
      await page.keyboard.insertText(sentText);
      await sleep(260);
      await page.keyboard.press('Enter');
      await sleep(900);

      await page.evaluate(({ iy, minLeft, maxRight }) => {
        const btns = Array.from(document.querySelectorAll('button, [role="button"], span[class*="send"], div[class*="send"], svg'));
        for (const b of btns.reverse()) {
          const r = b.getBoundingClientRect();
          if (r.width < 14 || r.height < 14 || r.left < minLeft || r.right > maxRight) continue;
          if (Math.abs((r.top + r.height / 2) - iy) > 60) continue;
          const t = (b.innerText || b.getAttribute?.('aria-label') || '').trim();
          if (t === '发送') {
            b.click();
            return true;
          }
        }
        return false;
      }, { iy: inputBox.y, minLeft: chatMinLeft, maxRight: chatMaxRight }).catch(() => {});
      await sleep(500);
    }

    let imageSentVia = '';
    if (useFavoriteSticker || resolvedImg) {
      const countChatImgs = async () => page.evaluate(({ minLeft, maxRight, maxBottom }) => {
        return Array.from(document.querySelectorAll('img')).filter((img) => {
          const r = img.getBoundingClientRect();
          return r.left >= minLeft && r.right <= maxRight && r.top >= 80 && r.bottom <= maxBottom && r.width >= 36 && r.height >= 36;
        }).length;
      }, { minLeft: chatMinLeft, maxRight: chatMaxRight, maxBottom: inputBox.top + 10 }).catch(() => 0);

      const beforeImgs = await countChatImgs();

      // 定位输入框同行右侧的 3 个图标按钮：[0]=文件夹传图, [1]=笑脸表情, [2]=红色发送箭头
      const iconBtns = await page.evaluate(({ iy, minLeft, maxRight, iright }) => {
        const cands = [];
        const seen = new Set();
        const els = Array.from(document.querySelectorAll('button, [role="button"], label, span, div, svg'));
        for (const el of els) {
          const r = el.getBoundingClientRect();
          if (r.width < 14 || r.width > 48 || r.height < 14 || r.height > 48) continue;
          if (r.left < minLeft || r.right > maxRight) continue;
          if (Math.abs((r.top + r.height / 2) - iy) > 42) continue;
          if (r.left < iright - 120) continue;
          const key = `${Math.round(r.left / 10)}:${Math.round(r.top / 10)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          cands.push({ x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, tag: el.tagName });
        }
        cands.sort((a, b) => a.left - b.left);
        return cands.slice(0, 4);
      }, { iy: inputBox.y, minLeft: chatMinLeft, maxRight: chatMaxRight, iright: inputBox.right || (inputBox.x + 200) });

      // 优先方式 0：抖音原生「笑脸 😊 → 爱心 ❤️ 收藏表情面板」直发（0 上传、不卡发送中！）
      if (useFavoriteSticker && iconBtns.length >= 2) {
        const emojiBtn = iconBtns.length >= 3 ? iconBtns[iconBtns.length - 2] : iconBtns[1];
        await page.mouse.click(emojiBtn.x, emojiBtn.y);
        await sleep(900);

        // 点击表情面板底部的第 3 个图标标签（爱心 ❤️ 收藏表情）
        const heartTab = await page.evaluate(({ minLeft, maxRight, iTop }) => {
          const tabs = [];
          const seen = new Set();
          const els = Array.from(document.querySelectorAll('button, [role="button"], div, span, svg'));
          for (const el of els) {
            const r = el.getBoundingClientRect();
            if (r.width < 16 || r.width > 64 || r.height < 16 || r.height > 54) continue;
            if (r.left < minLeft || r.right > maxRight) continue;
            // 底部 tab 栏位于输入框正上方 15~90px 处
            if (r.bottom > iTop - 4 || r.top < iTop - 105) continue;
            const key = `${Math.round(r.left / 14)}:${Math.round(r.top / 14)}`;
            if (seen.has(key)) continue;
            seen.add(key);
            tabs.push({ x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left });
          }
          tabs.sort((a, b) => a.left - b.left);
          // 顺序：[双笑脸, 普通表情, 爱心收藏, GIF] -> 第 3 个（索引 2）就是爱心收藏
          return tabs.length >= 3 ? tabs[2] : null;
        }, { minLeft: chatMinLeft, maxRight: chatMaxRight, iTop: inputBox.top }).catch(() => null);

        if (heartTab) {
          await page.mouse.click(heartTab.x, heartTab.y);
          await sleep(850);
        }

        // 从收藏表情面板里挑选一张表情直接点击发出
        const stickerPick = await page.evaluate(({ minLeft, maxRight, iTop }) => {
          const items = [];
          const seen = new Set();
          const imgs = Array.from(document.querySelectorAll('img'));
          for (const img of imgs) {
            const r = img.getBoundingClientRect();
            if (r.width < 32 || r.width > 130 || r.height < 32 || r.height > 130) continue;
            if (r.left < minLeft || r.right > maxRight) continue;
            // 收藏表情网格位于输入框上方 80~420px 的浮层内
            if (r.bottom > iTop - 55 || r.top < iTop - 430) continue;
            const key = `${Math.round(r.left / 12)}:${Math.round(r.top / 12)}`;
            if (seen.has(key)) continue;
            seen.add(key);
            items.push({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
          }
          if (items.length === 0) return null;
          const idx = Math.floor(Math.random() * Math.min(items.length, 10));
          return { ...items[idx], total: items.length, idx };
        }, { minLeft: chatMinLeft, maxRight: chatMaxRight, iTop: inputBox.top }).catch(() => null);

        if (stickerPick) {
          await page.mouse.click(stickerPick.x, stickerPick.y);
          await sleep(700);
          // 发完表情立刻收起表情浮层，避免遮挡后续切换会话点击
          await page.mouse.click(emojiBtn.x, emojiBtn.y).catch(() => {});
          await sleep(400);
          imageSentVia = `favorite_sticker#${stickerPick.idx + 1}/${stickerPick.total}`;
        }
      }

      // 方式 A（本地图片上传兜底）：定位输入框同行右侧的「文件夹/上传图片」图标按钮并拦截 filechooser
      if (!imageSentVia && resolvedImg) {
        for (const btn of iconBtns) {
          try {
            const chooserPromise = page.waitForEvent('filechooser', { timeout: 1400 });
            await page.mouse.click(btn.x, btn.y);
            const chooser = await chooserPromise;
            await chooser.setFiles(resolvedImg);
            imageSentVia = 'chat_filechooser';
            break;
          } catch {}
        }

        if (!imageSentVia) {
          const localInputIdx = await page.evaluate(({ minLeft, maxRight, iy }) => {
            const all = Array.from(document.querySelectorAll('input[type="file"]'));
            for (let i = all.length - 1; i >= 0; i -= 1) {
              const inp = all[i];
              const parent = inp.parentElement;
              if (!parent) continue;
              const r = parent.getBoundingClientRect();
              if (r.left >= minLeft && r.right <= maxRight && Math.abs((r.top + r.height / 2) - iy) < 160) {
                return i;
              }
            }
            return -1;
          }, { minLeft: chatMinLeft, maxRight: chatMaxRight, iy: inputBox.y }).catch(() => -1);

          if (localInputIdx >= 0) {
            try {
              await page.locator('input[type="file"]').nth(localInputIdx).setInputFiles(resolvedImg, { timeout: 3000 });
              imageSentVia = 'chat_local_input';
            } catch {}
          }
        }

        if (!imageSentVia) {
          try {
            await page.mouse.click(inputBox.x, inputBox.y);
            await sleep(180);
            const b64 = fs.readFileSync(resolvedImg).toString('base64');
            const ext = path.extname(resolvedImg).toLowerCase();
            const mimeMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
            const mime = mimeMap[ext] || 'image/png';
            const fname = path.basename(resolvedImg);
            const pasted = await page.evaluate(({ base64, mimeType, fileName }) => {
              const bin = atob(base64);
              const arr = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
              const file = new File([arr], fileName, { type: mimeType });
              const dt = new DataTransfer();
              dt.items.add(file);
              const target = document.activeElement || document.querySelector('div[contenteditable="true"], textarea');
              if (!target) return false;
              const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
              target.dispatchEvent(ev);
              return true;
            }, { base64: b64, mimeType: mime, fileName: fname });
            if (pasted) imageSentVia = 'clipboard_paste';
          } catch {}
        }

        if (!imageSentVia) {
          return { ok: false, error: '未能在私信聊天框内触发图片选择或粘贴', debug: { iconBtns } };
        }

        await sleep(1400);
        const clickedConfirm = await page.evaluate(({ minLeft, maxRight }) => {
          const btns = Array.from(document.querySelectorAll('button, [role="button"], div, span'));
          for (const b of btns.reverse()) {
            const r = b.getBoundingClientRect();
            if (r.width < 28 || r.height < 20 || r.width > 180 || r.height > 60) continue;
            if (r.left < minLeft - 80 || r.right > maxRight + 80) continue;
            const t = (b.innerText || '').trim();
            if (t === '发送' || t === '确定发送' || /^发送\(\d+\)$/.test(t)) {
              b.click();
              return t;
            }
          }
          return '';
        }, { minLeft: chatMinLeft, maxRight: chatMaxRight }).catch(() => '');
        if (!clickedConfirm) {
          if (iconBtns.length > 0) {
            const sendArrow = iconBtns[iconBtns.length - 1];
            await page.mouse.click(sendArrow.x, sendArrow.y).catch(() => {});
            await sleep(450);
          }
          await page.mouse.click(inputBox.x, inputBox.y).catch(() => {});
          await sleep(150);
          await page.keyboard.press('Enter').catch(() => {});
        }
        for (let w = 0; w < 8; w += 1) {
          await sleep(1000);
          const stillSending = await page.evaluate(({ minLeft, maxRight }) => {
            return Array.from(document.querySelectorAll('div, span')).some((el) => {
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0 || r.left < minLeft || r.right > maxRight) return false;
              return (el.innerText || '').trim() === '发送中';
            });
          }, { minLeft: chatMinLeft, maxRight: chatMaxRight }).catch(() => false);
          if (!stillSending && w >= 1) break;
        }

        const afterImgs = await countChatImgs();
        if (afterImgs <= beforeImgs) {
          return {
            ok: false,
            error: `已触发聊天框传图（${imageSentVia}），但未检测到聊天记录区新增图片气泡（before=${beforeImgs}, after=${afterImgs}）`,
            debug: { imageSentVia, clickedConfirm, iconBtns, beforeImgs, afterImgs },
          };
        }
      }
      if (!imageSentVia) {
        return { ok: false, error: '未能在抖音收藏表情面板找到可点击的收藏表情' };
      }
    }

    const postGates = await inspectPageGates(page);
    if (postGates.captchaRequired) {
      return { ok: false, captchaRequired: true, error: `发送私信后触发验证码（${postGates.captchaReason}）` };
    }

    const summaryText = [sentText, imageSentVia ? `[图片:${imageSentVia}]` : ''].filter(Boolean).join(' ');
    store.appendActivity({
      level: 'ok',
      category: 'social',
      message: `已通过持久化 Edge 网页发送${targetType === 'group' ? '群聊' : '私聊'}：${summaryText.slice(0, 48)}`,
      detail: `匹配方式=${pickRes.matchedBy} | 会话=${pickRes.preview || targetName || targetId}`,
    });

    return {
      ok: true,
      sent: true,
      via: 'persistent_browser',
      matchedBy: pickRes.matchedBy,
      preview: pickRes.preview || '',
      text: sentText,
      imageSentVia,
    };
  }

  // ── 点视频下方「分享」按钮，原生分享给好友/群聊（可选「捎句话」附言）──────────
  async function _shareCurrentVideoViaBrowserImpl({ targetType = 'private', targetId = '', targetName = '', videoUrl = '', commentary = '' } = {}) {
    const check = await ensureOpenAndCleanPage();
    if (!check.ok) return check;
    const { page } = check;
    const wantId = String(extractVideoIdFromUrl(String(videoUrl || '')) || '');
    const readActiveVid = () => page.evaluate(() => {
      const a = document.querySelector('[data-e2e="feed-active-video"]');
      return a?.getAttribute('data-e2e-vid') || a?.querySelector('[data-e2e-vid]')?.getAttribute('data-e2e-vid') || '';
    }).catch(() => '');
    const xq = (s) => String(s || '').replace(/"/g, '');
    const panelBtnByName = (name) => page.locator(`xpath=//*[normalize-space(text())="${xq(name)}"]/ancestor::div[.//*[@data-userid]][1]//*[@data-userid]`).first();

    try {
      // 先收起评论框 / 输入焦点，避免悬停分享按钮时被遮挡
      await page.evaluate(() => { const a = document.activeElement; if (a && a !== document.body && typeof a.blur === 'function') a.blur(); }).catch(() => {});
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(300);

      const activeVid = await readActiveVid();
      if (wantId && activeVid && activeVid !== wantId) {
        return { ok: false, error: `当前播放的视频(${activeVid})不是要分享的那条(${wantId})，改走接口分享` };
      }

      let shareBtn = page.locator('[data-e2e="feed-active-video"] [data-e2e="video-player-share"]').first();
      if (!(await shareBtn.isVisible({ timeout: 800 }).catch(() => false))) {
        shareBtn = page.locator('[data-e2e="video-player-share"]').first();
      }
      if (!(await shareBtn.isVisible({ timeout: 800 }).catch(() => false))) {
        return { ok: false, error: '当前页面找不到视频下方的分享按钮' };
      }
      await shareBtn.hover({ timeout: 2000 }).catch(() => {});
      let panelUp = await page.locator('[data-userid]').first().waitFor({ state: 'visible', timeout: 3500 }).then(() => true).catch(() => false);
      if (!panelUp) {
        await shareBtn.click({ timeout: 2000 }).catch(() => {});
        panelUp = await page.locator('[data-userid]').first().waitFor({ state: 'visible', timeout: 3500 }).then(() => true).catch(() => false);
      }
      if (!panelUp) return { ok: false, error: '分享面板没有弹出来' };

      // 定位目标：私聊优先按 userId，其次按昵称/群名；列表里没有就用面板搜索框搜
      let target = null;
      if (targetType !== 'group' && targetId) {
        const byId = page.locator(`[data-userid="${xq(targetId)}"]`).first();
        if (await byId.isVisible({ timeout: 600 }).catch(() => false)) target = byId;
      }
      if (!target && targetName) {
        const byName = panelBtnByName(targetName);
        if (await byName.isVisible({ timeout: 600 }).catch(() => false)) target = byName;
      }
      if (!target && targetName) {
        const search = page.locator('xpath=//*[@data-userid]/ancestor::div[.//input[@placeholder="搜索"]][1]//input[@placeholder="搜索"]').first();
        if (await search.isVisible({ timeout: 800 }).catch(() => false)) {
          await search.fill(String(targetName)).catch(() => {});
          await sleep(1500);
          const byName = panelBtnByName(targetName);
          if (await byName.isVisible({ timeout: 1500 }).catch(() => false)) target = byName;
        }
      }
      if (!target) {
        await page.mouse.move(300, 300).catch(() => {});
        return { ok: false, error: `分享面板里找不到「${targetName || targetId}」` };
      }

      const before = (await target.innerText().catch(() => '')).trim();
      if (before !== '捎句话') {
        await target.click({ timeout: 2500 });
        let changed = false;
        for (let i = 0; i < 12 && !changed; i += 1) {
          await sleep(250);
          const t = (await target.innerText().catch(() => '')).trim();
          const toast = await page.getByText('分享成功', { exact: true }).first().isVisible().catch(() => false);
          changed = t === '捎句话' || toast;
        }
        if (!changed) {
          await page.mouse.move(300, 300).catch(() => {});
          return { ok: false, error: '点了分享但没看到「分享成功」' };
        }
      }

      let commentarySent = false;
      const note = String(commentary || '').trim();
      if (note) {
        await target.click({ timeout: 2500 }).catch(() => {});
        const editor = page.locator('[data-slate-editor="true"][contenteditable="true"]').last();
        if (await editor.isVisible({ timeout: 4000 }).catch(() => false)) {
          await editor.click({ timeout: 2000 }).catch(() => {});
          await page.keyboard.insertText(note.slice(0, 300));
          await sleep(300);
          await page.keyboard.press('Enter');
          await sleep(1200);
          const left = (await editor.innerText().catch(() => '')).replace(/[​\s]/g, '');
          commentarySent = left.length === 0;
        }
        // 关掉右侧聊天框，回到刷视频状态
        await page.keyboard.press('Escape').catch(() => {});
        await sleep(400);
        if (await editor.isVisible({ timeout: 400 }).catch(() => false)) {
          const closeBtn = page.locator('xpath=//*[@data-slate-editor="true"]/ancestor::div[.//*[name()="svg"]][last()]//*[contains(@class,"close") or contains(@class,"Close")]').first();
          await closeBtn.click({ timeout: 1500 }).catch(() => {});
        }
      }
      await page.mouse.move(300, 300).catch(() => {});

      store.appendActivity({
        level: 'ok',
        category: 'share',
        message: `已点分享按钮把视频分享给${targetType === 'group' ? '群聊' : '好友'}「${targetName || targetId}」${note ? (commentarySent ? '，并捎了句话' : '（捎句话没发出去）') : ''}`,
        detail: activeVid ? `https://www.douyin.com/video/${activeVid}` : String(videoUrl || ''),
      });
      return { ok: true, mode: 'browser_button', videoId: activeVid || wantId, commentarySent };
    } catch (e) {
      await page.mouse.move(300, 300).catch(() => {});
      return { ok: false, error: `点分享按钮失败：${e?.message || e}` };
    }
  }

  function shareCurrentVideoViaBrowser(opts = {}) {
    const run = imSendLock.then(() => _shareCurrentVideoViaBrowserImpl(opts));
    imSendLock = run.catch(() => {});
    return run;
  }

  function sendImMessageViaBrowser(opts = {}) {
    const run = imSendLock.then(() => _sendImMessageViaBrowserImpl(opts));
    imSendLock = run.catch(() => {});
    return run;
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
    sendImMessageViaBrowser,
    shareCurrentVideoViaBrowser,
  };
}
