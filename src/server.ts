import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import { gunzipSync, inflateSync } from 'node:zlib';

import { writePeerTubeConfig } from './runtime/peertube-config';
import { resolveAppPaths, type AppPaths } from './runtime/paths';
import { startRuntimeServices, type RuntimeServicesInfo } from './runtime/services';

type BootStage =
  | 'init'
  | 'starting-services'
  | 'writing-config'
  | 'starting-peertube'
  | 'ready'
  | 'error';

interface HealthState {
  ready: boolean;
  stage: BootStage;
  error: string | null;
}

interface WsProxyData {
  targetUrl: string;
  protocols?: string[];
  forwardHeaders: Record<string, string>;
  upstream?: WebSocket;
  queue?: Array<string | ArrayBuffer | Uint8Array>;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

const listenPort = Number(process.env.PORT) || 9000;
const state: HealthState = {
  ready: false,
  stage: 'init',
  error: null,
};

let appPaths: AppPaths | null = null;
let runtimeInfo: RuntimeServicesInfo | null = null;
let peertubeProc: ReturnType<typeof spawn> | null = null;
let peertubePort = 0;
let peertubeBaseUrl = '';
let shuttingDown = false;
const recentLogs: string[] = [];

function pushLog(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  recentLogs.push(trimmed);
  if (recentLogs.length > 40) {
    recentLogs.shift();
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderLoadingHtml(current: HealthState): string {
  const stageLabels: Record<BootStage, string> = {
    init: '正在初始化运行环境...',
    'starting-services': '正在启动数据库与媒体服务...',
    'writing-config': '正在写入应用配置...',
    'starting-peertube': '正在启动 PeerTube 服务...',
    ready: '服务已就绪，正在进入...',
    error: '启动失败',
  };

  const initialMessage = stageLabels[current.stage] || '正在启动 PeerTube...';
  const initialError = current.error ? escapeHtml(current.error) : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>PeerTube 正在启动</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f6f7;
      --card: #ffffff;
      --text: #18181b;
      --muted: #6b7280;
      --border: rgba(0, 0, 0, 0.1);
      --accent: #f1680d;
      --danger: #dc2626;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #111114;
        --card: #1a1a1f;
        --text: #f4f4f5;
        --muted: #a1a1aa;
        --border: rgba(255, 255, 255, 0.12);
        --danger: #f87171;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: var(--bg);
      color: var(--text);
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    main {
      width: 100%;
      max-width: 460px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 28px 24px;
      text-align: center;
    }
    .spinner {
      width: 32px;
      height: 32px;
      margin: 0 auto 16px;
      border-radius: 50%;
      border: 3px solid var(--border);
      border-top-color: var(--accent);
      animation: spin 0.9s linear infinite;
    }
    @keyframes spin {
      to { transform: rotate(360deg); }
    }
    h1 {
      margin: 0 0 8px;
      font-size: 18px;
      font-weight: 600;
    }
    p {
      margin: 0;
      font-size: 14px;
      color: var(--muted);
      line-height: 1.5;
    }
    pre {
      display: none;
      margin: 16px 0 0;
      padding: 12px;
      border-radius: 8px;
      background: rgba(128, 128, 128, 0.1);
      color: var(--danger);
      font-size: 12px;
      line-height: 1.5;
      text-align: left;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 220px;
      overflow: auto;
    }
    button {
      display: none;
      margin: 16px auto 0;
      padding: 8px 16px;
      border-radius: 6px;
      border: none;
      background: var(--accent);
      color: #ffffff;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
    }
    body.is-error .spinner { display: none; }
    body.is-error pre { display: block; }
    body.is-error button { display: inline-block; }
  </style>
</head>
<body class="${current.stage === 'error' ? 'is-error' : ''}">
  <main>
    <div class="spinner" aria-hidden="true"></div>
    <h1>PeerTube</h1>
    <p id="stage-text">${escapeHtml(initialMessage)}</p>
    <pre id="error-box">${initialError}</pre>
    <button id="retry-btn" type="button">重新加载</button>
  </main>
  <script>
    const stageLabels = ${JSON.stringify(stageLabels)};
    const stageEl = document.getElementById('stage-text');
    const errorEl = document.getElementById('error-box');
    const retryBtn = document.getElementById('retry-btn');
    retryBtn.addEventListener('click', () => location.reload());

    async function pollHealth() {
      try {
        const res = await fetch('/__acde/health', { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (data.ready) {
          stageEl.textContent = stageLabels.ready;
          location.reload();
          return;
        }
        stageEl.textContent = stageLabels[data.stage] || '正在启动 PeerTube...';
        if (data.stage === 'error' || data.error) {
          document.body.classList.add('is-error');
          errorEl.textContent = data.error || '未知错误';
          return;
        }
      } catch (err) {
        stageEl.textContent = '正在等待本地服务响应...';
      }
      setTimeout(pollHealth, 1000);
    }
    setTimeout(pollHealth, 800);
  </script>
</body>
</html>`;
}

function getBridgeScriptPath(): string {
  if (appPaths) {
    const candidate = join(appPaths.bundleRoot, 'src/bridge/bridge.js');
    if (existsSync(candidate)) return candidate;
  }
  return join(import.meta.dir, 'bridge/bridge.js');
}

function cloneProxyRequestHeaders(source: Headers): Headers {
  const headers = new Headers();
  source.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) return;
    headers.append(key, value);
  });

  const incomingHost = source.get('host');
  if (incomingHost) {
    headers.set('host', incomingHost);
    if (!headers.has('x-forwarded-host')) {
      headers.set('x-forwarded-host', incomingHost);
    }
  } else {
    headers.set('host', 'acde.local');
    headers.set('x-forwarded-host', 'acde.local');
  }
  if (!headers.has('x-forwarded-proto')) {
    headers.set('x-forwarded-proto', 'http');
  }
  // 本地回环直接传输未压缩文本，避免流式注入 HTML 时遭遇压缩编码冲突
  headers.set('accept-encoding', 'identity');
  return headers;
}

function cloneProxyResponseHeaders(source: Headers): Headers {
  const headers = new Headers();
  for (const [key, value] of source.entries()) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (lower === 'set-cookie') continue;
    headers.append(key, value);
  }
  const cookies = typeof source.getSetCookie === 'function' ? source.getSetCookie() : [];
  for (const cookie of cookies) {
    headers.append('set-cookie', cookie);
  }
  return headers;
}

function extractCspNonce(csp: string | null): string | null {
  if (!csp) return null;
  const match = csp.match(/'nonce-([^']+)'/i);
  return match ? match[1] : null;
}

function injectBridgeIntoHtml(html: string, cspHeader: string | null): string {
  if (html.includes('/__acde/bridge.js')) {
    return html;
  }
  const nonce = extractCspNonce(cspHeader);
  const nonceAttr = nonce ? ` nonce="${escapeHtml(nonce)}"` : '';
  const tag = `<script type="module" src="/__acde/bridge.js"${nonceAttr}></script>`;

  const lower = html.toLowerCase();
  const bodyCloseIdx = lower.lastIndexOf('</body>');
  if (bodyCloseIdx !== -1) {
    return `${html.slice(0, bodyCloseIdx)}${tag}${html.slice(bodyCloseIdx)}`;
  }
  const headCloseIdx = lower.lastIndexOf('</head>');
  if (headCloseIdx !== -1) {
    return `${html.slice(0, headCloseIdx)}${tag}${html.slice(headCloseIdx)}`;
  }
  return html;
}

async function decodeTextResponseBody(res: Response): Promise<string> {
  const encoding = (res.headers.get('content-encoding') || '').toLowerCase();
  const raw = new Uint8Array(await res.arrayBuffer());
  if (encoding.includes('gzip')) {
    return gunzipSync(raw).toString('utf8');
  }
  if (encoding.includes('deflate')) {
    return inflateSync(raw).toString('utf8');
  }
  return Buffer.from(raw).toString('utf8');
}

function toSafeCloseCode(code: number | undefined): number {
  if (code === 1000 || (typeof code === 'number' && code >= 3000 && code <= 4999)) {
    return code;
  }
  return 1000;
}

async function handleProxyRequest(req: Request, url: URL): Promise<Response> {
  const targetUrl = `${peertubeBaseUrl}${url.pathname}${url.search}`;
  const reqHeaders = cloneProxyRequestHeaders(req.headers);
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== null;

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(targetUrl, {
      method: req.method,
      headers: reqHeaders,
      body: hasBody ? req.body : undefined,
      redirect: 'manual',
      decompress: false,
    } as RequestInit & { decompress?: boolean });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[server] 代理请求失败:', url.pathname, message);
    return Response.json(
      { error: 'Bad Gateway', message: `无法连接 PeerTube 后端: ${message}` },
      { status: 502 }
    );
  }

  const resHeaders = cloneProxyResponseHeaders(upstreamRes.headers);
  const contentType = (resHeaders.get('content-type') || '').toLowerCase();
  const isNoBodyStatus = upstreamRes.status === 204 || upstreamRes.status === 304 || req.method === 'HEAD';

  if (!isNoBodyStatus && contentType.includes('text/html')) {
    const html = await decodeTextResponseBody(upstreamRes);
    const injected = injectBridgeIntoHtml(html, resHeaders.get('content-security-policy'));
    resHeaders.delete('content-encoding');
    resHeaders.delete('content-length');
    resHeaders.delete('etag');
    resHeaders.set('content-length', String(Buffer.byteLength(injected, 'utf8')));
    return new Response(injected, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: resHeaders,
    });
  }

  return new Response(isNoBodyStatus ? null : upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: resHeaders,
  });
}

// 必须首先监听 PORT，避免 acdev 启动探测超时
const server = Bun.serve<WsProxyData>({
  port: listenPort,
  maxRequestBodySize: 10 * 1024 * 1024 * 1024,
  idleTimeout: 255,
  async fetch(req, bunServer) {
    const url = new URL(req.url);

    if (url.pathname === '/__acde/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405 });
      }
      return Response.json(state, {
        headers: { 'cache-control': 'no-store' },
      });
    }

    if (url.pathname === '/__acde/bridge.js') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405 });
      }
      try {
        const script = await readFile(getBridgeScriptPath(), 'utf8');
        return new Response(req.method === 'HEAD' ? null : script, {
          status: 200,
          headers: {
            'content-type': 'application/javascript; charset=utf-8',
            'cache-control': 'no-cache',
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return new Response(`// bridge load error: ${message}`, {
          status: 500,
          headers: { 'content-type': 'application/javascript; charset=utf-8' },
        });
      }
    }

    if (url.pathname === '/__acde/api' || url.pathname.startsWith('/__acde/api/')) {
      return Response.json(
        { error: 'Not Implemented', message: 'P1 扩展接口尚未启用' },
        { status: 501 }
      );
    }

    if (!state.ready) {
      if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        return new Response('Service Starting', { status: 503 });
      }
      const accept = (req.headers.get('accept') || '').toLowerCase();
      if (
        url.pathname.startsWith('/api/') ||
        url.pathname.startsWith('/socket.io/') ||
        accept.includes('application/json')
      ) {
        return Response.json(state, {
          status: 503,
          headers: { 'cache-control': 'no-store' },
        });
      }
      return new Response(req.method === 'HEAD' ? null : renderLoadingHtml(state), {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    }

    if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const targetUrl = `ws://127.0.0.1:${peertubePort}${url.pathname}${url.search}`;
      const protoHeader = req.headers.get('sec-websocket-protocol');
      const protocols = protoHeader
        ? protoHeader
            .split(',')
            .map((p) => p.trim())
            .filter(Boolean)
        : undefined;
      const forwardHeaders: Record<string, string> = {};
      for (const key of ['cookie', 'origin', 'user-agent', 'authorization']) {
        const val = req.headers.get(key);
        if (val) forwardHeaders[key] = val;
      }
      forwardHeaders.host = req.headers.get('host') || 'acde.local';
      if (bunServer.upgrade(req, { data: { targetUrl, protocols, forwardHeaders } })) {
        return undefined;
      }
      return new Response('WebSocket upgrade failed', { status: 500 });
    }

    return handleProxyRequest(req, url);
  },
  websocket: {
    open(ws) {
      const queue: Array<string | ArrayBuffer | Uint8Array> = [];
      ws.data.queue = queue;

      const wsOptions: { protocols?: string[]; headers?: Record<string, string> } = {
        headers: ws.data.forwardHeaders,
      };
      if (ws.data.protocols && ws.data.protocols.length > 0) {
        wsOptions.protocols = ws.data.protocols;
      }

      const upstream = new WebSocket(ws.data.targetUrl, wsOptions as unknown as string[]);
      upstream.binaryType = 'arraybuffer';
      ws.data.upstream = upstream;

      upstream.addEventListener('open', () => {
        for (const msg of queue) {
          upstream.send(msg);
        }
        queue.length = 0;
      });

      upstream.addEventListener('message', (event) => {
        if (ws.readyState === 1) {
          ws.send(event.data as string | ArrayBuffer | Uint8Array);
        }
      });

      upstream.addEventListener('close', (event) => {
        if (ws.readyState === 1) {
          ws.close(toSafeCloseCode(event.code), event.reason);
        }
      });

      upstream.addEventListener('error', () => {
        if (ws.readyState === 1) {
          ws.close(1011, 'upstream websocket error');
        }
      });
    },
    message(ws, message) {
      const upstream = ws.data.upstream;
      if (!upstream) return;
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(message);
      } else if (upstream.readyState === WebSocket.CONNECTING) {
        ws.data.queue?.push(message);
      }
    },
    close(ws, code, reason) {
      const upstream = ws.data.upstream;
      if (upstream && (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING)) {
        try {
          upstream.close(toSafeCloseCode(code), reason);
        } catch {}
      }
    },
  },
});

function isPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(300);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

// 通过无 preload 的子进程向内核申请 127.0.0.1 空闲端口，避开 acde-listen.js 拦截
async function allocateLoopbackPort(): Promise<number> {
  const probeScript =
    "const net=require('node:net');const s=net.createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close();});";
  const result = spawnSync(process.execPath, ['-e', probeScript], {
    encoding: 'utf8',
    timeout: 5000,
  });
  const parsed = Number((result.stdout || '').trim());
  if (result.status === 0 && Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
    return parsed;
  }

  for (let i = 0; i < 30; i++) {
    const candidate = 35000 + Math.floor(Math.random() * 20000);
    if (!(await isPortListening(candidate))) {
      return candidate;
    }
  }
  throw new Error('无法分配本地 PeerTube 空闲端口');
}

async function waitForPeerTubeReady(
  port: number,
  proc: ReturnType<typeof spawn>,
  timeoutMs = 120_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const probeUrl = `http://127.0.0.1:${port}/api/v1/config`;

  while (Date.now() < deadline) {
    if (shuttingDown) {
      throw new Error('服务正在关闭');
    }
    if (proc.exitCode !== null || proc.signalCode !== null) {
      const tail = recentLogs.slice(-12).join('\n');
      throw new Error(
        `PeerTube 进程提前退出 (code=${proc.exitCode}, signal=${proc.signalCode})${tail ? `\n${tail}` : ''}`
      );
    }

    try {
      const res = await fetch(probeUrl, {
        headers: { host: 'acde.local' },
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok || res.status < 500) {
        return;
      }
    } catch {
      // 尚未监听或仍在初始化，继续轮询
    }

    await new Promise((resolve) => setTimeout(resolve, 400));
  }

  const tail = recentLogs.slice(-12).join('\n');
  throw new Error(`等待 PeerTube 就绪超时 (${timeoutMs}ms)${tail ? `\n${tail}` : ''}`);
}

async function stopPeerTubeProcess(): Promise<void> {
  const proc = peertubeProc;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    peertubeProc = null;
    return;
  }

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(forceTimer);
      resolve();
    };

    proc.once('exit', finish);
    try {
      proc.kill('SIGTERM');
    } catch {
      finish();
      return;
    }

    const forceTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {}
      finish();
    }, 1500);
  });

  peertubeProc = null;
}

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] 收到 ${signal}，正在按序关闭 PeerTube 与随包服务...`);

  try {
    await stopPeerTubeProcess();
  } catch (err) {
    console.error('[server] 停止 PeerTube 子进程失败:', err);
  }

  try {
    if (runtimeInfo) {
      await runtimeInfo.stopAll();
    }
  } catch (err) {
    console.error('[server] 停止随包服务失败:', err);
  }

  try {
    server.stop(true);
  } catch {}

  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

async function bootstrap(): Promise<void> {
  try {
    state.stage = 'init';
    appPaths = resolveAppPaths();

    state.stage = 'starting-services';
    runtimeInfo = await startRuntimeServices(appPaths);

    state.stage = 'writing-config';
    peertubePort = await allocateLoopbackPort();
    peertubeBaseUrl = `http://127.0.0.1:${peertubePort}`;
    const configDir = await writePeerTubeConfig(appPaths, runtimeInfo, peertubePort);

    state.stage = 'starting-peertube';
    const entryScript = join(appPaths.peertubeDistDir, 'dist/server.js');
    if (!existsSync(entryScript)) {
      throw new Error(`未找到 PeerTube 服务端入口: ${entryScript}`);
    }

    const child = spawn(process.execPath, [entryScript], {
      cwd: appPaths.peertubeDistDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        NODE_CONFIG_DIR: configDir,
        PT_INITIAL_ROOT_PASSWORD: process.env.PT_INITIAL_ROOT_PASSWORD || 'PeerTubeDopame2026!',
        FFMPEG_PATH: runtimeInfo.ffmpegPath,
        FFPROBE_PATH: runtimeInfo.ffprobePath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    peertubeProc = child;

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const text = chunk.toString();
      for (const line of text.split(/\r?\n/)) {
        pushLog(line);
      }
      process.stdout.write(`[peertube] ${text}`);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = chunk.toString();
      for (const line of text.split(/\r?\n/)) {
        pushLog(line);
      }
      process.stderr.write(`[peertube] ${text}`);
    });

    child.on('exit', (code, signal) => {
      if (shuttingDown) return;
      if (state.ready) {
        const tail = recentLogs.slice(-10).join('\n');
        state.ready = false;
        state.stage = 'error';
        state.error = `PeerTube 意外退出 (code=${code}, signal=${signal})${tail ? `\n${tail}` : ''}`;
        console.error('[server]', state.error);
      }
    });

    await waitForPeerTubeReady(peertubePort, child);
    if (shuttingDown) return;

    state.ready = true;
    state.stage = 'ready';
    state.error = null;
    console.log(`[server] PeerTube 已就绪，代理端口 ${listenPort} -> 127.0.0.1:${peertubePort}`);
  } catch (err) {
    const message = err instanceof Error ? err.stack || err.message : String(err);
    state.ready = false;
    state.stage = 'error';
    state.error = message;
    console.error('[server] 启动失败:', message);

    await stopPeerTubeProcess();
    if (runtimeInfo) {
      try {
        await runtimeInfo.stopAll();
      } catch {}
    }
  }
}

void bootstrap();
