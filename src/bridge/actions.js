// Dopame OS (acde:actions) <-> PeerTube 动作注册模块 (P1-2)

const ACTION_NAMES = Object.freeze([
  'list_videos',
  'get_video_status',
  'create_channel',
  'manage_playlist',
  'post_comment',
]);

const CHANNEL_NAME_RE = /^[a-z0-9_]{1,50}$/;
const PLAYLIST_MODES = new Set(['create', 'add_video', 'remove_video']);

let initPromise = null;
let registeredWithAcde = false;
let fallbackLogged = false;
const unsubscribers = [];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function makeError(code, message) {
  return {
    error: {
      code: String(code || 'failed'),
      message: String(message || '操作失败'),
    },
  };
}

function unauthorizedError() {
  return makeError('unauthorized', '请先在页面中登录管理员账号');
}

function getOrigin() {
  if (typeof location !== 'undefined' && location?.origin && location.origin !== 'null') {
    return location.origin;
  }
  return '';
}

function toAbsoluteUrl(pathOrUrl) {
  if (!pathOrUrl) return '';
  const raw = String(pathOrUrl);
  if (/^https?:\/\//i.test(raw)) return raw;
  const origin = getOrigin();
  if (!origin) return raw;
  return raw.startsWith('/') ? `${origin}${raw}` : `${origin}/${raw}`;
}

function parseJsonTokenCandidate(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!isPlainObject(parsed)) return null;
      const token = parsed.access_token || parsed.accessToken || parsed.token;
      if (typeof token === 'string' && token.trim()) {
        const type = typeof parsed.token_type === 'string' && parsed.token_type.trim()
          ? parsed.token_type.trim()
          : (typeof parsed.tokenType === 'string' && parsed.tokenType.trim() ? parsed.tokenType.trim() : 'Bearer');
        return {
          accessToken: token.trim(),
          tokenType: type.toLowerCase() === 'bearer' ? 'Bearer' : type,
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  return { accessToken: trimmed, tokenType: 'Bearer' };
}

function getAuthToken() {
  if (typeof localStorage === 'undefined') return null;
  try {
    const rawTokenType = localStorage.getItem('token_type');
    const normalizedType = rawTokenType && rawTokenType.trim()
      ? (rawTokenType.trim().toLowerCase() === 'bearer' ? 'Bearer' : rawTokenType.trim())
      : 'Bearer';

    const direct = parseJsonTokenCandidate(localStorage.getItem('access_token'));
    if (direct) {
      return {
        accessToken: direct.accessToken,
        tokenType: direct.tokenType || normalizedType,
      };
    }

    for (const key of ['oauth_tokens', 'peertube_tokens', 'auth_tokens', 'tokens']) {
      const parsed = parseJsonTokenCandidate(localStorage.getItem(key));
      if (parsed) return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function normalizeIdOrSlug(value, fieldName) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value <= 0) {
      return { error: makeError('bad_args', `${fieldName} 必须为正整数或非空字符串`) };
    }
    return { value: String(value), raw: value };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return { error: makeError('bad_args', `${fieldName} 不能为空`) };
    }
    return { value: trimmed, raw: trimmed };
  }
  return { error: makeError('bad_args', `${fieldName} 必须为正整数或非空字符串`) };
}

function normalizePlaylistIdOutput(playlistId) {
  const str = String(playlistId).trim();
  if (/^\d+$/.test(str)) {
    const num = Number(str);
    if (Number.isSafeInteger(num) && num > 0) return num;
  }
  return str;
}

function extractApiErrorMessage(payload, fallbackStatus) {
  if (isPlainObject(payload)) {
    if (typeof payload.detail === 'string' && payload.detail.trim()) return payload.detail.trim();
    if (typeof payload.error === 'string' && payload.error.trim()) return payload.error.trim();
    if (typeof payload.message === 'string' && payload.message.trim()) return payload.message.trim();
    if (typeof payload.title === 'string' && payload.title.trim()) return payload.title.trim();
    if (isPlainObject(payload['invalid-params'])) {
      const firstKey = Object.keys(payload['invalid-params'])[0];
      const detail = firstKey ? payload['invalid-params'][firstKey] : null;
      if (isPlainObject(detail) && typeof detail.msg === 'string') {
        return `${firstKey}: ${detail.msg}`;
      }
    }
  }
  if (typeof payload === 'string' && payload.trim()) {
    return payload.trim();
  }
  return `PeerTube 接口请求失败 (HTTP ${fallbackStatus})`;
}

function mapHttpStatusToCode(status) {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 400 || status === 422) return 'bad_args';
  return 'api_error';
}

