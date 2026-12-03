// Dopame OS (acde) <-> PeerTube 增强工具前端抽屉模块 (4 个实用新功能)

const STYLE_ID = '__acde-addons-styles';
const FAB_ID = '__acde-addons-fab';
const BACKDROP_ID = '__acde-addons-backdrop';
const DRAWER_ID = '__acde-addons-drawer';
const INIT_FLAG = '__acdeAddonsPanelInitialized';

function mountRoot() {
  return document.body || document.documentElement;
}

function isDarkTheme() {
  try {
    const saved = localStorage.getItem('theme') || '';
    if (/dark/i.test(saved)) return true;
    if (/light/i.test(saved)) return false;
  } catch {}
  if (document.body?.classList.contains('dark') || document.documentElement?.dataset?.theme === 'dark') {
    return true;
  }
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function getOAuthHeader() {
  try {
    let token = localStorage.getItem('access_token');
    let tokenType = localStorage.getItem('token_type') || 'Bearer';

    if (!token) {
      const rawJson = localStorage.getItem('peertube-oauth-token');
      if (rawJson) {
        const parsed = JSON.parse(rawJson);
        token = parsed?.access_token || parsed?.accessToken || '';
        tokenType = parsed?.token_type || parsed?.tokenType || tokenType;
      }
    }

    if (!token || !String(token).trim()) return null;
    const normalizedType = String(tokenType).trim().toLowerCase() === 'bearer' ? 'Bearer' : String(tokenType).trim() || 'Bearer';
    return `${normalizedType} ${String(token).trim()}`;
  } catch {
    return null;
  }
}

async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  const authHeader = getOAuthHeader();
  if (authHeader && !headers.has('Authorization')) {
    headers.set('Authorization', authHeader);
  }
  return fetch(url, {
    ...options,
    headers,
    credentials: 'same-origin',
  });
}

async function readErrorMessage(res) {
  const fallback = `请求失败 (HTTP ${res.status})`;
  try {
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('application/json')) {
      const data = await res.json();
      return data?.message || data?.detail || data?.error || fallback;
    }
    const text = (await res.text()).trim();
    return text ? text.slice(0, 200) : fallback;
  } catch {
    return fallback;
  }
}

