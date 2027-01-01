#!/usr/bin/env node
// Trusted offline transform-cache warmer for Native KWF tasks. Runs inside a
// fresh trusted checkout, installs one family's exact filtered dependency
// closure, runs a bounded representative test pass with the same transform
// cache environment as consumers, and publishes only publishable cache
// artifacts into --out. Fails closed on invalid arguments, missing warm
// output, symlinks, special files, or hardlinked outputs.
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isMainModule } from '../validate.mjs';
import { transformCacheInstallArgs } from './kwf-task.mjs';

const REPO_PACKAGE_NAME = 'kilocode-monorepo';

export const FAMILY_WARMERS = Object.freeze({
  workers: Object.freeze({
    outputDir: 'vite-cloud-agent-next',
    args: Object.freeze([
      '--filter',
      'cloud-agent-next',
      'run',
      'test:integration',
      'test/integration/cloud-wakeups.test.ts',
    ]),
  }),
  web: Object.freeze({
    outputDir: 'jest',
    args: Object.freeze([
      '--filter',
      'web',
      'test',
      '--runInBand',
      '--runTestsByPath',
      'src/lib/admin/operator-browser-token.test.ts',
      'src/lib/worker-internal-senders-platform.test.ts',
    ]),
  }),
  mobile: Object.freeze({
    outputDir: 'mobile',
    args: Object.freeze([
      '--filter',
      'kilo-app',
      'run',
      'test:vitest',
      'src/components/agents/markdown-code-fence.test.tsx',
      'src/test/render-with-providers.mounted.test.tsx',
    ]),
  }),
});

function fail(message) {
  throw new Error(`kwf prewarm: ${message}`);
}

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

export function parsePrewarmArgs(argv) {
  let family = null;
  let out = null;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--family' || arg === '--out') {
      if (index + 1 >= argv.length) fail(`missing value for ${arg}`);
      const value = argv[++index];
      if (arg === '--family') {
        if (family !== null) fail('duplicate --family');
        family = value;
      } else {
        if (out !== null) fail('duplicate --out');
        out = value;
      }
    } else if (arg.startsWith('--family=')) {
      if (family !== null) fail('duplicate --family');
      family = arg.slice('--family='.length);
    } else if (arg.startsWith('--out=')) {
      if (out !== null) fail('duplicate --out');
      out = arg.slice('--out='.length);
    } else {
      fail(`unknown argument ${arg}`);
    }
  }
  if (family === null || family === '') fail('--family is required');
  if (!Object.hasOwn(FAMILY_WARMERS, family)) {
    fail(`unknown family ${family}; expected one of ${Object.keys(FAMILY_WARMERS).join(', ')}`);
  }
  if (out === null || out === '') fail('--out is required');
  if (!isAbsolute(out) || resolve(out) !== out) {
    fail('--out must be a normalized absolute path');
  }
  if (out === '/') fail('--out must not be the filesystem root');
  return { family, out };
}

function validateWorkDir(workDir) {
  try {
    const packageJson = JSON.parse(readFileSync(join(workDir, 'package.json'), 'utf8'));
    if (packageJson?.name !== REPO_PACKAGE_NAME) {
      fail(`workdir ${workDir} is not the ${REPO_PACKAGE_NAME} checkout`);
    }
    const workspaceStats = lstatSync(join(workDir, 'pnpm-workspace.yaml'));
    if (!workspaceStats.isFile()) fail(`workdir ${workDir} is missing pnpm-workspace.yaml`);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('kwf prewarm:')) throw error;
    fail(`workdir ${workDir} is not a readable ${REPO_PACKAGE_NAME} checkout`);
  }
  return workDir;
}