async function peerTubeFetch(path, options = {}) {
  const {
    method = 'GET',
    body,
    requireAuth = false,
    signal,
    headers: extraHeaders = {},
  } = options;

  const auth = getAuthToken();
  if (requireAuth && !auth) {
    return { ok: false, error: unauthorizedError() };
  }

  if (signal?.aborted) {
    return { ok: false, error: makeError('cancelled', '操作已取消') };
  }

  const headers = {
    Accept: 'application/json',
    ...extraHeaders,
  };
  if (auth) {
    headers.Authorization = `${auth.tokenType} ${auth.accessToken}`;
  }

  let fetchBody;
  if (body instanceof FormData) {
    fetchBody = body;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    fetchBody = JSON.stringify(body);
  }

  try {
    const res = await fetch(path, {
      method,
      headers,
      body: fetchBody,
      credentials: 'same-origin',
      signal,
    });

    let payload = null;
    if (res.status !== 204) {
      const text = await res.text();
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = text;
        }
      }
    }

    if (!res.ok) {
      if (res.status === 401) {
        return { ok: false, error: unauthorizedError() };
      }
      const code = mapHttpStatusToCode(res.status);
      const message = extractApiErrorMessage(payload, res.status);
      return { ok: false, error: makeError(code, message) };
    }

    return { ok: true, status: res.status, data: payload };
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      return { ok: false, error: makeError('cancelled', '操作已取消') };
    }
    return {
      ok: false,
      error: makeError('network_error', err instanceof Error ? err.message : String(err)),
    };
  }
}

function notifyActionSuccess(action, output) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    window.dispatchEvent(new CustomEvent('acde:peertube-action-success', {
      detail: { action, output },
    }));
  } catch {}
}

function buildVideoSummary(video) {
  const shortId = video?.shortUUID ? String(video.shortUUID) : '';
  const uuid = video?.uuid ? String(video.uuid) : '';
  const fallbackPath = shortId ? `/w/${shortId}` : (uuid ? `/videos/watch/${uuid}` : '');
  const stateLabel = typeof video?.state === 'string'
    ? video.state
    : (typeof video?.state?.label === 'string' ? video.state.label : 'Published');

  return {
    id: Number.isInteger(video?.id) ? video.id : Number(video?.id || 0),
    uuid,
    name: String(video?.name || ''),
    state: stateLabel,
    duration: typeof video?.duration === 'number' && Number.isFinite(video.duration) ? video.duration : 0,
    url: toAbsoluteUrl(video?.url || fallbackPath),
  };
}

