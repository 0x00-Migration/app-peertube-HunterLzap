// Dopame OS (acde) <-> PeerTube 前端桥接脚本 (P0 + P1 扩展钩子)
(() => {
  if (window.__acdeBridgeInitialized) return;
  window.__acdeBridgeInitialized = true;

  // ==========================================================================
  // 运行时垫片（必须最先安装）：libacde 渲染器缺失以下浏览器 API，导致
  //   - 上传预览：FileReader.readAsDataURL is not a function
  //   - 建频道页 / 懒加载组件：this.observer.observe is not a function（渲染崩溃）
  // readAsDataURL 必须返回【真实 data URL】而非空实现；IO/RO 补齐
  // observe/unobserve/disconnect（并异步回调一次，避免崩溃同时让懒加载生效）。
  // a11y 的 MutationObserver 仍由下方 __zone_symbol__MutationObserver 兜底，互不影响。
  // ==========================================================================
  (function installRuntimeShims() {
    function safeSet(obj, key, val) {
      try {
        Object.defineProperty(obj, key, { value: val, configurable: true, writable: true, enumerable: true });
      } catch {
        try { obj[key] = val; } catch {}
      }
    }

    const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    function bytesToBase64(bytes) {
      let out = '';
      let i = 0;
      for (; i + 2 < bytes.length; i += 3) {
        const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
        out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
      }
      const rem = bytes.length - i;
      if (rem === 1) {
        const n = bytes[i] << 16;
        out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + '==';
      } else if (rem === 2) {
        const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
        out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + '=';
      }
      return out;
    }

    function readBlobAsArrayBuffer(blob) {
      if (blob && typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
      return Promise.reject(new Error('Blob.arrayBuffer 不可用'));
    }
    function readBlobAsText(blob) {
      if (blob && typeof blob.text === 'function') return blob.text();
      return readBlobAsArrayBuffer(blob).then((buf) => new TextDecoder().decode(new Uint8Array(buf)));
    }
    function readBlobAsDataUrl(blob) {
      return readBlobAsArrayBuffer(blob).then((buf) => {
        const bytes = new Uint8Array(buf);
        const type = (blob && blob.type) || 'application/octet-stream';
        return `data:${type};base64,${bytesToBase64(bytes)}`;
      });
    }

    function makeEvent(type, target) {
      let evt;
      try { evt = new Event(type); } catch { evt = { type, target, currentTarget: target }; }
      try { if (evt.target == null) evt.target = target; } catch {}
      return evt;
    }

    function wire(reader, promise) {
      safeSet(reader, 'readyState', 1);
      let settled = false;
      const finish = (ok, result, error) => {
        if (settled) return;
        settled = true;
        safeSet(reader, 'readyState', 2);
        safeSet(reader, 'result', ok ? result : null);
        safeSet(reader, 'error', ok ? null : (error || new Error('文件读取失败')));
        const type = ok ? 'load' : 'error';
        const evt = makeEvent(type, reader);
        try { if (typeof reader['on' + type] === 'function') reader['on' + type](evt); } catch {}
        try { if (typeof reader.onloadend === 'function') reader.onloadend(makeEvent('loadend', reader)); } catch {}
        try {
          if (typeof reader.dispatchEvent === 'function') {
            reader.dispatchEvent(makeEvent(type, reader));
            reader.dispatchEvent(makeEvent('loadend', reader));
          }
        } catch {}
      };
      promise.then((value) => finish(true, value, null), (err) => finish(false, null, err));
    }

    // 1) FileReader.readAsDataURL（缺失时以真实 data URL 补齐）
    try {
      const FR = typeof FileReader !== 'undefined' ? FileReader : null;
      if (FR && typeof FR.prototype.readAsDataURL !== 'function') {
        FR.prototype.readAsDataURL = function readAsDataURL(blob) { wire(this, readBlobAsDataUrl(blob)); };
      } else if (!FR) {
        class AcdeFileReader {
          constructor() { safeSet(this, 'readyState', 0); safeSet(this, 'result', null); safeSet(this, 'error', null); this.__listeners = {}; }
          addEventListener(type, fn) { (this.__listeners[type] = this.__listeners[type] || []).push(fn); }
          removeEventListener(type, fn) { const a = this.__listeners[type]; if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); } }
          dispatchEvent(evt) { const a = this.__listeners[evt && evt.type]; if (a) for (const fn of a) { try { fn(evt); } catch {} } return true; }
          abort() {}
          readAsDataURL(blob) { wire(this, readBlobAsDataUrl(blob)); }
          readAsArrayBuffer(blob) { wire(this, readBlobAsArrayBuffer(blob)); }
          readAsText(blob) { wire(this, readBlobAsText(blob)); }
        }
        try { window.FileReader = AcdeFileReader; globalThis.FileReader = AcdeFileReader; } catch {}
      }
    } catch (err) {
      console.warn('[acde-bridge] FileReader.readAsDataURL 垫片安装失败:', err);
    }

    // 2) IntersectionObserver（缺失 observe 时补齐；异步回调一次 isIntersecting=true）
    try {
      const needsIO = typeof IntersectionObserver !== 'function' || typeof IntersectionObserver.prototype.observe !== 'function';
      if (needsIO) {
        class AcdeIntersectionObserver {
          constructor(callback) { this.__cb = typeof callback === 'function' ? callback : () => {}; this.__targets = new Set(); }
          observe(target) {
            if (!target) return;
            this.__targets.add(target);
            const self = this;
            Promise.resolve().then(() => {
              if (!self.__targets.has(target)) return;
              let rect = { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, x: 0, y: 0 };
              try { if (typeof target.getBoundingClientRect === 'function') rect = target.getBoundingClientRect(); } catch {}
              const entry = { target, isIntersecting: true, intersectionRatio: 1, boundingClientRect: rect, intersectionRect: rect, rootBounds: null, time: (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()) };
              try { self.__cb([entry], self); } catch {}
            });
          }
          unobserve(target) { this.__targets.delete(target); }
          disconnect() { this.__targets.clear(); }
          takeRecords() { return []; }
        }
        try { window.IntersectionObserver = AcdeIntersectionObserver; } catch {}
        if (typeof IntersectionObserver === 'undefined') { try { globalThis.IntersectionObserver = AcdeIntersectionObserver; } catch {} }
      }
    } catch (err) {
      console.warn('[acde-bridge] IntersectionObserver 垫片安装失败:', err);
    }

    // 3) ResizeObserver（缺失 observe 时补齐；异步回调一次）
    try {
      const needsRO = typeof ResizeObserver !== 'function' || typeof ResizeObserver.prototype.observe !== 'function';
      if (needsRO) {
        class AcdeResizeObserver {
          constructor(callback) { this.__cb = typeof callback === 'function' ? callback : () => {}; this.__targets = new Set(); }
          observe(target) {
            if (!target) return;
            this.__targets.add(target);
            const self = this;
            Promise.resolve().then(() => {
              if (!self.__targets.has(target)) return;
              let rect = { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, x: 0, y: 0 };
              try { if (typeof target.getBoundingClientRect === 'function') rect = target.getBoundingClientRect(); } catch {}
              const size = [{ inlineSize: rect.width || 0, blockSize: rect.height || 0 }];
              const entry = { target, contentRect: rect, borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size };
              try { self.__cb([entry], self); } catch {}
            });
          }
          unobserve(target) { this.__targets.delete(target); }
          disconnect() { this.__targets.clear(); }
        }
        try { window.ResizeObserver = AcdeResizeObserver; } catch {}
        if (typeof ResizeObserver === 'undefined') { try { globalThis.ResizeObserver = AcdeResizeObserver; } catch {} }
      }
    } catch (err) {
      console.warn('[acde-bridge] ResizeObserver 垫片安装失败:', err);
    }
  })();

  const STYLE_ID = '__acde-bridge-styles';
  const MAX_RECENT_ERRORS = 50;
  const recentErrors = [];
  const readyCallbacks = [];
  const hooks = new Map();

  let dialogQueue = Promise.resolve();

  function recordError(source, detail) {
    const entry = {
      at: new Date().toISOString(),
      source,
      message: detail instanceof Error ? detail.stack || detail.message : String(detail),
    };
    recentErrors.push(entry);
    if (recentErrors.length > MAX_RECENT_ERRORS) {
      recentErrors.shift();
    }
    console.error(`[acde-bridge] ${source}:`, detail);
  }

  // 捕获未处理的前端异常与 Promise 拒绝，输出到 console.error 便于 acdev console --level errors 排查
  window.addEventListener('error', (event) => {
    const info = event.error || `${event.message || 'Unknown error'} (${event.filename || ''}:${event.lineno || 0}:${event.colno || 0})`;
    recordError('window.error', info);
  });

  window.addEventListener('unhandledrejection', (event) => {
    recordError('unhandledrejection', event.reason ?? 'Unhandled promise rejection');
  });

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .__acde-backdrop {
        position: fixed;
        inset: 0;
        z-index: 2147483000;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
        background: rgba(0, 0, 0, 0.55);
        backdrop-filter: blur(2px);
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      .__acde-dialog {
        width: 100%;
        max-width: 420px;
        border-radius: 10px;
        padding: 20px;
        box-sizing: border-box;
        background: #ffffff;
        color: #18181b;
        border: 1px solid rgba(0, 0, 0, 0.12);
        box-shadow: 0 18px 48px rgba(0, 0, 0, 0.28);
      }
      @media (prefers-color-scheme: dark) {
        .__acde-dialog {
          background: #1e1e22;
          color: #f4f4f5;
          border-color: rgba(255, 255, 255, 0.14);
        }
      }
      .__acde-title {
        margin: 0 0 10px;
        font-size: 16px;
        font-weight: 600;
        line-height: 1.4;
      }
      .__acde-message {
        margin: 0 0 16px;
        font-size: 14px;
        line-height: 1.55;
        white-space: pre-wrap;
        word-break: break-word;
        opacity: 0.92;
      }
      .__acde-input {
        width: 100%;
        box-sizing: border-box;
        margin: 0 0 16px;
        padding: 9px 11px;
        border-radius: 6px;
        border: 1px solid rgba(128, 128, 128, 0.4);
        background: transparent;
        color: inherit;
        font-size: 14px;
        outline: none;
      }
      .__acde-input:focus {
        border-color: #f1680d;
        box-shadow: 0 0 0 2px rgba(241, 104, 13, 0.22);
      }
      .__acde-actions {
        display: flex;
        justify-content: flex-end;
        gap: 10px;
      }
      .__acde-btn {
        appearance: none;
        border: 1px solid rgba(128, 128, 128, 0.32);
        border-radius: 6px;
        padding: 7px 14px;
        font-size: 13px;
        font-weight: 500;
        line-height: 1.4;
        cursor: pointer;
        background: transparent;
        color: inherit;
      }
      .__acde-btn:hover {
        background: rgba(128, 128, 128, 0.12);
      }
      .__acde-btn-primary {
        border-color: #f1680d;
        background: #f1680d;
        color: #ffffff;
      }
      .__acde-btn-primary:hover {
        background: #d95a07;
      }
      .__acde-link-fab {
        position: fixed;
        left: 14px;
        bottom: 14px;
        z-index: 2147482000;
        appearance: none;
        border: 1px solid rgba(0, 0, 0, 0.14);
        border-radius: 999px;
        padding: 6px 12px;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 12px;
        font-weight: 500;
        line-height: 1.35;
        cursor: pointer;
        background: rgba(255, 255, 255, 0.92);
        color: #18181b;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.16);
      }
      .__acde-link-fab:hover {
        background: #ffffff;
        border-color: #f1680d;
      }
      @media (prefers-color-scheme: dark) {
        .__acde-link-fab {
          background: rgba(30, 30, 34, 0.92);
          color: #f4f4f5;
          border-color: rgba(255, 255, 255, 0.18);
        }
        .__acde-link-fab:hover {
          background: #27272c;
        }
      }
      .__acde-section {
        margin-bottom: 14px;
      }
      .__acde-label {
        display: block;
        margin: 0 0 6px;
        font-size: 12px;
        font-weight: 600;
        opacity: 0.85;
      }
      .__acde-row {
        display: flex;
        gap: 8px;
        align-items: center;
      }
      .__acde-row .__acde-input {
        margin: 0;
        flex: 1 1 auto;
        min-width: 0;
      }
      .__acde-hint {
        margin: 8px 0 0;
        font-size: 12px;
        line-height: 1.45;
        color: #d95a07;
        min-height: 18px;
      }
      @media screen and (min-width: 601px) {
        .menu-container.collapsed {
          width: 50px !important;
          max-width: 64px !important;
        }
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }
  ensureStyles();

  function mountRoot() {
    return document.body || document.documentElement;
  }

  function enqueueDialog(renderFn) {
    const task = dialogQueue.then(
      () => new Promise((resolve) => renderFn(resolve)),
      () => new Promise((resolve) => renderFn(resolve))
    );
    dialogQueue = task.catch(() => {});
    return task;
  }

  function openModal({ title, message, withInput = false, defaultValue = '', confirmText = '确认', cancelText = '取消', readonlyValue = false }) {
    return enqueueDialog((resolve) => {
      ensureStyles();
      const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

      const backdrop = document.createElement('div');
      backdrop.className = '__acde-backdrop';

      const dialog = document.createElement('div');
      dialog.className = '__acde-dialog';
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');

      const titleId = `__acde-dialog-title-${Date.now()}`;
      const descId = `__acde-dialog-desc-${Date.now()}`;

      const heading = document.createElement('h2');
      heading.className = '__acde-title';
      heading.id = titleId;
      heading.textContent = title;
      dialog.setAttribute('aria-labelledby', titleId);

      const body = document.createElement('p');
      body.className = '__acde-message';
      body.id = descId;
      body.textContent = String(message ?? '');
      dialog.setAttribute('aria-describedby', descId);

      dialog.appendChild(heading);
      dialog.appendChild(body);

      let inputEl = null;
      if (withInput) {
        inputEl = document.createElement('input');
        inputEl.className = '__acde-input';
        inputEl.type = 'text';
        inputEl.value = defaultValue == null ? '' : String(defaultValue);
        if (readonlyValue) {
          inputEl.readOnly = true;
        }
        dialog.appendChild(inputEl);
      }

      const actions = document.createElement('div');
      actions.className = '__acde-actions';

      let cancelBtn = null;
      if (cancelText !== null) {
        cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = '__acde-btn';
        cancelBtn.textContent = cancelText;
        actions.appendChild(cancelBtn);
      }

      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = '__acde-btn __acde-btn-primary';
      okBtn.textContent = confirmText;
      actions.appendChild(okBtn);

      dialog.appendChild(actions);
      backdrop.appendChild(dialog);

      let settled = false;
      function cleanup(result) {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKeyDown, true);
        backdrop.remove();
        if (previousFocus && previousFocus.isConnected) {
          try {
            previousFocus.focus();
          } catch {}
        }
        resolve(result);
      }

      function onKeyDown(event) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          cleanup(withInput ? null : false);
        } else if (event.key === 'Enter' && (event.target === inputEl || event.target === okBtn || !withInput)) {
          event.preventDefault();
          event.stopPropagation();
          cleanup(withInput ? inputEl.value : true);
        }
      }

      if (cancelBtn) {
        cancelBtn.addEventListener('click', () => cleanup(withInput ? null : false));
      }
      okBtn.addEventListener('click', () => cleanup(withInput ? inputEl.value : true));
      backdrop.addEventListener('click', (event) => {
        if (event.target === backdrop) {
          cleanup(withInput ? null : false);
        }
      });
      document.addEventListener('keydown', onKeyDown, true);

      mountRoot().appendChild(backdrop);
      if (inputEl) {
        inputEl.focus();
        inputEl.select();
      } else {
        okBtn.focus();
      }
    });
  }

  // 页面内异步确认与输入弹窗（供 PeerTube 补丁与桥接扩展直接调用）
  window.__acdeConfirm = function __acdeConfirm(message) {
    return openModal({
      title: '请确认',
      message,
      withInput: false,
      confirmText: '确认',
      cancelText: '取消',
    });
  };

  window.__acdePrompt = function __acdePrompt(message, defaultValue = '') {
    return openModal({
      title: '请输入',
      message,
      withInput: true,
      defaultValue,
      confirmText: '确定',
      cancelText: '取消',
    });
  };

  // 兜底拦截同步 window.confirm / window.prompt，避免在 Dopame OS 下静默失效难以定位
  const originalConfirm = typeof window.confirm === 'function' ? window.confirm.bind(window) : null;
  const originalPrompt = typeof window.prompt === 'function' ? window.prompt.bind(window) : null;
  const originalWindowOpen = typeof window.open === 'function' ? window.open.bind(window) : null;
  const isAcdeRuntime = /\bacde\//.test(navigator.userAgent || '');

  window.confirm = function acdeSafeConfirm(message) {
    if (!isAcdeRuntime && originalConfirm) {
      return originalConfirm(message);
    }
    console.warn('[acde-bridge] 拦截到同步 window.confirm 调用，请改用异步 window.__acdeConfirm:', message);
    return false;
  };

  window.prompt = function acdeSafePrompt(message, defaultValue) {
    if (!isAcdeRuntime && originalPrompt) {
      return originalPrompt(message, defaultValue);
    }
    console.warn('[acde-bridge] 拦截到同步 window.prompt 调用，请改用异步 window.__acdePrompt:', message);
    return null;
  };

  async function tryCopyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {}
    }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      mountRoot().appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      textarea.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function navigateSameOrigin(rawUrl) {
    try {
      const parsed = new URL(rawUrl, location.href);
      const nextRelative = `${parsed.pathname}${parsed.search}${parsed.hash}`;
      if (document.querySelector('my-root, my-app') && typeof history.pushState === 'function') {
        history.pushState(null, '', nextRelative);
        window.dispatchEvent(new PopStateEvent('popstate'));
        return true;
      }
      location.assign(parsed.href);
      return true;
    } catch {
      return false;
    }
  }

  async function openExternalLink(rawUrl) {
    let parsed;
    try {
      parsed = new URL(rawUrl, location.href);
    } catch {
      return false;
    }

    if (parsed.origin === location.origin) {
      return navigateSameOrigin(parsed.href);
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }

    // 优先通过 Dopame OS 系统能力交给默认浏览器打开
    try {
      const mod = await import('acde:open');
      const openFn = mod?.open || mod?.default;
      if (typeof openFn === 'function') {
        await openFn({ kind: 'open-link', url: parsed.href });
        return true;
      }
    } catch (err) {
      if (isAcdeRuntime) {
        console.warn('[acde-bridge] 调用系统打开外部链接失败，降级为复制弹窗:', err);
      }
    }

    if (!isAcdeRuntime && originalWindowOpen) {
      const opened = originalWindowOpen(parsed.href, '_blank', 'noopener,noreferrer');
      if (opened) return true;
    }

    const copied = await openModal({
      title: '外部链接',
      message: '当前窗口仅用于 PeerTube 应用内浏览。你可以复制下方链接并在系统浏览器中打开：',
      withInput: true,
      defaultValue: parsed.href,
      readonlyValue: true,
      confirmText: '复制链接',
      cancelText: '关闭',
    });

    if (copied) {
      await tryCopyText(parsed.href);
    }
    return false;
  }

  function openShareLinkDialog() {
    return enqueueDialog((resolve) => {
      ensureStyles();
      const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

      const backdrop = document.createElement('div');
      backdrop.className = '__acde-backdrop';

      const dialog = document.createElement('div');
      dialog.className = '__acde-dialog';
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');

      const titleId = `__acde-share-title-${Date.now()}`;
      const currentInputId = `__acde-current-url-${Date.now()}`;
      const targetInputId = `__acde-target-url-${Date.now()}`;

      const heading = document.createElement('h2');
      heading.className = '__acde-title';
      heading.id = titleId;
      heading.textContent = '分享与链接跳转';
      dialog.setAttribute('aria-labelledby', titleId);
      dialog.appendChild(heading);

      // 当前页链接复制区
      const currentSection = document.createElement('div');
      currentSection.className = '__acde-section';

      const currentLabel = document.createElement('label');
      currentLabel.className = '__acde-label';
      currentLabel.htmlFor = currentInputId;
      currentLabel.textContent = '当前页面链接';

      const currentRow = document.createElement('div');
      currentRow.className = '__acde-row';

      const currentInput = document.createElement('input');
      currentInput.id = currentInputId;
      currentInput.type = 'text';
      currentInput.className = '__acde-input';
      currentInput.readOnly = true;
      currentInput.value = location.href;

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = '__acde-btn';
      copyBtn.textContent = '复制';

      currentRow.appendChild(currentInput);
      currentRow.appendChild(copyBtn);
      currentSection.appendChild(currentLabel);
      currentSection.appendChild(currentRow);
      dialog.appendChild(currentSection);

      // 粘贴分享链接/站内路径跳转区
      const targetSection = document.createElement('div');
      targetSection.className = '__acde-section';

      const targetLabel = document.createElement('label');
      targetLabel.className = '__acde-label';
      targetLabel.htmlFor = targetInputId;
      targetLabel.textContent = '打开站内路径或分享链接';

      const targetInput = document.createElement('input');
      targetInput.id = targetInputId;
      targetInput.type = 'text';
      targetInput.className = '__acde-input';
      targetInput.placeholder = '输入 /w/视频ID 或完整链接';

      const hintEl = document.createElement('p');
      hintEl.className = '__acde-hint';
      hintEl.setAttribute('role', 'status');

      targetSection.appendChild(targetLabel);
      targetSection.appendChild(targetInput);
      targetSection.appendChild(hintEl);
      dialog.appendChild(targetSection);

      const actions = document.createElement('div');
      actions.className = '__acde-actions';

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = '__acde-btn';
      closeBtn.textContent = '关闭';

      const openInAppBtn = document.createElement('button');
      openInAppBtn.type = 'button';
      openInAppBtn.className = '__acde-btn';
      openInAppBtn.textContent = '站内路径打开';

      const goBtn = document.createElement('button');
      goBtn.type = 'button';
      goBtn.className = '__acde-btn __acde-btn-primary';
      goBtn.textContent = '打开链接';

      actions.appendChild(closeBtn);
      actions.appendChild(openInAppBtn);
      actions.appendChild(goBtn);
      dialog.appendChild(actions);
      backdrop.appendChild(dialog);

      let settled = false;
      function cleanup(result) {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKeyDown, true);
        backdrop.remove();
        if (previousFocus && previousFocus.isConnected) {
          try {
            previousFocus.focus();
          } catch {}
        }
        resolve(result);
      }

      function parseTargetInput() {
        const raw = targetInput.value.trim();
        if (!raw) {
          hintEl.textContent = '请输入站内路径或完整链接';
          return null;
        }
        try {
          return new URL(raw, location.href);
        } catch {
          hintEl.textContent = '链接格式无效，请检查后重试';
          return null;
        }
      }

      copyBtn.addEventListener('click', async () => {
        const ok = await tryCopyText(currentInput.value);
        hintEl.textContent = ok ? '已复制当前页面链接' : '自动复制受限，请手动复制上方链接';
        if (!ok) {
          currentInput.focus();
          currentInput.select();
        }
      });

      openInAppBtn.addEventListener('click', () => {
        const parsed = parseTargetInput();
        if (!parsed) return;
        cleanup(true);
        navigateSameOrigin(`${location.origin}${parsed.pathname}${parsed.search}${parsed.hash}`);
      });

      goBtn.addEventListener('click', () => {
        const parsed = parseTargetInput();
        if (!parsed) return;
        if (parsed.origin === location.origin) {
          cleanup(true);
          navigateSameOrigin(parsed.href);
          return;
        }
        cleanup(true);
        void openExternalLink(parsed.href);
      });

      function onKeyDown(event) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          cleanup(false);
        } else if (event.key === 'Enter' && event.target === targetInput) {
          event.preventDefault();
          event.stopPropagation();
          goBtn.click();
        }
      }

      closeBtn.addEventListener('click', () => cleanup(false));
      backdrop.addEventListener('click', (event) => {
        if (event.target === backdrop) cleanup(false);
      });
      document.addEventListener('keydown', onKeyDown, true);

      mountRoot().appendChild(backdrop);
      targetInput.focus();
    });
  }

  function mountShareLinkLauncher() {
    if (window.self !== window.top) return;
    if (location.pathname.startsWith('/videos/embed')) return;
    if (document.getElementById('__acde-share-link-btn')) return;

    ensureStyles();
    const btn = document.createElement('button');
    btn.id = '__acde-share-link-btn';
    btn.type = 'button';
    btn.className = '__acde-link-fab';
    btn.textContent = '分享 / 打开链接';
    btn.setAttribute('aria-label', '打开分享链接或复制当前页面链接');
    btn.addEventListener('click', () => {
      void openShareLinkDialog();
    });
    mountRoot().appendChild(btn);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountShareLinkLauncher, { once: true });
  } else {
    mountShareLinkLauncher();
  }

  // 处理站外链接与 target="_blank"（站内同窗口跳转，站外走系统浏览器或复制提示）
  document.addEventListener(
    'click',
    (event) => {
      if (event.defaultPrevented || event.button !== 0) return;
      const target = event.target instanceof Element ? event.target : null;
      const anchor = target ? target.closest('a[href]') : null;
      if (!anchor || anchor.hasAttribute('download')) return;

      const rawHref = anchor.getAttribute('href');
      if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:') || rawHref.startsWith('blob:') || rawHref.startsWith('data:')) {
        return;
      }

      let parsed;
      try {
        parsed = new URL(rawHref, location.href);
      } catch {
        return;
      }

      const isExternal = parsed.origin !== location.origin;
      const anchorTarget = (anchor.getAttribute('target') || '').toLowerCase();
      const opensNewTab = anchorTarget === '_blank' || anchorTarget === '_new';

      if (isExternal) {
        event.preventDefault();
        void openExternalLink(parsed.href);
      } else if (opensNewTab) {
        event.preventDefault();
        navigateSameOrigin(parsed.href);
      }
    },
    false
  );

  window.open = function acdeSafeOpen(url, target, features) {
    if (!url) return null;
    try {
      const parsed = new URL(String(url), location.href);
      if (parsed.origin === location.origin) {
        navigateSameOrigin(parsed.href);
        return window;
      }
      void openExternalLink(parsed.href);
      return null;
    } catch {
      return isAcdeRuntime || !originalWindowOpen ? null : originalWindowOpen(url, target, features);
    }
  };

  // libacde 禁止直接 import('http://acde.local/...')，通过 fetch + Blob URL 加载本地扩展模块
  async function importBlobModule(path) {
    const res = await fetch(path, { cache: 'no-cache' });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} while loading ${path}`);
    }
    const code = await res.text();
    const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    try {
      return await import(blobUrl);
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  }

  // P1 扩展注册中心：不发起未就绪网络请求，供后续 P1 模块无侵入挂接
  const bridgeApi = {
    version: '1.0.0',
    confirm: window.__acdeConfirm,
    prompt: window.__acdePrompt,
    openExternalLink,
    openShareLinkDialog,
    getRecentErrors: () => recentErrors.slice(),
    registerHook(name, handler) {
      if (!name || typeof handler !== 'function') return;
      hooks.set(name, handler);
    },
    getHook(name) {
      return hooks.get(name);
    },
    onReady(callback) {
      if (typeof callback !== 'function') return;
      readyCallbacks.push(callback);
      try {
        callback(bridgeApi);
      } catch (err) {
        recordError('bridge.onReady', err);
      }
    },
  };

  window.__acdeBridge = bridgeApi;
  window.dispatchEvent(new CustomEvent('acde:bridge-ready', { detail: bridgeApi }));

  // Zone.js 包装 libacde 的 ES6 class MutationObserver 时可能导致实例丢失 observe 方法，必要时回退原生构造器
  try {
    if (typeof window.MutationObserver === 'function') {
      const probe = new window.MutationObserver(() => {});
      if (typeof probe?.observe !== 'function' && typeof window.__zone_symbol__MutationObserver === 'function') {
        window.MutationObserver = window.__zone_symbol__MutationObserver;
      }
    }
  } catch {
    if (typeof window.__zone_symbol__MutationObserver === 'function') {
      window.MutationObserver = window.__zone_symbol__MutationObserver;
    }
  }

  // 加载 P1 模块（无障碍语义增强、总管动作、4 个实用增强工具抽屉）
  void importBlobModule('/__acde/a11y.js')
    .then((mod) => mod?.initA11yEnhancer?.())
    .catch((err) => recordError('bridge.load.a11y', err));

  if (window.self === window.top && !location.pathname.startsWith('/videos/embed')) {
    void importBlobModule('/__acde/actions.js')
      .then((mod) => mod?.initAcdeActions?.())
      .catch((err) => recordError('bridge.load.actions', err));

    void importBlobModule('/__acde/addons-panel.js')
      .then((mod) => mod?.initAddonsPanel?.())
      .catch((err) => recordError('bridge.load.addonsPanel', err));
  }
})();
