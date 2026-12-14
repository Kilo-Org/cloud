#!/usr/bin/env node
/**
 * Zero-dependency CI pacing loop for unified HTTP production operator routes
 * (`POST /api/internal/operator/<op>`).
 *
 * Holds zero database or third-party secrets and requires no `pnpm install`. Before each batch,
 * it exchanges a fresh GitHub OIDC JWT at STS for one short-lived `web:operator.read` (dry-run)
 * or `web:operator.write` (apply) token, invokes one bounded batch on `apps/web`, prints the
 * opaque cursor and counts, and loops until `nextCursor === null`.
 */
import { appendFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { HTTP_OPS } from './http-ops.mjs';

const DEFAULT_STS_URL = 'https://sts.kiloapps.io';
const DEFAULT_APP_URL = 'https://app.kilo.ai';
const DEFAULT_SUMMARY_FILE = 'operator-run-summary.json';
const MAX_RETRY_AFTER_MS = 300_000;
const REQUEST_TIMEOUT_MS = 600_000;
const OIDC_TIMEOUT_MS = 30_000;
const COUNT_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export class HttpOperatorError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'HttpOperatorError';
    this.code = code;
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
  if (!op || !Object.hasOwn(HTTP_OPS, op)) throw new HttpOperatorError('unknown_op');
  const spec = HTTP_OPS[op];

  const mode = flags['--mode'];
  if (mode !== 'dry-run' && mode !== 'apply') throw new HttpOperatorError('invalid_mode');

  const lane = flags['--lane'];
  if ((mode === 'dry-run' && lane !== 'read') || (mode === 'apply' && lane !== 'write')) {
    throw new HttpOperatorError('mode_lane_mismatch');
  }
  if (mode === 'apply' && !spec.allowApply) {
    throw new HttpOperatorError('apply_not_allowed');
  }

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
    stsUrl: parseOrigin(flags['--sts-url'] ?? DEFAULT_STS_URL, 'invalid_sts_url'),
    appUrl: parseOrigin(flags['--app-url'] ?? DEFAULT_APP_URL, 'invalid_app_url'),
    summaryFile: flags['--summary-file'] ?? DEFAULT_SUMMARY_FILE,
  };
}

async function fetchGitHubOidcToken(stsUrl, env = process.env) {
  const reqUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const reqToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!reqUrl || !reqToken) {
    throw new HttpOperatorError('missing_oidc_env');
  }
  const url = new URL(reqUrl);
  url.searchParams.set('audience', stsUrl);
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${reqToken}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(OIDC_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new HttpOperatorError('oidc_fetch_failed', `HTTP ${res.status}`);
  }
  const body = await res.json();
  if (!body || typeof body.value !== 'string' || body.value.length === 0) {
    throw new HttpOperatorError('oidc_invalid_response');
  }
  return body.value;
}

async function mintStsToken(stsUrl, oidcJwt, scope) {
  const res = await fetch(`${stsUrl}/v1/token`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${oidcJwt}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      tokens: [{ audience: 'web', scope }],
    }),
    signal: AbortSignal.timeout(OIDC_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new HttpOperatorError('sts_mint_failed', `HTTP ${res.status}`);
  }
  const body = await res.json();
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
  if (entries.length > 64) {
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
  { env = process.env, sleep = delay, progress } = {}
) {
  const scope = config.mode === 'apply' ? 'web:operator.write' : 'web:operator.read';
  const totals = Object.create(null);
  let cursor = config.cursor;
  let batches = 0;
  let lastCursor = cursor;

  const syncProgress = () => {
    if (!progress) return;
    progress.batches = batches;
    progress.lastCursor = lastCursor;
    progress.counts = { ...totals };
  };
  syncProgress();

  for (;;) {
    const oidcJwt = await fetchGitHubOidcToken(config.stsUrl, env);
    const stsToken = await mintStsToken(config.stsUrl, oidcJwt, scope);

    const res = await fetch(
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
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }
    );

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new HttpOperatorError(
        'operator_http_error',
        `HTTP ${res.status} at batch ${batches + 1}`
      );
    }

    const parsed = validateBatchResponse(await res.json());
    if (parsed.nextCursor !== null && parsed.nextCursor === cursor) {
      throw new HttpOperatorError('stalled_cursor');
    }
    batches += 1;
    for (const [k, v] of Object.entries(parsed.counts)) {
      totals[k] = (totals[k] ?? 0) + v;
    }
    lastCursor = parsed.nextCursor;
    syncProgress();
    process.stdout.write(
      `prod-operator-http: batch=${batches} done=${parsed.nextCursor === null} counts=${JSON.stringify(parsed.counts)}\n`
    );

    if (parsed.nextCursor === null) break;
    cursor = parsed.nextCursor;
    if (parsed.retryAfterMs > 0) {
      await sleep(parsed.retryAfterMs);
    }
  }

  return {
    status: 'completed',
    op: config.op,
    mode: config.mode,
    lane: config.lane,
    scope,
    reason: sanitize(config.reason),
    batches,
    lastCursor,
    counts: { ...totals },
  };
}

function writeSummary(summaryFile, summary, env = process.env) {
  writeFileSync(summaryFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  if (env.GITHUB_STEP_SUMMARY) {
    const md = [
      `### Production Operator Run (${sanitize(summary.op)})`,
      `- **Status:** ${sanitize(summary.status)}`,
      `- **Mode / Lane:** ${sanitize(summary.mode)} / ${sanitize(summary.lane)}`,
      `- **Reason:** ${sanitize(summary.reason ?? '')}`,
      `- **Batches:** ${summary.batches}`,
      `- **Counts:** \`${JSON.stringify(summary.counts)}\``,
      '',
    ].join('\n');
    appendFileSync(env.GITHUB_STEP_SUMMARY, md, 'utf8');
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

  const progress = { batches: 0, lastCursor: config.cursor, counts: {} };
  try {
    const summary = await runHttpOperatorLoop(config, { progress });
    writeSummary(config.summaryFile, summary);
  } catch (error) {
    const code = error instanceof HttpOperatorError ? error.code : 'unexpected_error';
    writeSummary(config.summaryFile, {
      status: 'failed',
      op: config.op,
      mode: config.mode,
      lane: config.lane,
      reason: sanitize(config.reason),
      errorCode: code,
      batches: progress.batches,
      lastCursor: progress.lastCursor,
      counts: progress.counts,
    });
    process.stderr.write(`prod-operator-http: failed (${sanitize(code)})\n`);
    process.exit(1);
  }
}

const isDirectRun =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  void main();
}
