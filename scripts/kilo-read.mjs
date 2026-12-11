#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_ORIGIN = 'https://internal-read-proxy.kiloapps.io';
const ALLOWED_HTTPS_ORIGINS = new Set([DEFAULT_ORIGIN]);
const LOCAL_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const SUPPORTED_SERVICES = new Set(['db']);
const TOKEN_PATTERN = /^kilo_irp_[a-z0-9-]+_[A-Za-z0-9_-]{43,}$/;

export function validateService(service) {
  if (!SUPPORTED_SERVICES.has(service)) {
    throw new Error(
      `Unsupported service "${service}". Supported services: ${[...SUPPORTED_SERVICES].join(', ')}.`
    );
  }
  return service;
}

export function validateOrigin(rawOrigin) {
  let parsed;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new Error(`Invalid origin URL: ${rawOrigin}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Origin must not include credentials, query, or fragment.');
  }
  const canonical = parsed.origin;
  if (parsed.protocol === 'https:' && ALLOWED_HTTPS_ORIGINS.has(canonical)) {
    return { origin: canonical, scope: 'prod' };
  }
  if (parsed.protocol === 'http:' && LOCAL_LOOPBACK_HOSTS.has(parsed.hostname)) {
    return { origin: canonical, scope: 'local' };
  }
  throw new Error(
    `Refusing to send read-proxy credentials to untrusted origin "${canonical}". Allowed: ${DEFAULT_ORIGIN} or loopback http://127.0.0.1 / http://localhost.`
  );
}

function configPath(service, scope = 'prod') {
  const safeService = validateService(service);
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const suffix = scope === 'local' ? `${safeService}.local` : safeService;
  return join(base, 'kilo-read', `token-${suffix}`);
}

function assertTrustedParentDir(parentDir) {
  const st = lstatSync(parentDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing untrusted credential parent directory: ${parentDir}`);
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`Refusing credential parent owned by another user: ${parentDir}`);
  }
  const isSticky = (st.mode & 0o1000) !== 0;
  const isOtherWritable = (st.mode & 0o002) !== 0;
  const isGroupWritable = (st.mode & 0o020) !== 0;
  if ((isOtherWritable || isGroupWritable) && !isSticky) {
    throw new Error(
      `Refusing group/world-writable non-sticky credential parent (${(st.mode & 0o777).toString(8)}): ${parentDir}`
    );
  }
}

function assertPrivateStat(st, targetPath, { isDir }) {
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink credential path: ${targetPath}`);
  }
  if (isDir && !st.isDirectory()) {
    throw new Error(`Expected directory at ${targetPath}`);
  }
  if (!isDir && !st.isFile()) {
    throw new Error(`Expected regular file at ${targetPath}`);
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`Refusing credential path owned by another user: ${targetPath}`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error(
      `Refusing credential path with group/world permissions (${(st.mode & 0o777).toString(8)}): ${targetPath}`
    );
  }
}

function assertPrivatePath(targetPath, { isDir }) {
  assertPrivateStat(lstatSync(targetPath), targetPath, { isDir });
}

export function resolveToken({ service = 'db', origin = DEFAULT_ORIGIN, env = process.env } = {}) {
  const safeService = validateService(service);
  const { scope } = validateOrigin(origin);
  // Keep production and local loopback environment overrides strictly isolated so an exported
  // production KILO_READ_TOKEN is never sent to a loopback listener.
  const envVar = scope === 'local' ? 'KILO_READ_LOCAL_TOKEN' : 'KILO_READ_TOKEN';
  const fromEnv = (env[envVar] || '').trim();
  if (fromEnv) return fromEnv;
  const file = configPath(safeService, scope);
  if (existsSync(file)) {
    const dir = dirname(file);
    assertTrustedParentDir(dirname(dir));
    assertPrivatePath(dir, { isDir: true });
    // Open with O_NOFOLLOW | O_NONBLOCK and validate the opened descriptor to prevent TOCTOU symlink swaps or FIFO stalls.
    const noFollow = constants.O_NOFOLLOW ?? 0;
    const nonBlock = constants.O_NONBLOCK ?? 0;
    const fd = openSync(file, constants.O_RDONLY | noFollow | nonBlock);
    try {
      assertPrivateStat(fstatSync(fd), file, { isDir: false });
      return readFileSync(fd, 'utf8').trim();
    } finally {
      closeSync(fd);
    }
  }
  return '';
}

