/**
 * Media Sniffer - Background Service Worker
 * 负责拦截网络请求，嗅探媒体资源
 */

// ======= 资源类型识别规则 =======
const RULES = {
  video: {
    mimeTypes: [
      'video/mp4', 'video/webm', 'video/ogg', 'video/mpeg',
      'video/quicktime', 'video/x-flv', 'video/x-msvideo',
      'video/3gpp', 'video/x-ms-wmv',
      // DASH / HLS / streaming
      'application/dash+xml',
      'application/x-shockwave-flash',
      'video/mp2t',
      'video/iso.segment',
      'video/mp4.segment'
    ],
    extensions: ['.mp4', '.webm', '.ogv', '.mpeg', '.mpg', '.mov',
      '.flv', '.avi', '.3gp', '.wmv', '.mkv', '.ts', '.m2ts',
      // DASH segments
      '.m4s', '.m4f', '.m4v',
      // HLS segments
      '.ts', '.m2ts',
      // YouTube / streaming
      '.f4v', '.f4f', '.ismv', '.isma'
    ]
  },
  audio: {
    mimeTypes: [
      'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/aac',
      'audio/flac', 'audio/mp4', 'audio/webm', 'audio/x-ms-wma'
    ],
    extensions: ['.mp3', '.ogg', '.wav', '.aac', '.flac', '.m4a', '.wma', '.opus']
  },
  image: {
    mimeTypes: [
      'image/jpeg', 'image/png', 'image/gif', 'image/webp',
      'image/svg+xml', 'image/bmp', 'image/tiff', 'image/avif'
    ],
    extensions: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg',
      '.bmp', '.tiff', '.tif', '.avif', '.ico']
  },
  m3u8: {
    mimeTypes: [
      'application/vnd.apple.mpegurl',
      'application/x-mpegurl',
      'audio/mpegurl',
      'audio/x-mpegurl',
      'application/x-mpegurl'
    ],
    extensions: ['.m3u8', '.m3u']
  }
};

// webRequest 请求类型中属于媒体的（详见 Chrome docs: webRequest RequestFilter）
const MEDIA_REQUEST_TYPES = new Set(['media', 'xmlhttprequest']);

// ======= MIME → 文件扩展名映射（用于下载时补后缀）=======
const MIME_TO_EXT = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/ogg': '.ogv',
  'video/mpeg': '.mpeg',
  'video/quicktime': '.mov',
  'video/x-flv': '.flv',
  'video/x-msvideo': '.avi',
  'video/3gpp': '.3gp',
  'video/x-ms-wmv': '.wmv',
  'video/mp2t': '.ts',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'audio/mp4': '.m4a',
  'audio/webm': '.weba',
  'audio/x-ms-wma': '.wma',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/avif': '.avif',
  'application/vnd.apple.mpegurl': '.m3u8',
  'application/x-mpegurl': '.m3u8',
  'application/dash+xml': '.mpd',
  'application/octet-stream': '.mp4',  // 兜底：流式视频归为 mp4
};

/**
 * 根据 MIME type 和资源类型推断合适的文件扩展名
 */
function inferExtension(url, mimeType, resourceType) {
  const mime = (mimeType || '').toLowerCase().split(';')[0].trim();
  if (MIME_TO_EXT[mime]) return MIME_TO_EXT[mime];

  // 从 URL path 提取已有扩展名
  try {
    const path = new URL(url).pathname.toLowerCase();
    const dotExt = path.includes('.') ? path.substring(path.lastIndexOf('.')) : '';
    if (['.mp4','.webm','.mov','.avi','.flv','.mkv','.ts','.m2ts','.m4s',
         '.mp3','.ogg','.wav','.aac','.flac','.m4a','.opus',
         '.jpg','.jpeg','.png','.gif','.webp','.svg','.bmp','.avif','.ico'].includes(dotExt)) {
      return dotExt;
    }
  } catch {}

  // 兜底：按资源类型给默认扩展名
  const typeExt = { video: '.mp4', audio: '.mp3', image: '.jpg', m3u8: '.m3u8' };
  return typeExt[resourceType] || '.bin';
}

/**
 * 确保文件名带正确的扩展名（如果没有的话）
 */
function ensureExtension(filename, url, mimeType, resourceType) {
  const ext = inferExtension(url, mimeType, resourceType);
  if (!filename.toLowerCase().endsWith(ext)) {
    return filename + ext;
  }
  return filename;
}
// ======= end extension helper =======

// ======= 资源存储 key: tabId → Map<url, ResourceItem> =======
const resourceStore = new Map();

// ================= 播放上下文追踪 =================
// 痛点：纯网络嗅探无法区分"正在播放"和"预加载/下一页"。
// 方案：content script 上报 DOM 播放状态 → 与网络请求时间线做交叉打分。

const playbackFrames = new Map(); // tabId -> Map<frameId, PlaybackState>

// 活跃度时间窗
const ACTIVITY = {
  HOT_MS: 5000,        // 5s 内仍有请求 → 正在拉流
  WARM_MS: 60000,      // 1min 内 → 近期活跃（可能是缓冲池）
  STALE_MS: 20000,     // 播放中却 20s 无请求 → 已缓完/预加载
  FRESH_MS: 6000,      // 播放状态的保鲜期（content 每秒心跳）
};

function setPlaybackState(tabId, frameId, state) {
  if (!playbackFrames.has(tabId)) playbackFrames.set(tabId, new Map());
  playbackFrames.get(tabId).set(frameId, state);
}

// ================= 用户显式指定（右键菜单 / 框选） =================
// 打分是"猜"，右键是"问"。用户点名的那个资源，置信度高于任何启发式信号，
// 所以在打分体系里给它一个压倒性的权重，而不是另起一条渲染链路。

const PIN_TTL_MS = 5 * 60 * 1000;
const pins = new Map(); // tabId -> { url, ts, source, label }

function setPin(tabId, url, source, label) {
  if (!tabId || tabId < 0 || !url) return null;
  const pin = { url, ts: Date.now(), source: source || 'context', label: label || '' };
  pins.set(tabId, pin);
  return pin;
}

function getPin(tabId) {
  const pin = pins.get(tabId);
  if (!pin) return null;
  if (Date.now() - pin.ts > PIN_TTL_MS) {
    pins.delete(tabId);
    return null;
  }
  return pin;
}

