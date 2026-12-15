const {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { dirname, join } = require('node:path');

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

const warn = message => console.error(`node-cache: ${message}`);

const readNodeVersion = workspace => {
  if (!workspace) return null;
  try {
    const version = readFileSync(join(workspace, '.nvmrc'), 'utf8').trim();
    return VERSION_PATTERN.test(version) ? version : null;
  } catch {
    return null;
  }
};

const normalizeArch = arch => {
  if (!arch) return null;
  return arch.toLowerCase();
};

const removeDir = target => {
  try {
    rmSync(target, { recursive: true, force: true });
  } catch {
    // Best effort cleanup of a temp or partial directory.
  }
};

const pruneStaleVersions = (cacheRoot, version) => {
  for (const entry of readdirSync(cacheRoot)) {
    if (entry === version) continue;
    removeDir(join(cacheRoot, entry));
  }
};

const restoreNodeToolcache = ({ workspace, toolCache, arch }) => {
  const version = readNodeVersion(workspace);
  if (!workspace || !toolCache || !arch || !version) return { status: 'skip' };

  const src = join(workspace, 'node_modules', '.pnpm-store', '.node-toolcache', version, arch);
  const destDir = join(toolCache, 'node', version, arch);
  const marker = `${destDir}.complete`;
  const tmpDir = `${destDir}.tmp-${process.pid}`;

  try {
    if (existsSync(marker) && existsSync(join(destDir, 'bin', 'node'))) {
      return { status: 'already-present' };
    }
    if (!existsSync(join(src, 'bin', 'node'))) return { status: 'miss' };

    mkdirSync(dirname(destDir), { recursive: true });
    removeDir(tmpDir);
    cpSync(src, tmpDir, { recursive: true, force: true, verbatimSymlinks: true });
    removeDir(destDir);
    renameSync(tmpDir, destDir);
    writeFileSync(marker, '');
    return { status: 'restored' };
  } catch (error) {
    removeDir(tmpDir);
    warn(`failed to restore Node ${version} (${arch}): ${error.message}`);
    return { status: 'error' };
  }
};

const saveNodeToolcache = ({ workspace, toolCache, arch, ref, repository, forceSave }) => {
  if (forceSave !== '1' && (ref !== 'refs/heads/main' || repository !== 'Kilo-Org/cloud')) {
    return { status: 'skip' };
  }
  const version = readNodeVersion(workspace);
  if (!workspace || !toolCache || !arch || !version) return { status: 'skip' };

  const src = join(toolCache, 'node', version, arch);
  const marker = `${src}.complete`;
  const cacheRoot = join(workspace, 'node_modules', '.pnpm-store', '.node-toolcache');
  const dest = join(cacheRoot, version, arch);
  const tmpDir = `${dest}.tmp-${process.pid}`;

  try {
    if (!existsSync(marker) || !existsSync(join(src, 'bin', 'node'))) {
      return { status: 'no-source' };
    }
    if (existsSync(join(dest, 'bin', 'node'))) {
      pruneStaleVersions(cacheRoot, version);
      return { status: 'already-cached' };
    }

    mkdirSync(join(cacheRoot, version), { recursive: true });
    removeDir(tmpDir);
    cpSync(src, tmpDir, { recursive: true, force: true, verbatimSymlinks: true });
    removeDir(dest);
    renameSync(tmpDir, dest);
    pruneStaleVersions(cacheRoot, version);
    return { status: 'saved' };
  } catch (error) {
    removeDir(tmpDir);
    warn(`failed to save Node ${version} (${arch}): ${error.message}`);
    return { status: 'error' };
  }
};

const run = () => {
  const workspace = process.env.GITHUB_WORKSPACE;
  const toolCache = process.env.RUNNER_TOOL_CACHE;
  const arch = normalizeArch(process.env.RUNNER_ARCH || process.arch);

  if (process.env.STATE_phase === 'post') {
    saveNodeToolcache({
      workspace,
      toolCache,
      arch,
      ref: process.env.GITHUB_REF,
      repository: process.env.GITHUB_REPOSITORY,
      forceSave: process.env.INPUT_FORCE_SAVE,
    });
    return;
  }

  if (process.env.GITHUB_STATE) {
    appendFileSync(process.env.GITHUB_STATE, 'phase=post\n');
  }
  restoreNodeToolcache({ workspace, toolCache, arch });
};

if (require.main === module) run();

module.exports = { readNodeVersion, restoreNodeToolcache, saveNodeToolcache };
