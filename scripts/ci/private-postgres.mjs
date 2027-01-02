// Job-private PostgreSQL 17.12 for CI rows that run on warm runner slots.
//
// The archive URL, version and SHA-512 SRI are committed constants, matching the exact version's
// registry metadata `dist.integrity` (re-derive with
// `sha512-$(openssl dgst -sha512 -binary <tarball> | base64 | tr -d '\n')`). The archive is
// verified before extraction; only `package/native/**` is extracted, with no archive symlinks, into
// a mode-0700 directory under the caller's work tmpfs. The 14 relative library links from the
// package's reviewed `native/pg-symlinks.json` are recreated locally after extraction. No npm
// lifecycle script runs and nothing resolves "latest" at run time.

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { isLiveProcess, processEntryUnreadable } from './process-liveness.mjs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import zlib from 'node:zlib';

export const POSTGRES_VERSION = '17.12.0-beta.19';
export const POSTGRES_SERVER_VERSION_NUM = 170012;
export const POSTGRES_ARCHIVE_URL =
  'https://registry.npmjs.org/@embedded-postgres/linux-x64/-/linux-x64-17.12.0-beta.19.tgz';
export const POSTGRES_ARCHIVE_INTEGRITY =
  'sha512-8N6O9R9fadbb8Fnab2DUwhjVr4zKck8+Z1kTuEKiMdPvlzySv1vVNZLCttsv3ErkIkDwvHq0eWBNi9kAmfrPcw==';
export const PRIVATE_POSTGRES_PORT = 55432;
export const PRIVATE_POSTGRES_MAX_CONNECTIONS = 200;
export const PRIVATE_POSTGRES_USER = 'postgres';

const NATIVE_PREFIX = 'package/native/';
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 128 * 1024 * 1024;

// Reviewed relative links from `package/native/pg-symlinks.json`. Every source is a regular file
// extracted under the same private `native` directory; every link target stays inside it.
const NATIVE_LINKS = [
  { link: 'lib/libecpg.so', target: 'libecpg.so.6.17' },
  { link: 'lib/libecpg.so.6', target: 'libecpg.so.6.17' },
  { link: 'lib/libecpg_compat.so', target: 'libecpg_compat.so.3.17' },
  { link: 'lib/libecpg_compat.so.3', target: 'libecpg_compat.so.3.17' },
  { link: 'lib/libicudata.so', target: 'libicudata.so.60.2' },
  { link: 'lib/libicudata.so.60', target: 'libicudata.so.60.2' },
  { link: 'lib/libicui18n.so', target: 'libicui18n.so.60.2' },
  { link: 'lib/libicui18n.so.60', target: 'libicui18n.so.60.2' },
  { link: 'lib/libicuuc.so', target: 'libicuuc.so.60.2' },
  { link: 'lib/libicuuc.so.60', target: 'libicuuc.so.60.2' },
  { link: 'lib/libpgtypes.so', target: 'libpgtypes.so.3.17' },
  { link: 'lib/libpgtypes.so.3', target: 'libpgtypes.so.3.17' },
  { link: 'lib/libpq.so', target: 'libpq.so.5.17' },
  { link: 'lib/libpq.so.5', target: 'libpq.so.5.17' },
];

function fail(message) {
  return new Error(`private postgres: ${message}`);
}

function verifyArchiveIntegrity(archive, expectedIntegrity = POSTGRES_ARCHIVE_INTEGRITY) {
  const actual = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  if (actual !== expectedIntegrity) {
    throw fail(
      `PostgreSQL archive integrity mismatch: expected ${expectedIntegrity}, got ${actual}`
    );
  }
  return actual;
}

class ArchiveFetchError extends Error {
  constructor(message, retryable) {
    super(message);
    this.name = 'ArchiveFetchError';
    this.retryable = retryable;
  }
}

export function fetchArchiveBytes(url) {
  return requestArchive(url);
}

export function archiveRedirectTarget(location, baseUrl, redirects) {
  if (redirects >= 5) {
    throw new ArchiveFetchError('archive fetch redirected too many times', false);
  }
  let next;
  try {
    next = new URL(location, baseUrl);
  } catch (error) {
    throw new ArchiveFetchError(
      `archive fetch redirected to an invalid location ${JSON.stringify(location)}: ${error.message}`,
      false
    );
  }
  if (next.protocol !== 'https:') {
    throw new ArchiveFetchError(`archive fetch redirected to non-https ${next.href}`, false);
  }
  return next;
}