function clearPin(tabId) {
  pins.delete(tabId);
}

/**
 * 宽松匹配：媒体 URL 常有签名 query，用户拿到的是带参完整地址，
 * 网络层存的可能已被 mergeResource 换成长度更全的另一条，用前缀双向兜住。
 */
function matchesPin(itemUrl, pin) {
  if (!itemUrl || !pin || !pin.url) return false;
  if (itemUrl === pin.url) return true;
  if (pin.url.length >= 24 && itemUrl.startsWith(pin.url)) return true;
  if (itemUrl.length >= 24 && pin.url.startsWith(itemUrl)) return true;
  return false;
}

function isPinned(item, pin) {
  return matchesPin(item.url, pin);
}

/**
 * 合并同一 tab 内所有 frame 的播放状态，取"最像主角"的那一个
 * （iframe 播放器场景：主文档和 iframe 各报一份，取分高的）
 */
function getPlayback(tabId) {
  const frames = playbackFrames.get(tabId);
  if (!frames || frames.size === 0) {
    return { playing: false, srcs: [], preloadSrcs: [], updatedAt: 0, score: 0 };
  }
  let best = null;
  const preloadSrcs = new Set();
  for (const state of frames.values()) {
    (state.preloadSrcs || []).forEach(u => preloadSrcs.add(u));
    if (!best || (state.score || 0) > (best.score || 0)) best = state;
  }
  return { ...best, preloadSrcs: Array.from(preloadSrcs).slice(0, 60) };
}

function isPlaybackFresh(pb) {
  return !!pb && !!pb.playing && (Date.now() - (pb.updatedAt || 0)) < ACTIVITY.FRESH_MS;
}

function isBlobUrl(url) {
  return typeof url === 'string' && url.startsWith('blob:');
}

function pushHit(item, now) {
  if (!item.hitLog) item.hitLog = [];
  item.hitLog.push(now);
  if (item.hitLog.length > 12) item.hitLog.splice(0, item.hitLog.length - 12);
  const cutoff = now - 60000;
  item.hitsInLastMin = item.hitLog.filter(t => t >= cutoff).length;
}

/**
 * 活跃度分桶：hot（正在拉流）/ warm（近期）/ idle（陈旧）
 */
/**
 * 是否就是页面里正在播放的那个媒体元素（currentSrc / src 命中）
 */
function isPlaybackTarget(item, pb) {
  if (!item || !pb) return false;
  const srcs = pb.srcs || [];
  return srcs.some(s => s && (s === item.url || item.url.startsWith(s)));
}

function getActivityBucket(item, pb, now) {
  const last = item.lastSeen || item.timestamp || 0;
  const age = now - last;
  if (isPlaybackFresh(pb)) {
    // 正在播的那个元素，文件往往早就下完了（短片段 / 已缓存），
    // 没有新请求不代表它不活跃 —— 它就是你要找的东西
    if (isPlaybackTarget(item, pb)) return 'hot';
    if (age <= ACTIVITY.HOT_MS) return 'hot';
  }
  if (age <= ACTIVITY.WARM_MS) return 'warm';
  return 'idle';
}

/**
 * 核心：给资源打分。分越高越可能是"你正在看的那一个"
 */
function scoreResource(item, pb, now, pin) {
  const playing = isPlaybackFresh(pb);
  const isTarget = isPlaybackTarget(item, pb);
  const age = now - (item.lastSeen || item.timestamp || 0);
  let score = 0;

  // 0) 用户显式指定：右键点过 / 框选过的那一条，直接压过一切启发式信号
  if (pin && isPinned(item, pin)) score += 2000;
  // 1) DOM 精确命中：正在播放的 <video> 的 currentSrc / src
  if (isTarget) {
    score += 1000;
  }
  // 2) 播放期间持续有新请求（分片流 / Range 请求的特征）
  if (playing && age <= ACTIVITY.HOT_MS) score += 220;
  else if (playing && age <= ACTIVITY.WARM_MS) score += 90;
  // 3) 请求频次：正在播放的流会不停产生分片请求
  const hits = item.hitsInLastMin || 0;
  if (hits >= 2) score += Math.min(36, hits * 6);
  // 4) 播放期间被请求过
  if (playing && item.duringPlayback) score += 60;
  // 5) 主播放列表通常就是目标
  if (item.type === 'm3u8') score += 40;
  // 6) 明确被判为预加载（不可见的 video / link[rel=preload]）→ 重罚
  //    即便它恰好在播放期间被请求，也应该沉到列表底部
  if (pb && pb.preloadSrcs && pb.preloadSrcs.some(u => u === item.url)) score -= 350;
  // 7) 播放中却长时间没有新请求 → 已缓冲完成或是预取
  //    但"就是正在播的那个"不适用：短片段/已缓存时它本来就不会再发请求
  if (!isTarget && playing && age > ACTIVITY.STALE_MS) score -= 80;
  // 8) 页面播放中，从来没在播放期间出现过 → 更像预加载
  if (!isTarget && playing && !item.duringPlayback && age > ACTIVITY.HOT_MS) score -= 40;
  // 9) 长时间无任何动静
  if (!playing && age > 120000) score -= 60;
  // 10) 体积（同分时大文件优先）
  score += Math.min(20, Math.log10((item.size || 0) + 10) * 4);

  return Math.round(score);
}

function decorateOne(item, pb, now, pin) {
  const t = now || Date.now();
  const preload = !!(pb && pb.preloadSrcs && pb.preloadSrcs.some(u => u === item.url));
  const pinned = isPinned(item, pin);
  return {
    ...item,
    preload,
    pinned,
    score: scoreResource(item, pb, t, pin),
    bucket: getActivityBucket(item, pb, t),
    ageSec: Math.max(0, Math.round((t - (item.lastSeen || item.timestamp || 0)) / 1000)),
  };
}

function decorateAll(tabId, items) {
  const pb = getPlayback(tabId);
  const pin = getPin(tabId);
  const now = Date.now();
  return items
    .map(item => decorateOne(item, pb, now, pin))
    .sort((a, b) => (b.score - a.score) || ((b.size || 0) - (a.size || 0)));
}

/**
 * 当前播放目标：播放中时取打分最高的媒体资源
 */