export function saveToken(token, { service = 'db', origin = DEFAULT_ORIGIN } = {}) {
  const safeService = validateService(service);
  const { scope } = validateOrigin(origin);
  const trimmed = token.trim();
  if (!TOKEN_PATTERN.test(trimmed)) {
    throw new Error('Invalid token format. Expected kilo_irp_<service>_<token>.');
  }
  const file = configPath(safeService, scope);
  const dir = dirname(file);
  const parent = dirname(dir);
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
  }
  assertTrustedParentDir(parent);
  if (existsSync(dir)) {
    // Reject symlinks, wrong owners, or loose permissions BEFORE modifying anything on disk.
    assertPrivatePath(dir, { isDir: true });
  } else {
    mkdirSync(dir, { mode: 0o700 });
    assertPrivatePath(dir, { isDir: true });
  }
  if (existsSync(file) && lstatSync(file).isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlink: ${file}`);
  }
  const tmpFile = join(dir, `.token-${safeService}-${randomBytes(8).toString('hex')}.tmp`);
  const fd = openSync(tmpFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeSync(fd, `${trimmed}\n`, 0, 'utf8');
  } catch (err) {
    closeSync(fd);
    try {
      unlinkSync(tmpFile);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  closeSync(fd);
  renameSync(tmpFile, file);
  return file;
}
const ANSI_ESCAPE_RE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const FORMULA_TRIGGER_RE = /^[\s\u0000-\u001f]*[=+\-@]/;

export function formatCsvCell(value) {
  if (value === null || value === undefined) return '';
  // Preserve real numeric values (including negative numbers like -42) without formula prefixing.
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  let text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  // Neutralize spreadsheet formula injection (`=`, `+`, `-`, `@`, or leading tab/CR) on text cells.
  if (FORMULA_TRIGGER_RE.test(text) || text.startsWith('\t') || text.startsWith('\r')) {
    text = `'${text}`;
  }
  if (/[",\n\r]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export function formatCsv(columns, rows) {
  const header = columns.map(c => formatCsvCell(c.name)).join(',');
  const body = rows.map(row => row.map(formatCsvCell).join(','));
  return [header, ...body].join('\n');
}

function sanitizeTerminalText(raw) {
  return raw.replace(ANSI_ESCAPE_RE, '').replace(CONTROL_CHARS_RE, ' ');
}

export function formatTable(columns, rows) {
  const names = columns.map(c => sanitizeTerminalText(String(c.name)));
  const strRows = rows.map(r =>
    r.map(v =>
      v === null || v === undefined
        ? 'NULL'
        : sanitizeTerminalText(typeof v === 'object' ? JSON.stringify(v) : String(v))
    )
  );
  const widths = names.map((name, i) =>
    Math.min(64, Math.max(name.length, ...strRows.map(r => (r[i] ?? '').length)))
  );
  const pad = (val, w) => (val.length > w ? `${val.slice(0, Math.max(1, w - 1))}…` : val.padEnd(w));
  const sep = widths.map(w => '-'.repeat(w)).join('-+-');
  const lines = [
    names.map((n, i) => pad(n, widths[i])).join(' | '),
    sep,
    ...strRows.map(r => r.map((v, i) => pad(v ?? '', widths[i])).join(' | ')),
  ];
  return lines.join('\n');
}

export function parseCliArgs(argv) {
  const args = [...argv];
  const command = args.shift();
  const opts = {
    service: 'db',
    format: 'table',
    origin: (process.env.KILO_READ_ORIGIN || DEFAULT_ORIGIN).replace(/\/+$/, ''),
    params: [],
    maxRows: undefined,
    timeoutMs: undefined,
    file: undefined,
    sqlParts: [],
  };
  while (args.length > 0) {
    const arg = args.shift();
    if (arg === '--service') opts.service = args.shift() ?? 'db';
    else if (arg === '--json') opts.format = 'json';
    else if (arg === '--csv') opts.format = 'csv';
    else if (arg === '--table') opts.format = 'table';
    else if (arg === '--origin') opts.origin = (args.shift() ?? DEFAULT_ORIGIN).replace(/\/+$/, '');
    else if (arg === '--param' || arg === '-p') opts.params.push(args.shift() ?? '');
    else if (arg === '--max-rows') opts.maxRows = Number(args.shift());
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(args.shift());
    else if (arg === '-f' || arg === '--file') opts.file = args.shift();
    else opts.sqlParts.push(arg);
  }
  return { command, opts };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function readHiddenTty(promptText) {
  process.stderr.write(promptText);
  return await new Promise((resolveInput, rejectInput) => {
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    let buf = '';
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.off('error', onError);
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
    };
    const onError = err => {
      cleanup();
      rejectInput(err);
    };
    const onData = chunk => {
      const str = chunk.toString('utf8');
      for (const ch of str) {
        if (ch === '\u0003') {
          cleanup();
          process.stderr.write('\n');
          rejectInput(new Error('Aborted'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stderr.write('\n');
          resolveInput(buf.trim());
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          buf = buf.slice(0, -1);
        } else {
          buf += ch;
        }
      }
    };
    if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
      stdin.setRawMode(true);
    }
    stdin.resume();
    stdin.on('data', onData);
    stdin.on('error', onError);
  });
}

async function runLogin(opts) {
  const { origin } = validateOrigin(opts.origin);
  let token = '';
  if (!process.stdin.isTTY) {
    token = (await readStdin()).trim();
  } else {
    token = await readHiddenTty(`Paste internal-read-proxy token (${opts.service}, hidden): `);
  }
  const saved = saveToken(token, { service: opts.service, origin });
  process.stderr.write(`Saved ${opts.service} token for ${origin} to ${saved} (mode 0600).\n`);
}

async function runQuery(kind, opts, fetchImpl = fetch) {
  const { origin, scope } = validateOrigin(opts.origin);
  const token = resolveToken({ service: opts.service, origin });
  if (!token) {
    const envVar = scope === 'local' ? 'KILO_READ_LOCAL_TOKEN' : 'KILO_READ_TOKEN';
    throw new Error(
      `No token found for service "${opts.service}" at ${origin}. Run "kilo-read login --service ${opts.service}" or set ${envVar}.`
    );
  }
  let sql = opts.sqlParts.join(' ').trim();
  if (opts.file) {
    sql = readFileSync(opts.file, 'utf8').trim();
  } else if (!sql && !process.stdin.isTTY) {
    sql = (await readStdin()).trim();
  }
  if (!sql) {
    throw new Error(`SQL query is required. Usage: kilo-read ${kind} "SELECT 1"`);
  }

  const path = kind === 'explain' ? '/v1/db/explain' : '/v1/db/query';
  const payload = {
    sql,
    ...(opts.params.length > 0 ? { params: opts.params } : {}),
    ...(kind === 'sql' && Number.isFinite(opts.maxRows) ? { maxRows: opts.maxRows } : {}),
    ...(Number.isFinite(opts.timeoutMs) ? { timeoutMs: opts.timeoutMs } : {}),
  };

  // Worker defaults to 15s DB timeout (23s hard DB budget) plus admission/feed/eligibility overhead.
  const clientTimeoutMs = (Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 15_000) + 30_000;
  const res = await fetchImpl(`${origin}${path}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'user-agent': 'kilo-read-cli/1.0',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(clientTimeoutMs),
  });
  const body = await res.json().catch(() => ({ status: 'invalid_response' }));
  if (!res.ok || body.status !== 'ok') {
    const detail = body.message || body.reason || body.status || `HTTP ${res.status}`;
    throw new Error(`Request failed (${res.status}): ${detail}`);
  }

  if (kind === 'explain') {
    process.stdout.write(`${JSON.stringify(body.plan, null, 2)}\n`);
    return;
  }

  if (opts.format === 'json') {
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
  } else if (opts.format === 'csv') {
    process.stdout.write(`${formatCsv(body.columns, body.rows)}\n`);
  } else {
    process.stdout.write(`${formatTable(body.columns, body.rows)}\n`);
  }
  if (body.truncated) {
    process.stderr.write(`(truncated at ${body.rowCount} rows; ${body.durationMs}ms)\n`);
  }
}

export async function main(argv = process.argv.slice(2), fetchImpl = fetch) {
  const { command, opts } = parseCliArgs(argv);
  if (!command || command === '-h' || command === '--help') {
    process.stderr.write(
      [
        'Usage:',
        '  kilo-read login [--service db]',
        '  kilo-read sql "SELECT ..." [--param v ...] [--table|--json|--csv] [--max-rows N] [--timeout-ms N]',
        '  kilo-read sql -f query.sql [--json|--csv]',
        '  kilo-read explain "SELECT ..." [--param v ...]',
      ].join('\n') + '\n'
    );
    return;
  }
  if (command === 'login') {
    await runLogin(opts);
    return;
  }
  if (command === 'sql' || command === 'explain') {
    await runQuery(command, opts, fetchImpl);
    return;
  }
  throw new Error(`Unknown command "${command}". Run "kilo-read --help".`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
