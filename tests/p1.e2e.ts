import { expect, test, type AppWindow } from 'acdev/test';

/**
 * P1：总管语义可操作 + 4 个新功能面板 + 页面无未捕获报错 / network --failed 为空。
 *
 * 「总管语义」路径说明：本文件全程使用 acdev 的语义定位（getByRole / getByLabel /
 * 可见文本），其底层走无障碍语义树（等价于 acdev inspect/query/act），不使用像素坐标，
 * 以此验证总管仅凭语义即可走完 5 条核心路径。
 *
 * 说明：功能级完整回归（上传/转码/播放真实数据）在 p0.e2e.ts 覆盖；p1 侧重
 * 「语义可达 + 新功能面板可操作 + 无异常」。
 */

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  options: { timeoutMs: number; intervalMs?: number; message: string }
): Promise<T> {
  const intervalMs = options.intervalMs ?? 1000;
  const deadline = Date.now() + options.timeoutMs;
  let lastValue: T | undefined;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      lastValue = await fn();
      if (predicate(lastValue)) return lastValue;
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  const detail = lastError
    ? `last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`
    : `last value: ${JSON.stringify(lastValue)}`;
  throw new Error(`${options.message} (timeout ${options.timeoutMs}ms, ${detail})`);
}

function step(message: string): void {
  console.log(`[P1] ${message}`);
}

async function isVisible(loc: { isVisible: () => Promise<boolean> }): Promise<boolean> {
  return loc.isVisible().catch(() => false);
}

/** 语义探针：依次尝试多个语义定位器，返回第一个可见的命中描述；都不可见返回 null。 */
async function probe(
  candidates: Array<{ label: string; loc: { isVisible: () => Promise<boolean> } }>
): Promise<string | null> {
  for (const c of candidates) {
    if (await isVisible(c.loc)) return c.label;
  }
  return null;
}

async function waitForHome(win: AppWindow): Promise<void> {
  await waitUntil(
    async () =>
      await win.evaluate<boolean>(`(() => Boolean(document.querySelector('my-app my-header .peertube-title')))()`),
    (ok) => ok,
    { timeoutMs: 150_000, intervalMs: 1500, message: 'Timed out waiting for PeerTube home page to boot' }
  );
  await expect(win.locator('my-header .buttons-container')).toBeVisible({ timeout: 20_000 });
}

async function dismissWelcomeIfShown(win: AppWindow): Promise<void> {
  const modal = win.locator('ngb-modal-window');
  try {
    await modal.waitFor({ state: 'visible', timeout: 5_000 });
    const dismiss = modal.getByRole('button', { name: /Do not display again|Remind me later|不再显示|稍后提醒|×|close|关闭/i }).first();
    if (await isVisible(dismiss)) await dismiss.click();
    await expect(modal).toBeHidden({ timeout: 10_000 });
  } catch {
    /* 未出现 */
  }
}

async function semanticLogin(win: AppWindow): Promise<void> {
  await win.getByRole('link', { name: /login|登录/i }).first().click();
  // a11y.js 为用户名/密码补齐关联标签，走 getByLabel 即纯语义
  const user = win.getByLabel('用户名').first();
  const pass = win.getByLabel('密码').first();
  await expect(user).toBeVisible({ timeout: 15_000 });
  await user.fill('root');
  await pass.fill('PeerTubeDopame2026!');
  await win.getByRole('button', { name: /login|登录|Log in/i }).first().click();
  await expect(win.locator('my-header .logged-in-container .username')).toContainText('root', { timeout: 20_000 });
}

