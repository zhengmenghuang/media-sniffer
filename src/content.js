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
    stopPicker();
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

  // ============= 右键 / 框选：把"我点的是哪个"变成显式信号 =============
  // 打分是启发式猜测，用户点名的元素才是真相。这里只负责采集与上报：
  //   1) contextmenu 捕获阶段记下最后命中的媒体元素（chrome 的 onClicked 拿不到 DOM 元素）
  //   2) picker 模式：悬停高亮 + 点击锁定，处理元素被控制层/遮罩盖住的情况

  const CONTEXT_TARGET_TTL_MS = 10000;
  let lastContextTarget = null;
  let picker = null;

  function isMediaElement(el) {
    const tag = el?.tagName?.toLowerCase();
    return tag === 'video' || tag === 'audio' || tag === 'img' || tag === 'canvas';
  }

  /** 从右键目标向上找媒体元素（播放器控制层通常盖在 <video> 上面） */
  function findMediaFrom(node) {
    let el = node && node.nodeType === 1 ? node : node?.parentElement;
    for (let depth = 0; el && depth < 10; depth++, el = el.parentElement) {
      if (isMediaElement(el)) return el;
    }
    return null;
  }

  /** 坐标兜底：target 是透明遮罩时，用命中栈再找一遍 */
  function findMediaAtPoint(x, y) {
    if (typeof document.elementsFromPoint !== 'function') return null;
    for (const el of document.elementsFromPoint(x, y)) {
      if (isMediaElement(el)) return el;
    }
    return null;
  }

  function guessFilename(el, url) {
    const attr = el.getAttribute?.('download') || el.getAttribute?.('title') || el.getAttribute?.('alt') || '';
    const base = url ? String(url).split('?')[0].split('#')[0].split('/').pop() : '';
    const name = (base && base.length > 2) ? base : attr;
    return String(name || 'media').slice(0, 80);
  }

  function shortName(url) {
    const name = String(url).split('?')[0].split('#')[0].split('/').pop() || String(url);
    return name.length > 28 ? `${name.slice(0, 28)}…` : name;
  }

  function describeMediaElement(el) {
    const tag = el.tagName.toLowerCase();
    const srcs = tag === 'img'
      ? [el.currentSrc, el.src, el.getAttribute('src')]
      : collectSrcs(el);
    const clean = uniqueList(srcs.filter(u => typeof u === 'string' && /^https?:\/\//.test(u)));
    const blob = srcs.some(u => typeof u === 'string' && u.startsWith('blob:'));
    const rect = el.getBoundingClientRect();

    return {
      tag,
      mediaType: tag === 'img' ? 'image' : (tag === 'audio' ? 'audio' : 'video'),
      url: clean[0] || '',
      srcs: clean.slice(0, 5),
      blob,
      playing: (tag === 'video' || tag === 'audio') ? (!el.paused && el.readyState >= 2) : false,
      box: `${Math.round(rect.width)}×${Math.round(rect.height)}`,
      filenameHint: guessFilename(el, clean[0] || ''),
    };
  }

  document.addEventListener('contextmenu', (event) => {
    if (picker) {
      // 框选态下右键 = 取消，顺手压掉浏览器菜单
      event.preventDefault();
      stopPicker();
      return;
    }
    const el = findMediaFrom(event.target) || findMediaAtPoint(event.clientX, event.clientY);
    if (!el) {
      lastContextTarget = { at: Date.now(), url: '' };
      return;
    }
    lastContextTarget = { at: Date.now(), ...describeMediaElement(el) };
  }, true);

  // 页面内轻提示（右键动作在 popup 之外发生，需要就地给反馈）
  let toastHost = null;
  let toastTimer = 0;

  function showPageToast(text) {
    const root = document.body || document.documentElement;
    if (!root || !text) return;
    clearTimeout(toastTimer);
    toastHost?.remove();

    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:50%;bottom:44px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>
      .t{background:rgba(16,18,26,.95);color:#e6e9f0;font:500 12px/1.6 system-ui,-apple-system,sans-serif;
         padding:8px 16px;border-radius:999px;border:1px solid rgba(91,110,245,.55);
         box-shadow:0 6px 24px rgba(0,0,0,.5);max-width:70vw;opacity:0;transform:translateY(6px);
         transition:opacity .18s ease,transform .18s ease;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .t.in{opacity:1;transform:translateY(0)}
    </style><div class="t"></div>`;
    root.appendChild(host);
    toastHost = host;

    const box = shadow.querySelector('.t');
    box.textContent = text;
    void box.offsetWidth;
    box.classList.add('in');

    toastTimer = setTimeout(() => {
      box.classList.remove('in');
      setTimeout(() => {
        host.remove();
        if (toastHost === host) toastHost = null;
      }, 220);
    }, 2200);
  }

  const PICKER_STYLE = `
    .box{position:fixed;pointer-events:none;border:2px solid #5b6ef5;border-radius:4px;
         background:rgba(91,110,245,.16);box-shadow:0 0 0 1px rgba(0,0,0,.45),0 0 24px rgba(91,110,245,.6)}
    .tag{position:fixed;pointer-events:none;transform:translateY(-100%);
         background:#5b6ef5;color:#fff;font:600 11px/1.5 ui-monospace,Consolas,monospace;
         padding:2px 8px;border-radius:4px 4px 4px 0;white-space:nowrap;max-width:76vw;
         overflow:hidden;text-overflow:ellipsis}
    .hint{position:fixed;left:50%;top:16px;transform:translateX(-50%);pointer-events:none;
          background:rgba(16,18,26,.94);color:#e6e9f0;font:500 12px/1.6 system-ui,sans-serif;
          padding:7px 15px;border-radius:999px;border:1px solid rgba(91,110,245,.6);
          box-shadow:0 6px 24px rgba(0,0,0,.5);white-space:nowrap}
    .hint b{color:#8b98ff}
  `;

  function startPicker() {
    if (picker) return;
    const root = document.documentElement || document.body;
    if (!root) return;

    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${PICKER_STYLE}</style>
      <div class="hint">点击要下载的<b>视频 / 音频 / 图片</b> · Esc 取消</div>
      <div class="box" hidden></div>
      <div class="tag" hidden></div>`;
    const box = shadow.querySelector('.box');
    const tag = shadow.querySelector('.tag');
    root.appendChild(host);

    const prevCursor = document.documentElement.style.cursor;
    document.documentElement.style.cursor = 'crosshair';

    const highlight = (el) => {
      if (!el) {
        box.hidden = true;
        tag.hidden = true;
        return;
      }
      const rect = el.getBoundingClientRect();
      box.hidden = false;
      box.style.left = `${rect.left}px`;
      box.style.top = `${rect.top}px`;
      box.style.width = `${rect.width}px`;
      box.style.height = `${rect.height}px`;

      const info = describeMediaElement(el);
      tag.hidden = false;
      tag.style.left = `${Math.max(0, rect.left)}px`;
      tag.style.top = `${Math.max(16, rect.top)}px`;
      const label = info.url ? shortName(info.url) : (info.blob ? 'blob（MSE 播放器）' : '无直链');
      tag.textContent = `${info.tag} · ${info.box} · ${label}`;
    };

    const onMove = (e) => highlight(findMediaFrom(e.target) || findMediaAtPoint(e.clientX, e.clientY));

    const onClick = (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      const el = findMediaFrom(e.target) || findMediaAtPoint(e.clientX, e.clientY);
      const info = el ? describeMediaElement(el) : null;
      stopPicker();
      if (!info) {
        showPageToast('没有选中媒体元素');
        return;
      }
      try {
        chrome.runtime.sendMessage({ action: 'PICKED_TARGET', target: info })
          .catch(err => { if (isExtensionContextError(err)) disableContentScript(); });
      } catch (err) {
        if (isExtensionContextError(err)) disableContentScript();
      }
    };

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        stopPicker();
      }
    };

    const onCtx = (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      stopPicker();
    };

    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('contextmenu', onCtx, true);

    picker = {
      stop: () => {
        document.removeEventListener('mousemove', onMove, true);
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('keydown', onKey, true);
        document.removeEventListener('contextmenu', onCtx, true);
        document.documentElement.style.cursor = prevCursor;
        host.remove();
      },
    };
  }

  function stopPicker() {
    const current = picker;
    picker = null;
    current?.stop();
  }

  async function copyText(text) {
    if (!text) return { ok: false, error: '空内容' };
    try {
      await navigator.clipboard.writeText(text);
      return { ok: true };
    } catch {
      // 页面无焦点 / 非安全上下文时 clipboard API 会被拒，退到选区复制
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
        (document.body || document.documentElement).appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, text.length);
        const ok = document.execCommand('copy');
        ta.remove();
        return ok ? { ok: true } : { ok: false, error: '剪贴板被拒绝' };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    }
  }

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
  const HANDLED_ACTIONS = new Set([
    'RESCAN_DOM', 'INJECT_DOWNLOAD', 'FETCH_BLOB_DOWNLOAD',
    'GET_CONTEXT_TARGET', 'START_PICK', 'COPY_TEXT', 'SHOW_TOAST',
  ]);

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!HANDLED_ACTIONS.has(message.action)) return false;

    if (message.action === 'GET_CONTEXT_TARGET') {
      const target = lastContextTarget;
      const fresh = !!target && (Date.now() - target.at) <= CONTEXT_TARGET_TTL_MS;
      sendResponse({
        ok: !!(fresh && (target.url || target.blob)),
        target: fresh ? target : null,
      });
      return false;
    }

    if (message.action === 'START_PICK') {
      startPicker();
      sendResponse({ ok: true });
      return false;
    }

    if (message.action === 'COPY_TEXT') {
      copyText(message.text || '')
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (message.action === 'SHOW_TOAST') {
      showPageToast(message.text || '');
      sendResponse({ ok: true });
      return false;
    }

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
