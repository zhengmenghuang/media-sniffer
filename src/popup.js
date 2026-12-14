/**
 * Media Sniffer - Popup Script
 */

const TYPE_ICONS = {
  video: '🎬',
  audio: '🎵',
  image: '🖼',
  m3u8: '📡'
};

const TYPE_LABELS = {
  video: '视频',
  audio: '音频',
  image: '图片',
  m3u8: 'M3U8'
};

// ======= 状态 =======
let allResources = [];
let currentType = 'all';
let searchQuery = '';
let currentTabId = null;
let currentTabUrl = '';

// 播放上下文（识别"当前正在播放"的核心）
let onlyActive = false;      // 只看播放中
let playbackInfo = null;     // { playing, blob, currentTime, duration, srcs, ... }
let activeStream = null;     // 打分最高的活跃媒体资源
let hotCount = 0;            // 活跃分片数
let pbTarget = null;         // 面板上"下载这个"指向的目标
let liveTimer = null;
let renderSig = '';
let renderTimer = null;
const launchParams = new URLSearchParams(window.location.search);
const isStandaloneWindow = launchParams.get('window') === '1';
const launchTabId = Number(launchParams.get('tabId') || 0);

// ======= 图片大图预览（position:fixed 避免被滚动裁剪）=======
let previewEl = null;
let previewHideTimer = null;
let activePreviewWrap = null;
let activePreviewUrl = '';

function initPreview() {
  previewEl = document.createElement('div');
  previewEl.className = 'img-preview-popup';
  previewEl.id = 'img-preview-global';
  previewEl.style.display = 'none';
  document.body.appendChild(previewEl);
}

function positionImagePreview(targetEl) {
  if (!previewEl || !targetEl) return;
  const rect = targetEl.getBoundingClientRect();
  const pw = previewEl.offsetWidth || 240;
  const ph = previewEl.offsetHeight || 180;
  let left = rect.right + 10;
  if (left + pw > window.innerWidth - 8) {
    left = rect.left - pw - 10;
  }
  if (left < 8) left = 8;
  let top = rect.top + rect.height / 2 - ph / 2;
  if (top < 8) top = 8;
  if (top + ph > window.innerHeight - 8) top = window.innerHeight - ph - 8;
  previewEl.style.left = left + 'px';
  previewEl.style.top = top + 'px';
}

function showImagePreview(url, targetEl) {
  if (!previewEl) initPreview();
  clearTimeout(previewHideTimer);
  activePreviewWrap = targetEl;

  if (activePreviewUrl !== url) {
    activePreviewUrl = url;
    previewEl.replaceChildren();
    const img = document.createElement('img');
    img.src = url;
    img.alt = '';
    previewEl.appendChild(img);
  }

  previewEl.style.display = 'flex';
  requestAnimationFrame(() => {
    if (activePreviewWrap !== targetEl) return;
    positionImagePreview(targetEl);
    previewEl.style.opacity = '1';
  });
}

function hideImagePreview(targetEl) {
  if (!previewEl) return;
  if (targetEl && activePreviewWrap !== targetEl) return;
  activePreviewWrap = null;
  activePreviewUrl = '';
  clearTimeout(previewHideTimer);
  previewEl.style.opacity = '0';
  previewHideTimer = setTimeout(() => {
    if (!previewEl || activePreviewWrap) return;
    previewEl.style.display = 'none';
    previewEl.replaceChildren();
  }, 120);
}

// ======= DOM 引用 =======
const listContainer = document.getElementById('list-container');
const totalBadge = document.getElementById('total-badge');
const statusText = document.getElementById('status-text');
const searchInput = document.getElementById('search-input');
const toast = document.getElementById('toast');
const popoutBtn = document.getElementById('btn-popout');

// 播放上下文面板
const pbPanel = document.getElementById('pb-panel');
const pbTitle = document.getElementById('pb-title');
const pbMeta = document.getElementById('pb-meta');
const pbUrl = document.getElementById('pb-url');
const pbTip = document.getElementById('pb-tip');
const pbActions = document.getElementById('pb-actions');
const pbDownload = document.getElementById('pb-download');
const pbInject = document.getElementById('pb-inject');
const pbCopy = document.getElementById('pb-copy');
const onlyActiveBtn = document.getElementById('btn-only-active');
const pickBtn = document.getElementById('btn-pick');

if (isStandaloneWindow) {
  document.body.classList.add('standalone');
  popoutBtn.hidden = true;
}

