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
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import {
  formatOption,
  integerOption,
  parseCommandArgs,
  parseQueryArgs,
  stringifyForDisplay,
} from './kilo-read/args.mjs';
import { ANALYTICS_ENGINE_COMMANDS } from './kilo-read/analytics-engine.mjs';
import { AXIOM_COMMANDS } from './kilo-read/axiom.mjs';
import { POSTHOG_COMMANDS } from './kilo-read/posthog.mjs';
import { R2_COMMANDS } from './kilo-read/r2.mjs';
import { PYLON_COMMANDS } from './kilo-read/pylon.mjs';
import { SENTRY_COMMANDS } from './kilo-read/sentry.mjs';
import internalReadProxyCliContract from '../packages/sts-contracts/src/internal-read-proxy-cli.json' with { type: 'json' };

const DEFAULT_ORIGIN = 'https://internal-read-proxy.kiloapps.io';
const ALLOWED_HTTPS_ORIGINS = new Set([DEFAULT_ORIGIN]);
const LOCAL_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
// Mirrors `INTERNAL_READ_PROXY_KNOWN_SERVICES` in `packages/sts-contracts`.
export const SUPPORTED_SERVICES = [
  'db',
  'axiom',
  'sentry',
  'r2',
  'analytics-engine',
  'billing',
  'posthog',
  'pylon',
  'perf-profile',
];
export const TOKEN_PATTERN = new RegExp(
  `^kilo_irp_(${SUPPORTED_SERVICES.join('|')})_[A-Za-z0-9_-]{43}$`
);

export function validateService(service) {
  if (!SUPPORTED_SERVICES.includes(service)) {
    throw new Error(
      `Unsupported service "${service}". Supported services: ${SUPPORTED_SERVICES.join(', ')}.`
    );
  }
  return service;
}

/**
 * The environment variables a service's token is read from, most specific first:
 * `KILO_READ_<SERVICE>_TOKEN` (`KILO_READ_LOCAL_<SERVICE>_TOKEN` for loopback origins). `db`
 * predates per-service tokens, so `KILO_READ_TOKEN` / `KILO_READ_LOCAL_TOKEN` still serve it.
 */
export function tokenEnvVars(service, scope = 'prod') {
  const prefix = scope === 'local' ? 'KILO_READ_LOCAL' : 'KILO_READ';
  const suffix = validateService(service).toUpperCase().replaceAll('-', '_');
  const vars = [`${prefix}_${suffix}_TOKEN`];
  if (service === 'db') vars.push(`${prefix}_TOKEN`);
  return vars;
}