function getActiveStream(tabId) {
  const map = resourceStore.get(tabId);
  if (!map) return null;
  const pb = getPlayback(tabId);
  const pin = getPin(tabId);
  const now = Date.now();
  const playing = isPlaybackFresh(pb);
  let best = null;
  let hotCount = 0;

  for (const item of map.values()) {
    if (item.type !== 'video' && item.type !== 'audio' && item.type !== 'm3u8') continue;
    const bucket = getActivityBucket(item, pb, now);
    if (bucket === 'hot') hotCount++;
    const score = scoreResource(item, pb, now, pin);
    if (!best || score > best.score) {
      best = {
        url: item.url,
        filename: item.filename,
        type: item.type,
        size: item.size || 0,
        mimeType: item.mimeType || '',
        score,
        bucket,
        pinned: isPinned(item, pin),
        hits: item.hits || 1,
        ageSec: Math.max(0, Math.round((now - (item.lastSeen || item.timestamp || 0)) / 1000)),
        blob: isBlobUrl(item.url),
      };
    }
  }

  if (!best || !playing) hotCount = 0;
  return { best, hotCount, playing };
}

/**
 * 容量控制：单 tab 最多保留 MAX_ITEMS，优先淘汰陈旧且低活跃的
 */
const MAX_ITEMS_PER_TAB = 1500;
function pruneTab(tabResources) {
  if (tabResources.size <= MAX_ITEMS_PER_TAB) return;
  const sorted = Array.from(tabResources.entries())
    .sort((a, b) => (a[1].lastSeen || a[1].timestamp || 0) - (b[1].lastSeen || b[1].timestamp || 0));
  const removeCount = tabResources.size - MAX_ITEMS_PER_TAB + 200;
  for (let i = 0; i < removeCount && i < sorted.length; i++) {
    const [key, item] = sorted[i];
    if (item.duringPlayback && Date.now() - (item.lastSeen || 0) < ACTIVITY.WARM_MS) continue;
    tabResources.delete(key);
  }
}

function broadcastPlayback(tabId) {
  const pb = getPlayback(tabId);
  const active = getActiveStream(tabId);
  const pin = getPin(tabId);
  chrome.runtime.sendMessage({
    action: 'PLAYBACK_UPDATE',
    tabId,
    playback: {
      playing: isPlaybackFresh(pb),
      blob: !!pb.blob,
      currentTime: pb.currentTime || 0,
      duration: pb.duration || 0,
      fullscreen: !!pb.fullscreen,
      pip: !!pb.pip,
      srcs: (pb.srcs || []).slice(0, 5),
      pageTitle: pb.pageTitle || '',
    },
    stream: active ? active.best : null,
    hotCount: active ? active.hotCount : 0,
    pin: pin ? { url: pin.url, source: pin.source, label: pin.label } : null,
  }).catch(() => {});
}

/**
 * 从 URL 提取纯路径（去掉 query/hash）用于扩展名判断
 */
