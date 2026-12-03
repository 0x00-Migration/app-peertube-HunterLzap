// PeerTube 无障碍语义增强模块 (P1-1: 总管 AI 仅凭语义树即可完成 5 条核心路径)
// 导出 initA11yEnhancer()，由 src/bridge/bridge.js 按需加载。

const STYLE_ID = '__acde-a11y-styles';
const DEBOUNCE_MS = 150;

const boundVideos = new WeakSet();
const boundRoot = typeof WeakSet !== 'undefined' ? new WeakSet() : null;

let singletonController = null;

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function isElementVisible(el) {
  if (!(el instanceof Element) || !el.isConnected) return false;
  if (el.hasAttribute('hidden')) return false;
  const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
  if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
  return true;
}

function setAttrIfDifferent(el, name, value) {
  if (!(el instanceof Element) || value == null) return;
  const next = String(value);
  if (el.getAttribute(name) !== next) {
    el.setAttribute(name, next);
  }
}

function getLabelledByText(el) {
  const ids = cleanText(el.getAttribute('aria-labelledby'));
  if (!ids) return '';
  const parts = [];
  for (const id of ids.split(' ')) {
    if (!id) continue;
    const target = document.getElementById(id);
    const text = cleanText(target ? target.textContent : '');
    if (text) parts.push(text);
  }
  return parts.join(' ').trim();
}

function findForLabel(el) {
  const id = cleanText(el.id);
  if (!id) return null;
  try {
    return document.querySelector(`label[for="${CSS.escape(id)}"]`);
  } catch {
    return null;
  }
}

function hasExistingValidAriaLabel(el, ownedKey) {
  const current = cleanText(el.getAttribute('aria-label'));
  if (!current) return false;
  if (ownedKey && el.dataset && el.dataset.acdeA11yOwned === ownedKey) {
    return false;
  }
  return true;
}

function ensureAriaLabel(el, label, options = {}) {
  if (!(el instanceof Element)) return;
  const normalized = cleanText(label);
  if (!normalized) return;

  const { ownedKey = '', respectLabelledBy = false } = options;
  if (hasExistingValidAriaLabel(el, ownedKey)) return;
  if (respectLabelledBy && getLabelledByText(el)) return;

  if (ownedKey && el.dataset) {
    el.dataset.acdeA11yOwned = ownedKey;
  }
  setAttrIfDifferent(el, 'aria-label', normalized);
}

function ensureRole(el, role) {
  if (!(el instanceof Element) || !role) return;
  const existing = cleanText(el.getAttribute('role'));
  if (!existing) {
    setAttrIfDifferent(el, 'role', role);
  }
}

function getButtonLikeAccessibleText(el) {
  if (!(el instanceof Element)) return '';
  const ariaLabel = cleanText(el.getAttribute('aria-label'));
  if (ariaLabel) return ariaLabel;

  const labelledBy = getLabelledByText(el);
  if (labelledBy) return labelledBy;

  if (el instanceof HTMLInputElement && ['submit', 'button', 'reset'].includes(el.type)) {
    const val = cleanText(el.value);
    if (val) return val;
  }

  const text = cleanText(el.textContent);
  if (text) return text;

  const img = el.querySelector('img[alt]');
  if (img) {
    const alt = cleanText(img.getAttribute('alt'));
    if (alt) return alt;
  }

  return '';
}

function resolveFieldLabelText(el, fallback = '') {
  if (!(el instanceof Element)) return fallback;

  const forLabel = findForLabel(el);
  if (forLabel && cleanText(forLabel.textContent)) {
    return cleanText(forLabel.textContent);
  }

  const parentLabel = el.closest('label');
  if (parentLabel && cleanText(parentLabel.textContent)) {
    return cleanText(parentLabel.textContent);
  }

  const group = el.closest('.form-group, .field, .mb-3, .input-group');
  if (group) {
    const groupLabel = group.querySelector('label, .form-label, .label');
    if (groupLabel && cleanText(groupLabel.textContent)) {
      return cleanText(groupLabel.textContent);
    }
  }

  const placeholder = cleanText(el.getAttribute('placeholder'));
  if (placeholder) return placeholder;

  const title = cleanText(el.getAttribute('title'));
  if (title) return title;

  return fallback;
}

function ensureLabelAssociation(el, fallbackLabel) {
  if (!(el instanceof Element)) return;

  if (!findForLabel(el) && !el.closest('label')) {
    const group = el.closest('.form-group, .field, .mb-3');
    const candidateLabel = group ? group.querySelector('label') : null;
    if (candidateLabel) {
      const targetFor = cleanText(candidateLabel.getAttribute('for'));
      const forTargetExists = targetFor ? Boolean(document.getElementById(targetFor)) : false;
      if (el.id && (!targetFor || !forTargetExists)) {
        setAttrIfDifferent(candidateLabel, 'for', el.id);
      } else if (!el.id && !cleanText(el.getAttribute('aria-labelledby'))) {
        if (!candidateLabel.id) {
          candidateLabel.id = `__acde-lbl-${Math.random().toString(36).slice(2, 9)}`;
        }
        setAttrIfDifferent(el, 'aria-labelledby', candidateLabel.id);
      }
    }
  }

  const resolved = fallbackLabel || resolveFieldLabelText(el, '');
  if (resolved) {
    ensureAriaLabel(el, resolved);
  }
}

function ensureStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .__acde-a11y-status {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin: 6px 0;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 500;
      line-height: 1.45;
      border: 1px solid rgba(128, 128, 128, 0.35);
      background: rgba(128, 128, 128, 0.1);
      color: inherit;
    }
    .__acde-a11y-status[data-state="ready"] {
      border-color: rgba(34, 197, 94, 0.45);
      background: rgba(34, 197, 94, 0.12);
    }
    .__acde-a11y-status[data-state="busy"] {
      border-color: rgba(241, 104, 13, 0.45);
      background: rgba(241, 104, 13, 0.12);
    }
    .__acde-a11y-status[data-state="error"] {
      border-color: rgba(239, 68, 68, 0.5);
      background: rgba(239, 68, 68, 0.12);
    }
  `;
  (document.head || document.documentElement).appendChild(style);
}

function upsertStatusBanner(container, key, text, state, insertBeforeEl = null) {
  if (!(container instanceof Element)) return;
  ensureStyles();
  const selector = `.__acde-a11y-status[data-acde-status="${key}"]`;
  let el = container.querySelector(selector);
  if (!el) {
    el = document.createElement('div');
    el.className = '__acde-a11y-status';
    el.setAttribute('data-acde-status', key);
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    if (insertBeforeEl && insertBeforeEl.parentElement === container) {
      container.insertBefore(el, insertBeforeEl);
    } else {
      container.appendChild(el);
    }
  }
  setAttrIfDifferent(el, 'data-state', state);
  if (el.textContent !== text) {
    el.textContent = text;
  }
}

function removeStatusBanner(container, key) {
  if (!(container instanceof Element)) return;
  const el = container.querySelector(`.__acde-a11y-status[data-acde-status="${key}"]`);
  if (el) el.remove();
}

function formatClockTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

// ---------------------------------------------------------------------------
// 路径 1：登录（用户名 / 密码 / 两步验证 / 提交按钮 / 错误提示）
// ---------------------------------------------------------------------------
function enhanceLoginFlow() {
  for (const el of document.querySelectorAll('.login-icon a, .login-icon button, my-login-link a, my-login-link button')) {
    if (!getButtonLikeAccessibleText(el)) {
      ensureAriaLabel(el, '登录 (Login)');
    }
  }

  for (const input of document.querySelectorAll(
    'input#username, input[autocomplete="username"], input[formcontrolname="username"], form input[name="username"]'
  )) {
    ensureLabelAssociation(input, '用户名');
  }

  for (const input of document.querySelectorAll(
    'input#password, input[autocomplete="current-password"], my-input-text[inputid="password"] input, my-input-text[formcontrolname="password"] input, form input[type="password"]'
  )) {
    ensureLabelAssociation(input, '密码');
    const group = input.closest('.input-group');
    const toggleBtn = group ? group.querySelector('button.btn') : null;
    if (toggleBtn) {
      ensureAriaLabel(toggleBtn, cleanText(toggleBtn.getAttribute('title')) || '显示或隐藏密码');
    }
  }

  for (const otp of document.querySelectorAll('input#otp-token, input[autocomplete="otp-token"]')) {
    ensureLabelAssociation(otp, '双因素验证码');
  }

  const loginForms = new Set();
  for (const form of document.querySelectorAll(
    'form[pluginselectorid="login-form"], form#plugin-selector-login-form, #plugin-selector-login-form'
  )) {
    loginForms.add(form);
  }
  for (const userField of document.querySelectorAll('input#username, input[autocomplete="username"]')) {
    const form = userField.closest('form');
    if (form) loginForms.add(form);
  }

  for (const form of loginForms) {
    const submitBtn = form.querySelector('input[type="submit"], button[type="submit"], button.primary-button');
    if (submitBtn) {
      if (submitBtn.tagName === 'BUTTON' && !submitBtn.hasAttribute('type')) {
        setAttrIfDifferent(submitBtn, 'type', 'submit');
      }
      const existingText = getButtonLikeAccessibleText(submitBtn);
      if (!existingText) {
        ensureAriaLabel(submitBtn, '登录');
      } else if (/^login$/i.test(existingText) && !cleanText(submitBtn.getAttribute('aria-label'))) {
        ensureAriaLabel(submitBtn, '登录 (Login)');
      }
    }
  }

  for (const errEl of document.querySelectorAll('.form-error, .alert-danger, .video-err, .invalid-feedback, my-alert[type="danger"] > div')) {
    if (cleanText(errEl.textContent)) {
      ensureRole(errEl, 'alert');
    }
  }
}

// ---------------------------------------------------------------------------
// 路径 2：上传与转码（文件输入 / 拖放区 / 下拉框 / 发布按钮 / 转码状态）
// ---------------------------------------------------------------------------
function resolveSelectSemanticLabel(selectRoot) {
  const inputId =
    cleanText(selectRoot.getAttribute('inputid')) ||
    cleanText(selectRoot.getAttribute('data-input-id')) ||
    cleanText(selectRoot.querySelector('input[id], [role="combobox"][id]')?.id);

  const idMap = {
    'first-step-channel': '频道',
    adminChannel: '频道',
    videoChannelId: '频道',
    channel: '频道',
    privacy: '隐私',
    category: '分类',
    language: '语言',
    licence: '许可证',
    'display-filter': '筛选',
    'stats-days': '统计周期',
  };

  if (inputId && idMap[inputId]) {
    return idMap[inputId];
  }

  if (selectRoot.closest('my-select-channel-auto, my-select-channel-user, my-select-channel-admin')) {
    return '频道';
  }

  if (inputId) {
    const lbl = document.querySelector(`label[for="${CSS.escape(inputId)}"]`);
    if (lbl && cleanText(lbl.textContent)) return cleanText(lbl.textContent);
  }

  const group = selectRoot.closest('.form-group, .field, .mb-3, .d-flex');
  if (group) {
    const lbl = group.querySelector('label, .form-label, .label');
    if (lbl && cleanText(lbl.textContent)) return cleanText(lbl.textContent);
  }

  return '';
}

function enhanceSelectControls() {
  for (const host of document.querySelectorAll('p-select, .p-select')) {
    const labelText = resolveSelectSemanticLabel(host);
    if (!labelText) continue;

    // 修正 PeerTube video-main-info 中 <label for="channel"> 与 inputId="adminChannel" 不匹配的问题
    const group = host.closest('.form-group');
    const groupLabel = group ? group.querySelector('label[for]') : null;
    const innerControl = host.querySelector('input[id], [role="combobox"][id], span[id], div[id]');
    if (groupLabel && innerControl && innerControl.id) {
      const currentFor = cleanText(groupLabel.getAttribute('for'));
      if (currentFor && !document.getElementById(currentFor)) {
        setAttrIfDifferent(groupLabel, 'for', innerControl.id);
      }
    }

    const combobox =
      host.querySelector('[role="combobox"]') ||
      host.querySelector('.p-select-label') ||
      host.querySelector('input');

    if (combobox) {
      ensureRole(combobox, 'combobox');
      ensureAriaLabel(combobox, labelText);
    }

    const triggerBtn = host.querySelector('.p-select-dropdown, [data-pc-section="dropdown"]');
    if (triggerBtn) {
      ensureRole(triggerBtn, 'button');
      ensureAriaLabel(triggerBtn, `展开${labelText}选项`);
    }

    const clearBtn = host.querySelector('.p-select-clear-icon, [data-pc-section="clearicon"]');
    if (clearBtn) {
      ensureRole(clearBtn, 'button');
      ensureAriaLabel(clearBtn, `清除${labelText}`);
    }
  }

  for (const selectEl of document.querySelectorAll('select')) {
    ensureLabelAssociation(selectEl, resolveSelectSemanticLabel(selectEl));
  }
}

function enhanceTranscodingStatus() {
  for (const badge of document.querySelectorAll('my-video-state-badge .pt-badge')) {
    if (cleanText(badge.textContent)) {
      ensureRole(badge, 'status');
    }
  }

  for (const progress of document.querySelectorAll('my-upload-progress .progress-bar, my-upload-progress my-progress-bar')) {
    ensureRole(progress, 'status');
    setAttrIfDifferent(progress, 'aria-live', 'polite');
  }

  for (const manage of document.querySelectorAll('my-video-manage-container')) {
    const warnEl = manage.querySelector('.video-warn');
    const errEl = manage.querySelector('.video-err');
    const uploadProgressEl = manage.querySelector('my-upload-progress');
    const watchBtn = manage.querySelector('.watch-button a, .watch-button button, .watch-button');
    const actionsContainer = manage.querySelector('.video-actions-container');
    const hostCol = actionsContainer ? actionsContainer.parentElement : manage;

    const warnText = cleanText(warnEl?.textContent);
    const errText = cleanText(errEl?.textContent);
    const uploadText = cleanText(uploadProgressEl?.textContent);
    const isManageRoute = /\/videos\/manage\//.test(location.pathname);

    if (errText || /failed|失败/i.test(warnText)) {
      upsertStatusBanner(hostCol, 'manage-transcode', '转码失败或视频不可用', 'error', actionsContainer?.nextSibling || null);
    } else if (warnText && /transcod|process|queue|wait|转码|处理|排队/i.test(warnText)) {
      const label = /queue|wait|排队|待转码/i.test(warnText) ? '排队等待转码中' : '转码中';
      upsertStatusBanner(hostCol, 'manage-transcode', label, 'busy', actionsContainer?.nextSibling || null);
    } else if (uploadText && !/100%|uploaded|上传完成|已上传/i.test(uploadText)) {
      upsertStatusBanner(hostCol, 'manage-transcode', '视频上传中', 'busy', actionsContainer?.nextSibling || null);
    } else if (isManageRoute && watchBtn && !warnEl && !errEl) {
      upsertStatusBanner(hostCol, 'manage-transcode', '转码完成，可直接播放', 'ready', actionsContainer?.nextSibling || null);
    } else if (uploadText && /uploaded|已上传|private library/i.test(uploadText) && !warnEl && !errEl) {
      upsertStatusBanner(hostCol, 'manage-transcode', '文件已上传，等待或正在转码', 'busy', actionsContainer?.nextSibling || null);
    } else {
      removeStatusBanner(hostCol, 'manage-transcode');
    }
  }

  for (const watchRoot of document.querySelectorAll('my-video-watch')) {
    const alertEl = watchRoot.querySelector('my-video-alert');
    const alertText = cleanText(alertEl?.textContent);
    const videoEl = watchRoot.querySelector('video');
    const dateViews = watchRoot.querySelector('.video-info-date-views');
    const targetParent = dateViews ? dateViews.parentElement : watchRoot.querySelector('.player-margin-content') || watchRoot;

    if (!targetParent) continue;

    if (alertText && /failed|失败|blocked|屏蔽/i.test(alertText)) {
      upsertStatusBanner(targetParent, 'watch-transcode', '转码失败或视频不可播放', 'error', dateViews?.nextSibling || null);
    } else if (alertText && /transcod|process|queue|wait|转码|正在转码|处理|排队/i.test(alertText)) {
      const label = /queue|wait|排队|待转码/i.test(alertText) ? '排队等待转码中' : '转码中';
      upsertStatusBanner(targetParent, 'watch-transcode', label, 'busy', dateViews?.nextSibling || null);
    } else if (videoEl && (videoEl.currentSrc || videoEl.getAttribute('src') || videoEl.querySelector('source[src]') || videoEl.readyState > 0)) {
      upsertStatusBanner(targetParent, 'watch-transcode', '转码完成，可直接播放', 'ready', dateViews?.nextSibling || null);
    } else {
      removeStatusBanner(targetParent, 'watch-transcode');
    }
  }
}

function enhanceUploadAndTranscodeFlow() {
  for (const dropZone of document.querySelectorAll('.upload-video-container, [mydragdrop]')) {
    ensureRole(dropZone, 'region');
    ensureAriaLabel(dropZone, '选择视频文件上传');
  }

  for (const fileInput of document.querySelectorAll('input[type="file"]')) {
    const isVideoInput = fileInput.id === 'videofile' || Boolean(fileInput.closest('.upload-video-container'));
    const wrapperSpan = cleanText(fileInput.closest('.button-file')?.querySelector('span')?.textContent);
    const fallback = isVideoInput ? '选择视频文件上传' : (wrapperSpan || '选择文件上传');
    ensureAriaLabel(fileInput, fallback);
  }

  const videoForm = document.getElementById('video-manage-form');
  if (videoForm) {
    const titleInput = videoForm.querySelector('input#name');
    if (titleInput) {
      ensureLabelAssociation(titleInput, '视频标题');
    }

    const descTextarea = videoForm.querySelector('my-markdown-textarea[inputid="description"] textarea, textarea#description');
    if (descTextarea) {
      ensureAriaLabel(descTextarea, '视频简介');
    }

    const supportTextarea = videoForm.querySelector('my-markdown-textarea[inputid="support"] textarea, textarea#support');
    if (supportTextarea) {
      ensureAriaLabel(supportTextarea, '支持说明');
    }

    const tagsInput = videoForm.querySelector('my-select-tags input');
    if (tagsInput) {
      ensureAriaLabel(tagsInput, '视频标签');
    }
  }

  for (const saveBtn of document.querySelectorAll('my-video-manage-container .save-button button')) {
    const txt = getButtonLikeAccessibleText(saveBtn);
    if (!txt) {
      ensureAriaLabel(saveBtn, '保存并发布视频');
    }
  }

  enhanceSelectControls();
  enhanceTranscodingStatus();
}

// ---------------------------------------------------------------------------
// 路径 3：播放与拖动（Video.js / 原生播放器控件语义同步）
// ---------------------------------------------------------------------------
function syncSinglePlayer(playerRoot) {
  if (!(playerRoot instanceof Element)) return;

  const video = playerRoot.matches('video') ? playerRoot : playerRoot.querySelector('video');
  const titleText = cleanText(document.querySelector('h1.video-info-name')?.textContent);

  if (video) {
    ensureAriaLabel(video, titleText ? `视频播放器：${titleText}` : '视频播放器');
  }

  if (playerRoot.matches('video')) return;

  const isPlaying = playerRoot.classList.contains('vjs-playing') || (video ? !video.paused && !video.ended : false);
  const isMuted = playerRoot.classList.contains('vjs-vol-0') || (video ? video.muted || video.volume === 0 : false);
  const isFullscreen = playerRoot.classList.contains('vjs-fullscreen');
  const isTheater = playerRoot.classList.contains('vjs-theater-enabled');

  const bigPlayBtn = playerRoot.querySelector('.vjs-big-play-button');
  if (bigPlayBtn) {
    ensureAriaLabel(bigPlayBtn, '播放视频 (Play Video)');
  }

  const playBtn = playerRoot.querySelector('.vjs-play-control');
  if (playBtn) {
    ensureAriaLabel(playBtn, isPlaying ? '暂停播放 (Pause)' : '播放视频 (Play)', { ownedKey: 'play' });
  }

  const muteBtn = playerRoot.querySelector('.vjs-mute-control');
  if (muteBtn) {
    ensureAriaLabel(muteBtn, isMuted ? '取消静音 (Unmute)' : '静音 (Mute)', { ownedKey: 'mute' });
  }

  const volumeSlider = playerRoot.querySelector('.vjs-volume-bar');
  if (volumeSlider) {
    ensureRole(volumeSlider, 'slider');
    setAttrIfDifferent(volumeSlider, 'aria-valuemin', '0');
    setAttrIfDifferent(volumeSlider, 'aria-valuemax', '100');
    ensureAriaLabel(volumeSlider, '音量');
    if (video) {
      const volPct = video.muted ? 0 : Math.round(Math.max(0, Math.min(1, video.volume)) * 100);
      const curNow = volumeSlider.getAttribute('aria-valuenow');
      if (!curNow || curNow === 'NaN' || volumeSlider.dataset.acdeSliderOwned === '1') {
        volumeSlider.dataset.acdeSliderOwned = '1';
        setAttrIfDifferent(volumeSlider, 'aria-valuenow', String(volPct));
        setAttrIfDifferent(volumeSlider, 'aria-valuetext', `${volPct}%`);
      }
    }
  }

  const progressSlider = playerRoot.querySelector('.vjs-progress-holder');
  if (progressSlider) {
    ensureRole(progressSlider, 'slider');
    if (!progressSlider.hasAttribute('tabindex')) {
      setAttrIfDifferent(progressSlider, 'tabindex', '0');
    }
    setAttrIfDifferent(progressSlider, 'aria-valuemin', '0');
    setAttrIfDifferent(progressSlider, 'aria-valuemax', '100');
    ensureAriaLabel(progressSlider, '播放进度');

    const duration = video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const current = video && Number.isFinite(video.currentTime) && video.currentTime >= 0 ? video.currentTime : 0;
    const curNow = progressSlider.getAttribute('aria-valuenow');
    const curText = progressSlider.getAttribute('aria-valuetext');

    if (duration > 0) {
      const pct = Math.round(Math.max(0, Math.min(1, current / duration)) * 100);
      const valueText = `${formatClockTime(current)} / ${formatClockTime(duration)}`;
      if (!curNow || curNow === 'NaN' || !curText || progressSlider.dataset.acdeSliderOwned === '1') {
        progressSlider.dataset.acdeSliderOwned = '1';
        setAttrIfDifferent(progressSlider, 'aria-valuenow', String(pct));
        setAttrIfDifferent(progressSlider, 'aria-valuetext', valueText);
      }
    } else if (!curNow || curNow === 'NaN') {
      progressSlider.dataset.acdeSliderOwned = '1';
      setAttrIfDifferent(progressSlider, 'aria-valuenow', '0');
      setAttrIfDifferent(progressSlider, 'aria-valuetext', '00:00 / 00:00');
    }
  }

  const fullscreenBtn = playerRoot.querySelector('.vjs-fullscreen-control');
  if (fullscreenBtn) {
    ensureAriaLabel(fullscreenBtn, isFullscreen ? '退出全屏 (Exit Fullscreen)' : '全屏播放 (Fullscreen)', { ownedKey: 'fullscreen' });
  }

  const theaterBtn = playerRoot.querySelector('.vjs-theater-control');
  if (theaterBtn) {
    ensureAriaLabel(theaterBtn, isTheater ? '退出剧场模式 (Normal mode)' : '剧场模式 (Theater mode)', { ownedKey: 'theater' });
  }

  const settingsBtn = playerRoot.querySelector('.vjs-settings');
  if (settingsBtn) {
    ensureAriaLabel(settingsBtn, '播放器设置 (Settings)');
  }

  const captionBtn = playerRoot.querySelector('.vjs-caption-toggle-control');
  if (captionBtn) {
    ensureAriaLabel(captionBtn, '切换字幕 (Subtitles/CC)');
  }

  const prevBtn = playerRoot.querySelector('.vjs-previous-video-control');
  if (prevBtn) {
    ensureAriaLabel(prevBtn, '上一个视频 (Previous video)');
  }

  const nextBtn = playerRoot.querySelector('.vjs-next-video-control');
  if (nextBtn) {
    ensureAriaLabel(nextBtn, '下一个视频 (Next video)');
  }

  const linkBtn = playerRoot.querySelector('.vjs-peertube-link-control');
  if (linkBtn) {
    ensureAriaLabel(linkBtn, '打开视频页面');
  }

  for (const menuItem of playerRoot.querySelectorAll('li.vjs-menu-item')) {
    ensureRole(menuItem, 'menuitem');
  }
}

function bindVideoListeners(video, playerRoot) {
  if (!(video instanceof HTMLVideoElement) || boundVideos.has(video)) return;
  boundVideos.add(video);

  let lastTimeSync = 0;
  const syncNow = () => syncSinglePlayer(playerRoot);
  const syncThrottled = () => {
    const now = Date.now();
    if (now - lastTimeSync < 250) return;
    lastTimeSync = now;
    syncSinglePlayer(playerRoot);
  };

  for (const evt of ['play', 'pause', 'ended', 'volumechange', 'loadedmetadata', 'durationchange', 'seeking', 'seeked', 'canplay']) {
    video.addEventListener(evt, syncNow, { passive: true });
  }
  video.addEventListener('timeupdate', syncThrottled, { passive: true });
}

function enhancePlayerControls() {
  for (const playerRoot of document.querySelectorAll('.video-js')) {
    const video = playerRoot.querySelector('video');
    if (video) bindVideoListeners(video, playerRoot);
    syncSinglePlayer(playerRoot);
  }

  for (const video of document.querySelectorAll('video')) {
    if (!video.closest('.video-js')) {
      bindVideoListeners(video, video);
      syncSinglePlayer(video);
    }
  }
}

// ---------------------------------------------------------------------------
// 路径 4：频道与播放列表（侧栏入口 / 图标按钮 / 创建与保存表单 / 弹窗）
// ---------------------------------------------------------------------------
function enhanceChannelsAndPlaylistsFlow() {
  const menuContainer = document.querySelector('my-menu .menu-container');
  const isCollapsed = menuContainer ? menuContainer.classList.contains('collapsed') : false;

  for (const toggleBtn of document.querySelectorAll('my-menu button.toggle-menu')) {
    ensureAriaLabel(toggleBtn, isCollapsed ? '展开侧栏菜单' : '收起侧栏菜单', { ownedKey: 'toggle-menu' });
  }

  for (const mobileClose of document.querySelectorAll('my-menu .mobile-controls button')) {
    ensureAriaLabel(mobileClose, '关闭侧栏菜单');
  }

  const routeLabelMap = [
    ['/my-library/video-channels', '我的频道'],
    ['/my-library/video-playlists', '播放列表'],
    ['/my-library/videos', '我的视频'],
    ['/videos/publish', '发布视频'],
    ['/my-library/history', '观看历史'],
    ['/videos/subscriptions', '订阅内容'],
    ['/about', '关于实例'],
  ];

  for (const navEl of document.querySelectorAll('my-menu a.menu-link, my-menu .menu-button a, my-menu .menu-button button')) {
    const href = cleanText(navEl.getAttribute('href'));
    const title = cleanText(navEl.getAttribute('title'));
    const visibleText = isCollapsed ? '' : cleanText(navEl.textContent);
    if (!visibleText || isCollapsed) {
      let mapped = title;
      if (!mapped && href) {
        const hit = routeLabelMap.find(([prefix]) => href.includes(prefix));
        if (hit) mapped = hit[1];
      }
      if (mapped) {
        ensureAriaLabel(navEl, mapped);
      }
    }
  }

  // 频道/播放列表管理按钮与表单
  for (const searchInput of document.querySelectorAll('my-search-input input')) {
    ensureAriaLabel(searchInput, cleanText(searchInput.getAttribute('placeholder')) || '搜索');
  }

  for (const editBtn of document.querySelectorAll('my-edit-button button, my-edit-button a')) {
    if (!getButtonLikeAccessibleText(editBtn)) {
      ensureAriaLabel(editBtn, cleanText(editBtn.getAttribute('title')) || '编辑');
    }
  }

  for (const deleteBtn of document.querySelectorAll('my-delete-button button')) {
    if (!getButtonLikeAccessibleText(deleteBtn)) {
      ensureAriaLabel(deleteBtn, cleanText(deleteBtn.getAttribute('title')) || '删除');
    }
  }

  const channelForm = document.getElementById('channel-manage-form');
  if (channelForm) {
    const chName = channelForm.querySelector('input#name');
    if (chName) ensureLabelAssociation(chName, '频道标识名称');

    const chDisplay = channelForm.querySelector('input#displayName');
    if (chDisplay) ensureLabelAssociation(chDisplay, '频道显示名称');

    const chDesc = channelForm.querySelector('my-markdown-textarea[inputid="description"] textarea');
    if (chDesc) ensureAriaLabel(chDesc, '频道简介');

    const chSupport = channelForm.querySelector('my-markdown-textarea[inputid="support"] textarea');
    if (chSupport) ensureAriaLabel(chSupport, '频道支持说明');
  }

  for (const playlistEdit of document.querySelectorAll('my-video-playlist-edit, my-playlist-create-block')) {
    const displayInput = playlistEdit.querySelector('input#displayName');
    if (displayInput) ensureLabelAssociation(displayInput, '播放列表名称');

    const descTextarea = playlistEdit.querySelector('my-markdown-textarea[inputid="description"] textarea');
    if (descTextarea) ensureAriaLabel(descTextarea, '播放列表简介');
  }

  for (const moreBtn of document.querySelectorAll('my-video-playlist-element-miniature button.more-button')) {
    ensureAriaLabel(moreBtn, '播放列表视频操作菜单');
  }

  // 视频播放页「保存到播放列表」按钮及下拉面板
  for (const saveBtn of document.querySelectorAll('button.action-button-save')) {
    const text = getButtonLikeAccessibleText(saveBtn);
    if (!text) {
      ensureAriaLabel(saveBtn, '保存到播放列表');
    } else if (/^save$/i.test(text) && !cleanText(saveBtn.getAttribute('aria-label'))) {
      ensureAriaLabel(saveBtn, '保存到播放列表 (SAVE)');
    }
  }

  for (const addPlaylist of document.querySelectorAll('my-video-add-to-playlist')) {
    const searchInput = addPlaylist.querySelector('.input-container input');
    if (searchInput) {
      ensureAriaLabel(searchInput, '搜索播放列表');
    }
    for (const optBtn of addPlaylist.querySelectorAll('button.optional-row-icon')) {
      ensureAriaLabel(optBtn, '设置播放列表视频起止时间');
    }
    const createBtn = addPlaylist.querySelector('button.new-playlist-button');
    if (createBtn && !getButtonLikeAccessibleText(createBtn)) {
      ensureAriaLabel(createBtn, '新建播放列表');
    }
  }

  // 页内弹窗 (ngb-modal-window / Bootstrap modal) 语义补全
  for (const modalWindow of document.querySelectorAll('ngb-modal-window, .modal.show')) {
    const dialog = modalWindow.querySelector('.modal-dialog, .modal-content') || modalWindow;
    ensureRole(dialog, 'dialog');
    setAttrIfDifferent(dialog, 'aria-modal', 'true');

    const titleEl = dialog.querySelector('.modal-title');
    if (titleEl && cleanText(titleEl.textContent)) {
      if (!titleEl.id) {
        titleEl.id = `__acde-modal-title-${Math.random().toString(36).slice(2, 9)}`;
      }
      if (!cleanText(dialog.getAttribute('aria-labelledby'))) {
        setAttrIfDifferent(dialog, 'aria-labelledby', titleEl.id);
      }
    }

    for (const closeBtn of dialog.querySelectorAll('.modal-header button')) {
      if (!getButtonLikeAccessibleText(closeBtn)) {
        ensureAriaLabel(closeBtn, cleanText(closeBtn.getAttribute('title')) || '关闭弹窗');
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 路径 5：发表评论（输入区 / 提交按钮 / 评论列表项）
// ---------------------------------------------------------------------------
function enhanceCommentsFlow() {
  for (const commentAdd of document.querySelectorAll('my-video-comment-add')) {
    const isReply = Boolean(commentAdd.closest('.root-comment, .modal-body'));
    const textarea = commentAdd.querySelector('textarea');
    if (textarea) {
      ensureAriaLabel(textarea, isReply ? '回复评论' : '发表评论');
    }

    const submitBtn = commentAdd.querySelector('.comment-buttons button.primary-button');
    if (submitBtn) {
      if (!submitBtn.hasAttribute('type')) {
        setAttrIfDifferent(submitBtn, 'type', 'submit');
      }
      const text = getButtonLikeAccessibleText(submitBtn);
      if (!text) {
        ensureAriaLabel(submitBtn, isReply ? '发送回复' : '发送评论');
      } else if (/^(comment|评论)$/i.test(text) && !cleanText(submitBtn.getAttribute('aria-label'))) {
        ensureAriaLabel(submitBtn, '发送评论');
      } else if (/^(reply|回复)$/i.test(text) && !cleanText(submitBtn.getAttribute('aria-label'))) {
        ensureAriaLabel(submitBtn, '发送回复');
      }
    }
  }

  for (const threads of document.querySelectorAll('my-video-comments .comment-threads')) {
    ensureRole(threads, 'region');
    ensureAriaLabel(threads, '评论列表');
  }

  for (const item of document.querySelectorAll('my-video-comment .root-comment')) {
    ensureRole(item, 'article');
    if (!cleanText(item.getAttribute('aria-label'))) {
      const author = cleanText(item.querySelector('.comment-account-name')?.textContent);
      const body = cleanText(item.querySelector('.comment-html')?.textContent);
      if (author || body) {
        const snippet = body.length > 60 ? `${body.slice(0, 60)}...` : body;
        ensureAriaLabel(item, `评论 ${author}${snippet ? `：${snippet}` : ''}`.trim());
      }
    }
  }

  for (const modBtn of document.querySelectorAll('my-video-comment my-user-moderation-dropdown button')) {
    if (!getButtonLikeAccessibleText(modBtn)) {
      ensureAriaLabel(modBtn, '评论操作菜单');
    }
  }
}

// ---------------------------------------------------------------------------
// 通用兜底：为未命名图标按钮与无标签表单控件补充可读名称
// ---------------------------------------------------------------------------
const ICON_LABEL_MAP = {
  menu: '打开菜单',
  cog: '设置',
  cross: '关闭',
  edit: '编辑',
  delete: '删除',
  add: '添加',
  search: '搜索',
  bell: '通知',
  share: '分享',
  download: '下载',
  'more-horizontal': '更多操作',
  'more-vertical': '更多操作',
  'chevron-left': '上一项',
  'chevron-right': '下一项',
  'chevron-down': '展开',
  upload: '上传',
  help: '帮助',
};

function enhanceGenericInteractiveElements() {
  for (const el of document.querySelectorAll('button, a[href], [role="button"]')) {
    if (!isElementVisible(el)) continue;
    if (getButtonLikeAccessibleText(el)) continue;

    const title = cleanText(el.getAttribute('title')) || cleanText(el.getAttribute('data-bs-original-title'));
    if (title) {
      ensureAriaLabel(el, title);
      continue;
    }

    const icon = el.querySelector('my-global-icon');
    const iconName =
      cleanText(icon?.getAttribute('iconname')) ||
      cleanText(icon?.getAttribute('ng-reflect-icon-name')) ||
      cleanText(el.closest('my-button[icon]')?.getAttribute('icon'));
    if (iconName && ICON_LABEL_MAP[iconName]) {
      ensureAriaLabel(el, ICON_LABEL_MAP[iconName]);
    }
  }

  for (const field of document.querySelectorAll('input, textarea')) {
    if (field instanceof HTMLInputElement && ['hidden', 'submit', 'button', 'reset', 'image'].includes(field.type)) {
      continue;
    }
    if (cleanText(field.getAttribute('aria-label')) || getLabelledByText(field)) {
      continue;
    }
    ensureLabelAssociation(field, '');
  }
}

// ---------------------------------------------------------------------------
// 主协调入口：防抖 MutationObserver + SPA 路由与媒体事件同步
// ---------------------------------------------------------------------------
export function initA11yEnhancer() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return null;
  }

  if (singletonController) {
    singletonController.runNow();
    return singletonController;
  }

  let observer = null;
  let debounceTimer = null;
  let rafId = null;
  let isApplying = false;

  function applyAllEnhancements() {
    if (isApplying) return;
    isApplying = true;
    try {
      enhanceLoginFlow();
      enhanceUploadAndTranscodeFlow();
      enhancePlayerControls();
      enhanceChannelsAndPlaylistsFlow();
      enhanceCommentsFlow();
      enhanceGenericInteractiveElements();
    } catch (err) {
      console.warn('[acde-a11y] 语义增强执行异常:', err);
    } finally {
      if (observer) {
        observer.takeRecords();
      }
      isApplying = false;
    }
  }

  function scheduleEnhancement() {
    if (isApplying) return;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (typeof window.requestAnimationFrame === 'function') {
        if (rafId !== null) window.cancelAnimationFrame(rafId);
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          applyAllEnhancements();
        });
      } else {
        applyAllEnhancements();
      }
    }, DEBOUNCE_MS);
  }

  function startObserving() {
    const root = document.body || document.documentElement;
    if (!root) return;

    applyAllEnhancements();

    if (typeof MutationObserver === 'function' && !observer) {
      observer = new MutationObserver((mutations) => {
        if (isApplying) return;
        for (const m of mutations) {
          if (m.type === 'childList' && (m.addedNodes.length > 0 || m.removedNodes.length > 0)) {
            scheduleEnhancement();
            return;
          }
          if (m.type === 'attributes' || m.type === 'characterData') {
            scheduleEnhancement();
            return;
          }
        }
      });

      if (!boundRoot || !boundRoot.has(root)) {
        if (boundRoot) boundRoot.add(root);
        observer.observe(root, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['class', 'hidden', 'disabled', 'src'],
        });
      }
    }
  }

  const onRouteOrInteraction = () => scheduleEnhancement();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserving, { once: true });
  } else {
    startObserving();
  }

  window.addEventListener('popstate', onRouteOrInteraction, { passive: true });
  window.addEventListener('hashchange', onRouteOrInteraction, { passive: true });

  singletonController = {
    runNow: applyAllEnhancements,
    disconnect() {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      window.removeEventListener('popstate', onRouteOrInteraction);
      window.removeEventListener('hashchange', onRouteOrInteraction);
      singletonController = null;
    },
  };

  return singletonController;
}

export default initA11yEnhancer;