function runCommand(command, args, { cwd, env }) {
  // Keep the warmer's stdout reserved for the JSON summary; child output goes
  // to stderr so KWF logs retain install and test diagnostics.
  const result = spawnSync(command, args, { cwd, env, stdio: ['ignore', 2, 2] });
  if (result.error) fail(`${command} failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    const status = result.status ?? result.signal ?? 'unknown status';
    fail(`${command} ${args.join(' ')} exited with ${status}`);
  }
}

function warmEnvironment(cacheRoot, family) {
  const env = {
    ...process.env,
    CI: 'true',
    BLACKSMITH_TEST_SELECTION: '0',
    KWF_NATIVE: '1',
    KWF_TRANSFORM_CACHE_DIR: cacheRoot,
  };
  if (family === 'workers') env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '';
  return env;
}

function copyTree(sourceDir, destDir) {
  const sourceStats = lstatSync(sourceDir);
  if (sourceStats.isSymbolicLink() || !sourceStats.isDirectory()) {
    fail(`warmed cache entry is not a directory: ${sourceDir}`);
  }
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(sourceDir)) {
    const sourcePath = join(sourceDir, entry);
    const destPath = join(destDir, entry);
    const stats = lstatSync(sourcePath);
    if (stats.isSymbolicLink()) fail(`symlink in warmed cache: ${relative(sourceDir, sourcePath)}`);
    if (stats.isDirectory()) {
      copyTree(sourcePath, destPath);
      continue;
    }
    if (!stats.isFile()) fail(`special file in warmed cache: ${relative(sourceDir, sourcePath)}`);
    copyFileSync(sourcePath, destPath);
  }
}

function publishWebTransforms(cacheRoot, destRoot) {
  const sourceDir = join(cacheRoot, 'jest');
  const sourceStats = lstatOrNull(sourceDir);
  if (!sourceStats || sourceStats.isSymbolicLink() || !sourceStats.isDirectory()) {
    fail('web warm produced no jest cache directory');
  }
  mkdirSync(destRoot, { recursive: true });
  let copied = 0;
  for (const entry of readdirSync(sourceDir)) {
    if (!entry.startsWith('jest-transform-cache-')) continue;
    const sourcePath = join(sourceDir, entry);
    const destPath = join(destRoot, entry);
    const stats = lstatSync(sourcePath);
    if (stats.isSymbolicLink()) fail(`symlink in warmed web transform cache: ${entry}`);
    if (stats.isDirectory()) {
      copyTree(sourcePath, destPath);
      copied += 1;
      continue;
    }
    if (!stats.isFile()) fail(`unsupported warmed web transform cache entry: ${entry}`);
    copyFileSync(sourcePath, destPath);
    copied += 1;
  }
  if (copied === 0) fail('web warm produced no jest-transform-cache-* entries');
}

function directoryHasFiles(dir) {
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      const stats = lstatSync(full);
      if (stats.isDirectory()) stack.push(full);
      else if (stats.isFile()) return true;
    }
  }
  return false;
}

function publishWorkersTransforms(cacheRoot, destRoot) {
  const sourceDir = join(cacheRoot, 'vite-cloud-agent-next');
  const sourceStats = lstatOrNull(sourceDir);
  if (!sourceStats || sourceStats.isSymbolicLink() || !sourceStats.isDirectory()) {
    fail('workers warm produced no vite-cloud-agent-next cache directory');
  }
  const vitestDir = join(sourceDir, 'vitest');
  const vitestStats = lstatOrNull(vitestDir);
  if (!vitestStats || vitestStats.isSymbolicLink() || !vitestStats.isDirectory()) {
    fail('workers warm produced no vitest optimizer cache directory');
  }
  let published = 0;
  for (const entry of readdirSync(vitestDir)) {
    const hashDir = join(vitestDir, entry);
    const hashStats = lstatSync(hashDir);
    if (hashStats.isSymbolicLink()) fail(`symlink in warmed workers cache: vitest/${entry}`);
    if (!hashStats.isDirectory()) continue;
    const depsSsr = join(hashDir, 'deps_ssr');
    const depsStats = lstatOrNull(depsSsr);
    if (!depsStats) continue;
    if (depsStats.isSymbolicLink() || !depsStats.isDirectory()) {
      fail(`unsupported warmed workers optimizer entry: vitest/${entry}/deps_ssr`);
    }
    if (!directoryHasFiles(depsSsr)) continue;
    copyTree(depsSsr, join(destRoot, 'vitest', entry, 'deps_ssr'));
    published += 1;
  }
  if (published === 0) {
    fail('workers warm produced no SSR optimizer deps_ssr cache');
  }
}

function publishMobileTransforms(cacheRoot, destRoot) {
  const sourceDir = join(cacheRoot, 'mobile');
  const sourceStats = lstatOrNull(sourceDir);
  if (!sourceStats || sourceStats.isSymbolicLink() || !sourceStats.isDirectory()) {
    fail('mobile warm produced no mobile fs module cache directory');
  }
  const metadataStats = lstatOrNull(join(sourceDir, '_metadata.json'));
  if (!metadataStats || metadataStats.isSymbolicLink() || !metadataStats.isFile()) {
    fail('mobile warm produced no _metadata.json');
  }
  copyTree(sourceDir, destRoot);
  const publishedMetadata = lstatOrNull(join(destRoot, '_metadata.json'));
  if (!publishedMetadata || publishedMetadata.isSymbolicLink() || !publishedMetadata.isFile()) {
    fail('mobile cache metadata was not published');
  }
  const counts = inspectOutputTree(destRoot);
  if (counts.files < 2) fail('mobile warm produced no module cache entries');
}

export function inspectOutputTree(root) {
  const rootStats = lstatSync(root);
  if (rootStats.isSymbolicLink()) fail(`symlink not allowed in output: ${root}`);
  if (!rootStats.isDirectory()) fail(`output root is not a directory: ${root}`);
  let files = 0;
  let bytes = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) fail(`symlink not allowed in output: ${relative(root, full)}`);
      if (stats.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!stats.isFile()) fail(`special file not allowed in output: ${relative(root, full)}`);
      if (stats.nlink > 1) fail(`hardlinked file not allowed in output: ${relative(root, full)}`);
      files += 1;
      bytes += stats.size;
    }
  }
  return { files, bytes };
}

export function publishWarmedCache(family, cacheRoot, out) {
  if (!Object.hasOwn(FAMILY_WARMERS, family)) fail(`unknown family ${family}`);
  const warmer = FAMILY_WARMERS[family];
  const outStats = lstatOrNull(out);
  if (outStats && (outStats.isSymbolicLink() || !outStats.isDirectory())) {
    fail(`--out must be a writable directory: ${out}`);
  }
  const createdOut = outStats === null;
  let staging = null;
  try {
    if (createdOut) mkdirSync(out, { recursive: true });
    accessSync(out, constants.W_OK | constants.X_OK);
    const target = join(out, warmer.outputDir);
    if (lstatOrNull(target) !== null) fail(`output path already exists: ${target}`);
    staging = mkdtempSync(join(out, '.kwf-prewarm-'));
    const stagingTarget = join(staging, warmer.outputDir);
    if (family === 'web') publishWebTransforms(cacheRoot, stagingTarget);
    else if (family === 'workers') publishWorkersTransforms(cacheRoot, stagingTarget);
    else publishMobileTransforms(cacheRoot, stagingTarget);
    const counts = inspectOutputTree(stagingTarget);
    if (counts.files === 0) fail(`${family} warm produced no files`);
    renameSync(stagingTarget, target);
    rmSync(staging, { recursive: true, force: true });
    staging = null;
    return counts;
  } catch (error) {
    if (staging !== null) rmSync(staging, { recursive: true, force: true });
    if (createdOut) rmSync(out, { recursive: true, force: true });
    throw error;
  }
}

function main() {
  let scratchRoot = null;
  try {
    const { family, out } = parsePrewarmArgs(process.argv.slice(2));
    const workDir = validateWorkDir(process.cwd());
    const startedAt = Date.now();
    scratchRoot = mkdtempSync(join(realpathSync(tmpdir()), 'kwf-prewarm-'));
    runCommand('pnpm', transformCacheInstallArgs(family), {
      cwd: workDir,
      env: process.env,
    });
    runCommand('pnpm', FAMILY_WARMERS[family].args, {
      cwd: workDir,
      env: warmEnvironment(scratchRoot, family),
    });
    const counts = publishWarmedCache(family, scratchRoot, out);
    process.stdout.write(
      `${JSON.stringify({
        family,
        files: counts.files,
        bytes: counts.bytes,
        durationMs: Date.now() - startedAt,
      })}\n`
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  } finally {
    if (scratchRoot !== null) rmSync(scratchRoot, { recursive: true, force: true });
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main();
}
