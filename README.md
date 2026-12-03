# PeerTube (Dopame OS)

> **默认管理员登录凭据**
> - **用户名**：`root`
> - **默认密码**：`PeerTubeDopame2026!`
> - **初始化方式**：首次冷启动时由后端启动器通过 `PT_INITIAL_ROOT_PASSWORD` 自动创建；登录后可在管理员设置中修改。

## 原项目

- **名称**：[PeerTube](https://github.com/Chocobozzz/PeerTube)（`v8.3.2`）
- **原作者与版权**：`Chocobozzz` / `Framasoft` 及 PeerTube 全体贡献者
- **开源协议**：[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)
- **功能定位**：开源视频平台，支持本地账号认证、视频上传与转码、浏览器内播放器、频道与播放列表管理、视频评论与搜索。

## 改了什么

为适配 Dopame OS（`acdev 1.2.3`、Bun 后端运行、`http://acde.local` 无地址栏窗口、无 `MediaSource (MSE)`、禁止 V8 原生模块），通过 `patches/` 最小补丁集、`src/server.ts` 反向代理、`src/bridge/` 前端桥接与 `src/addons/` 本地扩展完成了以下迁移改造：

1. **移除 V8 原生 `bcrypt` 依赖（`patches/0001-replace-bcrypt-with-bcryptjs.patch`）**：
   - 将服务端依赖 `bcrypt` 替换为纯 JS 实现 `bcryptjs`，移除 `@types/bcrypt` 及原生编译配置，改写 `server/core/helpers/peertube-crypto.ts` 中的导入，确保在 Bun 下无 `bcrypt.node` 残留且管理员密码校验正常。
2. **强制启用直接 MP4 并禁用 HLS / MSE（`patches/0002-disable-hls-and-mse-fallback.patch` + 运行时配置）**：
   - 适配无 `window.MediaSource` 的窗口环境：默认启用 `transcoding.web_videos.enabled: true`、强制关闭 `transcoding.hls.enabled: false` 与 P2P；前端播放器在无 MSE 时强制走 `web-video` 原生 `<video>` 直接播放 MP4，结合 `src/server.ts` 对 `206 Partial Content`、`Accept-Ranges`、`Content-Range` 的完整透传支持进度条任意拖动。
3. **关闭联邦并替换不可用原生弹窗（`patches/0003-disable-federation-and-native-dialogs.patch` + `src/bridge/bridge.js`）**：
   - 默认禁用 ActivityPub 联邦探测、Tracker、GeoIP 与远端版本检查；将页面原生 `window.confirm()` / `window.prompt()` 替换为居中页内对话框 `window.__acdeConfirm` / `window.__acdePrompt`（支持 `role="dialog"` 与键盘操作）；站外/分享链接通过声明的 `acde:open` / `openFiles` 能力交给系统默认浏览器打开，并在左下角提供轻量“分享 / 打开链接”入口。
4. **语言包精简与无符号链接打包（`patches/0004-slim-client-locales.patch` + `scripts/prepare-peertube.ts`）**：
   - 默认构建 `en-US` 与 `zh-Hans-CN` 双语客户端产物（`PT_BUILD_ALL_LOCALES=1` 可切回全量），其他语言请求安全回退至中文/英文，大幅缩减打包体积并避免 CI 内存溢出；产物使用扁平 `node_modules` 与 `@peertube/*` 物理垫片，零符号链接/Junction 残留。
5. **Bun 启动器与透明反向代理（`src/server.ts` + `src/runtime/peertube-config.ts`）**：
   - 进程启动后第一时间监听 `$PORT`（默认 `9000`），冷启动期间返回自刷新中文加载页并暴露 `/__acde/health`；动态生成 `$ACDE_APP_DATA/config/production.yaml`（`webserver.hostname: 'acde.local'`、`port: 80`、`https: false`、`listen: 127.0.0.1:<随机端口>`，19 个 `storage.*` 子目录全部写入 `$ACDE_APP_DATA/storage/`）；挂载 `/__acde/api/*` 本地增强后端与 `/__acde/bridge.js`。
6. **构建与能力声明（`acde.config.jsonc` + `package.json`）**：
   - 声明 `capabilities: { "open": true, "openFiles": true }`、`backend.files` 包含 `peertube-dist`、`runtime-bins/linux-x64` 与 `src/bridge`，并声明 5 个 `actions`；`package.json` 的 `prebuild` 设为自动幂等执行 `bun run prepare:runtime && bun run prepare:peertube`。

## 服务

应用只保留本地运行必需的随包外部服务与进程（全部随窗口启动而拉起、随窗口关闭在 2.5 秒内优雅退出；**全部数据写入 `$ACDE_APP_DATA`，不写入安装目录**）：

| 服务 / 进程 | 用途 | 通信方式（Linux / Dopame OS） | 通信方式（Windows 本地调试） | 数据与日志位置 |
| :--- | :--- | :--- | :--- | :--- |
| **PostgreSQL 16** | 主数据库（首次自动 `initdb` 建库 `peertube`，自动启用 `pg_trgm` 与 `unaccent` 扩展） | `AF_UNIX` 套接字：`$ACDE_APP_SOCKETS/.s.PGSQL.5432`（禁 TCP） | `127.0.0.1:5432`（自动复用或拉起 `.dev-bins/win32-x64/` 便携实例） | `$ACDE_APP_DATA/pgdata/`、`$ACDE_APP_DATA/logs/postgres.log` |
| **Redis** | BullMQ 后台转码与任务队列 | `AF_UNIX` 套接字：`$ACDE_APP_SOCKETS/redis.sock`（`--port 0`） | `127.0.0.1:6379`（自动复用或拉起 `.dev-bins/win32-x64/` 便携实例） | `$ACDE_APP_DATA/redis/` |
| **FFmpeg / FFprobe** | 上传视频转码为直接 MP4 网页视频、媒体探测与增强工具截帧/裁剪 | 随包静态二进制（经 `FFMPEG_PATH` / `FFPROBE_PATH` 传入） | 本机已装 `ffmpeg.exe` / `ffprobe.exe`（支持 `PT_DEV_FFMPEG_PATH` 覆盖） | 临时与输出媒体写 `$ACDE_APP_DATA/storage/` 与 `$ACDE_APP_DATA/tmp/` |
| **PeerTube Server** | 视频平台 HTTP API、静态前端与转码 Worker | `127.0.0.1:<随机空闲端口>`（仅由 `src/server.ts` 本地代理访问） | 同左 | 配置 `$ACDE_APP_DATA/config/`、存储 `$ACDE_APP_DATA/storage/` |

## 核心功能怎么验

### 本地构建与启动

```bash
# 1. 安装依赖（已锁定 @acde/api 1.2.3）
bun install --frozen-lockfile

# 2. （Windows 调试机首次）准备便携 PostgreSQL 与 Redis 至 .dev-bins/win32-x64/
bun run prepare:dev-win

# 3. 准备 Linux 随包二进制与 PeerTube 产物（prebuild 也会幂等自动执行）
bun run prepare:runtime
bun run prepare:peertube

# 4. 平台校验、开发调试、E2E 测试与打包
acdev check --platform linux
acdev dev
acdev test
acdev build
```

### 5 条核心路径人工 / 自动化验收

1. **管理员登录**：打开应用窗口，使用用户名 `root` 与密码 `PeerTubeDopame2026!` 登录，确认右上角进入已登录管理态。
2. **上传视频并等待转码完成**：点击上传入口选择本地 `.mp4` 短视频，填写标题并发布；等待后台队列调用随包 `ffmpeg` 完成转码，确认视频页面/管理列表显示转码完成且生成直接 MP4（非 HLS）。
3. **播放视频并拖动进度**：打开已转码视频播放页，确认画面与声音正常；拖动进度条至前/中/后任意位置，视频流畅跳转播放、`acdev network --failed` 无异常错误。
4. **新建频道与播放列表**：创建一个新视频频道与一个新播放列表，将上述视频归属到该频道并加入该播放列表，确认列表页展示正确。
5. **发表评论与刷新持久化**：在视频播放页评论框输入内容并提交，刷新页面后确认评论内容依然保留。

## 新功能

基于随包 `ffmpeg`/`ffprobe`、`$ACDE_APP_DATA/acde-addons.sqlite`（`bun:sqlite`）与 `/__acde/api/*` 实现以下 4 项原项目没有的实用增强功能。页面右下角提供「增强工具」按钮（`aria-label="打开 PeerTube 增强工具"`），点击展开右侧抽屉面板：

### 1. 自动多帧截选封面
- **用途**：解决短视频默认首帧黑屏或画面不佳问题，调用随包 `ffprobe` 与 `ffmpeg` 按视频时长均匀抽取 6 张关键帧，一键替换为视频封面。
- **后端接口**：`POST /__acde/api/videos/:id/keyframes`、`POST /__acde/api/videos/:id/apply-cover`
- **验证步骤**：
  1. 登录后打开任意已转码视频播放页，点击右下角「增强工具」展开抽屉并切换到「多帧封面」标签；
  2. 点击「抽取 6 帧封面」，等待渲染出 6 张带时间戳的关键帧缩略图；
  3. 选中其中一帧并点击「设为封面」，确认提示更新成功且刷新视频列表/播放页后封面已替换。

### 2. 视频片段裁剪 / 导出 GIF
- **用途**：直接从本地视频截取指定时间区间导出独立 MP4 短片段，或通过 `palettegen`/`paletteuse` 两步调色板滤镜导出高画质 GIF 动图（GIF 限制 ≤ 15 秒，MP4 限制 ≤ 120 秒）。
- **后端接口**：`POST /__acde/api/videos/:id/clip`
- **验证步骤**：
  1. 在播放页打开「增强工具」→「片段裁剪 / GIF」标签；
  2. 播放视频并使用「填入当前播放时间」快速填写起止秒数（如 `0` 到 `3`），格式选择 `GIF` 或 `MP4`；
  3. 点击「导出片段」，确认触发浏览器文件下载且导出的 `.gif`/`.mp4` 文件可正常打开播放。

### 3. 时间轴打点笔记（视频书签）
- **用途**：为视频关键位置记录带精确秒级时间戳的本地笔记并持久化至 `$ACDE_APP_DATA/acde-addons.sqlite`，点击即可跳转对应播放进度。
- **后端接口**：`GET / POST /__acde/api/videos/:id/notes`、`DELETE /__acde/api/videos/:id/notes/:noteId`
- **验证步骤**：
  1. 在播放页打开「增强工具」→「时间轴笔记」标签，暂停或播放至任意时刻；
  2. 点击「记录当前时间点笔记」输入备注并提交，确认列表立刻新增一条带时间戳的笔记；
  3. 将视频拖回片头后点击该笔记的时间戳按钮，确认播放器 `<video>.currentTime` 立即跳转至对应秒数；刷新页面后笔记仍保留，可点击删除移除。

### 4. 频道 / 播放列表 JSON & M3U 导入导出
- **用途**：将本地播放列表导出为便携 `.json` 清单或标准 `#EXTM3U` 播放列表文件，并支持导入 `.json` / `.m3u` 自动新建播放列表并按本地视频 UUID/名称匹配关联视频。
- **后端接口**：`GET /__acde/api/playlists/:id/export?format=json|m3u`、`POST /__acde/api/playlists/import`
- **验证步骤**：
  1. 打开或填入一个已有非空播放列表 ID，进入「增强工具」→「播放列表导入导出」标签；
  2. 点击「导出 JSON」或「导出 M3U」，确认下载得到包含视频元信息或直链的文件；
  3. 在下方「导入清单」粘贴或上传刚导出的 JSON/M3U 内容并填写新播放列表名称，点击导入后确认返回成功匹配数并可在 PeerTube「播放列表」页看到新建列表及视频条目。

> 此外，页内基础桥接（`src/bridge/bridge.js`）还提供居中弹窗 `window.__acdeConfirm` / `window.__acdePrompt` 替代浏览器禁用原生弹窗，并提供左下角「分享 / 打开链接」入口，结合 `acde:open` 能力将外链交给系统默认浏览器打开。

## 总管

### 1. 总管能操作（页面无障碍语义增强，`src/bridge/a11y.js`）

通过轻量 `MutationObserver` 对 5 条核心路径自动补齐原生语义角色、可读名称（`aria-label` / 关联 `<label>`）与可见状态文案，确保总管 AI 仅凭 `acdev inspect` / `acdev query` / `acdev act` 语义树（无需像素坐标）即可完成操作：

- **登录路径**：为用户名/密码输入框补齐「用户名」「密码」关联标签与 `aria-label`，确保登录按钮具显式提交名称，登录报错信息渲染 `role="alert"`。
- **上传与转码路径**：为隐藏 `<input type="file">` 与拖放区提供可读名称（“选择视频文件上传”），补全标题/频道/隐私字段与发布按钮标签，在编辑/管理/播放页以 `role="status"` 明确渲染“排队中 / 转码中 / 转码完成，可直接播放”文本。
- **播放与拖动路径**：为播放/暂停、静音、音量滑块及进度条滑块补全 `role="slider"`、`aria-label="播放进度"` 与实时 `aria-valuenow` / `aria-valuetext`。
- **频道与播放列表路径**：为侧栏与弹窗中的“我的频道”“播放列表”“新建频道”“新建播放列表”“保存到播放列表”图标按钮及表单项补全中文/英文可读名称，页内确认弹窗全部具 `role="dialog"` 与明确按钮名。
- **评论路径**：为评论输入框补齐 `aria-label="发表评论"`、提交按钮补齐「发送评论」名称，评论列表项保持清晰语义结构。

### 2. 总管能调用（`acde.config.jsonc` `actions` + `src/bridge/actions.js`）

应用在 `acde.config.jsonc` 中声明了以下 **5 条核心动作**，前端通过 `acde:actions` 的 `actions.handle(...)` 复用当前页面登录会话执行，参数错误返回 `{ error: { code: 'bad_args', message } }`，未登录写操作返回 `{ error: { code: 'unauthorized', message } }`：

| Action 名称 | 用途 | 输入参数 | 风险标注 |
| :--- | :--- | :--- | :--- |
| `list_videos` | 搜索或列出本地视频列表 | `{ query?: string, count?: number, mine?: boolean }` | `readOnly: true` |
| `get_video_status` | 查询指定视频的转码状态、可用直接 MP4 文件与播放地址 | `{ videoId: string \| number }`（必填） | `readOnly: true` |
| `create_channel` | 为当前登录用户新建视频频道 | `{ name: string, displayName: string, description?: string }` | `destructive: false` |
| `manage_playlist` | 新建播放列表，或向指定播放列表添加/移出视频 | `{ mode: 'create' \| 'add_video' \| 'remove_video', playlistId?, displayName?, videoId?, privacy?, videoChannelId? }` | `destructive: false` |
| `post_comment` | 在指定视频下发表评论 | `{ videoId: string \| number, text: string }`（均必填） | `destructive: false` |

#### `acdev action` 调用示例

```bash
# 列出本地视频
acdev action peertube list_videos '{"count":5}'

# 查询指定视频转码状态与 MP4 播放地址
acdev action peertube get_video_status '{"videoId":1}'

# 创建新频道（需已在应用内登录）
acdev action peertube create_channel '{"name":"demo_channel","displayName":"Demo Channel","description":"Created via acdev action"}'

# 创建播放列表 / 添加视频到播放列表
acdev action peertube manage_playlist '{"mode":"create","displayName":"Watch Later"}'
acdev action peertube manage_playlist '{"mode":"add_video","playlistId":1,"videoId":1}'

# 发表评论
acdev action peertube post_comment '{"videoId":1,"text":"Hello from acdev action"}'
```

## AI 工具

- 本迁移项目不依赖任何云端外部大模型 API Key 或 AI 服务，所有视频平台与转码能力均在本地随包/调试服务内完成。
- 在开发、打包与验收过程中使用的命令行与评测工具：
  - `Bun`（`>= 1.4.5`）与 `acdev`（`1.2.3`）
  - `acdev doctor` / `acdev check --platform linux` / `acdev build` / `acdev dev` / `acdev test`
  - `acdev inspect` / `acdev query` / `acdev act` / `acdev action`
  - `bun run smoke:linux`（在 Linux CI `ubuntu-24.04` 下对 `.acde/` 产物进行 Unix Socket 冷启动、登录与优雅退出冒烟实测）