// ======= Toast 提示 =======
let toastTimer;
function showToast(msg, duration = 1800) {
  toast.textContent = msg;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), duration);
}

// ======= 格式化文件大小 =======
function formatSize(bytes) {
  if (!bytes || bytes === 0) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(2) + ' MB';
}

// ======= 渲染资源列表 =======
/** 是否是"当前播放目标"（用户指定 > DOM 精确命中 > 播放中仍在新请求，且不是预加载） */
function isTargetItem(item) {
  if (item.pinned) return true;
  if (item.preload) return false;
  return item.bucket === 'hot' || (item.score || 0) >= 900;
}

function renderList() {
  hideImagePreview();
  const filtered = allResources.filter(item => {
    if (currentType !== 'all' && item.type !== currentType) return false;
    if (onlyActive && !isTargetItem(item)) return false;
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      return (item.url || '').toLowerCase().includes(q) || (item.filename || '').toLowerCase().includes(q);
    }
    return true;
  // 排序：用户指定 > 活跃度分 > 体积（活跃分已包含"是否正在播放"的权重）
  }).sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)
    || (b.score || 0) - (a.score || 0)
    || (b.size || 0) - (a.size || 0));

  // 更新 badge
  totalBadge.textContent = allResources.length;
  updateCounts();

  if (filtered.length === 0) {
    listContainer.className = 'empty';
    const icon = document.createElement('div');
    icon.className = 'big-icon';
    icon.textContent = onlyActive ? '🎬' : '🔍';
    const text = document.createElement('p');
    if (allResources.length === 0) {
      text.append('当前页面暂未嗅探到媒体资源');
      text.appendChild(document.createElement('br'));
      text.append('浏览或播放内容后资源将自动出现');
    } else if (onlyActive) {
      text.append('没有正在播放的资源');
      text.appendChild(document.createElement('br'));
      text.append('开始播放视频后会自动出现');
    } else {
      text.textContent = '没有符合筛选条件的资源';
    }
    listContainer.replaceChildren(icon, text);
    statusText.textContent = allResources.length === 0
      ? '等待嗅探...'
      : (onlyActive ? `共 ${allResources.length} 个资源 · 无活跃` : `共 ${allResources.length} 个资源`);
    return;
  }

  statusText.textContent = hotCount > 0
    ? `🔥 播放中 · ${hotCount} 个资源活跃 / 共 ${allResources.length} 个`
    : `找到 ${filtered.length} / ${allResources.length} 个资源`;
  listContainer.className = 'list';
  const fragment = document.createDocumentFragment();
  filtered.forEach(item => fragment.appendChild(createResourceItemElement(item)));
  listContainer.replaceChildren(fragment);
}

function createResourceItemElement(item) {
  const row = document.createElement('div');
  row.className = 'item'
    + (item.pinned ? ' is-pinned' : '')
    + (item.bucket === 'hot' ? ' is-hot' : '');
  if (item.key) row.dataset.key = item.key;

  const typeIcon = document.createElement('div');
  typeIcon.className = `type-icon ${item.type}`;
  typeIcon.textContent = TYPE_ICONS[item.type] || '📄';

  const info = document.createElement('div');
  info.className = 'item-info';

  const name = document.createElement('div');
  name.className = 'item-name item-name-link';
  name.title = item.url;
  name.dataset.url = item.url;
  name.textContent = item.filename;

  const meta = document.createElement('div');
  meta.className = 'item-meta';

  const badge = createActivityBadge(item);
  if (badge) meta.appendChild(badge);

  const typeTag = document.createElement('span');
  typeTag.className = `type-tag ${item.type}`;
  typeTag.textContent = TYPE_LABELS[item.type] || item.type;
  meta.appendChild(typeTag);

  const sizeStr = formatSize(item.size);
  if (sizeStr) {
    const size = document.createElement('span');
    size.textContent = sizeStr;
    meta.appendChild(size);
  }

  if (item.mimeType) {
    const mime = document.createElement('span');
    mime.textContent = item.mimeType.split(';')[0];
    meta.appendChild(mime);
  }

  info.append(name, meta);
  row.append(typeIcon, info);

  if (item.type === 'image') {
    row.appendChild(createThumbnail(item.url));
  }

  row.appendChild(createActions(item));
  return row;
}

