import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs';
import { basename, join, relative, resolve } from 'path';

const REPO_ROOT = resolve(import.meta.dir, '..');
const UPSTREAM_DIR = join(REPO_ROOT, 'upstream');
const PATCHES_DIR = join(REPO_ROOT, 'patches');
const PEERTUBE_DIST_DIR = join(REPO_ROOT, 'peertube-dist');

const RUNTIME_WORKSPACE_PACKAGES = [
  'core-utils',
  'ffmpeg',
  'models',
  'node-utils',
  'server-commands',
  'transcription',
  'typescript-utils'
] as const;

const BILINGUAL_LOCALES: ReadonlyArray<readonly [key: string, lang: string]> = [
  ['en', 'en-US'],
  ['zh-Hans', 'zh-Hans-CN']
];

const CLIENT_LOCALES: ReadonlyArray<readonly [key: string, lang: string]> = [
  ['ar', 'ar'],
  ['ca', 'ca-ES'],
  ['cs', 'cs-CZ'],
  ['de', 'de-DE'],
  ['el', 'el-GR'],
  ['en', 'en-US'],
  ['eo', 'eo'],
  ['es', 'es-ES'],
  ['eu', 'eu-ES'],
  ['fa', 'fa-IR'],
  ['fi', 'fi-FI'],
  ['fr', 'fr-FR'],
  ['gd', 'gd'],
  ['gl', 'gl-ES'],
  ['hr', 'hr'],
  ['hu', 'hu-HU'],
  ['is', 'is'],
  ['it', 'it-IT'],
  ['ja', 'ja-JP'],
  ['ka', 'ka'],
  ['kab', 'kab'],
  ['ko', 'ko-KR'],
  ['nb', 'nb-NO'],
  ['nl', 'nl-NL'],
  ['nn', 'nn'],
  ['oc', 'oc'],
  ['pl', 'pl-PL'],
  ['pt-PT', 'pt-PT'],
  ['pt', 'pt-BR'],
  ['ro', 'ro'],
  ['ru', 'ru-RU'],
  ['sk', 'sk-SK'],
  ['sq', 'sq'],
  ['sv', 'sv-SE'],
  ['th', 'th-TH'],
  ['tok', 'tok'],
  ['tr', 'tr-TR'],
  ['uk', 'uk-UA'],
  ['vi', 'vi-VN'],
  ['zh-Hans', 'zh-Hans-CN'],
  ['zh-Hant', 'zh-Hant-TW']
];

const BANNED_NATIVE_PACKAGES = new Set([
  'bcrypt',
  'sqlite3',
  'better-sqlite3',
  'nan',
  're2',
  'fsevents',
  'deasync',
  'ffi-napi',
  'ref-napi',
  'isolated-vm',
  'leveldown',
  'classic-level',
  'abstract-leveldown',
  'node-sass',
  'canvas'
]);

const BANNED_NODE_BINARY_PATTERNS = [
  /bcrypt/i,
  /sqlite3/i,
  /better_sqlite3/i,
  /fsevents/i,
  /re2/i
];

const OPTIONAL_TORRENT_NATIVE_PACKAGES = new Set([
  'webtorrent',
  'utp-native',
  'node-datachannel'
]);

const PRUNE_DIR_NAMES = new Set([
  '__tests__',
  'test',
  'tests',
  'doc',
  'docs',
  'example',
  'examples',
  'man',
  '.github',
  'benchmark',
  'benchmarks',
  'coverage'
]);

const PRUNE_FILE_SUFFIXES = [
  '.d.ts',
  '.d.mts',
  '.d.cts',
  '.d.ts.map',
  '.js.map',
  '.mjs.map',
  '.cjs.map',
  '.tsbuildinfo'
];

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Run a subprocess and return exit code plus captured output.
 */