function requestArchive(url, redirects = 0) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const client = new URL(url).protocol === 'https:' ? https : http;
  const request = client.get(
    url,
    {
      headers: { 'user-agent': 'kilo-cloud-ci-private-postgres' },
      timeout: 120_000,
    },
    response => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        let next;
        try {
          next = archiveRedirectTarget(response.headers.location, url, redirects);
        } catch (error) {
          reject(error);
          return;
        }
        resolve(requestArchive(next.href, redirects + 1));
        return;
      }
      if (status !== 200) {
        response.resume();
        reject(
          new ArchiveFetchError(
            `archive fetch failed with HTTP ${status} for ${url}`,
            status >= 500 || status === 429
          )
        );
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_ARCHIVE_BYTES) {
          request.destroy(new ArchiveFetchError('archive exceeds the size limit', false));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', error =>
        reject(
          error instanceof ArchiveFetchError
            ? error
            : new ArchiveFetchError(`archive fetch failed: ${error.message}`, true)
        )
      );
    }
  );
  request.on('timeout', () =>
    request.destroy(new ArchiveFetchError('archive fetch timed out', true))
  );
  request.on('error', error =>
    reject(
      error instanceof ArchiveFetchError
        ? error
        : new ArchiveFetchError(`archive fetch failed: ${error.message}`, true)
    )
  );
  return promise;
}

async function downloadArchive(log) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await requestArchive(POSTGRES_ARCHIVE_URL);
    } catch (error) {
      lastError = error;
      if (!(error instanceof ArchiveFetchError) || !error.retryable || attempt === 3) break;
      log(`archive fetch attempt ${attempt} failed (${error.message}); retrying`);
      await delay(2_000);
    }
  }
  throw fail(lastError?.message ?? 'archive fetch failed');
}

function readTarString(header, start, length) {
  const end = header.indexOf(0, start);
  const stop = end === -1 || end > start + length ? start + length : end;
  return header.subarray(start, stop).toString('utf8');
}

function parseTarOctal(header, start, length, field) {
  const text = readTarString(header, start, length).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw fail(`invalid tar ${field}: ${JSON.stringify(text)}`);
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw fail(`invalid tar ${field}: ${text}`);
  return value;
}

function assertInside(root, target, label) {
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw fail(`${label} escapes the private directory: ${target}`);
  }
}

