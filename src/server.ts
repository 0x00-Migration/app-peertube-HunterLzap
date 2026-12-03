import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { join, resolve, sep } from 'node:path';
import { gunzipSync, inflateSync } from 'node:zlib';

import { handleAddonsApi } from './addons/router';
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

const STRIPPED_CHILD_ENV_KEYS = [
  'BUN_PRELOAD',
  'BUN_OPTIONS',
  'NODE_OPTIONS',
  'ACDE_APP_CHANNEL',
  'ACDE_APP_CONTROL',
  'ACDE_APP_SOCKETS',
  'PORT',
  'BUN_PORT',
  'NODE_PORT',
];

const listenPort = Number(process.env.PORT) || 9000;
const state: HealthState = {
  ready: false,
  stage: 'init',
  error: null,
};

let appPaths: AppPaths | null = null;
let runtimeInfo: RuntimeServicesInfo | null = null;
let peertubeProc: ReturnType<typeof spawn> | null = null;
let peertubeProcClosed = false;
let peertubePort = 0;
let peertubeBaseUrl = '';
let shuttingDown = false;
const recentLogs: string[] = [];

function buildCleanChildEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of STRIPPED_CHILD_ENV_KEYS) {
    delete env[key];
  }
  return { ...env, ...extra };
}

function pushLog(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  recentLogs.push(trimmed);
  if (recentLogs.length > 60) {
    recentLogs.shift();
  }
}

function createLineCollector(prefix: string, target: NodeJS.WriteStream) {
  let pending = '';
  return {
    push(chunk: Buffer | string) {
      const text = chunk.toString();
      target.write(`${prefix}${text}`);
      pending += text;
      const parts = pending.split(/\r?\n/);
      pending = parts.pop() ?? '';
      for (const line of parts) {
        pushLog(line);
      }
    },
    flush() {
      if (pending.trim()) {
        pushLog(pending);
      }
      pending = '';
    },
  };
}

