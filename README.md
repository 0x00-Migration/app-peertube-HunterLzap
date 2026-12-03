# PeerTube for Dopame OS

将开源去中心化视频平台 **[PeerTube](https://github.com/Chocobozzz/PeerTube) (`v8.3.2`)** 迁移适配至 **Dopame OS (`acdev 1.2.3`)** 的桌面应用。

## 默认管理员账号与密码

首次启动应用时会自动初始化本地管理员账号：

- **用户名**：`root`
- **默认密码**：`PeerTubeDopame2026!`

> 说明：启动器通过环境变量 `PT_INITIAL_ROOT_PASSWORD` 自动设置上述初始管理员密码；请勿在公开环境中复用该默认密码，登录后可在管理员设置中修改。

## 架构概览

- **启动器与反向代理**：`src/server.ts`（Bun 后端，监听应用端口并在就绪前提供初始化加载页，就绪后透明代理 HTTP / `Range` 视频拖动 / 大文件流式上传 / WebSocket，并注入 `src/bridge/bridge.js`）
- **随包服务与配置**：`src/runtime/`（Linux x86_64 下随包运行 PostgreSQL（含 `pg_trgm`、`unaccent`）、Redis 与 `ffmpeg`/`ffprobe`，经由 `$ACDE_APP_SOCKETS` 的 `AF_UNIX` 通信，数据写入 `$ACDE_APP_DATA`；Windows 下支持连接本机 WSL2 服务调试）
- **PeerTube 运行裁切**：
  - 将原生 `bcrypt` 替换为纯 JS `bcryptjs` 以兼容 Bun / `acdev`
  - 强制开启直接 MP4 网页视频转码（`transcoding.web_videos.enabled: true`）并禁用 HLS（`transcoding.hls.enabled: false`），适配无 `MediaSource` 环境
  - 禁用联邦（ActivityPub）与 P2P，将页面原生 `confirm()` / `prompt()` 替换为应用内对话框

## 本地构建与运行

### 前置依赖

- [Bun](https://bun.sh/) `>= 1.4.5`
- [acdev](https://dl.0x00.community/acdev/) `1.2.3`
- Node.js `>= 22.x` 与 `pnpm >= 10.9`（用于构建 `upstream/` 中的 PeerTube 产物）
- 初始化子模块（若克隆时未带 `--recursive`）：
  ```bash
  git submodule update --init --recursive
  ```

### 1. 安装依赖

```bash
bun install --frozen-lockfile
```

### 2. 准备随包二进制与 PeerTube 构建产物

```bash
# 下载并校验 Linux x86_64 PostgreSQL / Redis / ffmpeg 二进制至 runtime-bins/linux-x64/
bun run prepare:runtime

# 应用 patches/ 并构建精简产物至 peertube-dist/
bun run prepare:peertube
```

### 3. 检查、开发调试与打包

```bash
# 平台规范检查
acdev check --platform linux

# 本地窗口调试（Windows 需在本机或 WSL2 运行 PostgreSQL 与 Redis，并备好 ffmpeg.exe/ffprobe.exe）
acdev dev

# 构建 .acde/ 应用包（会自动通过 prebuild 校验 runtime-bins 与 peertube-dist）
acdev build
```

Windows 本地调试可通过以下环境变量覆盖默认服务地址：
- `PT_DEV_PG_HOST`（默认 `127.0.0.1`）、`PT_DEV_PG_PORT`（默认 `5432`）、`PT_DEV_PG_USER`（默认 `peertube`）、`PT_DEV_PG_PASSWORD`（默认 `peertube`）
- `PT_DEV_REDIS_HOST`（默认 `127.0.0.1`）、`PT_DEV_REDIS_PORT`（默认 `6379`）
- `PT_DEV_FFMPEG_PATH`（可选，覆盖自动探测的 `ffmpeg` 路径）

## 许可证与原作者署名

本项目基于 **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)** 开源发布。

- 上游项目：**PeerTube**（`https://github.com/Chocobozzz/PeerTube`）
- 原作者与版权归属：**Chocobozzz / Framasoft** 及 PeerTube 全体贡献者（保留全部上游 AGPL-3.0 协议条款与原作者署名）。