/** Refuses any token that is not a well-formed `kilo_irp_<service>_` token for `service`. */
function assertTokenForService(token, service, source) {
  if (token.startsWith(`kilo_irp_${service}_`) && TOKEN_PATTERN.test(token)) return token;
  const other = SUPPORTED_SERVICES.find(candidate => token.startsWith(`kilo_irp_${candidate}_`));
  if (other !== undefined && other !== service) {
    throw new Error(
      `${source} holds a "${other}" token, but this command needs a "${service}" token. Run "node scripts/kilo-read.mjs login --service ${service}".`
    );
  }
  throw new Error(`${source} does not hold a valid kilo_irp_${service}_<token> token.`);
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

/** Filesystem-safe label for one canonical loopback origin (`127.0.0.1:8828`, `localhost:3000`). */
function localOriginLabel(canonicalOrigin) {
  const url = new URL(canonicalOrigin);
  return `${url.hostname.replace(/[^A-Za-z0-9.-]+/g, '-')}${url.port ? `-${url.port}` : ''}`;
}

function configPath(service, scope = 'prod', canonicalOrigin = DEFAULT_ORIGIN) {
  const safeService = validateService(service);
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  // Saved loopback credentials are keyed by canonical origin: two listeners on different ports
  // never share a credential slot, so a key saved for one listener is not forwarded to another.
  const suffix =
    scope === 'local' ? `${safeService}.local-${localOriginLabel(canonicalOrigin)}` : safeService;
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
  const { scope, origin: canonicalOrigin } = validateOrigin(origin);
  // Keep production and local loopback environment overrides strictly isolated so an exported
  // production KILO_READ_TOKEN is never sent to a loopback listener.
  for (const envVar of tokenEnvVars(safeService, scope)) {
    const fromEnv = (env[envVar] || '').trim();
    if (fromEnv) return assertTokenForService(fromEnv, safeService, envVar);
  }
  const file = configPath(safeService, scope, canonicalOrigin);
  if (existsSync(file)) {
    const dir = dirname(file);
    assertTrustedParentDir(dirname(dir));
    assertPrivatePath(dir, { isDir: true });
    // Open with O_NOFOLLOW | O_NONBLOCK and validate the opened descriptor to prevent TOCTOU symlink swaps or FIFO stalls.
    const noFollow = constants.O_NOFOLLOW ?? 0;
    const nonBlock = constants.O_NONBLOCK ?? 0;
    const fd = openSync(file, constants.O_RDONLY | noFollow | nonBlock);
    let stored;
    try {
      assertPrivateStat(fstatSync(fd), file, { isDir: false });
      stored = readFileSync(fd, 'utf8').trim();
    } finally {
      closeSync(fd);
    }
    return stored ? assertTokenForService(stored, safeService, file) : '';
  }
  return '';
}

export function saveToken(token, { service, origin = DEFAULT_ORIGIN } = {}) {
  const trimmedToken = token.trim();
  let safeService = service;
  if (safeService === undefined) {
    const matched = TOKEN_PATTERN.exec(trimmedToken);
    if (!matched) {
      throw new Error(
        'The pasted token does not match the expected kilo_irp_<service>_... format.'
      );
    }
    safeService = matched[1];
  } else {
    safeService = validateService(safeService);
  }
  const { scope, origin: canonicalOrigin } = validateOrigin(origin);
  const trimmed = assertTokenForService(trimmedToken, safeService, 'The pasted token');
  const file = configPath(safeService, scope, canonicalOrigin);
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
  return { file, service: safeService };
}
/**
 * Warns that a set environment variable currently overrides the saved token file.
 * Names only the variable, never its value.
 */
export function warnTokenEnvShadow(
  service,
  scope = 'prod',
  env = process.env,
  stderr = process.stderr
) {
  for (const envVar of tokenEnvVars(service, scope)) {
    if ((env[envVar] || '').trim()) {
      stderr.write(
        `Note: ${envVar} is set and currently overrides the saved token file until unset.\n`
      );
    }
  }
}

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const C0_RANGE = `${String.fromCharCode(0x00)}-${String.fromCharCode(0x1f)}`;
const C1_RANGE = `${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}`;
const ANSI_ESCAPE_RE = new RegExp(
  `${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|[@-Z\\\\-_])`,
  'g'
);
const CONTROL_CHARS_RE = new RegExp(
  `[${C0_RANGE}${C1_RANGE}\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]`,
  'g'
);
const FORMULA_TRIGGER_RE = new RegExp(`^[\\s${C0_RANGE}]*[=+\\-@]`);
export function formatCsvCell(value, { sanitize = false } = {}) {
  if (value === null || value === undefined) return '';
  // Preserve real numeric values (including negative numbers like -42) without formula prefixing.
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  let text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (sanitize) {
    text = sanitizeTerminalText(text);
  }
  // Neutralize spreadsheet formula injection (`=`, `+`, `-`, `@`, or leading tab/CR) on text cells.
  if (FORMULA_TRIGGER_RE.test(text) || text.startsWith('\t') || text.startsWith('\r')) {
    text = `'${text}`;
  }
  // Quote every text field (headers included): alternate-delimiter spreadsheet imports must
  // not split an unquoted formula-looking cell into a new column/cell.
  return `"${text.replaceAll('"', '""')}"`;
}

export function formatCsv(columns, rows, { sanitize = false } = {}) {
  const header = columns.map(c => formatCsvCell(c.name, { sanitize })).join(',');
  const body = rows.map(row => row.map(cell => formatCsvCell(cell, { sanitize })).join(','));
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
  const widths = names.map(name => Math.min(64, name.length));
  for (const row of strRows) {
    for (let i = 0; i < widths.length; i++) {
      const length = (row[i] ?? '').length;
      if (length > widths[i]) widths[i] = Math.min(64, length);
    }
  }
  const pad = (val, w) => (val.length > w ? `${val.slice(0, Math.max(1, w - 1))}…` : val.padEnd(w));
  const sep = widths.map(w => '-'.repeat(w)).join('-+-');
  const lines = [
    names.map((n, i) => pad(n, widths[i])).join(' | '),
    sep,
    ...strRows.map(r => r.map((v, i) => pad(v ?? '', widths[i])).join(' | ')),
  ];
  return lines.join('\n');
}

/**
 * Writes a tabular query body as JSON, CSV, or a table and reports a result truncated at a
 * validated row count on stderr. CSV cells are sanitized only for a TTY, where terminal escapes
 * can act; piped output stays exact.
 */
export function writeTabularResult(body, opts, stdout) {
  if (opts.format === 'json') {
    stdout.write(`${stringifyForDisplay(body, stdout)}\n`);
  } else if (opts.format === 'csv') {
    stdout.write(`${formatCsv(body.columns, body.rows, { sanitize: Boolean(stdout.isTTY) })}\n`);
  } else {
    stdout.write(`${formatTable(body.columns, body.rows)}\n`);
  }
  if (
    body.truncated === true &&
    Number.isSafeInteger(body.rowCount) &&
    Number.isSafeInteger(body.durationMs)
  ) {
    process.stderr.write(`(truncated at ${body.rowCount} rows; ${body.durationMs}ms)\n`);
  }
}

function baseOpts(origin, values) {
  return {
    // Unset unless `--service` is given: `login` infers from the token, data commands use
    // their own service, and `main` rejects a mismatched `--service`.
    service: values.service,
    format: 'table',
    origin,
    params: [],
    maxRows: undefined,
    timeoutMs: undefined,
    file: undefined,
    positional: [],
  };
}

function parseLoginArgs(args, defaultOrigin) {
  const { values, positionals, origin } = parseCommandArgs(args, defaultOrigin, {
    options: { service: { type: 'string' }, origin: { type: 'string' } },
  });
  if (positionals.length > 0) throw new Error('login takes no positional arguments.');
  return baseOpts(origin, values);
}

const PARAM_OPTION = { param: { type: 'string', short: 'p', multiple: true } };

function parseSqlArgs(args, defaultOrigin) {
  const { values, positionals, origin } = parseQueryArgs(args, defaultOrigin, {
    options: PARAM_OPTION,
  });
  return {
    ...baseOpts(origin, values),
    format: formatOption(values),
    params: values.param ?? [],
    maxRows:
      values['max-rows'] === undefined
        ? undefined
        : integerOption(values['max-rows'], 'max-rows', {
            min: internalReadProxyCliContract.bounds.db.minMaxRows,
            max: internalReadProxyCliContract.bounds.db.maxMaxRows,
          }),
    timeoutMs:
      values['timeout-ms'] === undefined
        ? undefined
        : integerOption(values['timeout-ms'], 'timeout-ms', {
            min: internalReadProxyCliContract.bounds.db.minTimeoutMs,
            max: internalReadProxyCliContract.bounds.db.maxTimeoutMs,
          }),
    file: values.file,
    positional: positionals,
  };
}

function parseExplainArgs(args, defaultOrigin) {
  const { values, positionals, origin } = parseQueryArgs(args, defaultOrigin, {
    options: PARAM_OPTION,
    omit: ['csv', 'table', 'max-rows'],
  });
  return {
    ...baseOpts(origin, values),
    format: formatOption(values),
    params: values.param ?? [],
    timeoutMs:
      values['timeout-ms'] === undefined
        ? undefined
        : integerOption(values['timeout-ms'], 'timeout-ms', {
            min: internalReadProxyCliContract.bounds.db.minTimeoutMs,
            max: internalReadProxyCliContract.bounds.db.maxTimeoutMs,
          }),
    file: values.file,
    positional: positionals,
  };
}

export function parseCliArgs(argv) {
  const args = [...argv];
  const command = args.shift();
  const origin = (process.env.KILO_READ_ORIGIN || DEFAULT_ORIGIN).replace(/\/+$/, '');
  const parse =
    command === 'login'
      ? parseLoginArgs
      : command !== undefined && Object.hasOwn(COMMANDS, command)
        ? COMMANDS[command].parseArgs
        : undefined;
  if (parse !== undefined) {
    return { command, opts: parse(args, origin) };
  }
  return { command, opts: baseOpts(origin, {}) };
}

// Local CLI memory bound on trimmed stdin/`--file` query text, matching the Worker's 64 KiB
// request-body cap (`INTERNAL_READ_PROXY_MAX_REQUEST_BODY_BYTES`). Queries near this bound can
// still exceed 64 KiB after JSON wrapping/escaping and be refused with 413 by the Worker.
const MAX_INPUT_BYTES = internalReadProxyCliContract.bounds.db.maxRequestBodyBytes;

/**
 * Streaming whitespace-trimming byte limiter: discards leading/trailing whitespace without
 * counting it against `maxBytes` and caps retained memory at O(`maxBytes`) even for arbitrarily
 * large whitespace-padded inputs.
 */
function createTrimmedInputLimiter(maxBytes, errorMessage) {
  const decoder = new StringDecoder('utf8');
  const parts = [];
  let started = false;
  let committedBytes = 0;
  let trailingWs = '';
  let trailingWsBytes = 0;
  let trailingOverflow = false;

  const pushText = text => {
    if (text.length === 0) return;
    let slice = text;
    if (!started) {
      slice = slice.trimStart();
      if (slice.length === 0) return;
      started = true;
    }
    const trimmedEndLen = slice.trimEnd().length;
    if (trimmedEndLen === 0) {
      if (!trailingOverflow) {
        const len = Buffer.byteLength(slice, 'utf8');
        if (committedBytes + trailingWsBytes + len > maxBytes) {
          trailingOverflow = true;
          trailingWs = '';
          trailingWsBytes = 0;
        } else {
          trailingWs += slice;
          trailingWsBytes += len;
        }
      }
      return;
    }
    if (trailingOverflow) {
      throw new Error(errorMessage);
    }
    const core = trimmedEndLen === slice.length ? slice : slice.slice(0, trimmedEndLen);
    const nextWs = trimmedEndLen === slice.length ? '' : slice.slice(trimmedEndLen);
    const addedBytes = trailingWsBytes + Buffer.byteLength(core, 'utf8');
    if (committedBytes + addedBytes > maxBytes) {
      throw new Error(errorMessage);
    }
    if (trailingWs.length > 0) {
      parts.push(trailingWs);
      trailingWs = '';
      trailingWsBytes = 0;
    }
    parts.push(core);
    committedBytes += addedBytes;
    if (nextWs.length > 0) {
      const nextWsBytes = Buffer.byteLength(nextWs, 'utf8');
      if (committedBytes + nextWsBytes > maxBytes) {
        trailingOverflow = true;
      } else {
        trailingWs = nextWs;
        trailingWsBytes = nextWsBytes;
      }
    }
  };

  return {
    push(chunk) {
      pushText(typeof chunk === 'string' ? chunk : decoder.write(chunk));
    },
    finish() {
      pushText(decoder.end());
      return parts.join('');
    },
  };
}

async function readStdin() {
  const limiter = createTrimmedInputLimiter(
    MAX_INPUT_BYTES,
    `Input exceeds the ${MAX_INPUT_BYTES}-byte limit.`
  );
  for await (const chunk of process.stdin) {
    limiter.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return limiter.finish();
}

/** Reads a query file, enforcing `MAX_INPUT_BYTES` on the trimmed content without loading it whole. */
function readBoundedFileText(filePath) {
  const fd = openSync(filePath, constants.O_RDONLY);
  const limiter = createTrimmedInputLimiter(
    MAX_INPUT_BYTES,
    `Input file exceeds the ${MAX_INPUT_BYTES}-byte limit: ${filePath}`
  );
  try {
    const chunk = Buffer.alloc(16 * 1024);
    while (true) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      limiter.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    return limiter.finish();
  } finally {
    closeSync(fd);
  }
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
  const { origin, scope } = validateOrigin(opts.origin);
  if (opts.service !== undefined) validateService(opts.service);
  let token = '';
  if (!process.stdin.isTTY) {
    token = (await readStdin()).trim();
  } else {
    token = await readHiddenTty(
      opts.service === undefined
        ? 'Paste internal-read-proxy token (hidden): '
        : `Paste internal-read-proxy token (${opts.service}, hidden): `
    );
  }
  const { file, service } = saveToken(token, { service: opts.service, origin });
  process.stderr.write(`Saved ${service} token for ${origin} to ${file} (mode 0600).\n`);
  warnTokenEnvShadow(service, scope);
}

/** The query text from positional arguments, `--file`, or piped stdin. */
export async function readQueryText(opts, usage) {
  let text = opts.positional.join(' ').trim();
  if (opts.file) {
    text = readBoundedFileText(opts.file).trim();
  } else if (!text && !process.stdin.isTTY) {
    text = (await readStdin()).trim();
  }
  if (!text) throw new Error(`A query is required. Usage: ${usage}`);
  return text;
}

function nonemptyText(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

function positiveRetrySeconds(value) {
  const seconds = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
}

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const responseDecoder = new TextDecoder();

async function readBoundedJson(res) {
  if (res.body === null || typeof res.body.getReader !== 'function') {
    return res.json().catch(() => ({ status: 'invalid_response' }));
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { status: 'invalid_response' };
      }
      chunks.push(value);
    }
  } catch {
    return { status: 'invalid_response' };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(responseDecoder.decode(bytes));
  } catch {
    return { status: 'invalid_response' };
  }
}

/**
 * Sends authenticated POSTs for one command: the token is the command's own service token, and
 * every request is bounded by the command's client timeout.
 */
function createProxyClient({ origin, token, timeoutMs, fetchImpl }) {
  return {
    async post(path, payload) {
      const res = await fetchImpl(`${origin}${path}`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'user-agent': 'kilo-read-cli/1.0',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = await readBoundedJson(res);
      const body = json !== null && typeof json === 'object' && !Array.isArray(json) ? json : null;
      if (!res.ok || body?.status !== 'ok') {
        const detail =
          nonemptyText(body?.message) ??
          nonemptyText(body?.reason) ??
          nonemptyText(body?.status) ??
          `HTTP ${res.status}`;
        const retryAfterSeconds =
          res.status === 429 || res.status === 503
            ? (positiveRetrySeconds(body?.retryAfterSeconds) ??
              positiveRetrySeconds(res.headers.get('retry-after')))
            : null;
        const retry = retryAfterSeconds === null ? '' : ` (retry after ${retryAfterSeconds}s)`;
        // The detail is server-controlled: strip escapes so it cannot drive the terminal.
        throw new Error(`Request failed (${res.status}): ${sanitizeTerminalText(detail)}${retry}`);
      }
      return body;
    },
  };
}

// The Worker defaults to a 15s DB timeout (23s hard DB budget) plus admission/feed/eligibility
// overhead.
function dbClientTimeoutMs(opts) {
  const timeoutMs = Number.isFinite(opts.timeoutMs)
    ? opts.timeoutMs
    : internalReadProxyCliContract.bounds.db.defaultTimeoutMs;
  return timeoutMs + 30_000;
}

function dbPayload(kind, sql, opts) {
  return {
    sql,
    ...(opts.params.length > 0 ? { params: opts.params } : {}),
    ...(kind === 'sql' && Number.isFinite(opts.maxRows) ? { maxRows: opts.maxRows } : {}),
    ...(Number.isFinite(opts.timeoutMs) ? { timeoutMs: opts.timeoutMs } : {}),
  };
}

const DB_COMMANDS = {
  sql: {
    service: 'db',
    usage: [
      'kilo-read sql "SELECT ..." [--param v ...] [--table|--json|--csv] [--max-rows N] [--timeout-ms N]',
      'kilo-read sql -f query.sql [--json|--csv]',
    ],
    clientTimeoutMs: dbClientTimeoutMs,
    parseArgs: parseSqlArgs,
    async run(opts, client, stdout, { writeTabularResult: writeResult }) {
      const sql = await readQueryText(opts, 'kilo-read sql "SELECT 1"');
      const body = await client.post(
        internalReadProxyCliContract.paths.dbQuery,
        dbPayload('sql', sql, opts)
      );
      writeResult(body, opts, stdout);
    },
  },
  explain: {
    service: 'db',
    usage: ['kilo-read explain "SELECT ..." [--param v ...] [--json]'],
    clientTimeoutMs: dbClientTimeoutMs,
    parseArgs: parseExplainArgs,
    async run(opts, client, stdout) {
      const sql = await readQueryText(opts, 'kilo-read explain "SELECT 1"');
      const body = await client.post(
        internalReadProxyCliContract.paths.dbExplain,
        dbPayload('explain', sql, opts)
      );
      stdout.write(`${stringifyForDisplay(body.plan, stdout)}\n`);
    },
  },
};

/**
 * Data-plane commands by name. Each names the service whose token it sends, its usage lines, its
 * client timeout, and `run(opts, client, stdout, helpers)`. A service adds its commands in its own
 * module, `scripts/kilo-read/<service>.mjs`, and spreads them in here with one line.
 */
export const COMMANDS = {
  ...ANALYTICS_ENGINE_COMMANDS,
  ...DB_COMMANDS,
  ...AXIOM_COMMANDS,
  ...R2_COMMANDS,
  ...SENTRY_COMMANDS,
  ...POSTHOG_COMMANDS,
  ...PYLON_COMMANDS,
};

export async function main(
  argv = process.argv.slice(2),
  fetchImpl = fetch,
  stdout = process.stdout
) {
  const { command, opts } = parseCliArgs(argv);
  if (!command || command === '-h' || command === '--help') {
    process.stderr.write(
      [
        'Usage:',
        `  kilo-read login [--service ${SUPPORTED_SERVICES.join('|')}]`,
        ...Object.values(COMMANDS).flatMap(entry => entry.usage.map(line => `  ${line}`)),
      ].join('\n') + '\n'
    );
    return;
  }
  if (command === 'login') {
    await runLogin(opts);
    return;
  }
  if (!Object.hasOwn(COMMANDS, command)) {
    throw new Error(`Unknown command "${command}". Run "kilo-read --help".`);
  }
  const entry = COMMANDS[command];
  if (opts.service !== undefined && opts.service !== entry.service) {
    throw new Error(
      `"kilo-read ${command}" queries the "${entry.service}" service; drop --service ${opts.service}.`
    );
  }
  const { origin, scope } = validateOrigin(opts.origin);
  const token = resolveToken({ service: entry.service, origin });
  if (!token) {
    throw new Error(
      `No token found for service "${entry.service}" at ${origin}. Run "node scripts/kilo-read.mjs login --service ${entry.service}" or set ${tokenEnvVars(entry.service, scope)[0]}.`
    );
  }
  const client = createProxyClient({
    origin,
    token,
    timeoutMs: entry.clientTimeoutMs(opts),
    fetchImpl,
  });
  await entry.run(opts, client, stdout, {
    formatTable,
    readQueryText,
    writeTabularResult,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