async function runCommand(
  cmd: string[],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    capture?: boolean;
    allowFailure?: boolean;
  } = {}
): Promise<CommandResult> {
  const capture = options.capture ?? false;
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd ?? REPO_ROOT,
    env: { ...process.env, ...options.env },
    stdout: capture ? 'pipe' : 'inherit',
    stderr: capture ? 'pipe' : 'inherit'
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    capture && proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(''),
    capture && proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(''),
    proc.exited
  ]);

  if (exitCode !== 0 && !options.allowFailure) {
    const details = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
    throw new Error(
      `Command failed (${exitCode}): ${cmd.join(' ')}${details ? `\n${details}` : ''}`
    );
  }

  return { exitCode, stdout, stderr };
}

/**
 * Resolve a pnpm >= 10 command runner (global pnpm or `bun x pnpm@10.12.1`).
 */
async function resolvePnpmCommand(): Promise<string[]> {
  const pnpmBin = Bun.which('pnpm');
  if (pnpmBin) {
    const ver = await runCommand([pnpmBin, '--version'], { capture: true, allowFailure: true });
    const major = Number.parseInt(ver.stdout.trim().split('.')[0] || '0', 10);
    if (ver.exitCode === 0 && major >= 10) {
      return [pnpmBin];
    }
  }

  const bunBin = Bun.which('bun') ?? process.execPath;
  return [bunBin, 'x', 'pnpm@10.12.1'];
}

type TargetPlatform = 'linux' | 'win32';

/**
 * Resolve target runtime platform (`linux` on Linux/CI or `--target=linux`, `win32` for local Windows dev).
 */
function resolveTargetPlatform(): TargetPlatform {
  if (process.argv.includes('--target=linux') || process.env.CI === 'true') {
    return 'linux';
  }
  return process.platform === 'win32' ? 'win32' : 'linux';
}

/**
 * Check whether a `.node` file is a Linux x86_64 ELF shared object.
 */
function isLinuxX64Elf(filePath: string): boolean {
  try {
    const fd = readFileSync(filePath);
    if (fd.length < 20) return false;
    // ELF magic: 0x7f 'E' 'L' 'F', EI_CLASS=2 (64-bit), e_machine=0x003e (x86-64 LE)
    const isElf = fd[0] === 0x7f && fd[1] === 0x45 && fd[2] === 0x4c && fd[3] === 0x46;
    const is64Bit = fd[4] === 2;
    const isLittleEndian = fd[5] === 1;
    const eMachine = fd[18] | (fd[19] << 8);
    return isElf && is64Bit && isLittleEndian && eMachine === 0x3e;
  } catch {
    return false;
  }
}

/**
 * Check whether a `.node` file is a Windows x86_64 PE binary.
 */
function isWindowsX64Pe(filePath: string): boolean {
  try {
    const fd = readFileSync(filePath);
    if (fd.length < 64) return false;
    if (fd[0] !== 0x4d || fd[1] !== 0x5a) return false; // 'MZ'
    const peOffset = fd[0x3c] | (fd[0x3d] << 8) | (fd[0x3e] << 16) | (fd[0x3f] << 24);
    if (peOffset <= 0 || peOffset + 6 >= fd.length) return false;
    if (fd[peOffset] !== 0x50 || fd[peOffset + 1] !== 0x45 || fd[peOffset + 2] !== 0 || fd[peOffset + 3] !== 0) {
      return false;
    }
    const machine = fd[peOffset + 4] | (fd[peOffset + 5] << 8);
    return machine === 0x8664;
  } catch {
    return false;
  }
}

function isAllowedWin32SharpNode(relPath: string, fullPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return (
    (normalized.includes('/@img/sharp-win32-x64/') || normalized.includes('/@img/sharp-libvips-win32-x64/')) &&
    isWindowsX64Pe(fullPath)
  );
}

/**
 * Verify that `peertube-dist/` has required runtime artifacts and no banned V8/nan or WASM sharp modules.
 */
