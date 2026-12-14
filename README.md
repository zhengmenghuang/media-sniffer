# 🎯 Media Sniffer

> 浏览器媒体资源嗅探与下载插件 — 自动捕获当前页面的视频、音频、图片及 M3U8 流媒体资源

![Chrome](https://img.shields.io/badge/Chrome-MV3-green) ![Firefox](https://img.shields.io/badge/Firefox-MV2-orange) ![版本](https://img.shields.io/badge/版本-1.5.1-blue)

---

## ✨ 功能特性

| 功能 | 描述 |
|------|------|
| 🔍 **自动嗅探** | 通过 `webRequest` API 拦截所有网络请求，实时捕获媒体资源 |
| 🎬 **视频资源** | 支持 MP4、WebM、MKV、FLV、AVI、MOV 等格式 |
| 🎵 **音频资源** | 支持 MP3、AAC、OGG、FLAC、WAV 等格式 |
| 🖼 **图片资源** | 支持 JPG、PNG、GIF、WebP、AVIF、SVG 等格式 |
| 📡 **M3U8/HLS** | 捕获流媒体 M3U8 地址，一键复制供 ffmpeg 下载 |
| 🎯 **播放上下文识别** | DOM 播放状态 + 网络活跃度交叉打分，自动锁定"你正在看的那一个" |
| ⬇ **直接下载** | 普通媒体文件通过浏览器原生 API 直接下载 |
| 📋 **复制链接** | 一键复制资源 URL，配合外部工具使用 |
| 🔄 **实时更新** | 新资源自动推送到 Popup，无需手动刷新 |
| 🔎 **搜索过滤** | 支持按类型筛选和关键词搜索 |

---

## 📦 项目结构

```
media-sniffer/
├── manifest.json          # 插件配置（MV3，Chrome/Edge）
├── src/
│   ├── background.js      # Service Worker：网络请求拦截 + 资源存储
│   ├── content.js         # Content Script：DOM 元素扫描
│   ├── popup.html         # 弹窗 UI
│   ├── popup.js           # 弹窗逻辑
│   └── icons/             # 插件图标
│       ├── icon16.png
│       ├── icon48.png
│       └── icon128.png
└── scripts/
    ├── gen-icons.js       # SVG 图标生成脚本
    └── gen_icons.py       # PNG 图标生成脚本
```

---

## 🚀 安装方式

### Chrome / Edge（推荐）

1. 打开浏览器，访问 `chrome://extensions/`（Edge 为 `edge://extensions/`）
2. 右上角开启 **开发者模式**
3. 点击 **加载已解压的扩展程序**
4. 选择 `media-sniffer` 目录
5. 插件图标出现在工具栏 ✅

### Firefox

Firefox 使用 Manifest V2，需要修改 `manifest.json`：

```json
{
  "manifest_version": 2,
  "background": {
    "scripts": ["src/background.js"],
    "persistent": false
  },
  "browser_action": {
    "default_popup": "src/popup.html"
  }
}
```

然后访问 `about:debugging` → 加载临时附加组件 → 选择 `manifest.json`

---

## 📖 使用方法

1. 打开任意网页，开始浏览或播放视频
2. 点击工具栏的 🎯 图标打开插件
3. 资源会自动出现在列表中
4. 点击 **⬇ 下载** 直接保存文件
5. 点击 **复制链接** 获取资源 URL

### 🎯 快速找到"正在播放"的那一个

视频站会预加载下一条、缓存推荐流、塞广告分片，列表里几百条资源很难分辨。1.4.0 起插件会自动判定：

- 顶部 **播放面板**：显示当前播放的媒体（是否全屏/画中画、进度），并直接给出"下载这个"
- 列表默认按 **活跃度** 排序，而不是文件大小 —— 正在拉流的分片/文件排最前
- 每行带徽标：`🔥 播放中`（播放期间仍在产生新请求）、`⏱ Ns 前`、`⏳ 预加载`（不可见的隐藏 `<video>` / `link[rel=preload]`）
- 点击 **🔥 只看播放中**，一键过滤掉预加载和广告资源

> 对于抖音、B 站、腾讯视频这类使用 **MSE / blob:** 的播放器，真实地址不在 DOM 里。
> 插件会退化为"按实时分片流量锁定"：播放期间仍在被请求的分片就是当前流，面板里展示其中活跃度最高的一条。

### 📌 直接点名要哪一个（右键 / 框选）

排序终究是猜测。1.5.0 起可以跳过猜测，直接指定目标：

| 方式 | 操作 | 适用 |
|------|------|------|
| **右键菜单** | 在视频 / 音频 / 图片上右键 → `Media Sniffer` → `⬇ 下载此媒体` 或 `📋 复制资源地址` | 元素本身能右键命中的场景，一步到位、不用开 popup |
| **框选模式** | 点 popup 里的 **🎯 框选**，鼠标悬停高亮元素（显示 `video · 340×191 · 文件名`），点击锁定 | 元素被播放器控制层盖住、页面上有多个 `<video>` 需要确认是哪一个 |

指定后：

- 该资源在列表里打上 `📌 已指定`，**强制排到第一位**（权重 +2000，压过预加载惩罚和体积排序）
- 有效期 5 分钟，切换页面自动清除
- 右键下载会在页面底部给一条轻提示，动作本身不需要打开 popup

> 遮罩层：播放器控制条通常盖在 `<video>` 之上，右键命中的是那层 `div`。
> 插件会先向上找媒体祖先，再退到 `document.elementsFromPoint()` 穿透命中栈，两种方式都拿不到才认为不是媒体。

> MSE 播放器：`<video>` 的地址是 `blob:`，右键它拿不到可下载的 URL。
> 此时自动退化为"当前活跃流"，并在提示里说明原因。

### M3U8 流媒体下载

M3U8 是分片流媒体格式，无法直接下载，推荐以下方式：

```bash
# 使用 ffmpeg 下载（推荐）
ffmpeg -i "https://example.com/video.m3u8" -c copy output.mp4

# 使用 N_m3u8DL-RE（Windows 友好）
N_m3u8DL-RE "https://example.com/video.m3u8" --save-name output
```

---

## 🛠 技术原理

```
浏览器网络层
    ↓ chrome.webRequest.onResponseStarted
background.js（Service Worker）
    → 根据 MIME 类型 + URL 扩展名识别媒体类型
    → 存储到 resourceStore (Map<tabId, Map<key, ResourceItem>>)
    → 记录每个资源的命中次数 / 最近请求时间 / 播放期间命中
    → 维护 pins（用户通过右键 / 框选点名的目标）
    → 推送消息到 Popup
    ↑
content.js（Content Script）
    → 扫描 <video> <audio> <img> <source> 等 DOM 标签
    → MutationObserver 监听动态新增节点
    → 每秒上报播放上下文：哪个 <video> 在播、占屏面积、全屏/画中画、
      真实 src（含 blob:）、疑似预加载的隐藏媒体
    → contextmenu 捕获阶段缓存命中的媒体元素（onClicked 拿不到 DOM 元素）
    → picker 模式：悬停高亮 + 点击锁定
    ↑
popup.js（弹窗）
    → 从 background.js 拉取资源列表 + 播放上下文
    → 实时接收推送，1.5s 轮询刷新活跃度
    → 触发下载 / 复制链接 / 框选
```

### 活跃度打分（scoreResource）

| 信号 | 权重 |
|------|------|
| **用户显式指定（右键 / 框选）** | **+2000** |
| 命中 DOM 中正在播放元素的 `currentSrc` / `src` | +1000 |
| 播放中，且 5s 内仍在产生新请求 | +220 |
| 播放中，1min 内有过请求 | +90 |
| 播放期间每分钟请求次数（分片流特征） | +6/次（上限 36） |
| 播放期间曾被请求过 | +60 |
| M3U8 主播放列表 | +40 |
| 文件体积（仅作同分时的次要因子） | +4·log10(size) |
| 出现在 `link[rel=preload]` / 不可见 `<video>` 上 | −350 |
| 播放中但 20s 无新请求（已缓完 / 预取） | −80 ※ |
| 播放中却从未在播放期间出现 | −40 ※ |

※ 两条"无新请求"惩罚对**正在播放的那个元素**不生效：短片段、单次请求就下载完的视频，
之后本来就不会再发请求，不能因此把它判成冷资源。它的活跃度直接由 `isPlaybackTarget()` 钉在 `hot`。

播放状态由 `isPlaybackFresh()` 保鲜（6s 心跳），暂停/切换/关闭播放器后会自然失效。
用户指定（pin）单独保鲜 5 分钟，标签关闭或页面导航时清除。

### 会被丢弃的响应

捕获在入库前先过一道 `isFalsePositive()`，避免列表被无意义的请求淹掉：

| 丢弃条件 | 原因 |
|---|---|
| `statusCode >= 400` | 响应体是错误页，不是资源 |
| `text/html`、`application/json`、`text/xml` | URL 后缀在骗人（404 壳、跳转页、防盗链拦截页） |
| `favicon.ico` | 每个站点都会请求，对下载毫无价值 |

例外：`m3u8` 播放列表常被服务器当 `text/plain` 返回，这类会保留。

---

## ⚠️ 注意事项

- **需要在页面加载过程中打开插件**，已经加载完毕的资源通过 DOM 扫描补全
- 部分网站使用 **加密 HLS / DRM** 保护，M3U8 地址即使复制也可能无法下载
- 图片类资源较多时，建议使用 **类型筛选** 快速定位
- 如遇权限问题，确保插件在 `chrome://extensions/` 中已启用"访问所有网站"权限

---

## 🗺 后续可扩展功能

- [ ] 批量下载（选择多个资源一键打包）
- [x] 右键菜单嗅探（在图片/视频上右键直接下载）
- [x] 框选目标（页面上点选具体元素）
- [ ] 历史记录（记录已嗅探资源）
- [ ] 黑名单域名（忽略广告/追踪像素）
- [ ] 自定义文件名模板

---

## 📄 License

MIT © 2026
