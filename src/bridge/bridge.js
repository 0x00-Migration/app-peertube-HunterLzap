// Dopame OS (acde) <-> PeerTube 前端桥接脚本 (P0 + P1 扩展钩子)
(() => {
  if (window.__acdeBridgeInitialized) return;
  window.__acdeBridgeInitialized = true;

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
    `;
    (document.head || document.documentElement).appendChild(style);
  }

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
    return false;
  }

  async function openExternalLink(rawUrl) {
    let parsed;
    try {
      parsed = new URL(rawUrl, location.href);
    } catch {
      return false;
    }

    if (parsed.origin === location.origin) {
      location.assign(parsed.href);
      return true;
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
    } catch {
      // 未授予 openFiles 权限或非 Dopame OS 运行时环境，走下方温和提示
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
        location.assign(parsed.href);
      }
    },
    false
  );

  window.open = function acdeSafeOpen(url, target, features) {
    if (!url) return null;
    try {
      const parsed = new URL(String(url), location.href);
      if (parsed.origin === location.origin) {
        location.assign(parsed.href);
        return window;
      }
      void openExternalLink(parsed.href);
      return null;
    } catch {
      return isAcdeRuntime || !originalWindowOpen ? null : originalWindowOpen(url, target, features);
    }
  };

  // P1 扩展注册中心：不发起未就绪网络请求，供后续 P1 模块无侵入挂接
  const bridgeApi = {
    version: '1.0.0',
    confirm: window.__acdeConfirm,
    prompt: window.__acdePrompt,
    openExternalLink,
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
})();