function verifyPeerTubeDist(
  distDir: string,
  targetPlatform: TargetPlatform = resolveTargetPlatform()
): { nodeFileCount: number; totalFiles: number } {
  const expectedSharpPkg = targetPlatform === 'win32' ? '@img/sharp-win32-x64' : '@img/sharp-linux-x64';
  const requiredFiles = [
    'dist/server.js',
    'client/dist/en-US/index.html',
    'client/dist/zh-Hans-CN/index.html',
    'client/dist/standalone/videos/embed.html',
    'client/dist/locale/server.en-US.json',
    'client/dist/locale/server.zh-Hans-CN.json',
    'config/default.yaml',
    'package.json',
    'packages/node-utils/dist/path.js',
    'node_modules/@peertube/peertube-node-utils/dist/path.js',
    'node_modules/bcryptjs/package.json',
    `node_modules/${expectedSharpPkg}/package.json`
  ];

  for (const relPath of requiredFiles) {
    const fullPath = join(distDir, relPath);
    if (!existsSync(fullPath)) {
      throw new Error(`Missing required PeerTube distribution artifact: ${relPath} (${fullPath})`);
    }
  }

  if (existsSync(join(distDir, 'node_modules/@img/sharp-wasm32'))) {
    throw new Error('Disallowed sharp-wasm32 package found (deadlocks under Bun pthreads)');
  }

  const nodeModulesDir = join(distDir, 'node_modules');
  if (!existsSync(nodeModulesDir)) {
    throw new Error(`Missing directory: ${nodeModulesDir}`);
  }

  const violations: string[] = [];
  let nodeFileCount = 0;
  let totalFiles = 0;

  function walk(dir: string, inNodeModules: boolean): void {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const rel = relative(distDir, fullPath).replace(/\\/g, '/');

      if (entry.isSymbolicLink()) {
        violations.push(`Disallowed symlink/junction in peertube-dist: ${rel}`);
        continue;
      }

      if (entry.isDirectory()) {
        if (inNodeModules && BANNED_NATIVE_PACKAGES.has(entry.name)) {
          violations.push(`Banned V8/nan native package found: ${rel}`);
          continue;
        }
        walk(fullPath, inNodeModules || fullPath === nodeModulesDir);
        continue;
      }

      totalFiles += 1;

      if (inNodeModules && entry.name.endsWith('.node')) {
        nodeFileCount += 1;
        if (BANNED_NODE_BINARY_PATTERNS.some((re) => re.test(rel))) {
          violations.push(`Banned native binary found: ${rel}`);
          continue;
        }
        const allowed =
          isLinuxX64Elf(fullPath) || (targetPlatform === 'win32' && isAllowedWin32SharpNode(rel, fullPath));
        if (!allowed) {
          violations.push(`Disallowed native binary for ${targetPlatform}: ${rel}`);
        }
      }
    }
  }

  walk(distDir, false);

  if (violations.length > 0) {
    throw new Error(`PeerTube distribution verification failed:\n- ${violations.join('\n- ')}`);
  }

  return { nodeFileCount, totalFiles };
}

/**
 * Idempotently check and apply all `patches/*.patch` onto `upstream/`.
 */
async function applyPatchesIdempotently(): Promise<void> {
  if (!existsSync(PATCHES_DIR)) {
    throw new Error(`Patches directory not found: ${PATCHES_DIR}`);
  }

  const patchFiles = readdirSync(PATCHES_DIR)
    .filter((name) => name.endsWith('.patch'))
    .sort((a, b) => a.localeCompare(b));

  if (patchFiles.length === 0) {
    throw new Error(`No *.patch files found in ${PATCHES_DIR}`);
  }

  for (const fileName of patchFiles) {
    const patchPath = join(PATCHES_DIR, fileName);
    const reverseCheck = await runCommand(
      ['git', '-C', UPSTREAM_DIR, 'apply', '--reverse', '--check', patchPath],
      { capture: true, allowFailure: true }
    );

    if (reverseCheck.exitCode === 0) {
      console.log(`[patch] already applied: ${fileName}`);
      continue;
    }

    const forwardCheck = await runCommand(
      ['git', '-C', UPSTREAM_DIR, 'apply', '--check', patchPath],
      { capture: true, allowFailure: true }
    );

    if (forwardCheck.exitCode !== 0) {
      throw new Error(
        `Patch ${fileName} cannot be applied cleanly and is not already applied:\n${forwardCheck.stderr.trim()}`
      );
    }

    await runCommand(['git', '-C', UPSTREAM_DIR, 'apply', patchPath]);
    console.log(`[patch] applied: ${fileName}`);
  }
}

