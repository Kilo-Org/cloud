#!/usr/bin/env node
/**
 * Zero-dependency CI pacing loop for unified HTTP production operator routes
 * (`POST /api/internal/operator/<op>`).
 *
 * Holds zero database or third-party secrets and requires no `pnpm install`. Before each batch,
 * it exchanges a fresh GitHub OIDC JWT at STS for one short-lived `web:operator.read` (dry-run)
 * or `web:operator.write` (apply) token, invokes one bounded batch on `apps/web`, persists the
 * acknowledged cursor and counts to the summary file, and loops until `nextCursor === null`.
 */
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { HTTP_OPS } from './http-ops.mjs';

const DEFAULT_STS_URL = 'https://sts.kilo-sts.dev';
const DEFAULT_APP_URL = 'https://app.kilo.ai';
const DEFAULT_SUMMARY_FILE = 'operator-run-summary.json';
const MAX_RETRY_AFTER_MS = 300_000;
const REQUEST_TIMEOUT_MS = 600_000;
const OIDC_TIMEOUT_MS = 30_000;
const MAX_COUNT_KEYS = 64;
const MAX_TRACKED_CURSORS = 50_000;
const COUNT_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SAFE_REMOTE_ERROR_RE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_ERROR_BODY_BYTES = 2048;

export class HttpOperatorError extends Error {
  constructor(code, detail, { httpStatus = null, remoteError = null } = {}) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'HttpOperatorError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.remoteError = remoteError;
  }
}