/** 活跃度徽标：📌 已指定 / 🔥 播放中 / ⏳ 预加载 / ⏱ 最近活跃 */
function createActivityBadge(item) {
  let cls = '';
  let label = '';
  if (item.pinned) {
    cls = 'pinned';
    label = '📌 已指定';
  } else if (item.preload) {
    cls = 'preload';
    label = '⏳ 预加载';
  } else if (item.bucket === 'hot') {
    cls = 'hot';
    label = '🔥 播放中';
  } else if ((item.score || 0) <= -100) {
    cls = 'preload';
    label = '⏳ 预加载';
  } else if (typeof item.ageSec === 'number' && item.ageSec <= 60) {
    cls = 'warm';
    label = `⏱ ${item.ageSec}s 前`;
  }
  if (!label) return null;
  const badge = document.createElement('span');
  badge.className = `active-badge ${cls}`;
  badge.textContent = label;
  return badge;
}

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

// ======= 播放上下文面板 =======
/**
 * 面板三态：
 *  1) 播放中 + 有 http(s) src  → 直接锁定，一键下载
 *  2) 播放中 + 只有 blob:      → MSE 播放器，按"实时分片流量"锁定活跃流
 *  3) 未播放                   → 展示最近活跃流，提示已按活跃度排序
 */
function renderPlayback() {
  const pb = playbackInfo || {};
  const playing = !!pb.playing;
  const directUrl = (pb.srcs || []).find(u => /^https?:\/\//.test(u)) || '';
  const stream = activeStream;

  // 目标优先级：DOM 精确 src > 活跃流
  pbTarget = directUrl
    ? { url: directUrl, filename: filenameOf(directUrl), type: 'video', direct: true }
    : (stream ? { ...stream, type: stream.type || 'video', direct: false } : null);

  const visible = playing || !!pb.blob || (!!stream && (stream.bucket === 'hot' || stream.ageSec <= 60));
  pbPanel.classList.toggle('visible', visible);
  pbPanel.classList.toggle('live', playing);
  pbPanel.classList.toggle('has-target', !!pbTarget);

  if (!visible) return;

  let title;
  if (playing) {
    title = pb.pip ? '画中画播放中' : (pb.fullscreen ? '全屏播放中' : '正在播放');
    if (pb.duration) title += ` ${fmtTime(pb.currentTime)} / ${fmtTime(pb.duration)}`;
  } else {
    title = stream && stream.ageSec <= 60 ? '最近播放（已暂停/结束）' : '未检测到播放';
  }
  pbTitle.textContent = title;

  const parts = [];
  if (hotCount) parts.push(`活跃 ${hotCount}`);
  if (pbTarget && pbTarget.size) parts.push(formatSize(pbTarget.size));
  pbMeta.textContent = parts.join(' · ');

  if (pbTarget) {
    pbUrl.hidden = false;
    pbUrl.textContent = pbTarget.url;
    pbUrl.title = pbTarget.url;
    pbUrl.dataset.url = pbTarget.url;
  } else {
    pbUrl.hidden = true;
    pbUrl.dataset.url = '';
  }

  if (playing && !directUrl && pb.blob) {
    pbTip.hidden = false;
    pbTip.innerHTML = '该播放器使用 <b>MSE/blob</b>，真实地址不在 DOM 里。已按实时分片流量锁定活跃流，上面这条就是当前正在拉取的资源。';
  } else if (playing && directUrl) {
    pbTip.hidden = false;
    pbTip.textContent = '已锁定页面中正在播放的 <video> 的真实地址。';
  } else {
    pbTip.hidden = true;
  }

  // 分片流（HLS/DASH）更适合 ffmpeg 而不是直接下载单条
  if (pbTarget && pbTarget.type === 'm3u8') {
    pbDownload.textContent = '📋 复制 M3U8';
  } else {
    pbDownload.textContent = '⬇ 下载这个';
  }
}

function filenameOf(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    return decodeURIComponent(parts[parts.length - 1] || 'media');
  } catch {
    return 'media';
  }
}

// ======= 实时刷新（活跃度会随时间变化） =======
function computeRenderSig() {
  const head = [
    currentType,
    searchQuery,
    onlyActive ? 1 : 0,
    playbackInfo?.playing ? 1 : 0,
    playbackInfo?.blob ? 1 : 0,
    activeStream?.url || '',
    hotCount,
    allResources.length,
  ].join('#');
  // 只对前 400 条（已按分数排序）做签名，避免几千条时每 1.5s 全量比较
  const tail = allResources.slice(0, 400)
    .map(r => `${r.key}|${r.bucket}|${r.pinned ? 1 : 0}|${Math.round((r.score || 0) / 50)}|${r.size || 0}`)
    .join(',');
  return `${head}#${tail}`;
}