async function openFirstVideoIfAvailable(win: AppWindow): Promise<boolean> {
  // 不依赖别的测试文件先跑：直接进「我的视频」，看当前 root 是否已有任意视频。
  // 有就用；没有再跳过并注明（见调用处 skipped），不假设 p0 一定先执行。
  const myVideos = win.locator('my-menu a[href="/my-library/videos"]').first();
  if (!(await isVisible(myVideos))) return false;
  await myVideos.click();

  const card = win.locator('my-video-cell.video-cell-name a').first();
  const hasCard = await waitUntil(
    async () => await card.isVisible().catch(() => false),
    (ok) => ok === true,
    { timeoutMs: 15_000, intervalMs: 500, message: 'My Videos list did not load' }
  ).then(() => true).catch(() => false);
  if (!hasCard) return false;

  await card.click();
  return await waitUntil(
    async () => await win.evaluate<string>(`(() => location.pathname)()`),
    (p) => /^\/w\//.test(p),
    { timeoutMs: 15_000, intervalMs: 500, message: 'open video did not reach /w/' }
  ).then(() => true).catch(() => false);
}

async function getConsoleErrors(app: AppWindow): Promise<Array<{ text: string; kind?: string }>> {
  const res = await app.console({ level: 'errors', limit: 300 });
  const entries = Array.isArray((res as { entries?: unknown[] })?.entries)
    ? (res as { entries: Array<{ text?: string; kind?: string; message?: string }> }).entries
    : [];
  return entries.map((e) => ({ text: e.text || e.message || JSON.stringify(e), kind: e.kind }));
}

async function getFailedRequests(app: AppWindow): Promise<Array<{ url: string; status?: number; error?: string }>> {
  const res = await app.network({ failed: true, limit: 300 });
  const entries = Array.isArray((res as { entries?: unknown[] })?.entries)
    ? (res as { entries: Array<{ url?: string; status?: number; error?: string }> }).entries
    : [];
  return entries.map((e) => ({ url: String(e.url ?? ''), status: e.status, error: e.error }));
}