function sanitize(value) {
  let out = '';
  for (const ch of String(value)) {
    const code = ch.codePointAt(0) ?? 0;
    out += code <= 0x1f || code === 0x7f ? ' ' : ch;
  }
  return out.replace(/::/g, ':').replace(/##\[/g, '#[').replace(/\s+/g, ' ').trim().slice(0, 300);
}

export function escapeMarkdown(value) {
  let out = '';
  for (const ch of String(value)) {
    const code = ch.codePointAt(0) ?? 0;
    out += code <= 0x1f || code === 0x7f ? ' ' : ch;
  }
  return out
    .replace(/::/g, ':')
    .replace(/##\[/g, '#[')
    .replace(/([\\`*_{}[\]()#+\-.!|>~])/g, '\\$1');
}

function validateOpAndMode(op, mode, lane) {
  if (!op || !Object.hasOwn(HTTP_OPS, op)) throw new HttpOperatorError('unknown_op');
  const spec = HTTP_OPS[op];
  if (mode !== 'dry-run' && mode !== 'apply') throw new HttpOperatorError('invalid_mode');
  if ((mode === 'dry-run' && lane !== 'read') || (mode === 'apply' && lane !== 'write')) {
    throw new HttpOperatorError('mode_lane_mismatch');
  }
  if (mode === 'apply' && !spec.allowApply) {
    throw new HttpOperatorError('apply_not_allowed');
  }
}

export function parseHttpLoopCli(argv) {
  const flags = {};
  const allowed = new Set([
    '--op',
    '--mode',
    '--lane',
    '--args-json',
    '--cursor',
    '--reason',
    '--sts-url',
    '--app-url',
    '--summary-file',
    '--job-deadline-ms',
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.indexOf('=');
    const name = eq === -1 ? raw : raw.slice(0, eq);
    if (!allowed.has(name)) throw new HttpOperatorError('invalid_flag', name);
    if (Object.hasOwn(flags, name)) throw new HttpOperatorError('duplicate_flag', name);
    const val = eq === -1 ? argv[++i] : raw.slice(eq + 1);
    if (val === undefined || (eq === -1 && name !== '--cursor' && val.startsWith('--'))) {
      throw new HttpOperatorError('missing_flag_value', name);
    }
    if (val === '' && name !== '--cursor') {
      throw new HttpOperatorError('missing_flag_value', name);
    }
    flags[name] = val;
  }

  const op = flags['--op'];
  const mode = flags['--mode'];
  const lane = flags['--lane'];
  validateOpAndMode(op, mode, lane);

  const reason = flags['--reason'] ?? '';
  if (reason.length === 0 || reason.length > 500 || !/^[\x20-\x7e]+$/.test(reason)) {
    throw new HttpOperatorError('invalid_reason');
  }

  let args = {};
  const rawArgs = flags['--args-json'] ?? '{}';
  try {
    const parsed = JSON.parse(rawArgs);
    if (Array.isArray(parsed) && parsed.length === 0) {
      // Accept the shared workflow's legacy `[]` default as an empty object.
      args = {};
    } else if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object');
    } else {
      args = parsed;
    }
  } catch {
    throw new HttpOperatorError('invalid_args_json');
  }

  const rawCursor = flags['--cursor'] ?? '';
  const cursor = rawCursor.length > 0 ? rawCursor : null;
  if (cursor !== null && cursor.length > 2048) throw new HttpOperatorError('invalid_cursor');

  let jobDeadlineMs = null;
  if (flags['--job-deadline-ms'] !== undefined) {
    const parsedDeadline = Number(flags['--job-deadline-ms']);
    if (!Number.isSafeInteger(parsedDeadline) || parsedDeadline <= 0) {
      throw new HttpOperatorError('invalid_job_deadline_ms');
    }
    jobDeadlineMs = parsedDeadline;
  }

  const parseOrigin = (rawUrl, code) => {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new HttpOperatorError(code);
    }
    const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
      throw new HttpOperatorError(code);
    }
    if (
      parsed.username !== '' ||
      parsed.password !== '' ||
      (parsed.pathname !== '' && parsed.pathname !== '/') ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      throw new HttpOperatorError(code);
    }
    return parsed.origin;
  };

  return {
    op,
    mode,
    lane,
    args,
    cursor,
    reason,
    jobDeadlineMs,
    stsUrl: parseOrigin(flags['--sts-url'] ?? DEFAULT_STS_URL, 'invalid_sts_url'),
    appUrl: parseOrigin(flags['--app-url'] ?? DEFAULT_APP_URL, 'invalid_app_url'),
    summaryFile: flags['--summary-file'] ?? DEFAULT_SUMMARY_FILE,
  };
}

async function readSafeRemoteErrorCode(res) {
  const contentType = res.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json') || !res.body) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ERROR_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed && typeof parsed.error === 'string' && SAFE_REMOTE_ERROR_RE.test(parsed.error)) {
      return parsed.error;
    }
  } catch {
    // Non-JSON or malformed body; ignore.
  }
  return null;
}

async function fetchJson(url, init, fetchErrorCode, parseErrorCode, context) {
  let res;
  try {
    res = await fetch(url, init);
  } catch (error) {
    const name = error instanceof Error ? error.name : 'fetch_error';
    throw new HttpOperatorError(fetchErrorCode, `${name} (${context})`);
  }
  if (!res.ok) {
    const remoteError = await readSafeRemoteErrorCode(res);
    const suffix = remoteError ? `, ${remoteError}` : '';
    throw new HttpOperatorError(fetchErrorCode, `HTTP ${res.status}${suffix} (${context})`, {
      httpStatus: res.status,
      remoteError,
    });
  }
  try {
    return await res.json();
  } catch {
    throw new HttpOperatorError(parseErrorCode, context);
  }
}

async function fetchGitHubOidcToken(
  stsUrl,
  env = process.env,
  batchNumber = 1,
  timeoutMs = OIDC_TIMEOUT_MS
) {
  const reqUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const reqToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!reqUrl || !reqToken) {
    throw new HttpOperatorError('missing_oidc_env');
  }
  const url = new URL(reqUrl);
  url.searchParams.set('audience', stsUrl);
  const body = await fetchJson(
    url,
    {
      headers: {
        Authorization: `Bearer ${reqToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    },
    'oidc_fetch_failed',
    'oidc_invalid_response',
    `batch ${batchNumber}`
  );
  if (!body || typeof body.value !== 'string' || body.value.length === 0) {
    throw new HttpOperatorError('oidc_invalid_response');
  }
  return body.value;
}

async function mintStsToken(stsUrl, oidcJwt, scope, batchNumber = 1, timeoutMs = OIDC_TIMEOUT_MS) {
  const body = await fetchJson(
    `${stsUrl}/v1/token`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${oidcJwt}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        tokens: [{ audience: 'web', scope }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    },
    'sts_mint_failed',
    'sts_invalid_response',
    `batch ${batchNumber}`
  );
  const entry = Array.isArray(body?.tokens) ? body.tokens[0] : null;
  if (
    !entry ||
    entry.status !== 'issued' ||
    entry.audience !== 'web' ||
    entry.scope !== scope ||
    typeof entry.token !== 'string' ||
    entry.token.length === 0
  ) {
    throw new HttpOperatorError('sts_token_denied');
  }
  return entry.token;
}

function validateBatchResponse(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpOperatorError('invalid_batch_response');
  }
  const { nextCursor, counts, retryAfterMs } = body;
  if (
    nextCursor !== null &&
    (typeof nextCursor !== 'string' || nextCursor.length === 0 || nextCursor.length > 2048)
  ) {
    throw new HttpOperatorError('invalid_next_cursor');
  }
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) {
    throw new HttpOperatorError('invalid_counts');
  }
  const entries = Object.entries(counts);
  if (entries.length > MAX_COUNT_KEYS) {
    throw new HttpOperatorError('invalid_counts');
  }
  const safeCounts = Object.create(null);
  for (const [k, v] of entries) {
    if (!COUNT_KEY_RE.test(k) || typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
      throw new HttpOperatorError('invalid_counts');
    }
    safeCounts[k] = v;
  }
  let waitMs = 0;
  if (retryAfterMs !== undefined) {
    if (
      typeof retryAfterMs !== 'number' ||
      !Number.isSafeInteger(retryAfterMs) ||
      retryAfterMs < 0
    ) {
      throw new HttpOperatorError('invalid_retry_after');
    }
    waitMs = Math.min(retryAfterMs, MAX_RETRY_AFTER_MS);
  }
  return { nextCursor, counts: safeCounts, retryAfterMs: waitMs };
}

export async function runHttpOperatorLoop(
  config,
  {
    env = process.env,
    sleep = delay,
    now = Date.now,
    maxTrackedCursors = MAX_TRACKED_CURSORS,
    progress,
    onProgress,
  } = {}
) {
  validateOpAndMode(config.op, config.mode, config.lane);

  const scope = config.mode === 'apply' ? 'web:operator.write' : 'web:operator.read';
  const totals = Object.create(null);
  let totalKeyCount = 0;
  let cursor = config.cursor;
  let batches = 0;
  let lastCursor = null;
  const visitedCursors = new Set(cursor !== null ? [cursor] : []);
  const deadlineMs = config.jobDeadlineMs ?? null;

  const syncProgress = () => {
    const snapshot = { batches, lastCursor, counts: { ...totals } };
    if (progress) {
      progress.batches = snapshot.batches;
      progress.lastCursor = snapshot.lastCursor;
      progress.counts = snapshot.counts;
    }
    onProgress?.(snapshot);
  };
  syncProgress();

  for (;;) {
    const budgetMs = (capMs, phase) => {
      if (deadlineMs === null) return capMs;
      const remaining = deadlineMs - now();
      if (remaining <= 0) {
        throw new HttpOperatorError('job_deadline_reached', `stopped ${phase}`);
      }
      return Math.min(capMs, remaining);
    };

    const batchNumber = batches + 1;
    const oidcTimeoutMs = budgetMs(OIDC_TIMEOUT_MS, `after batch ${batches}`);
    const oidcJwt = await fetchGitHubOidcToken(config.stsUrl, env, batchNumber, oidcTimeoutMs);
    const stsTimeoutMs = budgetMs(OIDC_TIMEOUT_MS, `before STS mint for batch ${batchNumber}`);
    const stsToken = await mintStsToken(config.stsUrl, oidcJwt, scope, batchNumber, stsTimeoutMs);
    const timeoutMs = budgetMs(REQUEST_TIMEOUT_MS, `before batch ${batchNumber}`);

    const rawBody = await fetchJson(
      `${config.appUrl}/api/internal/operator/${encodeURIComponent(config.op)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${stsToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          mode: config.mode,
          args: config.args,
          cursor,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      },
      'operator_http_error',
      'invalid_batch_response',
      `batch ${batchNumber}`
    );

    const parsed = validateBatchResponse(rawBody);
    if (parsed.nextCursor !== null && visitedCursors.has(parsed.nextCursor)) {
      throw new HttpOperatorError('stalled_cursor');
    }

    const nextTotals = Object.create(null);
    for (const [k, v] of Object.entries(totals)) nextTotals[k] = v;
    let nextKeyCount = totalKeyCount;
    for (const [k, v] of Object.entries(parsed.counts)) {
      const hasKey = Object.hasOwn(nextTotals, k);
      if (!hasKey) {
        nextKeyCount += 1;
        if (nextKeyCount > MAX_COUNT_KEYS) {
          throw new HttpOperatorError('invalid_counts');
        }
      }
      const prev = hasKey ? nextTotals[k] : 0;
      if (v > Number.MAX_SAFE_INTEGER - prev) {
        throw new HttpOperatorError('count_overflow');
      }
      nextTotals[k] = prev + v;
    }

    for (const [k, v] of Object.entries(nextTotals)) totals[k] = v;
    totalKeyCount = nextKeyCount;
    batches += 1;
    lastCursor = parsed.nextCursor;
    if (parsed.nextCursor !== null) {
      visitedCursors.add(parsed.nextCursor);
    }
    syncProgress();
    process.stdout.write(
      `prod-operator-http: batch=${batches} done=${parsed.nextCursor === null} counts=${JSON.stringify(parsed.counts)}\n`
    );

    if (parsed.nextCursor === null) break;
    if (visitedCursors.size >= maxTrackedCursors) {
      throw new HttpOperatorError('cursor_history_limit_reached', `stopped after batch ${batches}`);
    }
    cursor = parsed.nextCursor;
    if (parsed.retryAfterMs > 0) {
      if (deadlineMs !== null && now() + parsed.retryAfterMs >= deadlineMs) {
        throw new HttpOperatorError('job_deadline_reached', `stopped after batch ${batches}`);
      }
      await sleep(parsed.retryAfterMs);
    }
  }

  return {
    status: 'completed',
    op: config.op,
    mode: config.mode,
    lane: config.lane,
    scope,
    reason: config.reason,
    batches,
    lastCursor,
    counts: { ...totals },
  };
}

export function writeSummaryJson(summaryFile, summary) {
  const tmpFile = `${summaryFile}.tmp`;
  writeFileSync(tmpFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  renameSync(tmpFile, summaryFile);
}

export function writeSummary(summaryFile, summary, env = process.env) {
  writeSummaryJson(summaryFile, summary);
  if (env.GITHUB_STEP_SUMMARY) {
    const lines = [
      `### Production Operator Run (${escapeMarkdown(summary.op)})`,
      `- **Status:** ${escapeMarkdown(summary.status)}`,
      `- **Mode / Lane:** ${escapeMarkdown(summary.mode)} / ${escapeMarkdown(summary.lane)}`,
      `- **Reason:** ${escapeMarkdown(summary.reason ?? '')}`,
      `- **Batches:** ${summary.batches}`,
      `- **Counts:** \`${JSON.stringify(summary.counts)}\``,
    ];
    if (summary.errorCode) {
      const detail = [
        summary.errorCode,
        summary.httpStatus ? `HTTP ${summary.httpStatus}` : null,
        summary.remoteError ?? null,
      ]
        .filter(Boolean)
        .join(', ');
      lines.push(`- **Error:** ${escapeMarkdown(detail)}`);
    }
    lines.push('');
    appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join('\n'), 'utf8');
  }
}

async function main() {
  let config;
  try {
    config = parseHttpLoopCli(process.argv.slice(2));
  } catch (error) {
    const code = error instanceof HttpOperatorError ? error.code : 'invalid_args';
    process.stderr.write(`prod-operator-http: refused (${sanitize(code)})\n`);
    process.exit(1);
  }

  const progress = { batches: 0, lastCursor: null, counts: {} };
  const persistCheckpoint = (status, extra = {}) => {
    writeSummaryJson(config.summaryFile, {
      status,
      op: config.op,
      mode: config.mode,
      lane: config.lane,
      reason: config.reason,
      ...extra,
      batches: progress.batches,
      lastCursor: progress.lastCursor,
      counts: progress.counts,
    });
  };

  let terminated = false;
  const handleSignal = signal => {
    if (terminated) return;
    terminated = true;
    try {
      persistCheckpoint('interrupted', { errorCode: `signal_${signal.toLowerCase()}` });
    } catch {
      // Best-effort checkpoint flush on signal.
    }
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
  process.on('SIGINT', () => handleSignal('SIGINT'));

  try {
    const summary = await runHttpOperatorLoop(config, {
      progress,
      onProgress: () => persistCheckpoint('in_progress'),
    });
    writeSummary(config.summaryFile, summary);
  } catch (error) {
    const code = error instanceof HttpOperatorError ? error.code : 'unexpected_error';
    const httpStatus = error instanceof HttpOperatorError ? error.httpStatus : null;
    const remoteError = error instanceof HttpOperatorError ? error.remoteError : null;
    writeSummary(config.summaryFile, {
      status: 'failed',
      op: config.op,
      mode: config.mode,
      lane: config.lane,
      reason: config.reason,
      errorCode: code,
      ...(httpStatus !== null ? { httpStatus } : {}),
      ...(remoteError !== null ? { remoteError } : {}),
      batches: progress.batches,
      lastCursor: progress.lastCursor,
      counts: progress.counts,
    });
    const detail = [code, httpStatus !== null ? `HTTP ${httpStatus}` : null, remoteError]
      .filter(Boolean)
      .join(', ');
    process.stderr.write(`prod-operator-http: failed (${sanitize(detail)})\n`);
    process.exit(1);
  }
}

const isDirectRun =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  void main();
}