/**
 * Build PeerTube server TypeScript output and copy runtime assets/locales.
 */
async function buildPeerTubeServer(pnpmCmd: string[]): Promise<void> {
  console.log('[build] building PeerTube server...');
  rmSync(join(UPSTREAM_DIR, 'dist'), { recursive: true, force: true });

  const packagesDir = join(UPSTREAM_DIR, 'packages');
  if (existsSync(packagesDir)) {
    for (const pkg of readdirSync(packagesDir)) {
      rmSync(join(packagesDir, pkg, 'dist'), { recursive: true, force: true });
    }
  }

  await runCommand([...pnpmCmd, '--dir', UPSTREAM_DIR, 'exec', 'tsc', '-b', '--verbose', 'server/tsconfig.json'], {
    cwd: UPSTREAM_DIR
  });
  await runCommand([...pnpmCmd, '--dir', UPSTREAM_DIR, 'exec', 'tsc-alias', '--project', 'server/tsconfig.json'], {
    cwd: UPSTREAM_DIR
  });

  cpSync(join(UPSTREAM_DIR, 'server/core/static'), join(UPSTREAM_DIR, 'dist/core/static'), { recursive: true });
  cpSync(join(UPSTREAM_DIR, 'server/core/assets'), join(UPSTREAM_DIR, 'dist/core/assets'), { recursive: true });
  cpSync(join(UPSTREAM_DIR, 'server/locales'), join(UPSTREAM_DIR, 'dist/locales'), { recursive: true });
  mkdirSync(join(UPSTREAM_DIR, 'dist/scripts'), { recursive: true });
  cpSync(join(UPSTREAM_DIR, 'server/scripts/upgrade.sh'), join(UPSTREAM_DIR, 'dist/scripts/upgrade.sh'));
}

/**
 * Build PeerTube embed player and Angular production client (en-US + zh-Hans-CN by default).
 */
async function buildPeerTubeClient(pnpmCmd: string[], buildAllLocales: boolean): Promise<void> {
  const targetLocales = buildAllLocales ? CLIENT_LOCALES : BILINGUAL_LOCALES;
  const ngConfig = buildAllLocales ? 'production' : 'production,en-zh-only';
  console.log(
    `[build] building PeerTube embed player and Angular client (${targetLocales.map(([, l]) => l).join(', ')})...`
  );
  const clientDir = join(UPSTREAM_DIR, 'client');
  const clientDistDir = join(clientDir, 'dist');
  const playerDir = join(clientDir, 'src/standalone/player');

  rmSync(clientDistDir, { recursive: true, force: true });
  rmSync(join(playerDir, 'build'), { recursive: true, force: true });

  await runCommand(
    [...pnpmCmd, '--dir', playerDir, 'exec', 'vite', 'build', '--mode', 'production', '--config', './vite.config.mjs'],
    { cwd: playerDir }
  );

  await runCommand(
    [...pnpmCmd, '--dir', clientDir, 'exec', 'vite', '-c', './src/standalone/videos/vite.config.mjs', 'build', '--mode', 'production'],
    { cwd: clientDir }
  );

  await runCommand(
    [
      ...pnpmCmd,
      '--dir',
      clientDir,
      'exec',
      'ng',
      'build',
      '--configuration',
      ngConfig,
      '--output-path',
      'dist/build',
      '--source-map=false'
    ],
    {
      cwd: clientDir,
      env: { NODE_OPTIONS: '--max-old-space-size=4096' }
    }
  );

  for (const [key, lang] of targetLocales) {
    const srcLangDir = join(clientDistDir, 'build/browser', key);
    const dstLangDir = join(clientDistDir, lang);
    if (!existsSync(srcLangDir)) {
      throw new Error(`Expected Angular locale output missing: ${srcLangDir}`);
    }
    renameSync(srcLangDir, dstLangDir);
    if (lang !== 'en-US') {
      rmSync(join(dstLangDir, 'assets'), { recursive: true, force: true });
    }
  }

  renameSync(join(clientDistDir, 'en-US/assets'), join(clientDistDir, 'assets'));
  rmSync(join(clientDistDir, 'build'), { recursive: true, force: true });

  const dstLocaleDir = join(clientDistDir, 'locale');
  mkdirSync(dstLocaleDir, { recursive: true });
  const allowedLocaleSuffixes = targetLocales.map(([, lang]) => `.${lang}.json`);
  for (const entry of readdirSync(join(clientDir, 'src/locale'))) {
    if (!entry.endsWith('.json')) continue;
    if (!buildAllLocales && !allowedLocaleSuffixes.some((suffix) => entry.endsWith(suffix))) {
      continue;
    }
    cpSync(join(clientDir, 'src/locale', entry), join(dstLocaleDir, entry));
  }
}

