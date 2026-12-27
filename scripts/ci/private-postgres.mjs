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
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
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
export const NATIVE_LINKS = [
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

function preflightFail(message) {
  return new Error(`private postgres preflight failed: ${message}`);
}

export function verifyArchiveIntegrity(archive, expectedIntegrity = POSTGRES_ARCHIVE_INTEGRITY) {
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

function requestArchive(url, redirects = 0) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const request = https.get(
    url,
    {
      headers: { 'user-agent': 'kilo-cloud-ci-private-postgres' },
      timeout: 120_000,
    },
    response => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        if (redirects >= 5) {
          reject(new ArchiveFetchError('archive fetch redirected too many times', false));
          return;
        }
        const next = new URL(response.headers.location, url);
        if (next.protocol !== 'https:') {
          reject(
            new ArchiveFetchError(`archive fetch redirected to non-https ${next.href}`, false)
          );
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

export function extractNativePayload(archive, rootDir) {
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

function encodeInt32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value, 0);
  return buffer;
}

function encodeMessage(type, body) {
  const header = Buffer.alloc(5);
  header.writeUInt8(type.charCodeAt(0), 0);
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

function cstring(value) {
  return Buffer.from(`${value}\0`, 'utf8');
}

function parseErrorFields(body) {
  const fields = {};
  let offset = 0;
  while (offset < body.length && body[offset] !== 0) {
    const code = String.fromCharCode(body[offset]);
    const end = body.indexOf(0, offset + 1);
    if (end === -1) break;
    fields[code] = body.subarray(offset + 1, end).toString('utf8');
    offset = end + 1;
  }
  return fields;
}

function parseDataRow(body) {
  const count = body.readInt16BE(0);
  let offset = 2;
  const values = [];
  for (let index = 0; index < count; index += 1) {
    const length = body.readInt32BE(offset);
    offset += 4;
    if (length < 0) {
      values.push(null);
      continue;
    }
    values.push(body.subarray(offset, offset + length).toString('utf8'));
    offset += length;
  }
  return values;
}

function parseScramAttributes(text) {
  const attributes = {};
  for (const part of text.split(',')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    attributes[part.slice(0, index)] = part.slice(index + 1);
  }
  return attributes;
}

function computeScramClientFinal(password, clientFirstBare, clientNonce, serverFirst) {
  const attributes = parseScramAttributes(serverFirst);
  if (
    !attributes.r ||
    !attributes.r.startsWith(clientNonce) ||
    attributes.r.length <= clientNonce.length
  ) {
    throw new Error('server SCRAM nonce does not extend the client nonce');
  }
  if (!attributes.s || !attributes.i) throw new Error('server SCRAM message is incomplete');
  const salt = Buffer.from(attributes.s, 'base64');
  const iterations = Number.parseInt(attributes.i, 10);
  if (!Number.isInteger(iterations) || iterations < 4096) {
    throw new Error(`server SCRAM iteration count is invalid: ${attributes.i}`);
  }
  const saltedPassword = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', saltedPassword).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const clientFinalWithoutProof = `c=biws,r=${attributes.r}`;
  const authMessage = `${clientFirstBare},${serverFirst},${clientFinalWithoutProof}`;
  const clientSignature = createHmac('sha256', storedKey).update(authMessage).digest();
  const proof = Buffer.alloc(clientKey.length);
  for (let index = 0; index < clientKey.length; index += 1) {
    proof[index] = clientKey[index] ^ clientSignature[index];
  }
  const serverKey = createHmac('sha256', saltedPassword).update('Server Key').digest();
  const serverSignature = createHmac('sha256', serverKey).update(authMessage).digest('base64');
  return {
    clientFinal: `${clientFinalWithoutProof},p=${proof.toString('base64')}`,
    serverSignature,
  };
}

function connectAndQuery({
  host = '127.0.0.1',
  port,
  user,
  password,
  database = 'postgres',
  timeoutMs = 15_000,
}) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const socket = net.createConnection({ host, port });
  let buffer = Buffer.alloc(0);
  let settled = false;
  let stage = 'startup';
  let authMethod = 'unknown';
  let clientNonce = '';
  let clientFirstBare = '';
  let serverSignature = '';
  const rows = [];
  const finish = (error, result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.destroy();
    if (error) reject(error);
    else resolve(result);
  };
  const timer = setTimeout(
    () => finish(new Error(`connection to ${host}:${port} timed out after ${timeoutMs}ms`)),
    timeoutMs
  );
  const sendQuery = () => {
    stage = 'query';
    socket.write(
      encodeMessage(
        'Q',
        cstring(
          "SELECT current_setting('server_version_num'), current_setting('max_connections'), current_setting('data_directory'), current_setting('password_encryption')"
        )
      )
    );
  };
  socket.on('connect', () => {
    const startup = Buffer.concat([
      encodeInt32(196608),
      cstring('user'),
      cstring(user),
      cstring('database'),
      cstring(database),
      Buffer.from([0]),
    ]);
    const message = Buffer.alloc(4 + startup.length);
    message.writeInt32BE(message.length, 0);
    startup.copy(message, 4);
    socket.write(message);
  });
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 5) {
      const type = String.fromCharCode(buffer[0]);
      const length = buffer.readInt32BE(1);
      if (length < 4) {
        finish(new Error('invalid PostgreSQL message length'));
        return;
      }
      if (buffer.length < 1 + length) break;
      const body = buffer.subarray(5, 1 + length);
      buffer = buffer.subarray(1 + length);
      try {
        if (type === 'E') {
          const fields = parseErrorFields(body);
          const error = new Error(fields.M ?? 'PostgreSQL error');
          error.code = fields.C;
          error.severity = fields.S;
          finish(error);
          return;
        }
        if (type === 'R') {
          const kind = body.readInt32BE(0);
          if (kind === 0) {
            if (stage === 'startup' && authMethod === 'unknown') authMethod = 'none';
          } else if (kind === 10) {
            const mechanisms = body.subarray(4).toString('utf8').split('\0').filter(Boolean);
            if (!mechanisms.includes('SCRAM-SHA-256')) {
              throw new Error(
                `server offered no SCRAM-SHA-256 mechanism: ${mechanisms.join(', ')}`
              );
            }
            authMethod = 'scram';
            clientNonce = randomBytes(18).toString('base64');
            clientFirstBare = `n=,r=${clientNonce}`;
            const initial = Buffer.from(`n,,${clientFirstBare}`, 'utf8');
            const saslBody = Buffer.concat([
              cstring('SCRAM-SHA-256'),
              encodeInt32(initial.length),
              initial,
            ]);
            socket.write(encodeMessage('p', saslBody));
          } else if (kind === 11) {
            const serverFirst = body.subarray(4).toString('utf8');
            const computed = computeScramClientFinal(
              password,
              clientFirstBare,
              clientNonce,
              serverFirst
            );
            serverSignature = computed.serverSignature;
            socket.write(encodeMessage('p', Buffer.from(computed.clientFinal, 'utf8')));
          } else if (kind === 12) {
            const finalAttributes = parseScramAttributes(body.subarray(4).toString('utf8'));
            if (!finalAttributes.v || finalAttributes.v !== serverSignature) {
              throw new Error('server SCRAM signature mismatch');
            }
          } else {
            throw new Error(`unsupported authentication method ${kind}`);
          }
        } else if (type === 'D') {
          rows.push(parseDataRow(body));
        } else if (type === 'Z') {
          if (stage === 'startup') {
            sendQuery();
          } else if (stage === 'query') {
            finish(null, { authMethod, rows });
            return;
          }
        }
      } catch (error) {
        finish(error);
        return;
      }
    }
  });
  socket.on('error', error => finish(error));
  socket.on('close', () => finish(new Error('connection closed before query completed')));
  return promise;
}

