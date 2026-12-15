const { execFileSync } = require('node:child_process');
const { createHash, timingSafeEqual } = require('node:crypto');
const {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} = require('node:fs');
const { dirname, join } = require('node:path');
const defaultChecksums = require('./checksums.json');

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

const warn = message => console.error(`node-cache: ${message}`);

const readNodeVersion = workspace => {
  if (!workspace) return null;
  try {
    const version = readFileSync(join(workspace, '.nvmrc'), 'utf8').trim();
    return /^\d+\.\d+\.\d+$/.test(version) ? version : null;
  } catch {
    return null;
  }
};

const nodeRelease = (workspace, arch, checksums) => {
  const version = readNodeVersion(workspace);
  if (!version || !arch) return null;
  const filename = `node-v${version}-linux-${arch}.tar.xz`;
  const expectedSha256 = checksums[filename];
  if (!Object.hasOwn(checksums, filename) || !/^[0-9a-f]{64}$/.test(expectedSha256)) return null;
  return { version, filename, expectedSha256 };
};

const cacheDirectory = (workspace, create = false) => {
  let path = workspace;
  for (const component of ['node_modules', '.pnpm-store', '.node-toolcache']) {
    path = join(path, component);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory()) continue;
    if (stat) throw new Error(`Not a real cache directory: ${path}`);
    if (!create) return null;
    mkdirSync(path);
  }
  return path;
};

const readRegularFile = (filePath, stat = lstatSync(filePath, { throwIfNoEntry: false })) => {
  if (!stat?.isFile()) return null;

  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_ARCHIVE_BYTES) return null;

    const bytes = Buffer.allocUnsafe(opened.size);
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) return null;
      offset += count;
    }
    return fstatSync(fd).size === bytes.length ? bytes : null;
  } finally {
    closeSync(fd);
  }
};

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

const sha256File = filePath => {
  const bytes = readRegularFile(filePath);
  return bytes && sha256(bytes);
};

const matchesChecksum = (actual, expected) =>
  actual !== null && timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));

const isExecutableFile = filePath => {
  const stat = lstatSync(filePath, { throwIfNoEntry: false });
  return stat?.isFile() && (stat.mode & 0o111) !== 0;
};

const removeTemp = path => {
  if (!path) return;
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    warn(`failed to remove temporary path: ${error.message}`);
  }
};

const unpackTarball = (archive, directory) =>
  // Feed tar the verified bytes, not a second read from the writable disk.
  execFileSync('tar', ['--no-same-owner', '--strip-components=1', '-xJf', '-', '-C', directory], {
    input: archive,
  });

const restoreNodeToolcache = ({
  workspace,
  toolCache,
  arch,
  platform = process.platform,
  checksums = defaultChecksums,
  extractTarball = unpackTarball,
} = {}) => {
  let tmpDir;
  try {
    if (platform !== 'linux' || !toolCache) return { status: 'skip' };
    const release = nodeRelease(workspace, arch, checksums);
    if (!release) return { status: 'skip' };
    const { version, filename, expectedSha256 } = release;

    const destDir = join(toolCache, 'node', version, arch);
    const marker = `${destDir}.complete`;
    const markerStat = lstatSync(marker, { throwIfNoEntry: false });
    if (markerStat?.isFile() && isExecutableFile(join(destDir, 'bin', 'node'))) {
      return { status: 'already-present' };
    }
    // Invalidate a broken completion marker before checking the cache so a
    // cache miss still lets actions/setup-node reinstall a runnable Node.
    if (markerStat) {
      rmSync(marker, { force: true });
    }

    const cacheRoot = cacheDirectory(workspace);
    if (!cacheRoot) return { status: 'miss' };
    const tarballPath = join(cacheRoot, filename);
    const stat = lstatSync(tarballPath, { throwIfNoEntry: false });
    if (!stat) return { status: 'miss' };

    const archive = readRegularFile(tarballPath, stat);
    if (!archive || !matchesChecksum(sha256(archive), expectedSha256)) {
      if (!stat.isDirectory()) rmSync(tarballPath, { force: true });
      warn(`rejected unverified archive: ${filename}`);
      return { status: 'tampered' };
    }

    mkdirSync(dirname(destDir), { recursive: true });
    const stagingDir = `${destDir}.tmp-${process.pid}`;
    mkdirSync(stagingDir, { mode: 0o700 });
    tmpDir = stagingDir;
    extractTarball(archive, tmpDir);
    if (!isExecutableFile(join(tmpDir, 'bin', 'node'))) {
      throw new Error('archive does not contain an executable bin/node');
    }

    rmSync(marker, { force: true });
    rmSync(destDir, { recursive: true, force: true });
    renameSync(tmpDir, destDir);
    tmpDir = undefined;
    writeFileSync(marker, '', { flag: 'wx' });
    return { status: 'restored' };
  } catch (error) {
    warn(`failed to restore Node: ${error.message}`);
    return { status: 'error' };
  } finally {
    removeTemp(tmpDir);
  }
};