/**
 * Remove files matching a predicate recursively under `rootDir`.
 */
export function pruneTree(
  rootDir: string,
  options: { pruneMapsAndDecls?: boolean; isNodeModules?: boolean; targetPlatform?: TargetPlatform }
): void {
  if (!existsSync(rootDir)) return;
  const targetPlatform = options.targetPlatform ?? resolveTargetPlatform();

  const entries = readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(rootDir, entry.name);

    if (entry.isSymbolicLink()) {
      if (options.isNodeModules && shouldPruneNodeModuleName(entry.name, rootDir, targetPlatform)) {
        rmSync(fullPath, { recursive: true, force: true });
      }
      continue;
    }

    if (entry.isDirectory()) {
      if (options.isNodeModules && shouldPruneNodeModuleName(entry.name, rootDir, targetPlatform)) {
        rmSync(fullPath, { recursive: true, force: true });
        continue;
      }

      pruneTree(fullPath, options);
      continue;
    }

    if (options.pruneMapsAndDecls) {
      if (PRUNE_FILE_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) {
        rmSync(fullPath, { force: true });
        continue;
      }
      if (options.isNodeModules && entry.name.endsWith('.md') && !/^license/i.test(entry.name)) {
        rmSync(fullPath, { force: true });
        continue;
      }
    }

    if (options.isNodeModules && entry.name.endsWith('.node')) {
      const allowed =
        !BANNED_NODE_BINARY_PATTERNS.some((re) => re.test(fullPath)) &&
        (isLinuxX64Elf(fullPath) || (targetPlatform === 'win32' && isAllowedWin32SharpNode(fullPath, fullPath)));
      if (!allowed) {
        rmSync(fullPath, { force: true });
      }
    }
  }
}

function shouldPruneNodeModuleName(
  entryName: string,
  parentDir: string,
  targetPlatform: TargetPlatform
): boolean {
  // A `node_modules/.bin` shim directory must never ship: it is build-time only and is
  // not needed at runtime. Linux pnpm creates its entries as symlinks, which the
  // zero-symlink packaging guarantee (verifyPeerTubeDist) rejects. Remove it at EVERY
  // nesting depth under node_modules, not just the top level.
  if (entryName === '.bin') {
    return true;
  }
  if (OPTIONAL_TORRENT_NATIVE_PACKAGES.has(entryName) || BANNED_NATIVE_PACKAGES.has(entryName)) {
    return true;
  }
  if (PRUNE_DIR_NAMES.has(entryName)) {
    return true;
  }
  if (entryName.startsWith('sharp-') || entryName.startsWith('sharp-libvips-')) {
    // Never keep wasm32 sharp builds (deadlocks Bun pthreads)
    if (entryName.includes('wasm32')) {
      return true;
    }
    const allowedSuffix = targetPlatform === 'win32' ? 'win32-x64' : 'linux-x64';
    return !entryName.endsWith(allowedSuffix);
  }
  if (basename(parentDir) === 'prebuilds' && entryName !== 'linux-x64') {
    return true;
  }
  return false;
}