function parseVideoIdFromPath(pathname) {
  if (!pathname) return '';
  let match = pathname.match(/^\/w\/(?!p\/)([^/?#]+)/);
  if (match) return decodeURIComponent(match[1]);

  match = pathname.match(/^\/videos\/watch\/(?!playlist\/)([^/?#]+)/);
  if (match) return decodeURIComponent(match[1]);

  match = pathname.match(/^\/videos\/embed\/([^/?#]+)/);
  if (match) return decodeURIComponent(match[1]);

  return '';
}

function parsePlaylistIdFromPath(pathname) {
  if (!pathname) return '';
  let match = pathname.match(/^\/w\/p\/([^/?#]+)/);
  if (match) return decodeURIComponent(match[1]);

  match = pathname.match(/^\/videos\/watch\/playlist\/([^/?#]+)/);
  if (match) return decodeURIComponent(match[1]);

  match = pathname.match(/^\/(?:my-library\/)?video-playlists\/([^/?#]+)/);
  if (match) return decodeURIComponent(match[1]);

  return '';
}

function extractPathnameFromUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    return new URL(rawUrl, location.origin).pathname;
  } catch {
    return '';
  }
}

function detectCurrentVideoId() {
  const fromLocation = parseVideoIdFromPath(location.pathname);
  if (fromLocation) return fromLocation;

  const metaSelectors = [
    'meta[property="og:url"]',
    'link[rel="canonical"]',
    'meta[name="twitter:player"]',
  ];
  for (const selector of metaSelectors) {
    const el = document.querySelector(selector);
    const val = el?.getAttribute('content') || el?.getAttribute('href');
    const id = parseVideoIdFromPath(extractPathnameFromUrl(val));
    if (id) return id;
  }

  const activeLink = document.querySelector(
    '.playlist-video-item.active a[href*="/w/"], .playlist-element.active a[href*="/w/"], my-video-watch-playlist .active a[href*="/w/"]'
  );
  if (activeLink) {
    const id = parseVideoIdFromPath(extractPathnameFromUrl(activeLink.getAttribute('href')));
    if (id) return id;
  }

  return '';
}

function detectCurrentPlaylistId() {
  const fromLocation = parsePlaylistIdFromPath(location.pathname);
  if (fromLocation) return fromLocation;

  const metaSelectors = [
    'meta[property="og:url"]',
    'link[rel="canonical"]',
  ];
  for (const selector of metaSelectors) {
    const el = document.querySelector(selector);
    const val = el?.getAttribute('content') || el?.getAttribute('href');
    const id = parsePlaylistIdFromPath(extractPathnameFromUrl(val));
    if (id) return id;
  }

  return '';
}

function normalizeIdInput(raw, kind) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('/')) {
    const pathname = extractPathnameFromUrl(trimmed) || trimmed;
    const parsed = kind === 'playlist' ? parsePlaylistIdFromPath(pathname) : parseVideoIdFromPath(pathname);
    if (parsed) return parsed;
  }
  return trimmed;
}

function formatTime(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const secs = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function getVideoElement() {
  return document.querySelector('video');
}

function isSafeImageSrc(src) {
  if (typeof src !== 'string') return false;
  return src.startsWith('data:image/') || src.startsWith('/') || src.startsWith('http://') || src.startsWith('https://');
}

function parseDownloadFilename(contentDisposition, fallback) {
  if (!contentDisposition) return fallback;
  const utf8Match = contentDisposition.match(/filename\*=UTF-8''([^;\s]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].replace(/["']/g, ''));
    } catch {}
  }
  const plainMatch = contentDisposition.match(/filename="?([^";\r\n]+)"?/i);
  if (plainMatch && plainMatch[1]) {
    return plainMatch[1].trim();
  }
  return fallback;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  mountRoot().appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function refreshPageThumbnails() {
  const stamp = String(Date.now());
  const images = document.querySelectorAll('img');
  for (const img of images) {
    const rawSrc = img.getAttribute('src');
    if (!rawSrc || (!rawSrc.includes('/thumbnails/') && !rawSrc.includes('/previews/') && !rawSrc.includes('/lazy-static/'))) {
      continue;
    }
    try {
      const parsed = new URL(rawSrc, location.origin);
      parsed.searchParams.set('_t', stamp);
      img.setAttribute('src', `${parsed.pathname}${parsed.search}`);
    } catch {}
  }

  const video = getVideoElement();
  const poster = video?.getAttribute('poster');
  if (poster) {
    try {
      const parsed = new URL(poster, location.origin);
      parsed.searchParams.set('_t', stamp);
      video.setAttribute('poster', `${parsed.pathname}${parsed.search}`);
    } catch {}
  }
}

function ensureStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .__acde-addons-fab {
      position: fixed;
      right: 14px;
      bottom: 14px;
      z-index: 2147482000;
      appearance: none;
      border: 1px solid rgba(0, 0, 0, 0.14);
      border-radius: 999px;
      padding: 6px 13px;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12px;
      font-weight: 500;
      line-height: 1.35;
      cursor: pointer;
      background: rgba(255, 255, 255, 0.94);
      color: #18181b;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.16);
    }
    .__acde-addons-fab:hover,
    .__acde-addons-fab:focus-visible {
      border-color: #f1680d;
      outline: none;
    }
    .__acde-addons-backdrop {
      position: fixed;
      inset: 0;
      z-index: 2147482500;
      display: flex;
      justify-content: flex-end;
      background: rgba(0, 0, 0, 0.42);
      backdrop-filter: blur(2px);
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .__acde-addons-backdrop[hidden] {
      display: none;
    }
    .__acde-addons-drawer {
      --acde-bg: #ffffff;
      --acde-surface: #f7f7f8;
      --acde-fg: #18181b;
      --acde-muted: #52525b;
      --acde-border: rgba(0, 0, 0, 0.12);
      --acde-accent: #f1680d;
      --acde-accent-hover: #d95a07;
      --acde-danger: #dc2626;
      width: min(440px, 100vw);
      height: 100vh;
      display: flex;
      flex-direction: column;
      box-sizing: border-box;
      background: var(--acde-bg);
      color: var(--acde-fg);
      border-left: 1px solid var(--acde-border);
      box-shadow: -12px 0 36px rgba(0, 0, 0, 0.22);
    }
    .__acde-addons-drawer.is-dark,
    .__acde-addons-fab.is-dark {
      --acde-bg: #18181b;
      --acde-surface: #232329;
      --acde-fg: #f4f4f5;
      --acde-muted: #a1a1aa;
      --acde-border: rgba(255, 255, 255, 0.14);
      --acde-danger: #f87171;
    }
    .__acde-addons-fab.is-dark {
      background: rgba(30, 30, 34, 0.94);
      color: #f4f4f5;
      border-color: rgba(255, 255, 255, 0.18);
    }
    @media (prefers-color-scheme: dark) {
      .__acde-addons-drawer {
        --acde-bg: #18181b;
        --acde-surface: #232329;
        --acde-fg: #f4f4f5;
        --acde-muted: #a1a1aa;
        --acde-border: rgba(255, 255, 255, 0.14);
        --acde-danger: #f87171;
      }
      .__acde-addons-fab {
        background: rgba(30, 30, 34, 0.94);
        color: #f4f4f5;
        border-color: rgba(255, 255, 255, 0.18);
      }
    }
    .__acde-addons-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 18px;
      border-bottom: 1px solid var(--acde-border);
    }
    .__acde-addons-title {
      margin: 0;
      font-size: 16px;
      font-weight: 600;
    }
    .__acde-addons-tabs {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 4px;
      padding: 10px 14px;
      border-bottom: 1px solid var(--acde-border);
      background: var(--acde-surface);
    }
    .__acde-addons-tab {
      appearance: none;
      border: 1px solid transparent;
      border-radius: 6px;
      padding: 7px 6px;
      font-size: 12px;
      font-weight: 500;
      line-height: 1.3;
      cursor: pointer;
      background: transparent;
      color: var(--acde-muted);
      text-align: center;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .__acde-addons-tab[aria-selected="true"] {
      background: var(--acde-bg);
      color: var(--acde-fg);
      border-color: var(--acde-border);
      font-weight: 600;
    }
    .__acde-addons-tab:focus-visible {
      outline: 2px solid var(--acde-accent);
      outline-offset: 1px;
    }
    .__acde-addons-body {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 16px 18px 24px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .__acde-addons-field {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .__acde-addons-label {
      font-size: 12px;
      font-weight: 600;
      color: var(--acde-fg);
    }
    .__acde-addons-input,
    .__acde-addons-select,
    .__acde-addons-textarea {
      width: 100%;
      box-sizing: border-box;
      padding: 8px 10px;
      border-radius: 6px;
      border: 1px solid var(--acde-border);
      background: var(--acde-bg);
      color: var(--acde-fg);
      font-size: 13px;
      font-family: inherit;
    }
    .__acde-addons-textarea {
      resize: vertical;
      min-height: 84px;
    }
    .__acde-addons-input:focus,
    .__acde-addons-select:focus,
    .__acde-addons-textarea:focus {
      outline: none;
      border-color: var(--acde-accent);
      box-shadow: 0 0 0 2px rgba(241, 104, 13, 0.22);
    }
    .__acde-addons-row {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    .__acde-addons-row > .__acde-addons-input,
    .__acde-addons-row > .__acde-addons-select {
      flex: 1 1 auto;
      min-width: 0;
    }
    .__acde-addons-btn {
      appearance: none;
      border: 1px solid var(--acde-border);
      border-radius: 6px;
      padding: 7px 12px;
      font-size: 13px;
      font-weight: 500;
      line-height: 1.35;
      cursor: pointer;
      background: var(--acde-surface);
      color: var(--acde-fg);
      white-space: nowrap;
    }
    .__acde-addons-btn:hover:not(:disabled) {
      border-color: var(--acde-accent);
    }
    .__acde-addons-btn:disabled {
      opacity: 0.52;
      cursor: not-allowed;
    }
    .__acde-addons-btn-primary {
      border-color: var(--acde-accent);
      background: var(--acde-accent);
      color: #ffffff;
    }
    .__acde-addons-btn-primary:hover:not(:disabled) {
      background: var(--acde-accent-hover);
      border-color: var(--acde-accent-hover);
    }
    .__acde-addons-btn-danger {
      color: var(--acde-danger);
    }
    .__acde-addons-panel {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .__acde-addons-panel[hidden] {
      display: none;
    }
    .__acde-addons-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }
    .__acde-addons-frame-btn {
      appearance: none;
      padding: 4px;
      border-radius: 8px;
      border: 2px solid var(--acde-border);
      background: var(--acde-surface);
      color: var(--acde-fg);
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 4px;
      text-align: center;
    }
    .__acde-addons-frame-btn[aria-pressed="true"] {
      border-color: var(--acde-accent);
      box-shadow: 0 0 0 2px rgba(241, 104, 13, 0.22);
    }
    .__acde-addons-frame-btn img {
      width: 100%;
      aspect-ratio: 16 / 9;
      object-fit: cover;
      border-radius: 5px;
      display: block;
    }
    .__acde-addons-frame-btn span {
      font-size: 11px;
      color: var(--acde-muted);
    }
    .__acde-addons-notes {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .__acde-addons-note-item {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--acde-border);
      background: var(--acde-surface);
    }
    .__acde-addons-note-time {
      appearance: none;
      border: 1px solid var(--acde-border);
      border-radius: 5px;
      padding: 3px 7px;
      font-size: 12px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      cursor: pointer;
      background: var(--acde-bg);
      color: var(--acde-accent);
      flex-shrink: 0;
    }
    .__acde-addons-note-text {
      flex: 1 1 auto;
      font-size: 13px;
      line-height: 1.45;
      word-break: break-word;
      padding-top: 2px;
    }
    .__acde-addons-empty {
      margin: 4px 0;
      font-size: 13px;
      color: var(--acde-muted);
    }
    .__acde-addons-divider {
      border: none;
      border-top: 1px solid var(--acde-border);
      margin: 4px 0;
    }
    .__acde-addons-status {
      margin: 0;
      padding: 8px 12px;
      border-top: 1px solid var(--acde-border);
      font-size: 12px;
      line-height: 1.45;
      min-height: 34px;
      box-sizing: border-box;
      color: var(--acde-muted);
      background: var(--acde-surface);
    }
    .__acde-addons-status[data-tone="error"] {
      color: var(--acde-danger);
    }
    .__acde-addons-status[data-tone="success"] {
      color: var(--acde-accent);
    }
  `;
  (document.head || document.documentElement).appendChild(style);
}

function createField(labelText, inputEl, inputId) {
  const wrap = document.createElement('div');
  wrap.className = '__acde-addons-field';
  const label = document.createElement('label');
  label.className = '__acde-addons-label';
  label.htmlFor = inputId;
  label.textContent = labelText;
  inputEl.id = inputId;
  wrap.appendChild(label);
  wrap.appendChild(inputEl);
  return wrap;
}

export function initAddonsPanel() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  if (window.self !== window.top) return null;
  if (location.pathname.startsWith('/videos/embed')) return null;

  if (window[INIT_FLAG]) {
    return window.__acdeAddonsPanelApi || null;
  }
  window[INIT_FLAG] = true;

  let activeTab = 'keyframes';
  let isOpen = false;
  let lastFocused = null;
  let selectedFrameToken = '';
  let lastLoadedNotesVideoId = '';
  let lastPathname = location.pathname;

  ensureStyles();

  // 右下角主屏克制入口按钮
  const fab = document.createElement('button');
  fab.id = FAB_ID;
  fab.type = 'button';
  fab.className = '__acde-addons-fab';
  fab.textContent = '增强工具';
  fab.setAttribute('aria-label', '打开 PeerTube 增强工具');
  fab.setAttribute('aria-haspopup', 'dialog');
  fab.setAttribute('aria-expanded', 'false');
  fab.setAttribute('aria-controls', DRAWER_ID);

  // 右侧滑出抽屉
  const backdrop = document.createElement('div');
  backdrop.id = BACKDROP_ID;
  backdrop.className = '__acde-addons-backdrop';
  backdrop.hidden = true;

  const drawer = document.createElement('div');
  drawer.id = DRAWER_ID;
  drawer.className = '__acde-addons-drawer';
  drawer.setAttribute('role', 'dialog');
  drawer.setAttribute('aria-modal', 'true');
  drawer.setAttribute('aria-labelledby', '__acde-addons-title');

  const header = document.createElement('div');
  header.className = '__acde-addons-header';
  const title = document.createElement('h2');
  title.id = '__acde-addons-title';
  title.className = '__acde-addons-title';
  title.textContent = '增强工具';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = '__acde-addons-btn';
  closeBtn.textContent = '关闭';
  closeBtn.setAttribute('aria-label', '关闭增强工具');
  header.appendChild(title);
  header.appendChild(closeBtn);

  // 标签栏
  const tabDefs = [
    { id: 'keyframes', label: '多帧封面' },
    { id: 'clip', label: '片段裁剪 / GIF' },
    { id: 'notes', label: '时间轴笔记' },
    { id: 'playlists', label: '播放列表导入导出' },
  ];

  const tablist = document.createElement('div');
  tablist.className = '__acde-addons-tabs';
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', '增强功能分类');

  const tabButtons = new Map();
  const tabPanels = new Map();

  for (const def of tabDefs) {
    const tabBtn = document.createElement('button');
    tabBtn.type = 'button';
    tabBtn.id = `__acde-tab-${def.id}`;
    tabBtn.className = '__acde-addons-tab';
    tabBtn.setAttribute('role', 'tab');
    tabBtn.setAttribute('aria-selected', def.id === activeTab ? 'true' : 'false');
    tabBtn.setAttribute('aria-controls', `__acde-panel-${def.id}`);
    tabBtn.tabIndex = def.id === activeTab ? 0 : -1;
    tabBtn.textContent = def.label;
    tablist.appendChild(tabBtn);
    tabButtons.set(def.id, tabBtn);
  }

  const body = document.createElement('div');
  body.className = '__acde-addons-body';

  // 视频 ID 上下文栏（供前 3 个视频工具复用）
  const videoIdInput = document.createElement('input');
  videoIdInput.type = 'text';
  videoIdInput.className = '__acde-addons-input';
  videoIdInput.placeholder = '输入或粘贴视频 ID / 链接';
  const videoContextField = createField('当前视频 ID', videoIdInput, '__acde-addons-video-id');
  body.appendChild(videoContextField);

  // 状态栏
  const statusEl = document.createElement('p');
  statusEl.className = '__acde-addons-status';
  statusEl.setAttribute('role', 'status');
  statusEl.setAttribute('aria-live', 'polite');

  function setStatus(text, tone = 'info') {
    statusEl.textContent = text || '';
    statusEl.dataset.tone = tone;
  }

  function getActiveVideoId() {
    return normalizeIdInput(videoIdInput.value, 'video');
  }

  // --- Tab 1: 多帧封面 ---
  const keyframesPanel = document.createElement('section');
  keyframesPanel.id = '__acde-panel-keyframes';
  keyframesPanel.className = '__acde-addons-panel';
  keyframesPanel.setAttribute('role', 'tabpanel');
  keyframesPanel.setAttribute('aria-labelledby', '__acde-tab-keyframes');

  const extractBtn = document.createElement('button');
  extractBtn.type = 'button';
  extractBtn.className = '__acde-addons-btn __acde-addons-btn-primary';
  extractBtn.textContent = '抽取 6 帧封面';

  const framesGrid = document.createElement('div');
  framesGrid.className = '__acde-addons-grid';
  framesGrid.setAttribute('role', 'group');
  framesGrid.setAttribute('aria-label', '候选封面帧');

  const applyCoverBtn = document.createElement('button');
  applyCoverBtn.type = 'button';
  applyCoverBtn.className = '__acde-addons-btn';
  applyCoverBtn.textContent = '设为封面';
  applyCoverBtn.disabled = true;

  keyframesPanel.appendChild(extractBtn);
  keyframesPanel.appendChild(framesGrid);
  keyframesPanel.appendChild(applyCoverBtn);
  tabPanels.set('keyframes', keyframesPanel);

  // --- Tab 2: 片段裁剪 / GIF ---
  const clipPanel = document.createElement('section');
  clipPanel.id = '__acde-panel-clip';
  clipPanel.className = '__acde-addons-panel';
  clipPanel.setAttribute('role', 'tabpanel');
  clipPanel.setAttribute('aria-labelledby', '__acde-tab-clip');
  clipPanel.hidden = true;

  const startSecInput = document.createElement('input');
  startSecInput.type = 'number';
  startSecInput.min = '0';
  startSecInput.step = '0.1';
  startSecInput.value = '0';
  startSecInput.className = '__acde-addons-input';

  const fillCurrentBtn = document.createElement('button');
  fillCurrentBtn.type = 'button';
  fillCurrentBtn.className = '__acde-addons-btn';
  fillCurrentBtn.textContent = '填入当前播放时间';

  const startWrap = createField('起始秒数', startSecInput, '__acde-addons-start-sec');
  const startRow = document.createElement('div');
  startRow.className = '__acde-addons-row';
  startSecInput.remove();
  startRow.appendChild(startSecInput);
  startRow.appendChild(fillCurrentBtn);
  startWrap.appendChild(startRow);

  const endSecInput = document.createElement('input');
  endSecInput.type = 'number';
  endSecInput.min = '0.1';
  endSecInput.step = '0.1';
  endSecInput.value = '5';
  endSecInput.className = '__acde-addons-input';

  const fillEndBtn = document.createElement('button');
  fillEndBtn.type = 'button';
  fillEndBtn.className = '__acde-addons-btn';
  fillEndBtn.textContent = '设为结束时间';

  const endWrap = createField('结束秒数', endSecInput, '__acde-addons-end-sec');
  const endRow = document.createElement('div');
  endRow.className = '__acde-addons-row';
  endSecInput.remove();
  endRow.appendChild(endSecInput);
  endRow.appendChild(fillEndBtn);
  endWrap.appendChild(endRow);

  const clipFormatSelect = document.createElement('select');
  clipFormatSelect.className = '__acde-addons-select';
  for (const opt of [
    { value: 'mp4', label: 'MP4' },
    { value: 'gif', label: 'GIF' },
  ]) {
    const optionEl = document.createElement('option');
    optionEl.value = opt.value;
    optionEl.textContent = opt.label;
    clipFormatSelect.appendChild(optionEl);
  }
  const clipFormatField = createField('导出格式', clipFormatSelect, '__acde-addons-clip-format');

  const exportClipBtn = document.createElement('button');
  exportClipBtn.type = 'button';
  exportClipBtn.className = '__acde-addons-btn __acde-addons-btn-primary';
  exportClipBtn.textContent = '导出片段';

  clipPanel.appendChild(startWrap);
  clipPanel.appendChild(endWrap);
  clipPanel.appendChild(clipFormatField);
  clipPanel.appendChild(exportClipBtn);
  tabPanels.set('clip', clipPanel);

  // --- Tab 3: 时间轴笔记 ---
  const notesPanel = document.createElement('section');
  notesPanel.id = '__acde-panel-notes';
  notesPanel.className = '__acde-addons-panel';
  notesPanel.setAttribute('role', 'tabpanel');
  notesPanel.setAttribute('aria-labelledby', '__acde-tab-notes');
  notesPanel.hidden = true;

  const noteForm = document.createElement('form');
  noteForm.className = '__acde-addons-field';

  const noteInput = document.createElement('input');
  noteInput.type = 'text';
  noteInput.className = '__acde-addons-input';
  noteInput.placeholder = '输入当前时间点的笔记';

  const addNoteBtn = document.createElement('button');
  addNoteBtn.type = 'submit';
  addNoteBtn.className = '__acde-addons-btn __acde-addons-btn-primary';
  addNoteBtn.textContent = '添加笔记';

  const noteLabel = document.createElement('label');
  noteLabel.className = '__acde-addons-label';
  noteLabel.htmlFor = '__acde-addons-note-input';
  noteLabel.textContent = '记录当前时间点笔记';
  noteInput.id = '__acde-addons-note-input';

  const noteRow = document.createElement('div');
  noteRow.className = '__acde-addons-row';
  noteRow.appendChild(noteInput);
  noteRow.appendChild(addNoteBtn);

  noteForm.appendChild(noteLabel);
  noteForm.appendChild(noteRow);

  const notesList = document.createElement('ul');
  notesList.className = '__acde-addons-notes';

  notesPanel.appendChild(noteForm);
  notesPanel.appendChild(notesList);
  tabPanels.set('notes', notesPanel);

  // --- Tab 4: 播放列表导入导出 ---
  const playlistsPanel = document.createElement('section');
  playlistsPanel.id = '__acde-panel-playlists';
  playlistsPanel.className = '__acde-addons-panel';
  playlistsPanel.setAttribute('role', 'tabpanel');
  playlistsPanel.setAttribute('aria-labelledby', '__acde-tab-playlists');
  playlistsPanel.hidden = true;

  const playlistSelect = document.createElement('select');
  playlistSelect.className = '__acde-addons-select';
  const defaultPlOpt = document.createElement('option');
  defaultPlOpt.value = '';
  defaultPlOpt.textContent = '选择播放列表';
  playlistSelect.appendChild(defaultPlOpt);
  const playlistSelectField = createField('播放列表', playlistSelect, '__acde-addons-playlist-select');

  const playlistIdInput = document.createElement('input');
  playlistIdInput.type = 'text';
  playlistIdInput.className = '__acde-addons-input';
  playlistIdInput.placeholder = '输入或粘贴播放列表 ID / 链接';
  const playlistIdField = createField('播放列表 ID', playlistIdInput, '__acde-addons-playlist-id');

  const exportRow = document.createElement('div');
  exportRow.className = '__acde-addons-row';
  const exportJsonBtn = document.createElement('button');
  exportJsonBtn.type = 'button';
  exportJsonBtn.className = '__acde-addons-btn';
  exportJsonBtn.textContent = '导出 JSON';
  const exportM3uBtn = document.createElement('button');
  exportM3uBtn.type = 'button';
  exportM3uBtn.className = '__acde-addons-btn';
  exportM3uBtn.textContent = '导出 M3U';
  exportRow.appendChild(exportJsonBtn);
  exportRow.appendChild(exportM3uBtn);

  const divider = document.createElement('hr');
  divider.className = '__acde-addons-divider';

  const importNameInput = document.createElement('input');
  importNameInput.type = 'text';
  importNameInput.className = '__acde-addons-input';
  importNameInput.placeholder = '新播放列表名称';
  const importNameField = createField('新播放列表名称（可选）', importNameInput, '__acde-addons-import-name');

  const importFormatSelect = document.createElement('select');
  importFormatSelect.className = '__acde-addons-select';
  for (const opt of [
    { value: 'auto', label: '自动识别' },
    { value: 'json', label: 'JSON' },
    { value: 'm3u', label: 'M3U' },
  ]) {
    const optionEl = document.createElement('option');
    optionEl.value = opt.value;
    optionEl.textContent = opt.label;
    importFormatSelect.appendChild(optionEl);
  }
  const importFormatField = createField('导入格式', importFormatSelect, '__acde-addons-import-format');

  const importFileInput = document.createElement('input');
  importFileInput.type = 'file';
  importFileInput.accept = '.json,.m3u,.m3u8,application/json,audio/x-mpegurl';
  importFileInput.className = '__acde-addons-input';
  const importFileField = createField('选择清单文件', importFileInput, '__acde-addons-import-file');

  const importTextArea = document.createElement('textarea');
  importTextArea.className = '__acde-addons-textarea';
  importTextArea.placeholder = '粘贴 JSON 或 #EXTM3U 内容';
  const importTextField = createField('清单内容', importTextArea, '__acde-addons-import-content');

  const importSubmitBtn = document.createElement('button');
  importSubmitBtn.type = 'button';
  importSubmitBtn.className = '__acde-addons-btn __acde-addons-btn-primary';
  importSubmitBtn.textContent = '导入新建播放列表';

  playlistsPanel.appendChild(playlistSelectField);
  playlistsPanel.appendChild(playlistIdField);
  playlistsPanel.appendChild(exportRow);
  playlistsPanel.appendChild(divider);
  playlistsPanel.appendChild(importNameField);
  playlistsPanel.appendChild(importFormatField);
  playlistsPanel.appendChild(importFileField);
  playlistsPanel.appendChild(importTextField);
  playlistsPanel.appendChild(importSubmitBtn);
  tabPanels.set('playlists', playlistsPanel);

  body.appendChild(keyframesPanel);
  body.appendChild(clipPanel);
  body.appendChild(notesPanel);
  body.appendChild(playlistsPanel);

  drawer.appendChild(header);
  drawer.appendChild(tablist);
  drawer.appendChild(body);
  drawer.appendChild(statusEl);
  backdrop.appendChild(drawer);

  // --- 交互与业务逻辑 ---
  function syncThemeClasses() {
    const dark = isDarkTheme();
    fab.classList.toggle('is-dark', dark);
    drawer.classList.toggle('is-dark', dark);
  }

  function syncIdsFromPage(force = false) {
    const detectedVideo = detectCurrentVideoId();
    if (detectedVideo && (force || !videoIdInput.value.trim())) {
      videoIdInput.value = detectedVideo;
    }
    const detectedPlaylist = detectCurrentPlaylistId();
    if (detectedPlaylist && (force || !playlistIdInput.value.trim())) {
      playlistIdInput.value = detectedPlaylist;
    }
  }

  function renderNotesList(notes) {
    notesList.replaceChildren();
    if (!Array.isArray(notes) || notes.length === 0) {
      const empty = document.createElement('li');
      empty.className = '__acde-addons-empty';
      empty.textContent = '暂无时间轴笔记';
      notesList.appendChild(empty);
      return;
    }

    for (const item of notes) {
      const li = document.createElement('li');
      li.className = '__acde-addons-note-item';

      const timeBtn = document.createElement('button');
      timeBtn.type = 'button';
      timeBtn.className = '__acde-addons-note-time';
      timeBtn.textContent = formatTime(item.timeSec);
      timeBtn.setAttribute('aria-label', `跳转到 ${formatTime(item.timeSec)}`);
      timeBtn.addEventListener('click', () => {
        const video = getVideoElement();
        if (!video) {
          setStatus('当前页面未找到播放器', 'error');
          return;
        }
        video.currentTime = Number(item.timeSec) || 0;
        const playPromise = video.play?.();
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.catch(() => {});
        }
        setStatus(`已跳转到 ${formatTime(item.timeSec)}`, 'success');
      });

      const textSpan = document.createElement('span');
      textSpan.className = '__acde-addons-note-text';
      textSpan.textContent = String(item.note ?? '');

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = '__acde-addons-btn __acde-addons-btn-danger';
      delBtn.textContent = '删除';
      delBtn.setAttribute('aria-label', `删除笔记 ${String(item.note ?? '').slice(0, 20)}`);
      delBtn.addEventListener('click', async () => {
        const videoId = getActiveVideoId();
        if (!videoId) return;
        delBtn.disabled = true;
        try {
          const res = await apiFetch(
            `/__acde/api/videos/${encodeURIComponent(videoId)}/notes/${encodeURIComponent(item.id)}`,
            { method: 'DELETE' }
          );
          if (!res.ok) {
            setStatus(await readErrorMessage(res), 'error');
            delBtn.disabled = false;
            return;
          }
          setStatus('已删除笔记', 'success');
          await loadNotes(true);
        } catch (err) {
          setStatus(err instanceof Error ? err.message : '删除笔记失败', 'error');
          delBtn.disabled = false;
        }
      });

      li.appendChild(timeBtn);
      li.appendChild(textSpan);
      li.appendChild(delBtn);
      notesList.appendChild(li);
    }
  }

  async function loadNotes(force = false) {
    const videoId = getActiveVideoId();
    if (!videoId) {
      notesList.replaceChildren();
      const empty = document.createElement('li');
      empty.className = '__acde-addons-empty';
      empty.textContent = '请先输入或打开视频页面';
      notesList.appendChild(empty);
      return;
    }
    if (!force && lastLoadedNotesVideoId === videoId) return;
    lastLoadedNotesVideoId = videoId;

    try {
      const res = await apiFetch(`/__acde/api/videos/${encodeURIComponent(videoId)}/notes`);
      if (!res.ok) {
        setStatus(await readErrorMessage(res), 'error');
        return;
      }
      const data = await res.json();
      renderNotesList(data?.notes || []);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : '加载笔记失败', 'error');
    }
  }

  async function resolveMyAccountPlaylistEndpoint() {
    try {
      const res = await apiFetch('/api/v1/users/me');
      if (!res.ok) return null;
      const me = await res.json();
      const account = me && me.account ? me.account : null;
      if (!account) return null;
      const nameWithHost = typeof account.nameWithHost === 'string' && account.nameWithHost
        ? account.nameWithHost
        : (account.name && account.host ? `${account.name}@${account.host}` : '');
      if (!nameWithHost) return null;
      return `/api/v1/accounts/${encodeURIComponent(nameWithHost)}/video-playlists?count=50&sort=-updatedAt&includeCollaborations=true`;
    } catch {
      return null;
    }
  }

  async function loadAvailablePlaylists() {
    const endpoints = [];
    if (getOAuthHeader()) {
      const mine = await resolveMyAccountPlaylistEndpoint();
      if (mine) endpoints.push(mine);
    }
    // 兜底：公共播放列表（未登录，或账户端点不可用时）
    endpoints.push('/api/v1/video-playlists?count=50');

    function renderList(list) {
      const currentVal = playlistIdInput.value.trim();
      playlistSelect.replaceChildren();
      const placeholderOpt = document.createElement('option');
      placeholderOpt.value = '';
      placeholderOpt.textContent = list.length > 0 ? '选择播放列表' : '暂无可选播放列表';
      playlistSelect.appendChild(placeholderOpt);

      for (const pl of list) {
        const val = String(pl.shortUUID || pl.uuid || pl.id || '');
        if (!val) continue;
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = pl.displayName || val;
        if (currentVal && (currentVal === val || currentVal === String(pl.id) || currentVal === pl.uuid)) {
          opt.selected = true;
        }
        playlistSelect.appendChild(opt);
      }
    }

    for (const endpoint of endpoints) {
      try {
        const res = await apiFetch(endpoint);
        if (!res.ok) continue;
        const payload = await res.json();
        const list = Array.isArray(payload?.data) ? payload.data : [];
        renderList(list);
        return;
      } catch {}
    }
  }

  function switchTab(nextTabId) {
    if (!tabPanels.has(nextTabId)) return;
    activeTab = nextTabId;
    for (const [id, btn] of tabButtons.entries()) {
      const selected = id === activeTab;
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      btn.tabIndex = selected ? 0 : -1;
    }
    for (const [id, panel] of tabPanels.entries()) {
      panel.hidden = id !== activeTab;
    }
    videoContextField.hidden = activeTab === 'playlists';

    if (activeTab === 'notes') {
      void loadNotes(true);
    } else if (activeTab === 'playlists') {
      void loadAvailablePlaylists();
    }
  }

  function openDrawer() {
    syncThemeClasses();
    syncIdsFromPage(false);
    lastFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    isOpen = true;
    backdrop.hidden = false;
    fab.setAttribute('aria-expanded', 'true');
    if (activeTab === 'notes') {
      void loadNotes(true);
    } else if (activeTab === 'playlists') {
      void loadAvailablePlaylists();
    }
    const activeTabBtn = tabButtons.get(activeTab);
    activeTabBtn?.focus();
  }

  function closeDrawer() {
    if (!isOpen) return;
    isOpen = false;
    backdrop.hidden = true;
    fab.setAttribute('aria-expanded', 'false');
    if (lastFocused && lastFocused.isConnected) {
      try {
        lastFocused.focus();
      } catch {}
    } else {
      fab.focus();
    }
  }

  // 事件绑定：抽屉开关与键盘导航
  fab.addEventListener('click', () => {
    if (isOpen) closeDrawer();
    else openDrawer();
  });
  closeBtn.addEventListener('click', closeDrawer);
  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop) closeDrawer();
  });

  function onGlobalKeyDown(event) {
    if (!isOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeDrawer();
    }
  }
  document.addEventListener('keydown', onGlobalKeyDown, true);

  for (const [id, btn] of tabButtons.entries()) {
    btn.addEventListener('click', () => switchTab(id));
    btn.addEventListener('keydown', (event) => {
      const ids = tabDefs.map((d) => d.id);
      const idx = ids.indexOf(id);
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        const nextId = ids[(idx + 1) % ids.length];
        switchTab(nextId);
        tabButtons.get(nextId)?.focus();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        const prevId = ids[(idx - 1 + ids.length) % ids.length];
        switchTab(prevId);
        tabButtons.get(prevId)?.focus();
      }
    });
  }

  videoIdInput.addEventListener('change', () => {
    const normalized = getActiveVideoId();
    if (normalized) videoIdInput.value = normalized;
    if (activeTab === 'notes') {
      void loadNotes(true);
    }
  });

  // --- 功能 1: 多帧封面 ---
  function renderFrames(frames) {
    framesGrid.replaceChildren();
    selectedFrameToken = '';
    applyCoverBtn.disabled = true;

    if (!Array.isArray(frames) || frames.length === 0) {
      setStatus('未抽取到可用画面帧', 'error');
      return;
    }

    const frameButtons = [];
    function selectFrame(token, activeBtn) {
      selectedFrameToken = token;
      applyCoverBtn.disabled = !token;
      for (const b of frameButtons) {
        b.setAttribute('aria-pressed', b === activeBtn ? 'true' : 'false');
      }
    }

    frames.forEach((frame, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = '__acde-addons-frame-btn';
      btn.setAttribute('aria-pressed', 'false');
      const timeLabel = formatTime(frame.timeSec);
      btn.setAttribute('aria-label', `第 ${index + 1} 帧 ${timeLabel}`);

      if (isSafeImageSrc(frame.dataUrl)) {
        const img = document.createElement('img');
        img.src = frame.dataUrl;
        img.alt = `第 ${index + 1} 帧（${timeLabel}）`;
        btn.appendChild(img);
      }
      const caption = document.createElement('span');
      caption.textContent = timeLabel;
      btn.appendChild(caption);

      btn.addEventListener('click', () => selectFrame(String(frame.token || ''), btn));
      frameButtons.push(btn);
      framesGrid.appendChild(btn);
    });

    if (frameButtons[0] && frames[0]?.token) {
      selectFrame(String(frames[0].token), frameButtons[0]);
    }
  }

  extractBtn.addEventListener('click', async () => {
    const videoId = getActiveVideoId();
    if (!videoId) {
      setStatus('请先输入或打开视频页面', 'error');
      return;
    }
    extractBtn.disabled = true;
    applyCoverBtn.disabled = true;
    setStatus('正在抽取 6 帧画面...', 'info');
    try {
      const res = await apiFetch(`/__acde/api/videos/${encodeURIComponent(videoId)}/keyframes`, {
        method: 'POST',
      });
      if (!res.ok) {
        setStatus(await readErrorMessage(res), 'error');
        return;
      }
      const data = await res.json();
      renderFrames(data?.frames || []);
      setStatus('已抽取 6 帧，请选择后点击设为封面', 'success');
    } catch (err) {
      setStatus(err instanceof Error ? err.message : '抽取封面帧失败', 'error');
    } finally {
      extractBtn.disabled = false;
    }
  });

  applyCoverBtn.addEventListener('click', async () => {
    const videoId = getActiveVideoId();
    if (!videoId || !selectedFrameToken) {
      setStatus('请先选择一帧画面', 'error');
      return;
    }
    applyCoverBtn.disabled = true;
    setStatus('正在更新封面...', 'info');
    try {
      const res = await apiFetch(`/__acde/api/videos/${encodeURIComponent(videoId)}/apply-cover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: selectedFrameToken }),
      });
      if (!res.ok) {
        setStatus(await readErrorMessage(res), 'error');
        return;
      }
      refreshPageThumbnails();
      setStatus('封面更新成功', 'success');
    } catch (err) {
      setStatus(err instanceof Error ? err.message : '设置封面失败', 'error');
    } finally {
      applyCoverBtn.disabled = !selectedFrameToken;
    }
  });

  // --- 功能 2: 片段裁剪 / GIF ---
  fillCurrentBtn.addEventListener('click', () => {
    const video = getVideoElement();
    if (!video) {
      setStatus('当前页面未找到播放器', 'error');
      return;
    }
    const current = Math.max(0, Number((video.currentTime || 0).toFixed(1)));
    startSecInput.value = String(current);
    const currentEnd = Number(endSecInput.value);
    if (!Number.isFinite(currentEnd) || currentEnd <= current) {
      const maxDuration = Number.isFinite(video.duration) && video.duration > current ? video.duration : current + 5;
      endSecInput.value = String(Number(Math.min(maxDuration, current + 5).toFixed(1)));
    }
    setStatus(`已填入起始时间 ${formatTime(current)}`, 'info');
  });

  fillEndBtn.addEventListener('click', () => {
    const video = getVideoElement();
    if (!video) {
      setStatus('当前页面未找到播放器', 'error');
      return;
    }
    const current = Math.max(0.1, Number((video.currentTime || 0).toFixed(1)));
    endSecInput.value = String(current);
    setStatus(`已填入结束时间 ${formatTime(current)}`, 'info');
  });

  exportClipBtn.addEventListener('click', async () => {
    const videoId = getActiveVideoId();
    if (!videoId) {
      setStatus('请先输入或打开视频页面', 'error');
      return;
    }
    const startSec = Number(startSecInput.value);
    const endSec = Number(endSecInput.value);
    const format = clipFormatSelect.value === 'gif' ? 'gif' : 'mp4';

    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
      setStatus('请输入有效的起止时间（结束时间须大于起始时间）', 'error');
      return;
    }
    const span = endSec - startSec;
    if (format === 'gif' && span > 15) {
      setStatus('GIF 片段时长不能超过 15 秒', 'error');
      return;
    }
    if (format === 'mp4' && span > 120) {
      setStatus('MP4 片段时长不能超过 120 秒', 'error');
      return;
    }

    exportClipBtn.disabled = true;
    setStatus(`正在生成 ${format.toUpperCase()} 片段...`, 'info');
    try {
      const res = await apiFetch(`/__acde/api/videos/${encodeURIComponent(videoId)}/clip`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ startSec, endSec, format }),
      });
      if (!res.ok) {
        setStatus(await readErrorMessage(res), 'error');
        return;
      }
      const blob = await res.blob();
      const filename = parseDownloadFilename(
        res.headers.get('content-disposition'),
        `clip-${videoId}.${format}`
      );
      triggerBlobDownload(blob, filename);
      setStatus(`已导出 ${filename}`, 'success');
    } catch (err) {
      setStatus(err instanceof Error ? err.message : '导出片段失败', 'error');
    } finally {
      exportClipBtn.disabled = false;
    }
  });

  // --- 功能 3: 时间轴笔记 ---
  noteForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const videoId = getActiveVideoId();
    if (!videoId) {
      setStatus('请先输入或打开视频页面', 'error');
      return;
    }
    const noteText = noteInput.value.trim();
    if (!noteText) {
      setStatus('请输入笔记内容', 'error');
      noteInput.focus();
      return;
    }
    const video = getVideoElement();
    const timeSec = video ? Math.max(0, Number((video.currentTime || 0).toFixed(2))) : 0;

    addNoteBtn.disabled = true;
    try {
      const res = await apiFetch(`/__acde/api/videos/${encodeURIComponent(videoId)}/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeSec, note: noteText }),
      });
      if (!res.ok) {
        setStatus(await readErrorMessage(res), 'error');
        return;
      }
      noteInput.value = '';
      setStatus(`已记录 ${formatTime(timeSec)} 笔记`, 'success');
      await loadNotes(true);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : '保存笔记失败', 'error');
    } finally {
      addNoteBtn.disabled = false;
    }
  });

  // --- 功能 4: 播放列表导入导出 ---
  playlistSelect.addEventListener('change', () => {
    if (playlistSelect.value) {
      playlistIdInput.value = playlistSelect.value;
    }
  });

  async function handlePlaylistExport(format) {
    const playlistId = normalizeIdInput(playlistIdInput.value || playlistSelect.value, 'playlist');
    if (!playlistId) {
      setStatus('请先选择或输入播放列表 ID', 'error');
      return;
    }
    exportJsonBtn.disabled = true;
    exportM3uBtn.disabled = true;
    setStatus(`正在导出 ${format.toUpperCase()}...`, 'info');
    try {
      const res = await apiFetch(
        `/__acde/api/playlists/${encodeURIComponent(playlistId)}/export?format=${encodeURIComponent(format)}`
      );
      if (!res.ok) {
        setStatus(await readErrorMessage(res), 'error');
        return;
      }
      const blob = await res.blob();
      const filename = parseDownloadFilename(
        res.headers.get('content-disposition'),
        `playlist-${playlistId}.${format}`
      );
      triggerBlobDownload(blob, filename);
      setStatus(`已导出 ${filename}`, 'success');
    } catch (err) {
      setStatus(err instanceof Error ? err.message : '导出播放列表失败', 'error');
    } finally {
      exportJsonBtn.disabled = false;
      exportM3uBtn.disabled = false;
    }
  }

  exportJsonBtn.addEventListener('click', () => void handlePlaylistExport('json'));
  exportM3uBtn.addEventListener('click', () => void handlePlaylistExport('m3u'));

  importFileInput.addEventListener('change', async () => {
    const file = importFileInput.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      importTextArea.value = text;
      if (/\.json$/i.test(file.name)) {
        importFormatSelect.value = 'json';
      } else if (/\.m3u8?$/i.test(file.name)) {
        importFormatSelect.value = 'm3u';
      }
      if (!importNameInput.value.trim()) {
        importNameInput.value = file.name.replace(/\.(json|m3u8?)$/i, '');
      }
      setStatus(`已读取文件 ${file.name}`, 'info');
    } catch {
      setStatus('读取文件失败', 'error');
    }
  });

  importSubmitBtn.addEventListener('click', async () => {
    const rawContent = importTextArea.value.trim();
    if (!rawContent) {
      setStatus('请先选择文件或粘贴导入内容', 'error');
      importTextArea.focus();
      return;
    }

    let format = importFormatSelect.value;
    if (format === 'auto') {
      format = rawContent.startsWith('{') || rawContent.startsWith('[') ? 'json' : 'm3u';
    }

    let content = rawContent;
    if (format === 'json') {
      try {
        content = JSON.parse(rawContent);
      } catch {
        setStatus('JSON 格式无效，请检查内容', 'error');
        return;
      }
    }

    const displayName = importNameInput.value.trim();
    const payload = { format, content };
    if (displayName) {
      payload.displayName = displayName;
    }

    importSubmitBtn.disabled = true;
    setStatus('正在导入播放列表...', 'info');
    try {
      const res = await apiFetch('/__acde/api/playlists/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        setStatus(await readErrorMessage(res), 'error');
        return;
      }
      const result = await res.json();
      const importedCount = Number(result?.importedCount ?? 0);
      const skippedCount = Number(result?.skippedCount ?? 0);
      const createdName = result?.displayName || displayName || '新播放列表';
      if (result?.playlistId) {
        playlistIdInput.value = String(result.playlistId);
      }
      setStatus(`已创建「${createdName}」：导入 ${importedCount} 个视频，跳过 ${skippedCount} 个`, 'success');
      void loadAvailablePlaylists();
    } catch (err) {
      setStatus(err instanceof Error ? err.message : '导入播放列表失败', 'error');
    } finally {
      importSubmitBtn.disabled = false;
    }
  });

  // 监听 Angular SPA 路由变化，自动更新当前视频与播放列表 ID
  function onRouteChange() {
    if (location.pathname === lastPathname) return;
    lastPathname = location.pathname;
    lastLoadedNotesVideoId = '';
    syncIdsFromPage(true);
    if (isOpen && activeTab === 'notes') {
      void loadNotes(true);
    }
  }

  const origPushState = history.pushState.bind(history);
  const origReplaceState = history.replaceState.bind(history);
  history.pushState = function (...args) {
    const ret = origPushState(...args);
    onRouteChange();
    return ret;
  };
  history.replaceState = function (...args) {
    const ret = origReplaceState(...args);
    onRouteChange();
    return ret;
  };
  window.addEventListener('popstate', onRouteChange);

  function mountUi() {
    const root = mountRoot();
    if (!root) return;
    syncThemeClasses();
    syncIdsFromPage(true);
    if (!document.getElementById(FAB_ID)) {
      root.appendChild(fab);
    }
    if (!document.getElementById(BACKDROP_ID)) {
      root.appendChild(backdrop);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountUi, { once: true });
  } else {
    mountUi();
  }

  const api = {
    open: openDrawer,
    close: closeDrawer,
    switchTab,
    getActiveVideoId,
    destroy() {
      document.removeEventListener('keydown', onGlobalKeyDown, true);
      window.removeEventListener('popstate', onRouteChange);
      history.pushState = origPushState;
      history.replaceState = origReplaceState;
      fab.remove();
      backdrop.remove();
      window[INIT_FLAG] = false;
      delete window.__acdeAddonsPanelApi;
    },
  };

  window.__acdeAddonsPanelApi = api;
  return api;
}