function assertPrivateDirectory(target, label) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    throw new Error(`${label} ${target} is unavailable: ${error.message}`);
  }
  if (!stat.isDirectory()) throw new Error(`${label} ${target} is not a directory`);
  const mode = stat.mode & 0o777;
  if (mode !== 0o700) {
    throw new Error(
      `${label} ${target} has mode ${mode.toString(8).padStart(4, '0')}, expected 0700`
    );
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`${label} ${target} is owned by uid ${stat.uid}, expected ${process.getuid()}`);
  }
}

export async function preflightPrivatePostgres({
  port,
  user = PRIVATE_POSTGRES_USER,
  password,
  rootDir,
  dataDir,
  expectedVersionNum = POSTGRES_SERVER_VERSION_NUM,
  expectedMaxConnections = PRIVATE_POSTGRES_MAX_CONNECTIONS,
}) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw preflightFail(`invalid port ${port}`);
  }
  if (typeof password !== 'string' || password === '') {
    throw preflightFail('a non-empty password is required');
  }
  try {
    if (rootDir !== undefined) assertPrivateDirectory(rootDir, 'private directory');
    if (dataDir !== undefined) {
      assertPrivateDirectory(dataDir, 'data directory');
      if (rootDir !== undefined) {
        const rootReal = fs.realpathSync(rootDir);
        const dataReal = fs.realpathSync(dataDir);
        if (dataReal !== rootReal && !dataReal.startsWith(rootReal + path.sep)) {
          throw new Error(`data directory ${dataDir} is outside the private directory ${rootDir}`);
        }
      }
    }
  } catch (error) {
    throw preflightFail(error.message);
  }

  let result;
  try {
    result = await connectAndQuery({ port, user, password });
  } catch (error) {
    const code = error.code ? `[${error.code}] ` : '';
    throw preflightFail(`authenticated query failed: ${code}${error.message}`);
  }
  const [versionRaw, maxConnectionsRaw, reportedDataDir, passwordEncryption] = result.rows[0] ?? [];
  if (Number(versionRaw) !== expectedVersionNum) {
    throw preflightFail(
      `expected PostgreSQL ${POSTGRES_VERSION} (server_version_num ${expectedVersionNum}), server reported ${versionRaw ?? 'nothing'}`
    );
  }
  if (Number(maxConnectionsRaw) !== expectedMaxConnections) {
    throw preflightFail(
      `expected max_connections ${expectedMaxConnections}, server reported ${maxConnectionsRaw ?? 'nothing'}`
    );
  }
  if (dataDir !== undefined) {
    let reportedReal;
    try {
      reportedReal = fs.realpathSync(reportedDataDir);
    } catch {
      throw preflightFail(
        `server data_directory ${reportedDataDir} is not the private directory ${dataDir}`
      );
    }
    const expectedReal = fs.realpathSync(dataDir);
    if (reportedReal !== expectedReal) {
      throw preflightFail(
        `server data_directory ${reportedReal} is not the private directory ${expectedReal}`
      );
    }
  }
  if (passwordEncryption !== 'scram-sha-256') {
    throw preflightFail(
      `password_encryption is ${passwordEncryption ?? 'unset'}, expected scram-sha-256`
    );
  }
  if (result.authMethod !== 'scram') {
    throw preflightFail(
      'server accepted a connection without SCRAM authentication (trust authentication); a wrong password must be refused'
    );
  }
  try {
    await connectAndQuery({ port, user, password: `${password}-wrong-password` });
  } catch (error) {
    if (error.code === '28P01') return;
    const code = error.code ? `[${error.code}] ` : '';
    throw preflightFail(`wrong-password probe failed unexpectedly: ${code}${error.message}`);
  }
  throw preflightFail('wrong password was accepted by the server');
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