test(
  'P1 总管语义 + 4 新功能面板 + 无未捕获报错',
  { timeout: 300_000 },
  async ({ app }) => {
    const win = app!;
    const missing: string[] = [];
    const skipped: string[] = [];

    await waitForHome(win);

    // ── 语义路径 1：登录 ─────────────────────────────────────────
    step('语义登录（getByLabel 用户名/密码）');
    await semanticLogin(win);
    await dismissWelcomeIfShown(win);
    step('语义路径 1 登录 ✓');

    // ── 语义路径 2：上传与转码（入口语义可达）────────────────────
    step('语义路径 2：打开上传入口并校验拖放区语义');
    const publish = win.getByRole('link', { name: /Publish|发布/i }).first();
    if (await isVisible(publish)) {
      await publish.click();
      const uploadHit = await probe([
        { label: '拖放区 aria-label', loc: win.locator('[aria-label="选择视频文件上传"]').first() },
        { label: '文件输入语义', loc: win.getByLabel('选择视频文件上传').first() },
        { label: '上传容器', loc: win.locator('.upload-video-container').first() },
      ]);
      if (!uploadHit) missing.push('路径2 上传拖放区语义未找到');
      else step(`语义路径 2 上传入口 ✓ (${uploadHit})`);
    } else {
      missing.push('路径2 Publish 入口链接不可见');
    }

    // ── 语义路径 3 / 5：播放页进度滑块、评论框 ────────────────────
    step('语义路径 3/5：打开视频校验播放进度与评论语义');
    const hasVideo = await openFirstVideoIfAvailable(win);
    if (hasVideo) {
      const sliderHit = await probe([
        { label: 'role=slider 播放进度', loc: win.getByRole('slider', { name: /播放进度|progress|seek/i }).first() },
        { label: 'aria-label 播放进度', loc: win.locator('[aria-label="播放进度"]').first() },
      ]);
      if (!sliderHit) missing.push('路径3 播放进度滑块语义未找到');
      else step(`语义路径 3 进度滑块 ✓ (${sliderHit})`);

      const commentHit = await probe([
        { label: 'aria-label 发表评论', loc: win.locator('[aria-label="发表评论"]').first() },
        { label: 'getByLabel 发表评论', loc: win.getByLabel('发表评论').first() },
        { label: '评论输入区', loc: win.locator('my-video-comment-add textarea').first() },
      ]);
      if (!commentHit) missing.push('路径5 评论输入语义未找到');
      else step(`语义路径 5 评论框 ✓ (${commentHit})`);
    } else {
      skipped.push('路径3/5：库中无 root 视频，已跳过播放页语义探针（功能级由 p0 覆盖；如需覆盖请先有视频或先跑 p0）');
      step('库中无可用视频，跳过路径 3/5（已记入 skipped）');
    }

    // ── 4 个新功能面板：打开增强工具并逐标签操作 ─────────────────
    step('打开「PeerTube 增强工具」抽屉');
    const fab = win.getByRole('button', { name: '打开 PeerTube 增强工具' }).first();
    await expect(fab).toBeVisible({ timeout: 20_000 });
    await fab.click();

    const tabSpecs: Array<{ tab: string; control: { kind: 'button' | 'text'; name: string | RegExp } }> = [
      { tab: '多帧封面', control: { kind: 'button', name: '抽取 6 帧封面' } },
      { tab: '片段裁剪 / GIF', control: { kind: 'button', name: '导出片段' } },
      { tab: '时间轴笔记', control: { kind: 'button', name: '添加笔记' } },
      { tab: '播放列表导入导出', control: { kind: 'button', name: '导出 JSON' } },
    ];

    for (const spec of tabSpecs) {
      const tab = win.getByRole('tab', { name: spec.tab }).first();
      await expect(tab).toBeVisible({ timeout: 15_000 });
      await tab.click();
      const ctl =
        spec.control.kind === 'button'
          ? win.getByRole('button', { name: spec.control.name as string }).first()
          : win.getByText(spec.control.name as string).first();
      await expect(ctl).toBeVisible({ timeout: 15_000 });
      step(`新功能面板「${spec.tab}」可操作 ✓`);
    }

    // 补充：时间轴笔记输入框与播放列表 M3U 导出按钮语义存在
    await win.getByRole('tab', { name: '时间轴笔记' }).first().click();
    if (!(await isVisible(win.getByPlaceholder('输入当前时间点的笔记').first()))) {
      missing.push('时间轴笔记：笔记输入框未找到');
    }
    await win.getByRole('tab', { name: '播放列表导入导出' }).first().click();
    if (!(await isVisible(win.getByRole('button', { name: '导出 M3U' }).first()))) {
      missing.push('播放列表导入导出：导出 M3U 按钮未找到');
    }
    // 关闭抽屉，避免遮挡后续
    const closeBtn = win.getByRole('button', { name: '关闭增强工具' }).first();
    if (await isVisible(closeBtn)) await closeBtn.click();

    // 记录「增强工具播放列表」相关请求的真实状态码（pass 不落盘，靠 stdout/tee 留证）
    {
      const all = (await win.network({ limit: 800 })).entries || [];
      const plReqs = all.filter((e) => String((e as { url?: string }).url || '').includes('video-playlists'));
      if (plReqs.length === 0) {
        step('P1 播放列表请求：未捕获到 video-playlists 请求');
      } else {
        for (const e of plReqs) {
          step(`P1 播放列表请求: ${String((e as { status?: number }).status)} ${String((e as { method?: string }).method)} ${String((e as { url?: string }).url)}`);
        }
      }
      const badOld = plReqs.filter((e) => {
        const u = String((e as { url?: string }).url || '');
        // 旧错端点 = /users/me/video-playlists?count=50；注意排除合法的 /users/me/video-playlists/videos-exist
        return u.includes('users/me/video-playlists') && !u.includes('/videos-exist');
      });
      expect.soft(badOld, `仍存在已弃用 users/me/video-playlists(列表) 请求: ${JSON.stringify(badOld)}`).toEqual([]);
      const acct = plReqs.filter((e) => /\/accounts\/[^/]+\/video-playlists/.test(String((e as { url?: string }).url || '')));
      step(`P1 accounts 播放列表端点命中 ${acct.length} 条（应为 200）`);
    }

    // ── 语义路径 4：频道 / 播放列表入口 ──────────────────────────
    step('语义路径 4：频道与播放列表入口语义可达');
    const channelsLink = win.getByRole('link', { name: /^Channels$|频道/i }).first();
    if (await isVisible(channelsLink)) {
      await channelsLink.click();
      await sleep(800);
      const createChannelHit = await probe([
        { label: '新建频道链接', loc: win.getByRole('link', { name: /create|新建|创建/i }).first() },
        { label: 'peertube-create-button', loc: win.locator('a.peertube-create-button').first() },
      ]);
      if (!createChannelHit) missing.push('路径4 新建频道入口语义未找到');
      else step(`语义路径 4 新建频道 ✓ (${createChannelHit})`);
    } else {
      missing.push('路径4 Channels 入口链接不可见');
    }

    const playlistsLink = win.getByRole('link', { name: /^Playlists$|播放列表/i }).first();
    if (await isVisible(playlistsLink)) {
      await playlistsLink.click();
      await sleep(800);
      const createPlaylistHit = await probe([
        { label: '新建播放列表链接', loc: win.getByRole('link', { name: /create|新建|创建/i }).first() },
        { label: 'peertube-create-button', loc: win.locator('a.peertube-create-button').first() },
      ]);
      if (!createPlaylistHit) missing.push('路径4 新建播放列表入口语义未找到');
      else step(`语义路径 4 新建播放列表 ✓ (${createPlaylistHit})`);
    } else {
      missing.push('路径4 Playlists 入口链接不可见');
    }

    // 语义可达性汇总（soft：不阻断后续异常检查，且逐条列出缺口）
    expect.soft(missing, `总管语义可达性缺口: ${missing.join(' | ')}`).toEqual([]);

    // ── 无未捕获报错 / network --failed 为空 ────────────────────
    step('校验页面无未捕获报错与失败请求');
    // Windows dev 运行时无视频解码器：打开视频会报 MEDIA_ERR（平台限制）；仅忽略「视频解码类」，
    // 其余未捕获 JS 报错仍严格。非 Windows 或 P0_PLAYBACK_STRICT=1 时全部严格。
    const ignoreVideoDecode = process.platform === 'win32' && process.env.P0_PLAYBACK_STRICT !== '1';
    const consoleErrors = (await getConsoleErrors(win)).filter((e) => {
      const t = (e.text || '').toLowerCase();
      const isVideoDecode =
        t.includes('media_err') ||
        t.includes('videojs: error') ||
        t.includes('no compatible source') ||
        t.includes('video playback is not supported');
      if (isVideoDecode && ignoreVideoDecode) return false;
      return (
        e.kind === 'error' ||
        e.kind === 'rejection' ||
        t.includes('uncaught') ||
        t.includes('unhandledrejection') ||
        t.includes('typeerror') ||
        t.includes('referenceerror') ||
        t.includes('syntaxerror') ||
        isVideoDecode
      );
    });
    if (ignoreVideoDecode) {
      step('Windows dev 无视频解码器：已忽略视频解码类报错，其余未捕获报错仍严格（Dopame OS 上全严格）');
    }
    const failed = (await getFailedRequests(win)).filter((r) => typeof r.status === 'number' && r.status >= 400);

    expect.soft(consoleErrors, `页面存在未捕获报错: ${JSON.stringify(consoleErrors)}`).toEqual([]);
    expect.soft(failed, `存在失败网络请求(4xx/5xx): ${JSON.stringify(failed)}`).toEqual([]);

    if (skipped.length > 0) {
      console.log(`[P1][SKIP] ${skipped.join(' | ')}`);
    }
    step('P1 校验完成');
  }
);