function scheduleRender(force = false) {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    // 面板很轻，每次都刷（播放进度会动）；列表只在内容变化时重建
    renderPlayback();
    const sig = computeRenderSig();
    if (!force && sig === renderSig) return;
    renderSig = sig;
    renderList();
  }, 120);
}

async function fetchLive() {
  if (!currentTabId) return;
  try {
    const [resources, payload] = await Promise.all([
      chrome.runtime.sendMessage({ action: 'GET_RESOURCES', tabId: currentTabId }),
      chrome.runtime.sendMessage({ action: 'GET_PLAYBACK', tabId: currentTabId }),
    ]);
    if (Array.isArray(resources)) allResources = resources;
    if (payload) {
      playbackInfo = payload.playback || null;
      activeStream = payload.stream || null;
      hotCount = payload.hotCount || 0;
    }
    scheduleRender();
  } catch {
    // extension reload / tab closed：忽略，等下个 tick
  }
}

function startLiveRefresh() {
  if (liveTimer) return;
  liveTimer = setInterval(fetchLive, 1500);
  window.addEventListener('unload', () => clearInterval(liveTimer));
}

function createThumbnail(url) {
  const wrap = document.createElement('div');
  wrap.className = 'img-thumb-wrap';
  wrap.dataset.previewUrl = url;

  const img = document.createElement('img');
  img.className = 'img-thumb';
  img.src = url;
  img.alt = '';
  img.loading = 'lazy';

  const fallback = document.createElement('div');
  fallback.className = 'img-thumb-loading';
  fallback.hidden = true;
  fallback.textContent = '🖼';

  img.addEventListener('error', () => {
    img.hidden = true;
    fallback.hidden = false;
  });

  wrap.append(img, fallback);
  return wrap;
}

function createActions(item) {
  const actions = document.createElement('div');
  actions.className = 'item-actions';

  if (item.type === 'm3u8') {
    const copyM3u8 = document.createElement('button');
    copyM3u8.className = 'btn-action btn-dl m3u8-hint';
    copyM3u8.dataset.url = item.url;
    copyM3u8.title = 'M3U8 流建议用 ffmpeg 下载';
    copyM3u8.textContent = '📋 复制';
    actions.appendChild(copyM3u8);
  } else {
    const download = document.createElement('button');
    download.className = 'btn-action btn-dl do-download';
    download.dataset.url = item.url;
    download.dataset.filename = item.filename;
    download.textContent = '⬇ 下载';
    actions.appendChild(download);

    // 视频资源增加"注入下载"按钮（绕过防盗链，适用于抖音等平台）
    if (item.type === 'video') {
      const injectDl = document.createElement('button');
      injectDl.className = 'btn-action btn-inject do-inject-download';
      injectDl.dataset.url = item.url;
      injectDl.dataset.filename = item.filename;
      injectDl.title = '通过页面注入下载，可绕过防盗链限制（抖音等平台适用）';
      injectDl.textContent = '🎯 注入';
      actions.appendChild(injectDl);
    }
  }

  const copy = document.createElement('button');
  copy.className = 'btn-action btn-copy do-copy';
  copy.dataset.url = item.url;
  copy.textContent = '复制链接';
  actions.appendChild(copy);

  return actions;
}