export async function stopPrivatePostgres(session) {
  const errors = [];
  const binaryEnv = session.binaryEnv ?? process.env;
  try {
    const pidFile = path.join(session.dataDir, 'postmaster.pid');
    if (fs.existsSync(pidFile)) {
      const binDir = session.binDir ?? path.join(session.dir, 'native', 'bin');
      const pgCtl = path.join(binDir, 'pg_ctl');
      let stop = runBinary(pgCtl, ['-D', session.dataDir, '-m', 'fast', '-w', '-t', '60', 'stop'], {
        env: binaryEnv,
      });
      if (stop.status !== 0 && fs.existsSync(pidFile)) {
        stop = runBinary(
          pgCtl,
          ['-D', session.dataDir, '-m', 'immediate', '-w', '-t', '30', 'stop'],
          { env: binaryEnv }
        );
      }
      if (stop.status !== 0) {
        throw new Error(
          `pg_ctl stop failed (exit ${stop.status}): ${(stop.stderr || stop.stdout || '').trim()}`
        );
      }
    }
  } catch (error) {
    errors.push(error);
  }
  try {
    fs.rmSync(session.dir, { recursive: true, force: true });
  } catch (error) {
    errors.push(error);
  }
  if (fs.existsSync(session.dir)) {
    errors.push(new Error(`private directory ${session.dir} still exists after teardown`));
  }
  if (errors.length > 0) {
    throw new Error(`private postgres teardown failed: ${errors.map(e => e.message).join('; ')}`);
  }
}