function formatRecentLogTail(limit = 25): string {
  const tail = recentLogs.slice(-limit).join('\n');
  return tail.length > 3000 ? tail.slice(-3000) : tail;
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

    async function mountReadyPage(html) {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const rawBaseHref = doc.querySelector('base')?.getAttribute('href') || '/';
      const baseUrl = new URL(rawBaseHref, location.origin).href;
      const resolveRelativeUrl = (val) => {
        if (!val) return val;
        const trimmed = val.trim();
        if (
          !trimmed ||
          trimmed.startsWith('/') ||
          trimmed.startsWith('#') ||
          /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
        ) {
          return val;
        }
        try {
          return new URL(trimmed, baseUrl).href;
        } catch {
          return val;
        }
      };

      for (const el of Array.from(doc.querySelectorAll('link[href], img[src]'))) {
        if (el.hasAttribute('href')) {
          el.setAttribute('href', resolveRelativeUrl(el.getAttribute('href')));
        }
        if (el.hasAttribute('src')) {
          el.setAttribute('src', resolveRelativeUrl(el.getAttribute('src')));
        }
      }
      for (const styleEl of Array.from(doc.querySelectorAll('style'))) {
        if (styleEl.textContent) {
          styleEl.textContent = styleEl.textContent.replace(
            /url\(\s*(['"]?)([^'")]+)\1\s*\)/g,
            (_m, q, inner) => 'url(' + q + resolveRelativeUrl(inner) + q + ')'
          );
        }
      }

      for (const attr of Array.from(document.documentElement.attributes)) {
        document.documentElement.removeAttribute(attr.name);
      }
      for (const attr of Array.from(doc.documentElement.attributes)) {
        document.documentElement.setAttribute(attr.name, attr.value);
      }

      const headScripts = Array.from(doc.head.querySelectorAll('script'));
      const bodyScripts = Array.from(doc.body.querySelectorAll('script'));
      for (const s of headScripts) s.remove();
      for (const s of bodyScripts) s.remove();

      const headNodes = Array.from(doc.head.childNodes).map((n) => document.importNode(n, true));
      document.head.replaceChildren(...headNodes);

      for (const attr of Array.from(document.body.attributes)) {
        document.body.removeAttribute(attr.name);
      }
      for (const attr of Array.from(doc.body.attributes)) {
        document.body.setAttribute(attr.name, attr.value);
      }
      const bodyNodes = Array.from(doc.body.childNodes).map((n) => document.importNode(n, true));
      document.body.replaceChildren(...bodyNodes);

      const queue = [
        ...headScripts.map((s) => ({ node: s, parent: document.head })),
        ...bodyScripts.map((s) => ({ node: s, parent: document.body })),
      ];

      for (const item of queue) {
        const scriptEl = document.createElement('script');
        for (const attr of Array.from(item.node.attributes)) {
          const val = attr.name.toLowerCase() === 'src' ? resolveRelativeUrl(attr.value) : attr.value;
          scriptEl.setAttribute(attr.name, val);
        }
        const rawSrc = item.node.getAttribute('src');
        if (!rawSrc) {
          scriptEl.textContent = item.node.textContent || '';
        }
        scriptEl.async = false;
        await new Promise((resolveScript) => {
          if (rawSrc) {
            scriptEl.addEventListener('load', resolveScript, { once: true });
            scriptEl.addEventListener('error', resolveScript, { once: true });
          }
          item.parent.appendChild(scriptEl);
          if (!rawSrc) {
            resolveScript();
          }
        });
      }

      document.dispatchEvent(new Event('DOMContentLoaded', { bubbles: true }));
      window.dispatchEvent(new Event('load'));
    }

    async function pollHealth() {
      try {
        const res = await fetch('/__acde/health', { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (data.ready) {
          stageEl.textContent = stageLabels.ready;
          // 避免触发 location.reload() 导致 acde_host 卸载页面并重启后端
          const pageRes = await fetch(location.href, {
            headers: { accept: 'text/html' },
            cache: 'no-store',
          });
          if (!pageRes.ok) {
            throw new Error('HTTP ' + pageRes.status);
          }
          const html = await pageRes.text();
          await mountReadyPage(html);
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

const BRIDGE_STATIC_FILES = new Map<string, string>([
  ['/__acde/bridge.js', 'bridge.js'],
  ['/__acde/a11y.js', 'a11y.js'],
  ['/__acde/actions.js', 'actions.js'],
  ['/__acde/addons-panel.js', 'addons-panel.js'],
]);

function getBridgeAssetPath(fileName: string): string {
  if (appPaths) {
    const candidate = join(appPaths.bundleRoot, 'src', 'bridge', fileName);
    if (existsSync(candidate)) return candidate;
  }
  return join(import.meta.dir, 'bridge', fileName);
}

function resolveUpstreamHostHeader(incomingHost: string | null): string {
  if (!incomingHost || /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(incomingHost)) {
    return 'acde.local';
  }
  return incomingHost;
}

function cloneProxyRequestHeaders(source: Headers): Headers {
  const headers = new Headers();
  source.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) return;
    headers.append(key, value);
  });

  const effectiveHost = resolveUpstreamHostHeader(source.get('host'));
  headers.set('host', effectiveHost);
  if (!headers.has('x-forwarded-host')) {
    headers.set('x-forwarded-host', effectiveHost);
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

const clientBundleCache = new Map<string, Uint8Array>();
const clientBundleInflight = new Map<string, Promise<Uint8Array | null>>();

function resolveClientBundleSource(pathname: string): string | null {
  if (!appPaths) return null;
  const isAngularEntry = /^\/client\/[A-Za-z0-9_-]+\/(?:main|polyfills)-[A-Za-z0-9_-]+\.js$/.test(pathname);
  const isEmbedEntry = /^\/client\/standalone\/videos\/assets\/(?:embed|test-embed)-[A-Za-z0-9_-]+\.js$/.test(pathname);
  if (!isAngularEntry && !isEmbedEntry) return null;

  const clientDistRoot = resolve(appPaths.peertubeDistDir, 'client', 'dist');
  const rel = pathname.slice('/client/'.length);
  const candidate = resolve(clientDistRoot, rel);
  if (!candidate.startsWith(clientDistRoot + sep)) return null;
  if (!existsSync(candidate)) return null;
  return candidate;
}

async function getBundledClientScript(pathname: string, sourceFile: string): Promise<Uint8Array | null> {
  const cached = clientBundleCache.get(pathname);
  if (cached) return cached;

  const existing = clientBundleInflight.get(pathname);
  if (existing) return existing;

  const job = (async (): Promise<Uint8Array | null> => {
    try {
      const built = await Bun.build({
        entrypoints: [sourceFile],
        format: 'iife',
        target: 'browser',
        minify: true,
        splitting: false,
      });
      if (!built.success || built.outputs.length === 0) {
        console.warn('[server] 客户端模块转 IIFE 失败，回退透传:', pathname, built.logs);
        return null;
      }
      const bytes = new Uint8Array(await built.outputs[0].arrayBuffer());
      clientBundleCache.set(pathname, bytes);
      return bytes;
    } catch (err) {
      console.warn('[server] 客户端模块转 IIFE 异常，回退透传:', pathname, err);
      return null;
    } finally {
      clientBundleInflight.delete(pathname);
    }
  })();

  clientBundleInflight.set(pathname, job);
  return job;
}

function injectBridgeIntoHtml(html: string, cspHeader: string | null): string {
  // 1) libacde 禁止从 HTTP 后端加载 <script type="module" src="...">，将其转为 defer 经典脚本并剔除 modulepreload
  let transformed = html.replace(/<link\b[^>]*\brel\s*=\s*["']modulepreload["'][^>]*>/gi, '');
  transformed = transformed.replace(
    /<script\b([^>]*\bsrc\s*=\s*["'][^"']+["'][^>]*)>/gi,
    (full, attrs: string) => {
      if (!/\btype\s*=\s*["']module["']/i.test(attrs)) return full;
      const updatedAttrs = attrs.replace(/\btype\s*=\s*["']module["']/i, 'defer');
      return `<script${updatedAttrs}>`;
    }
  );

  if (transformed.includes('/__acde/bridge.js')) {
    return transformed;
  }
  const nonce = extractCspNonce(cspHeader);
  const nonceAttr = nonce ? ` nonce="${escapeHtml(nonce)}"` : '';
  const tag = `<script src="/__acde/bridge.js"${nonceAttr}></script>`;

  const lower = transformed.toLowerCase();
  const bodyCloseIdx = lower.lastIndexOf('</body>');
  if (bodyCloseIdx !== -1) {
    return `${transformed.slice(0, bodyCloseIdx)}${tag}${transformed.slice(bodyCloseIdx)}`;
  }
  const headCloseIdx = lower.lastIndexOf('</head>');
  if (headCloseIdx !== -1) {
    return `${transformed.slice(0, headCloseIdx)}${tag}${transformed.slice(headCloseIdx)}`;
  }
  return transformed;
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
  if (req.method === 'GET' || req.method === 'HEAD') {
    const entrySource = resolveClientBundleSource(url.pathname);
    if (entrySource) {
      const bundled = await getBundledClientScript(url.pathname, entrySource);
      if (bundled) {
        return new Response(req.method === 'HEAD' ? null : bundled, {
          status: 200,
          headers: {
            'content-type': 'application/javascript; charset=utf-8',
            'content-length': String(bundled.byteLength),
            'cache-control': 'public, max-age=31536000, immutable',
          },
        });
      }
    }
  }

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

    const bridgeFileName = BRIDGE_STATIC_FILES.get(url.pathname);
    if (bridgeFileName) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405 });
      }
      try {
        const script = await readFile(getBridgeAssetPath(bridgeFileName), 'utf8');
        return new Response(req.method === 'HEAD' ? null : script, {
          status: 200,
          headers: {
            'content-type': 'application/javascript; charset=utf-8',
            'cache-control': 'no-cache',
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return new Response(`// bridge asset load error: ${message}`, {
          status: 500,
          headers: { 'content-type': 'application/javascript; charset=utf-8' },
        });
      }
    }

    if (url.pathname === '/__acde/api' || url.pathname.startsWith('/__acde/api/')) {
      if (!state.ready || !appPaths || !runtimeInfo || !peertubeBaseUrl) {
        return Response.json(
          { error: 'Service Unavailable', message: 'PeerTube 服务仍在启动中，请稍后重试' },
          { status: 503, headers: { 'cache-control': 'no-store' } }
        );
      }
      try {
        return await handleAddonsApi(req, {
          paths: appPaths,
          ffmpegPath: runtimeInfo.ffmpegPath,
          ffprobePath: runtimeInfo.ffprobePath,
          peertubeBaseUrl,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error('[server] 扩展接口异常:', url.pathname, message);
        return Response.json(
          { error: 'Internal Server Error', message },
          { status: 500 }
        );
      }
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
      forwardHeaders.host = resolveUpstreamHostHeader(req.headers.get('host'));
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
    env: buildCleanChildEnv(),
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
      if (!peertubeProcClosed) {
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      const tail = formatRecentLogTail(30);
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

  const tail = formatRecentLogTail(30);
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

    peertubeProcClosed = false;
    const childEnv = buildCleanChildEnv({
      NODE_ENV: 'production',
      NODE_CONFIG_DIR: configDir,
      PT_INITIAL_ROOT_PASSWORD: process.env.PT_INITIAL_ROOT_PASSWORD || 'PeerTubeDopame2026!',
      FFMPEG_PATH: runtimeInfo.ffmpegPath,
      FFPROBE_PATH: runtimeInfo.ffprobePath,
    });

    const child = spawn(process.execPath, [entryScript], {
      cwd: appPaths.peertubeDistDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    peertubeProc = child;

    const stdoutCollector = createLineCollector('[peertube] ', process.stdout);
    const stderrCollector = createLineCollector('[peertube] ', process.stderr);

    child.stdout?.on('data', (chunk: Buffer | string) => stdoutCollector.push(chunk));
    child.stderr?.on('data', (chunk: Buffer | string) => stderrCollector.push(chunk));
    child.stdout?.on('end', () => stdoutCollector.flush());
    child.stderr?.on('end', () => stderrCollector.flush());

    child.on('close', (code, signal) => {
      stdoutCollector.flush();
      stderrCollector.flush();
      peertubeProcClosed = true;
      if (shuttingDown) return;
      if (state.ready) {
        const tail = formatRecentLogTail(25);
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