function handleListClick(e) {
  const nameEl = e.target.closest('.item-name-link');
  if (nameEl) {
    chrome.tabs.create({ url: nameEl.dataset.url, active: false }, () => {
      if (chrome.runtime.lastError) {
        window.open(nameEl.dataset.url, '_blank');
      } else {
        showToast('✅ 已在新标签页打开');
      }
    });
    return;
  }

  const dlBtn = e.target.closest('.do-download');
  if (dlBtn) {
    const url = dlBtn.dataset.url;
    const filename = dlBtn.dataset.filename;
    chrome.runtime.sendMessage({ action: 'DOWNLOAD', url, filename, tabId: currentTabId })
      .then((result) => {
        if (result?.ok) {
          showToast('✅ 下载已开始');
        } else {
          showToast(`下载失败：${result?.error || '未知错误'}`, 2500);
        }
      })
      .catch((err) => showToast(`下载失败：${err?.message || '未知错误'}`, 2500));
    return;
  }

  const injectBtn = e.target.closest('.do-inject-download');
  if (injectBtn) {
    const url = injectBtn.dataset.url;
    const filename = injectBtn.dataset.filename;
    if (!currentTabId) return;
    injectBtn.disabled = true;
    // 先尝试注入下载（a download 标签）
    chrome.runtime.sendMessage({ action: 'INJECT_DOWNLOAD', url, filename, tabId: currentTabId })
      .then((result) => {
        if (result?.ok) {
          if (result.verified) {
            showToast('✅ 注入下载已触发');
          } else {
            showToast('注入请求已发出，请查看浏览器下载栏', 2500);
          }
        } else {
          // 注入下载失败，尝试 fetch+blob 方式
          showToast('注入失败，尝试 Blob 下载...', 1500);
          return chrome.runtime.sendMessage({ action: 'FETCH_BLOB_DOWNLOAD', url, filename, tabId: currentTabId });
        }
      })
      .then((result) => {
        if (result && result?.ok) {
          showToast('✅ Blob 下载已触发');
        } else if (result && !result?.ok) {
          showToast(`下载失败：${result?.error || '资源可能不支持跨域下载'}`, 3000);
        }
      })
      .catch((err) => showToast(`下载失败：${err?.message || '未知错误'}`, 2500))
      .finally(() => { injectBtn.disabled = false; });
    return;
  }

  const copyBtn = e.target.closest('.do-copy');
  if (copyBtn) {
    navigator.clipboard.writeText(copyBtn.dataset.url).then(() => {
      copyBtn.textContent = '✓ 已复制';
      copyBtn.classList.add('copied');
      showToast('✅ 链接已复制');
      setTimeout(() => {
        copyBtn.textContent = '复制链接';
        copyBtn.classList.remove('copied');
      }, 2000);
    }).catch(() => showToast('复制失败', 2000));
    return;
  }

  const m3u8Btn = e.target.closest('.m3u8-hint');
  if (m3u8Btn) {
    navigator.clipboard.writeText(m3u8Btn.dataset.url).then(() => {
      showToast('📋 M3U8 链接已复制，请用 ffmpeg 下载', 2500);
      m3u8Btn.textContent = '✓ 已复制';
      setTimeout(() => { m3u8Btn.textContent = '📋 复制'; }, 2000);
    }).catch(() => showToast('复制失败', 2000));
  }
}

function handlePreviewPointerOver(e) {
  const wrap = e.target.closest('.img-thumb-wrap');
  if (!wrap || !listContainer.contains(wrap) || !wrap.dataset.previewUrl) return;
  const related = e.relatedTarget;
  if (related && wrap.contains(related)) return;
  showImagePreview(wrap.dataset.previewUrl, wrap);
}

function handlePreviewPointerOut(e) {
  const wrap = e.target.closest('.img-thumb-wrap');
  if (!wrap) return;
  const related = e.relatedTarget;
  if (related && wrap.contains(related)) return;
  hideImagePreview(wrap);
}

// ======= 更新各类型数量 =======
function updateCounts() {
  const counts = { all: allResources.length, video: 0, audio: 0, image: 0, m3u8: 0 };
  allResources.forEach(r => { if (counts[r.type] !== undefined) counts[r.type]++; });
  for (const [type, cnt] of Object.entries(counts)) {
    const el = document.getElementById(`cnt-${type}`);
    if (el) el.textContent = cnt;
  }
}

// ======= 过滤 Tab 切换 =======
document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentType = btn.dataset.type;
    renderList();
  });
});

// ======= 搜索 =======
searchInput.addEventListener('input', (e) => {
  searchQuery = e.target.value.trim();
  scheduleRender(true);
});

// ======= 只看播放中 =======
onlyActiveBtn.addEventListener('click', () => {
  onlyActive = !onlyActive;
  onlyActiveBtn.classList.toggle('active', onlyActive);
  scheduleRender(true);
});

// ======= 框选目标（picker） =======
pickBtn.addEventListener('click', async () => {
  if (!currentTabId) return;
  pickBtn.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ action: 'START_PICK_ALL', tabId: currentTabId });
    if (!result?.ok) {
      showToast('页面尚未注入脚本，刷新页面后重试', 2600);
      return;
    }
    // 弹窗会挡住页面，框选前必须让出屏幕；独立窗口本来就不遮挡，保持打开好看结果
    if (isStandaloneWindow) {
      showToast('🎯 已进入框选模式，去页面上点选', 2600);
    } else {
      window.close();
    }
  } catch (err) {
    showToast(`框选启动失败：${err?.message || '未知错误'}`, 2400);
  } finally {
    pickBtn.disabled = false;
  }
});

