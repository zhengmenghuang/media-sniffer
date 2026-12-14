/**
 * Media Sniffer - Content Script
 * 扫描 DOM 中的 <video> <audio> <img> <source> <track> 标签
 * 并通过 MutationObserver 持续监听新增媒体元素
 * 新增：YouTube 专用嗅探（解析 ytInitialPlayerResponse）
 */

(function () {
  'use strict';

  if (window.__MEDIA_SNIFFER_CONTENT_LOADED__) {
    return;
  }
  window.__MEDIA_SNIFFER_CONTENT_LOADED__ = true;

  let extensionContextValid = true;
  let observer = null;

  const TAG_TYPE_MAP = {
    video: 'video',
    audio: 'audio',
    img: 'image',
    source: 'video',
  };

  function getMimeFromElement(el) {
    return el.getAttribute('type') || '';
  }

  function collectFromElement(el) {
    const tag = el.tagName.toLowerCase();
    const src = el.src || el.currentSrc || el.getAttribute('src') || '';
    const dataSrc = el.getAttribute('data-src') || el.getAttribute('data-original') || '';

    const results = [];

    const addUrl = (url, tagType, mime) => {
      if (!url || !url.startsWith('http')) return;
      results.push({ url, tagType, mimeType: mime });
    };

    if (tag === 'video' || tag === 'audio') {
      const tagType = TAG_TYPE_MAP[tag];
      addUrl(src, tagType, '');
      addUrl(dataSrc, tagType, '');
      el.querySelectorAll('source').forEach(s => {
        addUrl(s.src, tagType, getMimeFromElement(s));
      });
    } else if (tag === 'img') {
      addUrl(src, 'image', '');
      addUrl(dataSrc, 'image', '');
      const srcset = el.getAttribute('srcset') || '';
      srcset.split(',').forEach(part => {
        const url = part.trim().split(/\s+/)[0];
        addUrl(url, 'image', '');
      });
    } else if (tag === 'source') {
      const parentTag = el.parentElement?.tagName?.toLowerCase() || '';
      const tagType = parentTag === 'video' ? 'video' : (parentTag === 'audio' ? 'audio' : 'video');
      addUrl(src, tagType, getMimeFromElement(el));
    }

    return results;
  }

  function scanDOM() {
    const selectors = 'video, audio, img, source';
    const elements = document.querySelectorAll(selectors);
    const resources = [];
    elements.forEach(el => {
      resources.push(...collectFromElement(el));
    });

    // 扫描 CSS background-image（仅第一层）
    document.querySelectorAll('[style*="url("]').forEach(el => {
      const style = el.getAttribute('style') || '';
      const matches = style.matchAll(/url\(['"]?(https?:\/\/[^'")\s]+)['"]?\)/g);
      for (const m of matches) {
        resources.push({ url: m[1], tagType: 'image', mimeType: '' });
      }
    });

    return resources;
  }

  // ============= YouTube 专用嗅探 =============

  function parseYouTubePlayerResponse() {
    try {
      // 从页面 script 标签中提取 ytInitialPlayerResponse
      const scripts = document.querySelectorAll('script');
      let raw = '';
      for (const s of scripts) {
        const t = s.textContent || '';
        if (t.includes('ytInitialPlayerResponse')) {
          // 用正则提取 JSON 对象
          const m = t.match(/ytInitialPlayerResponse\s*=\s*(\{[\s\S]*?\});/);
          if (m) { raw = m[1]; break; }
        }
      }
      if (!raw) return [];

      const data = JSON.parse(raw);
      const streamingData = data?.streamingData;
      if (!streamingData) return [];

      const urls = [];

      // 提取 DASH 格式中的 URL
      const formats = streamingData.formats || [];
      const adaptive = streamingData.adaptiveFormats || [];

      for (const fmt of [...formats, ...adaptive]) {
        if (fmt?.url && fmt.url.startsWith('http')) {
          urls.push({ url: fmt.url, tagType: 'video', mimeType: fmt.mimeType || 'video/mp4' });
        }
        // cipher 格式需要签名解码，这里先跳过，避免生成不可用链接
      }

      return urls;
    } catch (e) {
      return [];
    }
  }

  function tryYouTubeSniff() {
    if (!extensionContextValid) return Promise.resolve(0);
    if (!window.location.hostname.includes('youtube.com')) return Promise.resolve(0);
    const resources = parseYouTubePlayerResponse();
    if (resources.length > 0) {
      return reportResources(resources).then(() => resources.length);
    }
    return Promise.resolve(0);
  }

  // ============= 上报 =============

  function isExtensionContextError(error) {
    return String(error?.message || error).includes('Extension context invalidated');
  }

  function disableContentScript() {
    extensionContextValid = false;
    observer?.disconnect();
    clearTimeout(tryYouTubeSniff._timer);
    clearTimeout(playbackTimer);
  }

  function reportResources(resources) {
    if (!extensionContextValid || resources.length === 0) return Promise.resolve();
    try {
      return chrome.runtime.sendMessage({ action: 'DOM_RESOURCES', resources }).catch((error) => {
        if (isExtensionContextError(error)) disableContentScript();
      });
    } catch (error) {
      if (isExtensionContextError(error)) disableContentScript();
      return Promise.resolve();
    }
  }

  // 页面加载完成后扫描 + YouTube 嗅探
  function onPageReady() {
    if (!extensionContextValid) return;
    reportResources(scanDOM());
    tryYouTubeSniff();
    reportPlayback(true);
  }

  // ============= 播放上下文采集（识别"当前正在播放"） =============
  // 只靠网络嗅探分不清"正在看"和"下一个预加载"，这里提供 DOM 侧的真相：
  //   1) 哪个 <video> 正在播 + 占屏面积 + 是否全屏/画中画
  //   2) 它的真实 src（含 blob:，MSE 播放器会落到 blob 上）
  //   3) 哪些媒体元素是"不可见但已加载"→ 大概率是预加载

  const PLAYBACK_TICK_MS = 1000;
  const PLAYBACK_IDLE_TICK_MS = 5000;
  let playbackTimer = null;
  let lastPlaybackSignature = '';

  function isPlayableUrl(url) {
    return typeof url === 'string' && /^(https?:|blob:|data:)/.test(url);
  }

  function collectSrcs(el) {
    const out = [];
    const push = (u) => {
      if (isPlayableUrl(u) && !out.includes(u)) out.push(u);
    };
    push(el.currentSrc);
    push(el.src);
    try {
      el.querySelectorAll('source').forEach(s => push(s.src));
    } catch {}
    return out;
  }

  /**
   * 给一个媒体元素算"主角分"：正在播 > 全屏 > 画中画 > 占屏面积
   */
  function measureElement(el) {
    const rect = el.getBoundingClientRect();
    const visW = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
    const visH = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
    const visibleArea = visW * visH;
    const boxArea = Math.max(0, rect.width) * Math.max(0, rect.height);

    const playing = !el.paused && !el.ended && el.readyState >= 2;
    const fsEl = document.fullscreenElement;
    const isFullscreen = !!fsEl && (fsEl === el || (typeof fsEl.contains === 'function' && fsEl.contains(el)));
    const isPip = document.pictureInPictureElement === el;

    let score = visibleArea / 2000;               // 面积归一（1000×600 ≈ 300 分）
    if (playing) score += 600;                    // 在播 → 主角候选
    if (isFullscreen) score += 6000;              // 全屏几乎必然是目标
    if (isPip) score += 3000;
    if (boxArea > 0 && visibleArea === 0) score -= 500;   // 完全在视口外
    if (el.muted && visibleArea < 60000) score -= 150;    // 小面积静音：背景/广告位
    if (el.currentTime > 0) score += 50;
    if (el.duration && el.currentTime >= el.duration - 0.4) score -= 300; // 已播完

    return { rect, visibleArea, boxArea, playing, isFullscreen, isPip, score };
  }

  function collectPlaybackState() {
    const media = Array.from(document.querySelectorAll('video, audio'));
    const preloadSrcs = [];

    // <link rel="preload" as="video|audio"> 也是明确的预取信号
    document.querySelectorAll('link[rel="preload"][as="video"], link[rel="preload"][as="audio"], link[rel="prefetch"][as="video"]')
      .forEach(link => {
        const href = link.href;
        if (isPlayableUrl(href) && preloadSrcs.length < 40) preloadSrcs.push(href);
      });

    let best = null;

    for (const el of media) {
      const m = measureElement(el);
      const srcs = collectSrcs(el);

      // 不可见 + 未播放 + 有 src → 预加载候选（抖音/推荐流的隐藏 video 常这样）
      if (!m.playing && m.visibleArea < 1 && srcs.length) {
        srcs.slice(0, 4).forEach(u => { if (preloadSrcs.length < 40) preloadSrcs.push(u); });
      }

      if (!best || m.score > best.measure.score) {
        best = { el, measure: m, srcs };
      }
    }

    if (!best) {
      return {
        playing: false, srcs: [], preloadSrcs: uniqueList(preloadSrcs),
        blob: false, currentTime: 0, duration: 0,
        fullscreen: false, pip: false, score: 0,
      };
    }

    const { el, measure, srcs } = best;
    const playing = measure.playing && measure.score > 0;

    return {
      playing,
      srcs: playing ? srcs : [],
      preloadSrcs: uniqueList(preloadSrcs.filter(u => !playing || !srcs.includes(u))),
      blob: srcs.some(u => u.startsWith('blob:')),
      currentTime: Number(el.currentTime) || 0,
      duration: Number(el.duration) || 0,
      fullscreen: measure.isFullscreen,
      pip: measure.isPip,
      score: Math.round(measure.score),
      pageTitle: (document.title || '').slice(0, 80),
    };
  }

  function uniqueList(list) {
    return Array.from(new Set(list.filter(Boolean))).slice(0, 40);
  }

  function reportPlayback(force = false) {
    if (!extensionContextValid) return null;
    const state = collectPlaybackState();

    // 签名去重：不播放时只在关键信息变化时上报；播放中需要每秒心跳刷新保鲜期
    const signature = [
      state.playing ? 1 : 0,
      state.srcs.join(','),
      Math.floor(state.currentTime / 5),
      state.preloadSrcs.length,
      state.fullscreen ? 1 : 0,
      state.pip ? 1 : 0,
    ].join('|');

    if (!force && signature === lastPlaybackSignature && !state.playing) return state;
    lastPlaybackSignature = signature;

    try {
      chrome.runtime.sendMessage({ action: 'PLAYBACK_STATE', ...state })
        .catch((error) => { if (isExtensionContextError(error)) disableContentScript(); });
    } catch (error) {
      if (isExtensionContextError(error)) disableContentScript();
    }
    return state;
  }

  function schedulePlaybackTick(delay = PLAYBACK_TICK_MS) {
    clearTimeout(playbackTimer);
    playbackTimer = setTimeout(function tick() {
      if (!extensionContextValid) return;
      const state = reportPlayback();
      playbackTimer = setTimeout(tick, (state && state.playing) ? PLAYBACK_TICK_MS : PLAYBACK_IDLE_TICK_MS);
    }, delay);
  }

  // 播放/暂停等关键事件立即上报，避免最多 1s 的判定延迟
  ['play', 'playing', 'pause', 'ended', 'emptied', 'loadedmetadata', 'seeking', 'fullscreenchange', 'enterpictureinpicture', 'leavepictureinpicture']
    .forEach(evt => {
      document.addEventListener(evt, () => reportPlayback(true), true);
    });

  // ============= 注入式下载（绕过防盗链）==============

  function getDownloadRoot() {
    return document.body || document.documentElement;
  }

  function waitForDownloadRoot(timeoutMs = 5000) {
    const root = getDownloadRoot();
    if (root) return Promise.resolve(root);

    return new Promise((resolve, reject) => {
      let done = false;
      let mutationObserver = null;
      let rafId = 0;
      const cleanup = () => {
        done = true;
        clearTimeout(timer);
        if (rafId) cancelAnimationFrame(rafId);
        mutationObserver?.disconnect();
      };
      const checkRoot = () => {
        if (done) return;
        const nextRoot = getDownloadRoot();
        if (!nextRoot) return false;
        cleanup();
        resolve(nextRoot);
        return true;
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('页面 DOM 尚未就绪，无法注入下载'));
      }, timeoutMs);
      mutationObserver = new MutationObserver(checkRoot);
      if (document.documentElement) {
        mutationObserver.observe(document.documentElement, { childList: true, subtree: true });
      }
      const tick = () => {
        if (!checkRoot()) rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    });
  }

  function isSameOriginDownloadUrl(url) {
    try {
      const u = new URL(url, location.href);
      return u.protocol === 'blob:' || u.protocol === 'data:' || u.origin === location.origin;
    } catch {
      return false;
    }
  }

  /**
   * 在页面上下文中创建 <a download> 标签触发下载
   * 这样浏览器会自动携带页面的 Referer 和 Cookie
   */
  async function injectDownload(url, filename) {
    const root = await waitForDownloadRoot();
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || '';
    a.rel = 'noopener';
    a.style.display = 'none';
    root.appendChild(a);
    a.click();

    return new Promise((resolve) => {
      setTimeout(() => {
        a.remove();
        resolve({
          ok: true,
          triggered: true,
          verified: isSameOriginDownloadUrl(url),
          warning: isSameOriginDownloadUrl(url) ? '' : '跨域链接无法确认浏览器是否接受 download 属性'
        });
      }, 300);
    });
  }

  /**
   * 通过 fetch + blob 方式下载（对无 download 支持的场景兜底）
   */
  async function fetchBlobDownload(url, filename) {
    let blobUrl = '';
    let a = null;
    try {
      const root = await waitForDownloadRoot();
      const resp = await fetch(url, { mode: 'cors', credentials: 'include' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      blobUrl = URL.createObjectURL(blob);
      a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename || 'media';
      a.style.display = 'none';
      root.appendChild(a);
      a.click();
      setTimeout(() => {
        a?.remove();
        URL.revokeObjectURL(blobUrl);
      }, 1000);
      return { ok: true, triggered: true, verified: true };
    } catch (e) {
      a?.remove();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      return { ok: false, error: e.message };
    }
  }

  // ============= 消息监听 =============
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action !== 'RESCAN_DOM' && message.action !== 'INJECT_DOWNLOAD' && message.action !== 'FETCH_BLOB_DOWNLOAD') return false;

    if (message.action === 'RESCAN_DOM') {
      const resources = scanDOM();
      reportPlayback(true);
      reportResources(resources)
        .then(() => tryYouTubeSniff())
        .then((youtubeCount) => {
          sendResponse({ ok: true, count: resources.length + youtubeCount });
        })
        .catch(() => {
          sendResponse({ ok: false, count: resources.length });
        });
      return true;
    }

    if (message.action === 'INJECT_DOWNLOAD') {
      injectDownload(message.url, message.filename)
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (message.action === 'FETCH_BLOB_DOWNLOAD') {
      fetchBlobDownload(message.url, message.filename)
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ ok: false, error: err.message }));
      return true;
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onPageReady);
  } else {
    onPageReady();
  }

  // MutationObserver 持续监听新增节点
  observer = new MutationObserver((mutations) => {
    if (!extensionContextValid) return;
    const newResources = [];
    let hasNewScript = false;

    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue;
        const tag = node.tagName?.toLowerCase();
        if (['video', 'audio', 'img', 'source'].includes(tag)) {
          newResources.push(...collectFromElement(node));
        }
        // 子元素
        node.querySelectorAll?.('video, audio, img, source')?.forEach(el => {
          newResources.push(...collectFromElement(el));
        });
        // 检测 YouTube 动态插入的 script（数据更新）
        if (tag === 'script') hasNewScript = true;
      }
    }

    if (newResources.length > 0) reportResources(newResources);

    // YouTube SPA：检测 script 变化，重新嗅探
    if (hasNewScript && window.location.hostname.includes('youtube.com')) {
      clearTimeout(tryYouTubeSniff._timer);
      tryYouTubeSniff._timer = setTimeout(tryYouTubeSniff, 500);
    }
  });

  observer.observe(document.documentElement, { childList: true, subtree: true });

  // 监听 YouTube SPA 导航（yt-navigate 事件）
  if (window.location.hostname.includes('youtube.com')) {
    document.addEventListener('yt-navigate-finish', () => {
      setTimeout(onPageReady, 800);
    });
  }

  // 启动播放状态轮询（播放中 1s / 空闲 5s）
  schedulePlaybackTick();
})();