async function handleListVideos(rawArgs, call) {
  const args = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
  if (!isPlainObject(args)) {
    return makeError('bad_args', '参数必须为对象');
  }

  let query = '';
  if (args.query !== undefined) {
    if (typeof args.query !== 'string') {
      return makeError('bad_args', 'query 必须为字符串');
    }
    query = args.query.trim();
  }

  let count = 15;
  if (args.count !== undefined) {
    if (typeof args.count !== 'number' || !Number.isInteger(args.count) || args.count < 1 || args.count > 50) {
      return makeError('bad_args', 'count 必须为 1 到 50 之间的整数');
    }
    count = args.count;
  }

  let mine = false;
  if (args.mine !== undefined) {
    if (typeof args.mine !== 'boolean') {
      return makeError('bad_args', 'mine 必须为布尔值');
    }
    mine = args.mine;
  }

  const params = new URLSearchParams();
  params.set('count', String(count));

  let endpoint;
  if (mine) {
    params.set('sort', '-createdAt');
    if (query) params.set('search', query);
    endpoint = `/api/v1/users/me/videos?${params.toString()}`;
  } else if (query) {
    params.set('search', query);
    endpoint = `/api/v1/search/videos?${params.toString()}`;
  } else {
    params.set('sort', '-publishedAt');
    endpoint = `/api/v1/videos?${params.toString()}`;
  }

  const res = await peerTubeFetch(endpoint, {
    method: 'GET',
    requireAuth: mine,
    signal: call?.signal,
  });
  if (!res.ok) return res.error;

  const list = Array.isArray(res.data?.data) ? res.data.data : [];
  const videos = list.map(buildVideoSummary);
  const total = Number.isInteger(res.data?.total) ? res.data.total : videos.length;

  return {
    ok: true,
    output: {
      total,
      videos,
    },
  };
}

async function handleGetVideoStatus(rawArgs, call) {
  if (!isPlainObject(rawArgs)) {
    return makeError('bad_args', '参数必须为对象');
  }

  const videoIdCheck = normalizeIdOrSlug(rawArgs.videoId, 'videoId');
  if (videoIdCheck.error) return videoIdCheck.error;

  const res = await peerTubeFetch(`/api/v1/videos/${encodeURIComponent(videoIdCheck.value)}`, {
    method: 'GET',
    requireAuth: false,
    signal: call?.signal,
  });
  if (!res.ok) return res.error;

  const v = res.data || {};
  const stateId = typeof v?.state?.id === 'number' ? v.state.id : 1;
  const stateLabel = typeof v?.state?.label === 'string' && v.state.label
    ? v.state.label
    : (stateId === 1 ? 'Published' : `State(${stateId})`);

  const rawFiles = Array.isArray(v?.files) ? v.files : [];
  const mp4Files = rawFiles.map((file) => ({
    id: file?.id ?? null,
    resolution: file?.resolution?.label || (file?.resolution?.id !== undefined ? String(file.resolution.id) : ''),
    resolutionId: file?.resolution?.id ?? null,
    width: file?.width ?? null,
    height: file?.height ?? null,
    size: typeof file?.size === 'number' ? file.size : 0,
    fps: file?.fps ?? null,
    fileUrl: toAbsoluteUrl(file?.fileUrl || ''),
    fileDownloadUrl: toAbsoluteUrl(file?.fileDownloadUrl || ''),
  }));

  const isWebVideoReady = stateId === 1 && mp4Files.length > 0;
  const fallbackPath = v?.shortUUID ? `/w/${v.shortUUID}` : (v?.uuid ? `/videos/watch/${v.uuid}` : '');

  return {
    ok: true,
    output: {
      id: Number.isInteger(v?.id) ? v.id : Number(v?.id || 0),
      uuid: String(v?.uuid || ''),
      name: String(v?.name || ''),
      stateId,
      stateLabel,
      isWebVideoReady,
      mp4Files,
      url: toAbsoluteUrl(v?.url || fallbackPath),
    },
  };
}