// ======= 播放面板操作 =======
pbDownload.addEventListener('click', () => {
  if (!pbTarget) return;
  if (pbTarget.type === 'm3u8') {
    navigator.clipboard.writeText(pbTarget.url)
      .then(() => showToast('📋 M3U8 已复制，请用 ffmpeg 下载', 2500))
      .catch(() => showToast('复制失败', 2000));
    return;
  }
  chrome.runtime.sendMessage({
    action: 'DOWNLOAD',
    url: pbTarget.url,
    filename: pbTarget.filename,
    tabId: currentTabId,
  }).then((result) => {
    showToast(result?.ok ? '✅ 下载已开始' : `下载失败：${result?.error || '未知错误'}`, 2500);
  }).catch((err) => showToast(`下载失败：${err?.message || '未知错误'}`, 2500));
});

pbInject.addEventListener('click', () => {
  if (!pbTarget || !currentTabId) return;
  pbInject.disabled = true;
  chrome.runtime.sendMessage({
    action: 'INJECT_DOWNLOAD',
    url: pbTarget.url,
    filename: pbTarget.filename,
    tabId: currentTabId,
  }).then((result) => {
    showToast(result?.ok ? '✅ 注入下载已触发' : `注入失败：${result?.error || '未知错误'}`, 2500);
  }).catch((err) => {
    showToast(`下载失败：${err?.message || '未知错误'}`, 2500);
  }).finally(() => { pbInject.disabled = false; });
});

pbCopy.addEventListener('click', () => {
  if (!pbTarget) return;
  navigator.clipboard.writeText(pbTarget.url)
    .then(() => showToast('✅ 链接已复制'))
    .catch(() => showToast('复制失败', 2000));
});

pbUrl.addEventListener('click', () => {
  if (!pbTarget) return;
  navigator.clipboard.writeText(pbTarget.url)
    .then(() => showToast('✅ 链接已复制'))
    .catch(() => {});
});

// ======= 刷新按钮 =======
document.getElementById('btn-refresh').addEventListener('click', () => {
  loadResources(true);
});

// ======= 独立窗口按钮 =======
popoutBtn.addEventListener('click', () => {
  openStandaloneWindow();
});

// ======= 清除按钮 =======
document.getElementById('btn-clear').addEventListener('click', () => {
  if (!currentTabId) return;
  chrome.runtime.sendMessage({ action: 'CLEAR_RESOURCES', tabId: currentTabId }).then(() => {
    allResources = [];
    activeStream = null;
    hotCount = 0;
    scheduleRender(true);
    showToast('🗑 列表已清除');
  });
});

// ======= 加载资源 =======
function getTargetTab() {
  if (isStandaloneWindow && launchTabId) {
    return chrome.tabs.get(launchTabId);
  }
  return chrome.tabs.query({ active: true, currentWindow: true }).then(tabs => tabs?.[0] || null);
}

function openStandaloneWindow() {
  getTargetTab()
    .then((tab) => {
      if (!tab?.id) {
        showToast('无法获取当前标签页', 2000);
        return;
      }
      const params = new URLSearchParams({
        window: '1',
        tabId: String(tab.id),
      });
      const url = chrome.runtime.getURL(`src/popup.html?${params.toString()}`);
      return chrome.windows.create({
        url,
        type: 'popup',
        width: 660,
        height: 760,
        focused: true,
      });
    })
    .catch((err) => showToast(`打开独立窗口失败：${err?.message || '未知错误'}`, 2500));
}

function loadResources(rescan = false) {
  listContainer.className = 'loading';
  const spinner = document.createElement('div');
  spinner.className = 'spinner';
  const loadingText = document.createElement('span');
  loadingText.textContent = '正在嗅探...';
  listContainer.replaceChildren(spinner, loadingText);

  getTargetTab().then((tab) => {
    if (!tab?.id) {
      allResources = [];
      renderList();
      showToast('无法获取目标标签页', 2000);
      return;
    }
    currentTabId = tab.id;
    currentTabUrl = tab.url || '';

    // YouTube 检测：显示下载面板
    if (isYouTubeUrl(currentTabUrl) && getYouTubeVideoId(currentTabUrl)) {
      showYtPanel(currentTabUrl);
      chrome.runtime.sendMessage({ action: 'YT_DOWNLOAD_STATUS' })
        .then(updateYtProgress)
        .catch(() => resetYtProgress());
    } else {
      hideYtPanel();
      resetYtProgress();
    }

    // 实时刷新：活跃度/播放状态会随时间变化
    startLiveRefresh();

    const fetchResources = () => fetchLive();

    if (rescan) {
      chrome.tabs.sendMessage(currentTabId, { action: 'RESCAN_DOM' })
        .catch(() => {})
        .finally(fetchResources);
      return;
    }

    fetchResources();
  }).catch((err) => {
    allResources = [];
    renderList();
    showToast(`加载失败：${err?.message || '未知错误'}`, 2500);
  });
}