export async function startPrivatePostgres(options = {}) {
  const port = options.port ?? PRIVATE_POSTGRES_PORT;
  const rootBase = options.rootBase ?? process.env.RUNNER_TEMP ?? os.tmpdir();
  const log = options.log ?? (line => process.stderr.write(`[private-postgres] ${line}\n`));
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw fail(`unsupported platform ${process.platform}/${process.arch}; expected linux/x64`);
  }
  let dir;
  let session;
  try {
    fs.mkdirSync(rootBase, { recursive: true });
    dir = fs.mkdtempSync(path.join(rootBase, 'uts-private-postgres-'));
    fs.chmodSync(dir, 0o700);
    await assertPortFree(port);

    const fetchStart = Date.now();
    const archive = await downloadArchive(log);
    const fetchMs = Date.now() - fetchStart;

    verifyArchiveIntegrity(archive);

    const extractStart = Date.now();
    const { nativeRoot } = extractNativePayload(archive, dir);
    const extractMs = Date.now() - extractStart;

    const dataDir = path.join(dir, 'data');
    const socketDir = path.join(dir, 'socket');
    const logPath = path.join(dir, 'postgres.log');
    const pwPath = path.join(dir, 'pwfile');
    const binDir = path.join(nativeRoot, 'bin');
    const libDir = path.join(nativeRoot, 'lib');
    const binaryEnv = { ...process.env, LD_LIBRARY_PATH: libDir };
    fs.mkdirSync(socketDir, { mode: 0o700 });
    fs.chmodSync(socketDir, 0o700);
    fs.writeFileSync(logPath, '', { mode: 0o600 });
    fs.chmodSync(logPath, 0o600);
    const password = randomBytes(24).toString('base64url');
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
          // which the warm runner image does not ship. ICU en-US with shifted
          // alternate handling ignores punctuation at the primary level like
          // glibc's en_US.utf8 collation, and ICU is built into the archive.
          '--locale=C.UTF-8',
          '--locale-provider=icu',
          '--icu-locale=en-US-u-ka-shifted',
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
      ['-D', dataDir, '-l', logPath, '-w', '-t', '60', 'start'],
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
    session = {
      dir,
      dataDir,
      port,
      user: PRIVATE_POSTGRES_USER,
      password,
      binDir,
      libDir,
      binaryEnv,
    };

    const readinessStart = Date.now();
    const deadline = readinessStart + 30_000;
    for (;;) {
      try {
        await connectAndQuery({ port, user: PRIVATE_POSTGRES_USER, password });
        break;
      } catch (error) {
        if (Date.now() >= deadline) {
          throw fail(`server did not answer an authenticated query in time: ${error.message}`);
        }
        await delay(100);
      }
    }
    const readinessMs = Date.now() - readinessStart;

    const preflightStart = Date.now();
    await preflightPrivatePostgres({
      port,
      user: PRIVATE_POSTGRES_USER,
      password,
      rootDir: dir,
      dataDir,
    });
    const preflightMs = Date.now() - preflightStart;

    const timings = { fetchMs, extractMs, initdbMs, startMs, readinessMs, preflightMs };
    log(`fetched ${POSTGRES_VERSION} archive in ${fetchMs}ms`);
    log(`extracted native payload in ${extractMs}ms`);
    log(`initdb in ${initdbMs}ms`);
    log(`pg_ctl start in ${startMs}ms (dynamic_shared_memory_type ${dsm ?? 'default'})`);
    log(`authenticated readiness in ${readinessMs}ms`);
    log(`preflight in ${preflightMs}ms`);
    return {
      dir,
      dataDir,
      port,
      user: PRIVATE_POSTGRES_USER,
      password,
      binDir,
      libDir,
      logPath,
      binaryEnv,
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
    } else if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    throw error;
  }
}

function parseFlags(args) {
  const flags = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('--')) throw new Error(`unexpected argument ${arg}`);
    const key = arg.slice(2);
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`missing value for --${key}`);
    }
    flags[key] = value;
    index += 1;
  }
  return flags;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'preflight') {
    const flags = parseFlags(rest);
    if (!flags.port || !flags.password) {
      throw new Error('preflight requires --port and --password');
    }
    await preflightPrivatePostgres({
      port: Number(flags.port),
      user: flags.user ?? PRIVATE_POSTGRES_USER,
      password: flags.password,
      rootDir: flags.root,
      dataDir: flags['data-directory'],
      expectedVersionNum: flags['expected-version']
        ? Number(flags['expected-version'])
        : POSTGRES_SERVER_VERSION_NUM,
      expectedMaxConnections: flags['expected-max-connections']
        ? Number(flags['expected-max-connections'])
        : PRIVATE_POSTGRES_MAX_CONNECTIONS,
    });
    console.log('preflight ok');
    return;
  }
  if (command === 'version') {
    console.log(POSTGRES_VERSION);
    return;
  }
  console.error(
    'usage: node scripts/ci/private-postgres.mjs preflight --port <port> --password <password> [--user <user>] [--root <dir>] [--data-directory <dir>] [--expected-version <num>] [--expected-max-connections <count>]'
  );
  process.exitCode = 2;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