async function handleCreateChannel(rawArgs, call) {
  if (!isPlainObject(rawArgs)) {
    return makeError('bad_args', '参数必须为对象');
  }

  if (!getAuthToken()) {
    return unauthorizedError();
  }

  if (typeof rawArgs.name !== 'string' || !CHANNEL_NAME_RE.test(rawArgs.name)) {
    return makeError('bad_args', 'name 必填且仅允许 1-50 位小写字母、数字或下划线');
  }
  const name = rawArgs.name;

  if (typeof rawArgs.displayName !== 'string' || !rawArgs.displayName.trim()) {
    return makeError('bad_args', 'displayName 必填且不能为空');
  }
  const displayName = rawArgs.displayName.trim();
  if (displayName.length > 120) {
    return makeError('bad_args', 'displayName 长度不能超过 120 个字符');
  }

  const payload = { name, displayName };
  if (rawArgs.description !== undefined) {
    if (typeof rawArgs.description !== 'string') {
      return makeError('bad_args', 'description 必须为字符串');
    }
    payload.description = rawArgs.description;
  }

  const createRes = await peerTubeFetch('/api/v1/video-channels', {
    method: 'POST',
    body: payload,
    requireAuth: true,
    signal: call?.signal,
  });
  if (!createRes.ok) return createRes.error;

  let channelId = createRes.data?.videoChannel?.id ?? 0;
  let channelUrl = toAbsoluteUrl(`/c/${encodeURIComponent(name)}`);
  let actualDisplayName = displayName;

  const detailRes = await peerTubeFetch(`/api/v1/video-channels/${encodeURIComponent(name)}`, {
    method: 'GET',
    requireAuth: false,
    signal: call?.signal,
  });
  if (detailRes.ok && isPlainObject(detailRes.data)) {
    if (Number.isInteger(detailRes.data.id)) channelId = detailRes.data.id;
    if (typeof detailRes.data.url === 'string' && detailRes.data.url) {
      channelUrl = toAbsoluteUrl(detailRes.data.url);
    }
    if (typeof detailRes.data.displayName === 'string' && detailRes.data.displayName) {
      actualDisplayName = detailRes.data.displayName;
    }
  }

  const output = {
    id: Number(channelId),
    name,
    displayName: actualDisplayName,
    url: channelUrl,
  };
  notifyActionSuccess('create_channel', output);

  return { ok: true, output };
}

async function findPlaylistElementByVideoId(playlistId, targetVideoId, signal) {
  const target = String(targetVideoId).trim();
  const targetLower = target.toLowerCase();
  const pageSize = 100;
  let start = 0;

  while (true) {
    const res = await peerTubeFetch(
      `/api/v1/video-playlists/${encodeURIComponent(playlistId)}/videos?start=${start}&count=${pageSize}`,
      { method: 'GET', requireAuth: true, signal }
    );
    if (!res.ok) return { error: res.error };

    const items = Array.isArray(res.data?.data) ? res.data.data : [];
    for (const item of items) {
      const video = item?.video;
      if (!video) continue;
      if (
        (video.id !== undefined && String(video.id) === target) ||
        (typeof video.uuid === 'string' && video.uuid.toLowerCase() === targetLower) ||
        (typeof video.shortUUID === 'string' && video.shortUUID === target)
      ) {
        return { element: item };
      }
    }

    const total = Number.isInteger(res.data?.total) ? res.data.total : items.length;
    start += items.length;
    if (items.length === 0 || start >= total) {
      break;
    }
  }

  return { element: null };
}