function getUrlPath(url) {
  try {
    return new URL(url).pathname.toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

/**
 * 判断资源类型
 * @param {string} url
 * @param {string} mimeType
 * @param {string} [reqType] - webRequest details.type
 * @returns {'video'|'audio'|'image'|'m3u8'|null}
 */
function detectType(url, mimeType, reqType) {
  const mime = (mimeType || '').toLowerCase().split(';')[0].trim();
  const path = getUrlPath(url);
  const urlLower = url.toLowerCase();

  // 1) 精确 MIME 匹配（最高优先级）
  for (const [type, rule] of Object.entries(RULES)) {
    if (mime && rule.mimeTypes.some(m => mime.startsWith(m.toLowerCase()))) return type;
    if (rule.extensions.some(ext => path.endsWith(ext))) return type;
  }

  // 2) webRequest 请求类型为 media → 很可能是视频/音频
  if (reqType === 'media') {
    // 用 URL 关键词进一步判断
    if (/\.(m4s|m4f|mp4|webm|mkv|avi|flv|mov|ts|m2ts|f4v)(\?|$)/.test(urlLower)) return 'video';
    if (/\.(mp3|ogg|wav|aac|flac|m4a|opus)(\?|$)/.test(urlLower)) return 'audio';
    // 无法判断扩展名时默认归为 video（媒体请求大概率是视频）
    return 'video';
  }

  // 3) application/octet-stream：通过 URL 关键词判断是否为视频分片
  if (mime === 'application/octet-stream' || mime === 'binary/octet-stream') {
    // YouTube / 通用 streaming 分片特征
    if (/videoplayback|m4s|m4f|segment|init\.mp4|frag/.test(urlLower)) return 'video';
    if (/\.(m4s|m4f|ts|m2ts|ismv)(\?|$)/.test(urlLower)) return 'video';
  }

  return null;
}

/**
 * 提取文件名
 */
function getFilename(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    const last = parts[parts.length - 1] || 'media';
    // 去掉参数
    return last.split('?')[0] || 'media';
  } catch {
    return 'media';
  }
}

/**
 * 生成资源去重 key。
 * 图片常见同一资源携带 cache/signature/size query，完整 URL 去重会导致列表重复。
 */
function getResourceKey(url, type) {
  try {
    const u = new URL(url);
    u.hash = '';
    if (type === 'image') {
      const parts = u.pathname.split('/').filter(Boolean);
      const last = parts[parts.length - 1] || '';
      const stableName = /^[a-z0-9_-]+(\.[a-z0-9]+)?$/i.test(last);
      const hasImageExt = /\.(jpg|jpeg|png|gif|webp|svg|bmp|tiff|tif|avif|ico)$/i.test(last);
      const genericName = /^(image|img|photo|avatar|media|download|file|preview|thumbnail|thumb)$/i.test(last);
      const stablePath = parts.length > 1 && stableName && !genericName;
      if (stablePath || hasImageExt) {
        u.search = '';
      }
    }
    return `${type}:${u.origin}${u.pathname}${u.search}`;
  } catch {
    return `${type}:${url}`;
  }
}

/**
 * 保存资源到 store —— 同时维护"活跃度"统计（命中次数 / 最近请求时间 / 播放期间命中）
 */
function saveResource(tabId, url, type, mimeType, size) {
  if (!resourceStore.has(tabId)) {
    resourceStore.set(tabId, new Map());
  }
  const tabResources = resourceStore.get(tabId);
  const key = getResourceKey(url, type);
  const now = Date.now();
  const pb = getPlayback(tabId);
  const pin = getPin(tabId);
  const playing = isPlaybackFresh(pb);

  const existing = tabResources.get(key);
  if (existing) {
    existing.lastSeen = now;
    existing.hits = (existing.hits || 1) + 1;
    if (!existing.mimeType && mimeType) existing.mimeType = mimeType;
    if ((size || 0) > (existing.size || 0)) {
      existing.size = size;
      existing.url = url;
      existing.filename = getFilename(url);
    }
    if (playing) {
      existing.duringPlayback = true;
      existing.playingHits = (existing.playingHits || 0) + 1;
      existing.playbackAt = now;
    }
    pushHit(existing, now);
    chrome.runtime.sendMessage({ action: 'RESOURCE_UPDATED', tabId, item: decorateOne(existing, pb, now, pin) }).catch(() => {});
    return;
  }

  const item = {
    url,
    type,
    mimeType: mimeType || '',
    filename: getFilename(url),
    size: size || 0,
    timestamp: now,
    key,
    hits: 1,
    lastSeen: now,
    duringPlayback: playing,
    playingHits: playing ? 1 : 0,
    playbackAt: playing ? now : 0,
    hitLog: [now],
    hitsInLastMin: 1,
  };

  tabResources.set(key, item);
  pruneTab(tabResources);

  // 通知 popup（如果打开）
  chrome.runtime.sendMessage({ action: 'NEW_RESOURCE', tabId, item: decorateOne(item, pb, now, pin) }).catch(() => {});
}

// ======= 监听 webRequest =======
/**
 * 过滤"看着像媒体、其实不是"的响应
 *
 * - favicon 每个页面都请求一次，对下载毫无用处
 * - 服务器拿 text/html / json 回话，说明 URL 后缀在骗人（404 错误页、跳转壳、
 *   防盗链拦截页）。例外：m3u8 播放列表常被当成 text/plain 返回
 */
function isFalsePositive(url, mimeType, resourceType) {
  const path = getUrlPath(url);
  if (path === 'favicon.ico' || path.endsWith('/favicon.ico')) return true;

  const mime = (mimeType || '').toLowerCase().split(';')[0].trim();
  if (!mime) return false;
  if (resourceType === 'm3u8' || /mpegurl|vnd\.apple/.test(mime)) return false;
  if (/^(text\/html|text\/xml|application\/(json|xml))/.test(mime)) return true;
  return false;
}

chrome.webRequest.onResponseStarted.addListener(
  (details) => {
    const { tabId, url, responseHeaders, type: reqType, statusCode } = details;
    if (tabId < 0) return; // 忽略扩展自身请求

    // 跳过 chrome-extension:// 等
    if (!url.startsWith('http://') && !url.startsWith('https://')) return;

    // 4xx/5xx 响应体是错误页，不是资源本身
    if (typeof statusCode === 'number' && statusCode >= 400) return;

    let mimeType = '';
    let contentLength = 0;

    if (responseHeaders) {
      for (const h of responseHeaders) {
        const name = h.name.toLowerCase();
        if (name === 'content-type') mimeType = h.value || '';
        if (name === 'content-length') contentLength = parseInt(h.value) || 0;
      }
    }

    const resourceType = detectType(url, mimeType, reqType);
    if (!resourceType) return;
    if (isFalsePositive(url, mimeType, resourceType)) return;

    saveResource(tabId, url, resourceType, mimeType, contentLength);
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders', 'extraHeaders']
);

// ======= 监听 content script 上报的 DOM 媒体资源 / 播放状态 =======
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // content script 上报播放状态（每秒心跳）：用来给网络资源做活跃度打分
  if (message.action === 'PLAYBACK_STATE' && sender.tab) {
    const tabId = sender.tab.id;
    const frameId = sender.frameId ?? 0;
    setPlaybackState(tabId, frameId, {
      playing: !!message.playing,
      srcs: Array.isArray(message.srcs) ? message.srcs.filter(Boolean).slice(0, 20) : [],
      preloadSrcs: Array.isArray(message.preloadSrcs) ? message.preloadSrcs.filter(Boolean).slice(0, 40) : [],
      blob: !!message.blob,
      currentTime: Number(message.currentTime) || 0,
      duration: Number(message.duration) || 0,
      fullscreen: !!message.fullscreen,
      pip: !!message.pip,
      pageTitle: message.pageTitle || '',
      score: Number(message.score) || 0,
      updatedAt: Date.now(),
    });
    broadcastPlayback(tabId);
    sendResponse?.({ ok: true });
    return false;
  }

  // 框选模式（picker）选中的元素：锁定为当前 tab 的目标资源
  if (message.action === 'PICKED_TARGET' && sender.tab) {
    handlePickedTarget(sender.tab.id, sender.frameId ?? 0, message.target || {}).catch(() => {});
    sendResponse?.({ ok: true });
    return false;
  }

  // popup 的「🎯 框选」按钮：向所有 frame 转发，覆盖 iframe 内播放器
  if (message.action === 'START_PICK_ALL') {
    relayPickAll(message.tabId)
      .then(delivered => sendResponse({ ok: delivered > 0, delivered }))
      .catch(() => sendResponse({ ok: false, delivered: 0 }));
    return true;
  }

  if (message.action === 'GET_PIN') {
    const pin = getPin(message.tabId);
    sendResponse({ pin });
    return false;
  }  if (message.action === 'CLEAR_PIN') {
    clearPin(message.tabId);
    broadcastPlayback(message.tabId);
    sendResponse({ ok: true });
    return false;
  }

  if (message.action === 'DOM_RESOURCES' && sender.tab) {
    const tabId = sender.tab.id;
    for (const item of (message.resources || [])) {
      const type = detectType(item.url, item.mimeType);
      if (type) {
        saveResource(tabId, item.url, type, item.mimeType, 0);
      } else if (item.tagType) {
        // 由 tag 类型直接给出
        saveResource(tabId, item.url, item.tagType, item.mimeType, 0);
      }
    }
    sendResponse?.({ ok: true });
    return false;
  }

  if (message.action === 'GET_RESOURCES') {
    const tabId = message.tabId;
    const map = resourceStore.get(tabId);
    sendResponse(map ? decorateAll(tabId, Array.from(map.values())) : []);
    return false;
  }

  // 播放上下文 + 当前活跃流（popup 轮询）
  if (message.action === 'GET_PLAYBACK') {
    const tabId = message.tabId;
    const pb = getPlayback(tabId);
    const active = getActiveStream(tabId);
    const pin = getPin(tabId);
    sendResponse({
      playback: {
        playing: isPlaybackFresh(pb),
        blob: !!pb.blob,
        currentTime: pb.currentTime || 0,
        duration: pb.duration || 0,
        fullscreen: !!pb.fullscreen,
        pip: !!pb.pip,
        srcs: (pb.srcs || []).slice(0, 5),
        pageTitle: pb.pageTitle || '',
      },
      stream: active ? active.best : null,
      hotCount: active ? active.hotCount : 0,
      pin: pin ? { url: pin.url, source: pin.source, label: pin.label } : null,
    });
    return false;
  }

  if (message.action === 'CLEAR_RESOURCES') {
    const tabId = message.tabId;
    resourceStore.delete(tabId);
    sendResponse({ ok: true });
    return false;
  }

  if (message.action === 'DOWNLOAD') {
    const { url, filename, tabId } = message;
    // 从 store 查找对应的资源，获取 mimeType 和 type 用于补后缀
    let mimeType = '';
    let resourceType = '';
    const tabMap = resourceStore.get(tabId);
    if (tabMap) {
      // key 不是裸 URL（${type}:${origin}${pathname}），必须遍历匹配
      const entry = Array.from(tabMap.values()).find(item => item.url === url);
      if (entry) {
        mimeType = entry.mimeType || '';
        resourceType = entry.type || '';
      }
    }
    const finalFilename = ensureExtension(filename, url, mimeType, resourceType);
    chrome.downloads.download({ url, filename: finalFilename, saveAs: false }, (downloadId) => {
      if (chrome.runtime.lastError) {
        sendResponse({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      sendResponse({ ok: true, downloadId });
    });
    return true;
  }

  // ======= 注入下载 & Blob 下载（转发到 content script）=======
  if (message.action === 'INJECT_DOWNLOAD' || message.action === 'FETCH_BLOB_DOWNLOAD') {
    const { url, filename, tabId } = message;
    // 优先转发给 content script；如果页面尚未注入 content script，则临时 executeScript 兜底。
    handleInjectedDownload(message.action, tabId, url, filename)
      .then(result => sendResponse(result || { ok: false, error: '下载脚本无响应' }))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  // ======= YouTube 下载（通过第三方 API）=======
  if (message.action === 'YT_DOWNLOAD_START') {
    const { videoUrl, format } = message;
    ytDownloadStart(videoUrl, format, sendResponse);
    return true;
  }

  if (message.action === 'YT_DOWNLOAD_STATUS') {
    sendResponse(ytDownloadStatus);
    return false;
  }

  if (message.action === 'YT_DOWNLOAD_CANCEL') {
    ytDownloadCancel();
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

async function handleInjectedDownload(action, tabId, url, filename) {
  try {
    return await chrome.tabs.sendMessage(tabId, { action, url, filename });
  } catch (err) {
    if (!isMissingContentScriptError(err)) throw err;
    return executeInjectedDownload(tabId, action, url, filename);
  }
}

function isMissingContentScriptError(error) {
  const message = String(error?.message || error || '');
  return message.includes('Receiving end does not exist')
    || message.includes('Could not establish connection');
}

async function executeInjectedDownload(tabId, action, url, filename) {
  if (!chrome.scripting?.executeScript) {
    throw new Error('当前浏览器不支持临时脚本注入');
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: injectedDownloadFallback,
    args: [action, url, filename],
  });
  return results?.[0]?.result || { ok: false, error: '临时脚本未返回结果' };
}

async function injectedDownloadFallback(action, url, filename) {
  function getRoot() {
    return document.body || document.documentElement;
  }

  function waitForRoot(timeoutMs = 5000) {
    const root = getRoot();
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
        if (done) return true;
        const nextRoot = getRoot();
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

  function isSameOriginDownloadUrl(downloadUrl) {
    try {
      const parsed = new URL(downloadUrl, location.href);
      return parsed.protocol === 'blob:' || parsed.protocol === 'data:' || parsed.origin === location.origin;
    } catch {
      return false;
    }
  }

  async function triggerAnchor(downloadUrl, downloadFilename) {
    const root = await waitForRoot();
    const a = document.createElement('a');
    a.href = downloadUrl;
    a.download = downloadFilename || '';
    a.rel = 'noopener';
    a.style.display = 'none';
    root.appendChild(a);
    a.click();
    await new Promise(resolve => setTimeout(resolve, 300));
    a.remove();
    const verified = isSameOriginDownloadUrl(downloadUrl);
    return {
      ok: true,
      triggered: true,
      verified,
      warning: verified ? '' : '跨域链接无法确认浏览器是否接受 download 属性'
    };
  }

  async function fetchBlob(downloadUrl, downloadFilename) {
    let blobUrl = '';
    let a = null;
    try {
      const root = await waitForRoot();
      const resp = await fetch(downloadUrl, { mode: 'cors', credentials: 'include' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      blobUrl = URL.createObjectURL(blob);
      a = document.createElement('a');
      a.href = blobUrl;
      a.download = downloadFilename || 'media';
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

  if (action === 'FETCH_BLOB_DOWNLOAD') {
    return fetchBlob(url, filename);
  }
  return triggerAnchor(url, filename);
}

// ======= YouTube 下载状态管理 =======
let ytDownloadStatus = { phase: 'idle' }; // idle | pending | converting | done | error
let ytTaskSeq = 0;
let ytCurrentTask = null;

const YT_API_CONFIG = {
  key: 'dfcb6d76f2f6a9894gjkege8a4ab232222',
  // format 映射：id → API format 参数
  formats: {
    '144p': '144',
    '240p': '240',
    '360p': '360',
    '480p': '480',
    '720p': '720',
    '1080p': '1080',
    '4k': '4k',
    '8k': '8k',
    'flac': 'flac',
    'wav': 'wav',
    'webm': 'webm',
    'mp3': 'mp3',
    'm4a': 'm4a',
    'aac': 'aac',
    'opus': 'opus',
    'ogg': 'ogg',
  },
  formatLabels: {
    '144p': 'MP4 144p',
    '240p': 'MP4 240p',
    '360p': 'MP4 360p',
    '480p': 'MP4 480p',
    '720p': 'MP4 720p',
    '1080p': 'MP4 1080p',
    '4k': 'WEBM 4K',
    '8k': 'WEBM 8K',
    'flac': 'FLAC 音频',
    'wav': 'WAV 音频',
    'webm': 'WEBM 音频',
    'mp3': 'MP3 音频',
    'm4a': 'M4A 音频',
    'aac': 'AAC 音频',
    'opus': 'OPUS 音频',
    'ogg': 'OGG 音频',
  },
  formatExts: {
    '144p': '.mp4',
    '240p': '.mp4',
    '360p': '.mp4',
    '480p': '.mp4',
    '720p': '.mp4',
    '1080p': '.mp4',
    '4k': '.webm',
    '8k': '.webm',
    'flac': '.flac',
    'wav': '.wav',
    'webm': '.webm',
    'mp3': '.mp3',
    'm4a': '.m4a',
    'aac': '.aac',
    'opus': '.opus',
    'ogg': '.ogg',
  },
  // API 端点列表（故障转移）
  endpoints: [
    'https://p.savenow.to/ajax/download.php',
    'https://p.lbserver.xyz/ajax/download.php',
  ],
  // Dubs.io 备用端点
  dubsStart: 'https://dubs.io/wp-json/tools/v1/download-video',
  dubsStatus: 'https://dubs.io/wp-json/tools/v1/status-video',
};

function ytDownloadCancel() {
  ytClearTask(ytCurrentTask);
  ytCurrentTask = null;
  ytDownloadStatus = { phase: 'idle' };
}

function ytExtractVideoId(url) {
  try {
    const u = new URL(url);
    const host = u.hostname;
    if (host === 'youtu.be') return u.pathname.split('/').filter(Boolean)[0] || '';
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      const watchId = u.searchParams.get('v');
      if (watchId) return watchId;
      const parts = u.pathname.split('/').filter(Boolean);
      if ((parts[0] === 'shorts' || parts[0] === 'embed') && parts[1]) return parts[1];
    }
  } catch { return ''; }
  return '';
}

function ytCreateTask(videoUrl, formatId) {
  const task = {
    id: ++ytTaskSeq,
    videoUrl,
    videoId: ytExtractVideoId(videoUrl),
    formatId,
    controller: new AbortController(),
    timers: new Set(),
  };
  ytCurrentTask = task;
  return task;
}

function ytIsTaskActive(task) {
  return !!task && ytCurrentTask?.id === task.id && !task.controller.signal.aborted;
}

function ytTrackTimer(task, timerId) {
  task.timers.add(timerId);
  return timerId;
}

function ytClearTask(task) {
  if (!task) return;
  task.controller.abort();
  for (const timerId of task.timers) {
    clearInterval(timerId);
    clearTimeout(timerId);
  }
  task.timers.clear();
}

function ytSetStatus(task, status, broadcast = true) {
  if (task && !ytIsTaskActive(task)) return false;
  ytDownloadStatus = { ...status };
  if (task) {
    ytDownloadStatus.taskId = task.id;
    ytDownloadStatus.videoUrl = task.videoUrl;
    ytDownloadStatus.videoId = task.videoId;
    ytDownloadStatus.format = task.formatId;
  }
  if (broadcast) {
    chrome.runtime.sendMessage({ action: 'YT_DOWNLOAD_STATUS', ...ytDownloadStatus }).catch(() => {});
  }
  return true;
}

async function ytDownloadStart(videoUrl, formatId, sendResponse) {
  ytDownloadCancel();
  const task = ytCreateTask(videoUrl, formatId);
  const formatCode = YT_API_CONFIG.formats[formatId];
  if (!task.videoId) {
    ytSetStatus(task, { phase: 'error', error: '无法提取视频 ID' }, false);
    ytClearTask(task);
    sendResponse(ytDownloadStatus);
    return;
  }
  if (formatCode === undefined) {
    ytSetStatus(task, { phase: 'error', error: '不支持的格式' }, false);
    ytClearTask(task);
    sendResponse(ytDownloadStatus);
    return;
  }

  ytSetStatus(task, { phase: 'pending', progress: 0 }, false);
  sendResponse(ytDownloadStatus);

  let lastError = null;

  // 依次尝试 savenow / lbserver
  for (const endpoint of YT_API_CONFIG.endpoints) {
    if (!ytIsTaskActive(task)) return;
    try {
      const api = new URL(endpoint);
      api.searchParams.set('copyright', '0');
      api.searchParams.set('allow_extended_duration', '1');
      api.searchParams.set('format', String(formatCode));
      api.searchParams.set('url', videoUrl);
      api.searchParams.set('api', YT_API_CONFIG.key);

      const resp = await ytFetch(task, api.toString(), 25000);
      if (!ytIsTaskActive(task)) return;
      if (!resp.ok) {
        lastError = new Error(`HTTP ${resp.status}`);
        continue;
      }

      const data = await resp.json();
      if (!ytIsTaskActive(task)) return;
      if (data.success && data.progress_url) {
        ytPollProgress(task, data.progress_url);
        return;
      }
      lastError = new Error(data?.error || '下载服务返回异常');
    } catch (e) {
      lastError = e;
    }
  }

  // savenow 全失败 → 尝试 dubs.io
  try {
    await ytTryDubs(task, formatCode);
    return;
  } catch (e) {
    lastError = e;
  }

  if (ytIsTaskActive(task)) {
    ytSetStatus(task, { phase: 'error', error: lastError?.message || '所有下载服务均不可用' });
    ytClearTask(task);
  }
}

function ytCreateRequest(task, timeoutMs) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (task.controller.signal.aborted) {
    controller.abort();
  } else {
    task.controller.signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timeoutId);
      task.controller.signal.removeEventListener('abort', onAbort);
    }
  };
}

async function ytFetch(task, url, timeoutMs) {
  const req = ytCreateRequest(task, timeoutMs);
  try {
    return await fetch(url, { signal: req.signal });
  } finally {
    req.cleanup();
  }
}

function ytFinalizeTask(task, status) {
  if (!ytIsTaskActive(task)) return false;
  ytSetStatus(task, status);
  ytClearTask(task);
  return true;
}

function ytPollProgress(task, progressUrl) {
  ytSetStatus(task, { phase: 'converting', progress: 0 }, false);

  const timeoutId = ytTrackTimer(task, setTimeout(() => {
    if (!ytIsTaskActive(task)) return;
    ytFinalizeTask(task, { phase: 'error', error: '下载超时' });
  }, 120000));
  const intervalId = ytTrackTimer(task, setInterval(async () => {
    try {
      if (!ytIsTaskActive(task)) return;
      const resp = await ytFetch(task, progressUrl, 15000);
      if (!ytIsTaskActive(task) || !resp.ok) return;
      const data = await resp.json();
      if (!ytIsTaskActive(task)) return;

      const progress = Math.min((Number(data.progress) || 0) / 10, 100);
      ytSetStatus(task, { phase: 'converting', progress }, false);

      if (Number(data.progress) >= 1000 && data.download_url) {
        clearTimeout(timeoutId);
        clearInterval(intervalId);
        ytFinalizeTask(task, {
          phase: 'done',
          progress: 100,
          downloadUrl: data.download_url
        });
      }
    } catch (e) {
      // 轮询失败不中断，等下次重试
    }
  }, 3000));
}

async function ytTryDubs(task, formatCode) {
  const { videoUrl, formatId } = task;
  const videoId = ytExtractVideoId(videoUrl);
  if (!videoId) throw new Error('无法提取视频 ID');

  if (!ytIsTaskActive(task)) throw new Error('下载已取消');
  ytSetStatus(task, { phase: 'pending', progress: 0 }, false);

  // Step 1: 启动任务
  const startUrl = new URL(YT_API_CONFIG.dubsStart);
  startUrl.searchParams.set('id', videoId);
  startUrl.searchParams.set('format', String(formatCode));

  const startResp = await ytFetch(task, startUrl.toString(), 25000);
  if (!ytIsTaskActive(task)) throw new Error('下载已取消');
  if (!startResp.ok) throw new Error(`Dubs 启动失败: ${startResp.status}`);
  const startData = await startResp.json();

  if (!startData.success || !startData.progressId) {
    throw new Error(startData.error || 'Dubs 启动失败');
  }

  // Step 2: 轮询状态
  ytSetStatus(task, { phase: 'converting', progress: 0 }, false);
  const statusUrl = new URL(YT_API_CONFIG.dubsStatus);
  statusUrl.searchParams.set('id', startData.progressId);

  return new Promise((resolve, reject) => {
    const dubsTimer = ytTrackTimer(task, setInterval(async () => {
      try {
        if (!ytIsTaskActive(task)) return;
        const resp = await ytFetch(task, statusUrl.toString(), 15000);
        if (!ytIsTaskActive(task) || !resp.ok) return;
        const st = await resp.json();
        if (!ytIsTaskActive(task)) return;

        if (st.progress !== undefined) {
          const rawProgress = Number(st.progress) || 0;
          ytSetStatus(task, { phase: 'converting', progress: Math.min(rawProgress / 10, 100) }, false);
        }

        if (st.finished && st.downloadUrl) {
          clearInterval(dubsTimer);
          clearTimeout(timeoutId);
          ytFinalizeTask(task, {
            phase: 'done',
            progress: 100,
            downloadUrl: st.downloadUrl
          });
          resolve();
        }
      } catch (e) {
        // 轮询失败继续重试
      }
    }, 3000));

    // 超时 120 秒
    const timeoutId = ytTrackTimer(task, setTimeout(() => {
      clearInterval(dubsTimer);
      if (ytIsTaskActive(task)) {
        ytSetStatus(task, { phase: 'error', error: '下载超时' }, false);
        ytClearTask(task);
        reject(new Error('下载超时'));
      }
    }, 120000));
  });
}

// ================= 右键菜单 / 框选：把"我点的是哪个"变成显式信号 =================
// 分值排序终究是启发式猜测，用户点名是最强信号。菜单项只做两件事：
//   1) 写进 pins，让这条资源在打分体系里直接置顶（popup 里显示 📌 已指定）
//   2) 立刻执行一个动作（下载 / 复制），省掉"再开 popup 找一遍"

const CONTEXT_MENU_CONTEXTS = ['page', 'video', 'audio', 'image', 'link', 'selection'];

function buildContextMenus() {
  chrome.contextMenus.removeAll(() => {
    const ignore = () => void chrome.runtime.lastError;
    // 只挂一个父菜单，避免每个页面右键都多出两条常驻项
    chrome.contextMenus.create({
      id: 'ms-root',
      title: 'Media Sniffer',
      contexts: CONTEXT_MENU_CONTEXTS,
    }, ignore);
    chrome.contextMenus.create({
      id: 'ms-download',
      parentId: 'ms-root',
      title: '⬇ 下载此媒体',
      contexts: CONTEXT_MENU_CONTEXTS,
    }, ignore);
    chrome.contextMenus.create({
      id: 'ms-copy',
      parentId: 'ms-root',
      title: '📋 复制资源地址',
      contexts: CONTEXT_MENU_CONTEXTS,
    }, ignore);
  });
}

chrome.runtime.onInstalled.addListener(buildContextMenus);
chrome.runtime.onStartup.addListener(buildContextMenus);

const badgeTimers = new Map();
function flashBadge(tabId, text, color) {
  try {
    chrome.action.setBadgeBackgroundColor({ tabId, color: color || '#5b6ef5' });
    chrome.action.setBadgeText({ tabId, text: text || '' });
  } catch {}
  clearTimeout(badgeTimers.get(tabId));
  badgeTimers.set(tabId, setTimeout(() => {
    badgeTimers.delete(tabId);
    try { chrome.action.setBadgeText({ tabId, text: '' }); } catch {}
  }, 2600));
}

/** 发给指定 frame；frame 不存在时退回主 frame */
async function sendToFrame(tabId, frameId, message) {
  if (Number.isInteger(frameId) && frameId >= 0) {
    try {
      return await chrome.tabs.sendMessage(tabId, message, { frameId });
    } catch {}
  }
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    return null;
  }
}

function shortUrl(url) {
  const s = String(url || '');
  const name = s.split('?')[0].split('#')[0].split('/').pop() || s;
  return name.length > 40 ? `${name.slice(0, 40)}…` : name;
}

/**
 * contextMenus.onClicked 的 info 里没有 DOM 元素，只有 srcUrl（且是 src 属性值）。
 * 真正准确的元素要靠 content script 在 capture 阶段缓存，这里按 frameId 回问。
 */
async function queryContextTarget(tabId, frameId) {
  const resp = await sendToFrame(tabId, frameId, { action: 'GET_CONTEXT_TARGET' });
  if (resp?.ok && resp.target && (resp.target.url || resp.target.blob)) return resp.target;
  return null;
}

/**
 * 右键下载先走扩展下载 API：直链最稳，用户能立刻在下载栏看到进度。
 * 只有它在回调里立刻报错时才退到页面内注入下载（借页面的 Referer/Cookie 过防盗链）。
 */
function downloadFromContext(tabId, url, filename) {
  const finalFilename = ensureExtension(filename, url, '', '');
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const fallback = (reason) => {
      handleInjectedDownload('INJECT_DOWNLOAD', tabId, url, filename)
        .then(r => finish(r?.ok ? { ok: true, via: 'inject' } : { ok: false, error: r?.error || reason }))
        .catch(e => finish({ ok: false, error: e?.message || reason }));
    };
    try {
      chrome.downloads.download({ url, filename: finalFilename, saveAs: false }, (downloadId) => {
        const err = chrome.runtime.lastError?.message;
        if (err) {
          fallback(err);
          return;
        }
        finish({ ok: true, downloadId, via: 'api' });
      });
    } catch (e) {
      fallback(e.message);
    }
  });
}

async function copyViaContent(tabId, frameId, text) {
  const resp = await sendToFrame(tabId, frameId, { action: 'COPY_TEXT', text });
  return resp || { ok: false };
}

/** 解析"用户点名的这个东西" → 一个可下载的地址；MSE/blob 播放器退化为活跃流 */
function resolveTargetUrl(tabId, target) {
  let url = target?.url || '';
  let note = '';
  if (!url && target?.blob) {
    const active = getActiveStream(tabId);
    if (active?.best?.url) {
      url = active.best.url;
      note = 'blob 播放器，已改为当前活跃流';
    }
  }
  return { url, note };
}

async function handleContextAction(info, tab) {
  const tabId = tab.id;
  const frameId = Number.isInteger(info.frameId) ? info.frameId : 0;
  const target = await queryContextTarget(tabId, frameId);

  let { url, note } = resolveTargetUrl(tabId, target);

  // 兜底：Chrome 自带的上下文地址
  if (!url && info.srcUrl && /^https?:/i.test(info.srcUrl)) url = info.srcUrl;
  if (!url && info.linkUrl && /\.(mp4|webm|mkv|flv|mov|m3u8|mp3|m4a|aac|ogg|flac|wav)(\?|#|$)/i.test(info.linkUrl)) {
    url = info.linkUrl;
  }

  if (!url) {
    flashBadge(tabId, '?', '#e5484d');
    sendToFrame(tabId, frameId, { action: 'SHOW_TOAST', text: '这里没有找到可下载的媒体资源' });
    return;
  }

  setPin(tabId, url, 'context', target?.tag || '');
  broadcastPlayback(tabId);

  // m3u8 下下来只是一个文本列表，复制给 ffmpeg 才有意义
  const isM3u8 = /\.m3u8(\?|#|$)/i.test(url);

  if (info.menuItemId === 'ms-copy' || isM3u8) {
    const copied = await copyViaContent(tabId, frameId, url);
    flashBadge(tabId, copied?.ok ? '📋' : '!', copied?.ok ? '#5b6ef5' : '#e5484d');
    sendToFrame(tabId, frameId, {
      action: 'SHOW_TOAST',
      text: copied?.ok
        ? (isM3u8 ? 'M3U8 流地址已复制，建议用 ffmpeg 下载' : `已复制资源地址${note ? `（${note}）` : ''}`)
        : '复制失败：剪贴板不可用',
    });
    return;
  }

  const filename = target?.filenameHint || getFilename(url);
  const result = await downloadFromContext(tabId, url, filename);
  flashBadge(tabId, result?.ok ? '✓' : '!', result?.ok ? '#3ecf6e' : '#e5484d');
  sendToFrame(tabId, frameId, {
    action: 'SHOW_TOAST',
    text: result?.ok
      ? `开始下载${note ? `（${note}）` : ''}`
      : `下载失败：${result?.error || '未知错误'}`,
  });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id || !String(info.menuItemId).startsWith('ms-')) return;
  handleContextAction(info, tab).catch(() => {});
});

/** 框选模式选中的元素：只做锁定，动作交给用户在 popup 里点 */
async function handlePickedTarget(tabId, frameId, target) {
  const { url, note } = resolveTargetUrl(tabId, target);
  if (!url) {
    flashBadge(tabId, '?', '#e5484d');
    sendToFrame(tabId, frameId, { action: 'SHOW_TOAST', text: '选中的元素没有可下载的直链' });
    return;
  }
  setPin(tabId, url, 'picker', target?.tag || '');
  broadcastPlayback(tabId);
  flashBadge(tabId, '📌', '#5b6ef5');
  sendToFrame(tabId, frameId, {
    action: 'SHOW_TOAST',
    text: note ? `${note}：${shortUrl(url)}` : `已锁定 ${shortUrl(url)}`,
  });
}

/** 框选入队：视频可能藏在跨域 iframe 的播放器里，所以向所有 frame 一起转发 */
async function relayPickAll(tabId) {
  let frames = [{ frameId: 0 }];
  try {
    const all = await chrome.webNavigation.getAllFrames({ tabId });
    if (Array.isArray(all) && all.length) frames = all;
  } catch {}
  let delivered = 0;
  await Promise.all(frames.map(frame =>
    chrome.tabs.sendMessage(tabId, { action: 'START_PICK' }, { frameId: frame.frameId })
      .then(() => { delivered++; })
      .catch(() => {})
  ));
  return delivered;
}

// ======= 标签关闭时清理 =======
chrome.tabs.onRemoved.addListener((tabId) => {
  resourceStore.delete(tabId);
  playbackFrames.delete(tabId);
  clearPin(tabId);
});

// ======= 标签导航时清理旧资源 =======
chrome.webNavigation?.onCommitted?.addListener((details) => {
  if (details.frameId === 0) {
    resourceStore.delete(details.tabId);
    playbackFrames.delete(details.tabId);
    clearPin(details.tabId);
  }
});

console.log('[MediaSniffer] Background service worker started');