// ======= 监听新资源推送 =======
chrome.runtime.onMessage.addListener((message) => {
  if (message.action === 'NEW_RESOURCE' && message.tabId === currentTabId) {
    // 避免重复
    const exists = allResources.some(r => {
      if (r.key && message.item.key) return r.key === message.item.key;
      return r.url === message.item.url;
    });
    if (!exists) {
      allResources.push(message.item); // 统一由 renderList 按活跃度分排序
      scheduleRender();
    }
  }

  if (message.action === 'RESOURCE_UPDATED' && message.tabId === currentTabId) {
    const index = allResources.findIndex(r => {
      if (r.key && message.item.key) return r.key === message.item.key;
      return r.url === message.item.url;
    });
    if (index !== -1) {
      allResources[index] = message.item;
      scheduleRender();
    }
  }

  // content script 每秒上报的播放状态（心跳广播）
  if (message.action === 'PLAYBACK_UPDATE' && message.tabId === currentTabId) {
    playbackInfo = message.playback || null;
    activeStream = message.stream || null;
    hotCount = message.hotCount || 0;
    scheduleRender();
  }

  if (message.action === 'YT_DOWNLOAD_STATUS') {
    updateYtProgress(message);
    if (message.phase === 'pending' || message.phase === 'converting') {
      startYtStatusPolling();
    }
  }
});

// ======= YouTube 下载面板 =======
let ytCurrentTabUrl = '';
let ytSelectedFormat = '1080p';
let ytPollTimer = null;

const ytPanel = document.getElementById('yt-panel');
const ytFormats = document.getElementById('yt-formats');
const ytDlBtn = document.getElementById('yt-dl-btn');
const ytProgress = document.getElementById('yt-progress');
const ytProgressFill = document.getElementById('yt-progress-fill');
const ytProgressText = document.getElementById('yt-progress-text');

function isYouTubeUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be';
  } catch { return false; }
}

function getYouTubeVideoId(url) {
  try {
    const u = new URL(url);
    const host = u.hostname;
    if (host === 'youtu.be') return u.pathname.split('/').filter(Boolean)[0] || '';
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      if (u.searchParams.get('v')) return u.searchParams.get('v');
      if (u.pathname.startsWith('/shorts/')) return u.pathname.split('/').filter(Boolean)[1] || '';
      if (u.pathname.startsWith('/embed/')) return u.pathname.split('/').filter(Boolean)[1] || '';
    }
  } catch {}
  return '';
}

function showYtPanel(url) {
  ytCurrentTabUrl = url;
  ytPanel.classList.add('visible');
}

function hideYtPanel() {
  ytPanel.classList.remove('visible');
  if (ytPollTimer) { clearInterval(ytPollTimer); ytPollTimer = null; }
}

function resetYtProgress() {
  delete ytDlBtn.dataset.downloadUrl;
  ytProgress.classList.remove('visible');
  ytProgressFill.style.width = '0%';
  ytProgressText.textContent = '准备中...';
  ytProgressText.className = 'yt-progress-text';
  ytDlBtn.disabled = false;
  ytDlBtn.textContent = '开始下载';
  setYtFormatButtonsDisabled(false);
}