async function handleManagePlaylist(rawArgs, call) {
  if (!isPlainObject(rawArgs)) {
    return makeError('bad_args', '参数必须为对象');
  }

  if (!getAuthToken()) {
    return unauthorizedError();
  }

  const mode = rawArgs.mode;
  if (typeof mode !== 'string' || !PLAYLIST_MODES.has(mode)) {
    return makeError('bad_args', 'mode 必须为 create、add_video 或 remove_video');
  }

  if (mode === 'create') {
    if (typeof rawArgs.displayName !== 'string' || !rawArgs.displayName.trim()) {
      return makeError('bad_args', '创建播放列表时 displayName 必填且不能为空');
    }
    const displayName = rawArgs.displayName.trim();

    if (rawArgs.privacy !== undefined) {
      if (typeof rawArgs.privacy !== 'number' || !Number.isInteger(rawArgs.privacy) || ![1, 2, 3].includes(rawArgs.privacy)) {
        return makeError('bad_args', 'privacy 必须为 1、2 或 3');
      }
    }

    if (rawArgs.videoChannelId !== undefined) {
      if (typeof rawArgs.videoChannelId !== 'number' || !Number.isInteger(rawArgs.videoChannelId) || rawArgs.videoChannelId <= 0) {
        return makeError('bad_args', 'videoChannelId 必须为正整数');
      }
    }

    const form = new FormData();
    form.append('displayName', displayName);
    if (rawArgs.privacy !== undefined) {
      form.append('privacy', String(rawArgs.privacy));
    }
    if (rawArgs.videoChannelId !== undefined) {
      form.append('videoChannelId', String(rawArgs.videoChannelId));
    }

    const res = await peerTubeFetch('/api/v1/video-playlists', {
      method: 'POST',
      body: form,
      requireAuth: true,
      signal: call?.signal,
    });
    if (!res.ok) return res.error;

    const createdId = res.data?.videoPlaylist?.id;
    const output = {
      playlistId: normalizePlaylistIdOutput(createdId),
      displayName,
      mode: 'create',
      updated: true,
    };
    notifyActionSuccess('manage_playlist', output);
    return { ok: true, output };
  }

  const playlistCheck = normalizeIdOrSlug(rawArgs.playlistId, 'playlistId');
  if (playlistCheck.error) return playlistCheck.error;

  const videoCheck = normalizeIdOrSlug(rawArgs.videoId, 'videoId');
  if (videoCheck.error) return videoCheck.error;

  if (mode === 'add_video') {
    const addRes = await peerTubeFetch(`/api/v1/video-playlists/${encodeURIComponent(playlistCheck.value)}/videos`, {
      method: 'POST',
      body: {
        videoId: /^\d+$/.test(videoCheck.value) ? Number(videoCheck.value) : videoCheck.value,
      },
      requireAuth: true,
      signal: call?.signal,
    });
    if (!addRes.ok) return addRes.error;

    let displayName;
    const playlistInfo = await peerTubeFetch(`/api/v1/video-playlists/${encodeURIComponent(playlistCheck.value)}`, {
      method: 'GET',
      requireAuth: true,
      signal: call?.signal,
    });
    if (playlistInfo.ok && typeof playlistInfo.data?.displayName === 'string') {
      displayName = playlistInfo.data.displayName;
    }

    const output = {
      playlistId: normalizePlaylistIdOutput(playlistCheck.value),
      ...(displayName !== undefined ? { displayName } : {}),
      mode: 'add_video',
      updated: true,
    };
    notifyActionSuccess('manage_playlist', output);
    return { ok: true, output };
  }

  // mode === 'remove_video'
  const lookup = await findPlaylistElementByVideoId(playlistCheck.value, videoCheck.value, call?.signal);
  if (lookup.error) return lookup.error;
  if (!lookup.element) {
    return makeError('not_found', `播放列表 ${playlistCheck.value} 中未找到视频 ${videoCheck.value}`);
  }

  const delRes = await peerTubeFetch(
    `/api/v1/video-playlists/${encodeURIComponent(playlistCheck.value)}/videos/${encodeURIComponent(String(lookup.element.id))}`,
    {
      method: 'DELETE',
      requireAuth: true,
      signal: call?.signal,
    }
  );
  if (!delRes.ok) return delRes.error;

  let displayName;
  const playlistInfo = await peerTubeFetch(`/api/v1/video-playlists/${encodeURIComponent(playlistCheck.value)}`, {
    method: 'GET',
    requireAuth: true,
    signal: call?.signal,
  });
  if (playlistInfo.ok && typeof playlistInfo.data?.displayName === 'string') {
    displayName = playlistInfo.data.displayName;
  }

  const output = {
    playlistId: normalizePlaylistIdOutput(playlistCheck.value),
    ...(displayName !== undefined ? { displayName } : {}),
    mode: 'remove_video',
    updated: true,
  };
  notifyActionSuccess('manage_playlist', output);
  return { ok: true, output };
}