function extractNativePayload(archive, rootDir) {
  let tar;
  try {
    tar = zlib.gunzipSync(archive, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch (error) {
    throw fail(`archive gunzip failed: ${error.message}`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const nativeRoot = path.join(resolvedRoot, 'native');
  fs.mkdirSync(nativeRoot, { recursive: true, mode: 0o755 });
  let extracted = 0;
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    let checksum = 0;
    for (let index = 0; index < 512; index += 1) {
      checksum += index >= 148 && index < 156 ? 0x20 : header[index];
    }
    const expectedChecksum = parseTarOctal(header, 148, 8, 'checksum');
    if (checksum !== expectedChecksum) throw fail('tar header checksum mismatch');
    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const fullName = prefix === '' ? name : `${prefix}/${name}`;
    const typeByte = header[156] === 0 ? 0x30 : header[156];
    const type = String.fromCharCode(typeByte);
    const size = parseTarOctal(header, 124, 12, 'size');
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw fail(`truncated tar entry ${fullName}`);
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (!fullName.startsWith(NATIVE_PREFIX)) continue;
    if (type !== '0') {
      throw fail(`unsupported tar entry type ${JSON.stringify(type)} for ${fullName}`);
    }
    const relative = fullName.slice(NATIVE_PREFIX.length);
    if (relative === 'pg-symlinks.json') continue;
    const segments = relative.split('/');
    if (
      relative === '' ||
      relative.includes('\\') ||
      relative.includes('\0') ||
      segments.some(segment => segment === '' || segment === '.' || segment === '..')
    ) {
      throw fail(`archive entry escapes the native payload: ${fullName}`);
    }
    const destination = path.resolve(nativeRoot, ...segments);
    assertInside(nativeRoot, destination, `tar entry ${fullName}`);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o755 });
    const mode = (parseTarOctal(header, 100, 8, 'mode') & 0o111) === 0 ? 0o644 : 0o755;
    fs.writeFileSync(destination, tar.subarray(dataStart, dataEnd), { mode, flag: 'wx' });
    extracted += 1;
  }
  if (extracted === 0) throw fail('archive contained no native payload');
  for (const binary of ['initdb', 'pg_ctl', 'postgres']) {
    const stat = fs.lstatSync(path.join(nativeRoot, 'bin', binary));
    if (!stat.isFile()) throw fail(`archive payload is missing the ${binary} binary`);
  }
  for (const { link, target } of NATIVE_LINKS) {
    const linkPath = path.resolve(nativeRoot, ...link.split('/'));
    assertInside(nativeRoot, linkPath, `native link ${link}`);
    const targetPath = path.resolve(path.dirname(linkPath), target);
    assertInside(nativeRoot, targetPath, `native link target ${link}`);
    const targetStat = fs.lstatSync(targetPath);
    if (!targetStat.isFile()) {
      throw fail(`native link target ${target} for ${link} is not a regular file`);
    }
    if (fs.existsSync(linkPath)) throw fail(`native link path ${link} already exists`);
    fs.symlinkSync(path.relative(path.dirname(linkPath), targetPath), linkPath);
  }
  return { nativeRoot, extracted };
}

function prepareNativePayload(archive, rootBase, expectedIntegrity = POSTGRES_ARCHIVE_INTEGRITY) {
  verifyArchiveIntegrity(archive, expectedIntegrity);
  fs.mkdirSync(rootBase, { recursive: true });
  const dir = fs.mkdtempSync(path.join(rootBase, 'uts-private-postgres-'));
  fs.chmodSync(dir, 0o700);
  try {
    const { nativeRoot } = extractNativePayload(archive, dir);
    return { dir, nativeRoot };
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function assertPortFree(port) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const server = net.createServer();
  server.once('error', error => {
    if (error.code === 'EADDRINUSE') {
      reject(fail(`port ${port} is already in use`));
      return;
    }
    reject(error);
  });
  server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
    server.close(error => (error ? reject(error) : resolve()));
  });
  return promise;
}

function runBinary(binary, args, options) {
  const result = spawnSync(binary, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  return result;
}

function appendPostgresConfig(dataDir, { port, socketDir, dynamicSharedMemoryType }) {
  const lines = [
    `listen_addresses = '127.0.0.1'`,
    `port = ${port}`,
    `max_connections = ${PRIVATE_POSTGRES_MAX_CONNECTIONS}`,
    `unix_socket_directories = '${socketDir.replaceAll("'", "''")}'`,
    `password_encryption = 'scram-sha-256'`,
    `fsync = off`,
    `synchronous_commit = off`,
    `full_page_writes = off`,
    `autovacuum = off`,
  ];
  if (dynamicSharedMemoryType !== undefined) {
    lines.push(`dynamic_shared_memory_type = '${dynamicSharedMemoryType}'`);
  }
  fs.appendFileSync(
    path.join(dataDir, 'postgresql.conf'),
    `\n# Kilo private CI postgres\n${lines.join('\n')}\n`
  );
}

function smallDevShm() {
  try {
    const stats = fs.statfsSync('/dev/shm');
    const bytes = Number(stats.bsize) * Number(stats.blocks);
    return bytes < 512 * 1024 * 1024;
  } catch {
    return true;
  }
}

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function isWithin(target, dir) {
  return target === dir || target.startsWith(dir + path.sep);
}

// List live processes that still reference the private directory, whether through a
// command-line argument, the inherited environment, or their working directory. A pg_ctl start
// that times out can leave a postmaster with no postmaster.pid, so confirmation never relies on
// that file. Zombies have no command line and no readable working directory, so they do not
// match and cannot block teardown.
function isGoneProcError(error) {
  return error?.code === 'ENOENT' || error?.code === 'ESRCH';
}

function processesUsingDirectory(dir, procRoot = '/proc') {
  let entries;
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return { processes: [], unreadable: true };
  }
  const found = [];
  let unreadable = false;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (processEntryUnreadable(pid, procRoot)) unreadable = true;
    if (pid === process.pid || !isLiveProcess(pid, procRoot)) continue;
    const procDir = path.join(procRoot, String(pid));
    let matched = false;
    try {
      const args = fs.readFileSync(path.join(procDir, 'cmdline'), 'utf8').split('\0');
      matched = args.some(arg => arg !== '' && isWithin(arg, dir));
    } catch (error) {
      if (!isGoneProcError(error)) unreadable = true;
    }
    if (!matched) {
      try {
        const cwd = fs.readlinkSync(path.join(procDir, 'cwd'));
        matched = isWithin(cwd, dir);
      } catch (error) {
        if (!isGoneProcError(error)) unreadable = true;
      }
    }
    if (!matched) {
      try {
        const env = fs.readFileSync(path.join(procDir, 'environ'), 'utf8').split('\0');
        matched = env.some(
          entry => entry.startsWith('LD_LIBRARY_PATH=') && isWithin(entry.slice(16), dir)
        );
      } catch (error) {
        if (!isGoneProcError(error)) unreadable = true;
      }
    }
    if (matched) found.push(pid);
  }
  return { processes: found, unreadable };
}