const downloadTarball = async url => {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Node archive download returned HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
};

const ARCHIVE_ENTRY_PATTERN = /^node-v\d+\.\d+\.\d+-linux-(?:x64|arm64)\.tar\.xz$/;

const pruneStaleEntries = (cacheRoot, filename) => {
  for (const entry of readdirSync(cacheRoot)) {
    if (entry === filename || !ARCHIVE_ENTRY_PATTERN.test(entry)) continue;
    const entryPath = join(cacheRoot, entry);
    const stat = lstatSync(entryPath, { throwIfNoEntry: false });
    if (stat?.isFile()) unlinkSync(entryPath);
  }
};

const saveNodeToolcache = async ({
  workspace,
  arch,
  platform = process.platform,
  ref,
  repository,
  forceSave,
  checksums = defaultChecksums,
  fetchTarball = downloadTarball,
} = {}) => {
  let tmpPath;
  try {
    if (
      platform !== 'linux' ||
      (forceSave !== '1' && (ref !== 'refs/heads/main' || repository !== 'Kilo-Org/cloud'))
    ) {
      return { status: 'skip' };
    }
    const release = nodeRelease(workspace, arch, checksums);
    if (!release) return { status: 'skip' };
    const { version, filename, expectedSha256 } = release;

    const initialRoot = cacheDirectory(workspace, true);
    const initialPath = join(initialRoot, filename);
    if (matchesChecksum(sha256File(initialPath), expectedSha256)) {
      pruneStaleEntries(initialRoot, filename);
      return { status: 'already-cached' };
    }

    const bytes = await fetchTarball(`https://nodejs.org/dist/v${version}/${filename}`);
    if (!matchesChecksum(sha256(bytes), expectedSha256)) {
      warn(`downloaded archive checksum did not match: ${filename}`);
      return { status: 'checksum-mismatch' };
    }

    // Re-validate every cache path component after the async download before
    // writing, publishing, or pruning stale regular archives.
    const cacheRoot = cacheDirectory(workspace, true);
    const tarballPath = join(cacheRoot, filename);
    const stagingPath = `${tarballPath}.tmp-${process.pid}`;
    const writeFlags =
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    const fd = openSync(stagingPath, writeFlags, 0o600);
    tmpPath = stagingPath;
    try {
      writeFileSync(fd, bytes);
    } finally {
      closeSync(fd);
    }

    renameSync(tmpPath, tarballPath);
    tmpPath = undefined;
    pruneStaleEntries(cacheRoot, filename);
    return { status: 'saved' };
  } catch (error) {
    warn(`failed to cache Node: ${error.message}`);
    return { status: 'error' };
  } finally {
    removeTemp(tmpPath);
  }
};

module.exports = { readNodeVersion, restoreNodeToolcache, saveNodeToolcache };