async function handlePostComment(rawArgs, call) {
  if (!isPlainObject(rawArgs)) {
    return makeError('bad_args', '参数必须为对象');
  }

  if (!getAuthToken()) {
    return unauthorizedError();
  }

  const videoCheck = normalizeIdOrSlug(rawArgs.videoId, 'videoId');
  if (videoCheck.error) return videoCheck.error;

  if (typeof rawArgs.text !== 'string' || !rawArgs.text.trim()) {
    return makeError('bad_args', 'text 必填且不能为空');
  }
  const text = rawArgs.text.trim();

  const res = await peerTubeFetch(`/api/v1/videos/${encodeURIComponent(videoCheck.value)}/comment-threads`, {
    method: 'POST',
    body: { text },
    requireAuth: true,
    signal: call?.signal,
  });
  if (!res.ok) return res.error;

  const comment = res.data?.comment || {};
  const output = {
    commentId: Number.isInteger(comment.id) ? comment.id : Number(comment.id || 0),
    text: typeof comment.text === 'string' ? comment.text : text,
    createdAt: typeof comment.createdAt === 'string' && comment.createdAt ? comment.createdAt : new Date().toISOString(),
  };
  notifyActionSuccess('post_comment', output);

  return { ok: true, output };
}

function wrapSafeHandler(name, fn) {
  return async function safeActionHandler(args, call) {
    try {
      return await fn(args, call);
    } catch (err) {
      if (err?.name === 'AbortError' || call?.signal?.aborted) {
        return makeError('cancelled', '操作已取消');
      }
      return makeError('failed', err instanceof Error ? err.message : `动作 ${name} 执行异常`);
    }
  };
}

const ACTION_HANDLERS = Object.freeze({
  list_videos: wrapSafeHandler('list_videos', handleListVideos),
  get_video_status: wrapSafeHandler('get_video_status', handleGetVideoStatus),
  create_channel: wrapSafeHandler('create_channel', handleCreateChannel),
  manage_playlist: wrapSafeHandler('manage_playlist', handleManagePlaylist),
  post_comment: wrapSafeHandler('post_comment', handlePostComment),
});

function exposeWindowHandlers() {
  if (typeof window === 'undefined') return;
  try {
    if (!isPlainObject(window.__acdeActionsHandlers)) {
      window.__acdeActionsHandlers = {};
    }
    for (const name of ACTION_NAMES) {
      window.__acdeActionsHandlers[name] = ACTION_HANDLERS[name];
    }
  } catch {}
}

export async function initAcdeActions() {
  exposeWindowHandlers();

  if (registeredWithAcde) {
    return { ok: true, alreadyRegistered: true, handlers: ACTION_HANDLERS };
  }

  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    let actionsModule;
    try {
      actionsModule = await import('acde:actions');
    } catch (err) {
      if (!fallbackLogged) {
        fallbackLogged = true;
        console.info(
          '[acde-actions] 当前非 Dopame 运行时，跳过 acde:actions 注册（已暴露 window.__acdeActionsHandlers）:',
          err instanceof Error ? err.message : String(err)
        );
      }
      return { ok: false, fallback: true, handlers: ACTION_HANDLERS };
    }

    const actions = actionsModule?.actions || actionsModule?.default;
    if (!actions || typeof actions.handle !== 'function') {
      if (!fallbackLogged) {
        fallbackLogged = true;
        console.warn('[acde-actions] acde:actions 模块缺少 handle 方法，已降级仅暴露 window.__acdeActionsHandlers');
      }
      return { ok: false, fallback: true, handlers: ACTION_HANDLERS };
    }

    if (!registeredWithAcde) {
      for (const name of ACTION_NAMES) {
        const unsub = actions.handle(name, ACTION_HANDLERS[name]);
        if (typeof unsub === 'function') {
          unsubscribers.push(unsub);
        }
      }
      registeredWithAcde = true;
    }

    return { ok: true, alreadyRegistered: false, handlers: ACTION_HANDLERS };
  })()
    .catch((err) => {
      console.warn('[acde-actions] 初始化异常，已降级:', err instanceof Error ? err.message : String(err));
      return { ok: false, fallback: true, handlers: ACTION_HANDLERS };
    });

  const result = await initPromise;
  if (!registeredWithAcde) {
    initPromise = null;
  }
  return result;
}

export { ACTION_HANDLERS };
export default initAcdeActions;