/**
 * Remove symlinks in `dir` whose targets no longer exist after pruning.
 */
function removeDanglingSymlinks(dir: string): void {
  if (!existsSync(dir)) return;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      if (!existsSync(fullPath)) {
        rmSync(fullPath, { recursive: true, force: true });
      }
      continue;
    }
    if (entry.isDirectory()) {
      removeDanglingSymlinks(fullPath);
    }
  }
}

/**
 * Install physical `@peertube/*` workspace package shims inside
 * `peertube-dist/node_modules/@peertube/` pointing to `peertube-dist/packages/*`
 * without symlinks or junctions, so `@peertube/peertube-node-utils`'s `root()` resolves
 * to `peertube-dist/` on both Windows and Linux.
 */
function linkWorkspaceRuntimePackages(distDir: string): void {
  const scopeDir = join(distDir, 'node_modules/@peertube');
  mkdirSync(scopeDir, { recursive: true });

  for (const pkgName of RUNTIME_WORKSPACE_PACKAGES) {
    const srcPkgDir = join(UPSTREAM_DIR, 'packages', pkgName);
    const dstPkgDir = join(distDir, 'packages', pkgName);
    mkdirSync(dstPkgDir, { recursive: true });

    cpSync(join(srcPkgDir, 'package.json'), join(dstPkgDir, 'package.json'));
    const srcPkgDist = join(srcPkgDir, 'dist');
    if (existsSync(srcPkgDist)) {
      cpSync(srcPkgDist, join(dstPkgDir, 'dist'), { recursive: true });
      pruneTree(join(dstPkgDir, 'dist'), { pruneMapsAndDecls: true });
    }

    const pkgShimDir = join(scopeDir, `peertube-${pkgName}`);
    rmSync(pkgShimDir, { recursive: true, force: true });
    mkdirSync(join(pkgShimDir, 'dist'), { recursive: true });

    const pkgMeta = JSON.parse(readFileSync(join(srcPkgDir, 'package.json'), 'utf8')) as {
      name: string;
      version?: string;
    };
    const shimPkgJson = {
      name: pkgMeta.name,
      private: true,
      version: pkgMeta.version ?? '0.0.0',
      type: 'module',
      main: './dist/index.js',
      exports: {
        '.': {
          default: './dist/index.js'
        },
        './dist/*': './dist/*'
      }
    };
    writeFileSync(join(pkgShimDir, 'package.json'), `${JSON.stringify(shimPkgJson, null, 2)}\n`, 'utf8');

    const relFromDistShim = `../../../../packages/${pkgName}/dist`;
    if (existsSync(join(dstPkgDir, 'dist/index.js'))) {
      writeFileSync(join(pkgShimDir, 'dist/index.js'), `export * from '${relFromDistShim}/index.js';\n`, 'utf8');
    }
    if (pkgName === 'node-utils' && existsSync(join(dstPkgDir, 'dist/path.js'))) {
      writeFileSync(join(pkgShimDir, 'dist/path.js'), `export * from '${relFromDistShim}/path.js';\n`, 'utf8');
    }
  }
}

/**
 * Assemble trimmed, symlink-free `peertube-dist/` directory.
 */