function postmasterPid(dataDir) {
  try {
    const firstLine = fs
      .readFileSync(path.join(dataDir, 'postmaster.pid'), 'utf8')
      .split('\n')[0]
      .trim();
    if (!/^[1-9]\d*$/.test(firstLine)) return undefined;
    return Number(firstLine);
  } catch {
    return undefined;
  }
}

function remainingProcessesUsingDirectory(session, procRoot) {
  const scan = processesUsingDirectory(session.dir, procRoot);
  if (scan.processes.length > 0 || !scan.unreadable) return scan.processes;
  const pid = postmasterPid(session.dataDir);
  return pid !== undefined && isLiveProcess(pid, procRoot) ? [pid] : [];
}

async function waitForNoProcesses(readRemaining, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = readRemaining();
    if (remaining.length === 0 || Date.now() >= deadline) return remaining;
    await delay(50);
  }
}

function signalProcesses(pids, signal) {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // The process exited between the scan and the signal.
    }
  }
}

export async function stopPrivatePostgres(
  session,
  { termTimeoutMs = 10_000, quitTimeoutMs = 30_000, procRoot = '/proc' } = {}
) {
  const errors = [];
  const readRemaining = () => remainingProcessesUsingDirectory(session, procRoot);
  const binaryEnv = session.binaryEnv ?? process.env;
  const binDir = session.binDir ?? path.join(session.dir, 'native', 'bin');
  const pgCtl = path.join(binDir, 'pg_ctl');
  const pidFile = path.join(session.dataDir, 'postmaster.pid');
  if (fs.existsSync(pidFile)) {
    for (const { mode, timeout } of [
      { mode: 'fast', timeout: '60' },
      { mode: 'immediate', timeout: '30' },
    ]) {
      if (!fs.existsSync(pidFile)) break;
      const stop = runBinary(
        pgCtl,
        ['-D', session.dataDir, '-m', mode, '-w', '-t', timeout, 'stop'],
        { env: binaryEnv }
      );
      if (stop.status === 0) break;
    }
  }
  let remaining = readRemaining();
  if (remaining.length > 0) {
    signalProcesses(remaining, 'SIGTERM');
    remaining = await waitForNoProcesses(readRemaining, termTimeoutMs);
  }
  if (remaining.length > 0) {
    signalProcesses(remaining, 'SIGQUIT');
    remaining = await waitForNoProcesses(readRemaining, quitTimeoutMs);
  }
  if (remaining.length > 0) {
    errors.push(
      new Error(
        `postmaster processes still running for ${session.dir}: ${remaining.join(', ')}; keeping ${session.dir}`
      )
    );
  }
  if (errors.length === 0) {
    try {
      fs.rmSync(session.dir, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
    if (fs.existsSync(session.dir)) {
      errors.push(new Error(`private directory ${session.dir} still exists after teardown`));
    }
  }
  if (errors.length > 0) {
    throw new Error(`private postgres teardown failed: ${errors.map(e => e.message).join('; ')}`);
  }
}

export async function startPrivatePostgres(options = {}) {
  const port = options.port ?? PRIVATE_POSTGRES_PORT;
  const rootBase = options.rootBase ?? process.env.RUNNER_TEMP ?? os.tmpdir();
  const log = options.log ?? (line => process.stderr.write(`[private-postgres] ${line}\n`));
  const fetchArchive = options.fetchArchive ?? (() => downloadArchive(log));
  const expectedIntegrity = options.expectedIntegrity ?? POSTGRES_ARCHIVE_INTEGRITY;
  const startTimeoutSeconds = options.startTimeoutSeconds ?? 60;
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw fail(`unsupported platform ${process.platform}/${process.arch}; expected linux/x64`);
  }
  let session;
  try {
    await assertPortFree(port);

    const fetchStart = Date.now();
    const archive = await fetchArchive();
    const fetchMs = Date.now() - fetchStart;

    const extractStart = Date.now();
    const { dir, nativeRoot } = prepareNativePayload(archive, rootBase, expectedIntegrity);
    const extractMs = Date.now() - extractStart;

    const dataDir = path.join(dir, 'data');
    const socketDir = path.join(dir, 'socket');
    const logPath = path.join(dir, 'postgres.log');
    const pwPath = path.join(dir, 'pwfile');
    const binDir = path.join(nativeRoot, 'bin');
    const libDir = path.join(nativeRoot, 'lib');
    const binaryEnv = { ...process.env, LD_LIBRARY_PATH: libDir };
    const password = randomBytes(24).toString('base64url');
    session = {
      dir,
      dataDir,
      port,
      user: PRIVATE_POSTGRES_USER,
      password,
      binDir,
      libDir,
      logPath,
      binaryEnv,
    };

    fs.mkdirSync(socketDir, { mode: 0o700 });
    fs.chmodSync(socketDir, 0o700);
    fs.writeFileSync(logPath, '', { mode: 0o600 });
    fs.chmodSync(logPath, 0o600);
    fs.writeFileSync(pwPath, password, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(pwPath, 0o600);

    const initStart = Date.now();
    try {
      const init = runBinary(
        path.join(binDir, 'initdb'),
        [
          '-D',
          dataDir,
          '-U',
          PRIVATE_POSTGRES_USER,
          '--pwfile',
          pwPath,
          '--auth-host=scram-sha-256',
          '--auth-local=scram-sha-256',
          '--encoding=UTF8',
          // The postgres:17.12 service container initializes with en_US.utf8,
          // which the warm runner image does not ship. ICU en-US matches its
          // text collation without requiring the libc locale, and ICU is built
          // into the archive's native payload.
          '--locale=C.UTF-8',
          '--locale-provider=icu',
          '--icu-locale=en-US',
        ],
        { env: binaryEnv }
      );
      if (init.status !== 0) {
        throw fail(`initdb failed (exit ${init.status}): ${(init.stderr || init.stdout).trim()}`);
      }
    } finally {
      fs.rmSync(pwPath, { force: true });
    }
    const dsm = smallDevShm() ? 'mmap' : undefined;
    appendPostgresConfig(dataDir, { port, socketDir, dynamicSharedMemoryType: dsm });
    const initdbMs = Date.now() - initStart;

    const startStart = Date.now();
    const start = runBinary(
      path.join(binDir, 'pg_ctl'),
      ['-D', dataDir, '-l', logPath, '-w', '-t', String(startTimeoutSeconds), 'start'],
      { env: binaryEnv }
    );
    if (start.status !== 0) {
      const logText = `${readIfExists(logPath)}\n${start.stderr ?? ''}`;
      if (/could not bind|address already in use/i.test(logText)) {
        throw fail(`port ${port} is already in use`);
      }
      throw fail(`pg_ctl start failed (exit ${start.status}): ${logText.trim()}`);
    }
    const startMs = Date.now() - startStart;

    const timings = { fetchMs, extractMs, initdbMs, startMs };
    log(`fetched ${POSTGRES_VERSION} archive in ${fetchMs}ms`);
    log(`verified and extracted native payload in ${extractMs}ms`);
    log(`initdb in ${initdbMs}ms`);
    log(`pg_ctl start in ${startMs}ms (dynamic_shared_memory_type ${dsm ?? 'default'})`);
    return {
      ...session,
      timings,
      async stop() {
        await stopPrivatePostgres(session);
      },
    };
  } catch (error) {
    if (session !== undefined) {
      try {
        await stopPrivatePostgres(session);
      } catch (cleanupError) {
        log(cleanupError.message);
      }
    }
    throw error;
  }
}