function updateYtProgress(status) {
  if (!status || (status.videoId && status.videoId !== getYouTubeVideoId(ytCurrentTabUrl))) {
    resetYtProgress();
    return;
  }
  if (status.phase === 'idle') {
    resetYtProgress();
    return;
  }
  ytProgress.classList.add('visible');
  if (status.phase === 'pending') {
    ytProgressFill.style.width = '0%';
    ytProgressText.textContent = '正在提交下载任务...';
    ytProgressText.className = 'yt-progress-text';
    ytDlBtn.disabled = true;
    ytDlBtn.textContent = '处理中...';
    syncYtSelectedFormat(status.format);
    setYtFormatButtonsDisabled(true);
  } else if (status.phase === 'converting') {
    ytProgressFill.style.width = `${status.progress}%`;
    ytProgressText.textContent = `正在处理 ${status.progress}%`;
    ytProgressText.className = 'yt-progress-text';
    ytDlBtn.disabled = true;
    ytDlBtn.textContent = '处理中...';
    syncYtSelectedFormat(status.format);
    setYtFormatButtonsDisabled(true);
  } else if (status.phase === 'done') {
    ytProgressFill.style.width = '100%';
    ytProgressText.textContent = '下载就绪！';
    ytProgressText.className = 'yt-progress-text done';
    ytDlBtn.disabled = false;
    ytDlBtn.textContent = '⬇ 保存到本地';
    ytDlBtn.dataset.downloadUrl = status.downloadUrl;
    syncYtSelectedFormat(status.format);
    setYtFormatButtonsDisabled(false);
    if (ytPollTimer) { clearInterval(ytPollTimer); ytPollTimer = null; }
  } else if (status.phase === 'error') {
    ytProgressText.textContent = `失败：${status.error || '未知错误'}`;
    ytProgressText.className = 'yt-progress-text error';
    ytDlBtn.disabled = false;
    ytDlBtn.textContent = '🔄 重试';
    setYtFormatButtonsDisabled(false);
    if (ytPollTimer) { clearInterval(ytPollTimer); ytPollTimer = null; }
  }
}

function setYtFormatButtonsDisabled(disabled) {
  ytFormats.querySelectorAll('.yt-fmt-btn').forEach(btn => {
    btn.disabled = disabled;
  });
}

function syncYtSelectedFormat(format) {
  if (!format) return;
  const btn = Array.from(ytFormats.querySelectorAll('.yt-fmt-btn')).find(item => item.dataset.fmt === format);
  if (!btn) return;
  ytFormats.querySelectorAll('.yt-fmt-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  ytSelectedFormat = format;
}

function startYtStatusPolling() {
  if (ytPollTimer) return;
  ytPollTimer = setInterval(() => {
    chrome.runtime.sendMessage({ action: 'YT_DOWNLOAD_STATUS' }).then(s => {
      updateYtProgress(s);
      if (s.phase === 'done' || s.phase === 'error' || s.phase === 'idle') {
        clearInterval(ytPollTimer);
        ytPollTimer = null;
      }
    }).catch(() => {});
  }, 2000);
}

// 格式选择按钮
ytFormats.addEventListener('click', (e) => {
  const btn = e.target.closest('.yt-fmt-btn');
  if (!btn || btn.disabled) return;
  ytFormats.querySelectorAll('.yt-fmt-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  ytSelectedFormat = btn.dataset.fmt;
  delete ytDlBtn.dataset.downloadUrl;
  if (!ytDlBtn.disabled) ytDlBtn.textContent = '开始下载';
});

// 下载按钮
ytDlBtn.addEventListener('click', () => {
  // 如果已经有 downloadUrl，直接下载
  if (ytDlBtn.dataset.downloadUrl) {
    const downloadUrl = ytDlBtn.dataset.downloadUrl;
    chrome.downloads.download({ url: downloadUrl, saveAs: true }, (downloadId) => {
      if (chrome.runtime.lastError) {
        updateYtProgress({ phase: 'error', error: chrome.runtime.lastError.message });
        return;
      }
      if (!downloadId) {
        updateYtProgress({ phase: 'error', error: '下载未能启动' });
        return;
      }
      resetYtProgress();
    });
    return;
  }
  // 否则启动新下载
  if (!ytCurrentTabUrl) return;
  delete ytDlBtn.dataset.downloadUrl;
  chrome.runtime.sendMessage({
    action: 'YT_DOWNLOAD_START',
    videoUrl: ytCurrentTabUrl,
    format: ytSelectedFormat
  }).then(status => {
    updateYtProgress(status);
    if (status.phase === 'pending' || status.phase === 'converting') {
      startYtStatusPolling();
    }
  }).catch(err => {
    updateYtProgress({ phase: 'error', error: err?.message });
  });
});

// ======= 初始化 =======
listContainer.addEventListener('click', handleListClick);
listContainer.addEventListener('pointerover', handlePreviewPointerOver);
listContainer.addEventListener('pointerout', handlePreviewPointerOut);
listContainer.addEventListener('scroll', () => hideImagePreview());
loadResources();