async function assemblePeerTubeDist(pnpmCmd: string[], targetPlatform: TargetPlatform): Promise<void> {
  console.log(`[dist] assembling peertube-dist/ for ${targetPlatform}...`);
  rmSync(PEERTUBE_DIST_DIR, { recursive: true, force: true });
  mkdirSync(PEERTUBE_DIST_DIR, { recursive: true });

  try {
    // 1. Install hoisted production dependencies without symlinks, optional torrent addons, or sharp-wasm32
    const upstreamPkg = JSON.parse(readFileSync(join(UPSTREAM_DIR, 'package.json'), 'utf8')) as Record<string, any>;
    const prodDeps: Record<string, string> = {};
    for (const [dep, ver] of Object.entries((upstreamPkg.dependencies ?? {}) as Record<string, string>)) {
      if (!ver.startsWith('workspace:') && dep !== '@img/sharp-wasm32') {
        prodDeps[dep] = ver;
      }
    }
    const installPkg = {
      name: upstreamPkg.name,
      version: upstreamPkg.version,
      private: true,
      type: upstreamPkg.type ?? 'module',
      dependencies: prodDeps,
      resolutions: upstreamPkg.resolutions
    };
    writeFileSync(join(PEERTUBE_DIST_DIR, 'package.json'), `${JSON.stringify(installPkg, null, 2)}\n`, 'utf8');

    const archFlags =
      process.platform !== 'linux' && targetPlatform === 'linux'
        ? ['--config.supported-architectures.os=linux', '--config.supported-architectures.cpu=x64']
        : [];

    await runCommand(
      [
        ...pnpmCmd,
        '--dir',
        PEERTUBE_DIST_DIR,
        'install',
        '--prod',
        '--no-lockfile',
        '--ignore-scripts',
        '--config.node-linker=hoisted',
        ...archFlags
      ],
      { cwd: PEERTUBE_DIST_DIR, env: { CI: 'true' } }
    );

    const deployedNodeModules = join(PEERTUBE_DIST_DIR, 'node_modules');
    if (!existsSync(deployedNodeModules)) {
      throw new Error(`pnpm hoisted install did not produce node_modules in ${PEERTUBE_DIST_DIR}`);
    }
    rmSync(join(deployedNodeModules, '.bin'), { recursive: true, force: true });

    // 2. Copy compiled server, client, default config, and original package.json
    cpSync(join(UPSTREAM_DIR, 'dist'), join(PEERTUBE_DIST_DIR, 'dist'), { recursive: true });
    pruneTree(join(PEERTUBE_DIST_DIR, 'dist'), { pruneMapsAndDecls: true });
    if (process.platform !== 'win32' && existsSync(join(PEERTUBE_DIST_DIR, 'dist/scripts/upgrade.sh'))) {
      chmodSync(join(PEERTUBE_DIST_DIR, 'dist/scripts/upgrade.sh'), 0o755);
    }

    cpSync(join(UPSTREAM_DIR, 'client/dist'), join(PEERTUBE_DIST_DIR, 'client/dist'), { recursive: true });
    pruneTree(join(PEERTUBE_DIST_DIR, 'client/dist'), { pruneMapsAndDecls: true });
    rmSync(join(PEERTUBE_DIST_DIR, 'client/dist/embed-stats.json'), { force: true });

    mkdirSync(join(PEERTUBE_DIST_DIR, 'config'), { recursive: true });
    cpSync(join(UPSTREAM_DIR, 'config/default.yaml'), join(PEERTUBE_DIST_DIR, 'config/default.yaml'));
    cpSync(join(UPSTREAM_DIR, 'package.json'), join(PEERTUBE_DIST_DIR, 'package.json'));

    // 3. Copy compiled workspace packages and create physical @peertube/* package shims
    linkWorkspaceRuntimePackages(PEERTUBE_DIST_DIR);

    // 4. Prune tests, sourcemaps, declarations, non-target native prebuilds, and dangling links
    pruneTree(deployedNodeModules, { pruneMapsAndDecls: true, isNodeModules: true, targetPlatform });
    removeDanglingSymlinks(deployedNodeModules);
  } catch (err) {
    rmSync(PEERTUBE_DIST_DIR, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Compute recursive byte size of regular files under `dir`.
 */
function measureDirBytes(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      total += measureDirBytes(fullPath);
    } else {
      total += statSync(fullPath).size;
    }
  }
  return total;
}

/**
 * Check whether an existing `peertube-dist/` already satisfies verification and locale trimming mode.
 */
function isExistingDistReady(distDir: string, buildAllLocales: boolean, targetPlatform: TargetPlatform): boolean {
  if (!existsSync(distDir)) return false;
  try {
    verifyPeerTubeDist(distDir, targetPlatform);
  } catch {
    return false;
  }

  if (!buildAllLocales) {
    // Rebuild if an unpruned 41-locale client/dist or .xlf files are still present
    if (existsSync(join(distDir, 'client/dist/fr-FR'))) return false;
    const localeDir = join(distDir, 'client/dist/locale');
    if (existsSync(localeDir) && readdirSync(localeDir).some((name) => name.endsWith('.xlf'))) {
      return false;
    }
  }

  return true;
}

async function main(): Promise<void> {
  const verifyOnly = process.argv.includes('--verify-only');
  const reuseBuild = process.argv.includes('--reuse-build');
  const forceBuild = process.argv.includes('--force');
  const buildAllLocales = process.env.PT_BUILD_ALL_LOCALES === '1';
  const targetPlatform = resolveTargetPlatform();

  if (verifyOnly) {
    const stats = verifyPeerTubeDist(PEERTUBE_DIST_DIR, targetPlatform);
    const sizeMb = (measureDirBytes(PEERTUBE_DIST_DIR) / (1024 * 1024)).toFixed(1);
    console.log(
      `[verify] peertube-dist OK (${targetPlatform}, ${stats.totalFiles} files, ${stats.nodeFileCount} .node modules, ${sizeMb} MB)`
    );
    return;
  }

  if (!forceBuild && !reuseBuild && isExistingDistReady(PEERTUBE_DIST_DIR, buildAllLocales, targetPlatform)) {
    const stats = verifyPeerTubeDist(PEERTUBE_DIST_DIR, targetPlatform);
    const sizeMb = (measureDirBytes(PEERTUBE_DIST_DIR) / (1024 * 1024)).toFixed(1);
    console.log(
      `[prepare-peertube] already ready (${targetPlatform}, ${stats.totalFiles} files, ${stats.nodeFileCount} .node modules, ${sizeMb} MB); skipping rebuild`
    );
    return;
  }

  if (!existsSync(join(UPSTREAM_DIR, 'package.json'))) {
    throw new Error(
      `Upstream PeerTube submodule is not initialized at ${UPSTREAM_DIR}. Run: git submodule update --init --recursive`
    );
  }

  await applyPatchesIdempotently();

  const pnpmCmd = await resolvePnpmCommand();
  console.log(`[pnpm] using: ${pnpmCmd.join(' ')}`);

  const hasExistingBuild =
    reuseBuild &&
    existsSync(join(UPSTREAM_DIR, 'dist/server.js')) &&
    existsSync(join(UPSTREAM_DIR, 'client/dist/en-US/index.html'));

  try {
    if (hasExistingBuild) {
      console.log('[build] reusing existing upstream dist/ and client/dist/');
    } else {
      console.log('[deps] installing upstream dependencies...');
      await runCommand([...pnpmCmd, '--dir', UPSTREAM_DIR, 'install', '--no-frozen-lockfile'], {
        cwd: UPSTREAM_DIR,
        env: { CI: 'true' }
      });

      await buildPeerTubeServer(pnpmCmd);
      await buildPeerTubeClient(pnpmCmd, buildAllLocales);
    }

    await assemblePeerTubeDist(pnpmCmd, targetPlatform);
  } finally {
    // Restore upstream tracked files so submodule stays clean of patch/lockfile dirt after build
    await runCommand(['git', '-C', UPSTREAM_DIR, 'checkout', '--', '.'], {
      capture: true,
      allowFailure: true
    });
  }

  const stats = verifyPeerTubeDist(PEERTUBE_DIST_DIR, targetPlatform);
  const sizeMb = (measureDirBytes(PEERTUBE_DIST_DIR) / (1024 * 1024)).toFixed(1);
  console.log(
    `[done] peertube-dist ready (${targetPlatform}, ${stats.totalFiles} files, ${stats.nodeFileCount} .node modules, ${sizeMb} MB)`
  );
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('[prepare-peertube] ERROR:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
