#!/usr/bin/env node
/** Reports infra drift results to Slack when their fingerprint changed, or every Monday. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeAddress } from './check-plan-no-destroy.mjs';

const STS_AUDIENCE = 'https://sts.kilo-sts.dev';
const STS_DEFAULT_URL = 'https://sts.kilo-sts.dev';
const STALE_ARTIFACT = /^infra-drift-reported-([0-9a-f]{64})$/;
const CLEAN_FINGERPRINT = createHash('sha256')
  .update(JSON.stringify({ state: 'clean' }))
  .digest('hex');
const ACTIONS = new Set([
  'import',
  'create',
  'update',
  'delete',
  'replace',
  'forget',
  'move',
  'read',
]);
const MAX_LISTED = 20;
const RUNS_PAGE_SIZE = 3;
const ARTIFACTS_PER_PAGE = 20;
const ARTIFACT_RETENTION_DAYS = 90;
const MAX_RUN_PAGES = 40;
const TIMEOUT_MS = 15000;
const MAX_BYTES = 65536;
const PERMISSION =
  '(?:artifactregistry|bigquery|cloudkms|cloudscheduler|compute|iam|logging|monitoring|pubsub|resourcemanager|run|secretmanager|serviceusage|storage)\\.[A-Za-z]+\\.[A-Za-z]+';
const PERMISSION_ERROR = new RegExp(`^permission=${PERMISSION}$`);
const HTTP_PERMISSION_ERROR = new RegExp(`^http_[45]\\d\\d permission=${PERMISSION}$`);

class NotifyError extends Error {
  constructor(code, reason) {
    super(reason ? `${code}: ${reason}` : code);
    this.code = code;
    this.reason = reason;
  }
}

function parseArgs(argv) {
  const options = { roots: [], reports: [] };
  const single = new Set([
    '--label',
    '--marker',
    '--webhook-env',
    '--sts-workload',
    '--sts-secret',
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`Invalid argument: ${arg}`);
    if (arg === '--root') {
      options.roots.push(value);
      i += 1;
    } else if (arg === '--report') {
      options.reports.push(value);
      i += 1;
    } else if (single.has(arg)) {
      const key = arg.slice(2);
      if (options[key] !== undefined) throw new Error(`Duplicate argument: ${arg}`);
      options[key] = value;
      i += 1;
    } else {
      throw new Error(`Invalid argument: ${arg}`);
    }
  }
  if (options.roots.length === 0) throw new Error('--root and --report are required');
  if (options.roots.length !== options.reports.length) {
    throw new Error('Each --root must have one --report');
  }
  if (new Set(options.roots).size !== options.roots.length) throw new Error('Duplicate root');
  if (!options.roots.every(validRoot)) throw new Error('Invalid root');

  const label = options.label ?? process.env.DRIFT_NOTIFY_LABEL;
  if (!label || !/^[A-Za-z0-9_.-]{1,64}$/.test(label)) {
    throw new Error('--label or DRIFT_NOTIFY_LABEL is required');
  }
  const webhookEnv = options['webhook-env'] ?? process.env.DRIFT_NOTIFY_WEBHOOK_ENV;
  const stsWorkload = options['sts-workload'] ?? process.env.DRIFT_NOTIFY_STS_WORKLOAD;
  const stsSecret = options['sts-secret'] ?? process.env.DRIFT_NOTIFY_STS_SECRET;
  if (webhookEnv && (stsWorkload || stsSecret)) {
    throw new Error('Choose --webhook-env or the STS webhook options, not both');
  }
  let webhook;
  if (webhookEnv) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(webhookEnv)) throw new Error('Invalid --webhook-env');
    webhook = { kind: 'env', name: webhookEnv };
  } else {
    if (!stsWorkload || !stsSecret) throw new Error('A webhook source is required');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(stsWorkload)) {
      throw new Error('Invalid --sts-workload');
    }
    if (!/^[A-Z][A-Z0-9_]*$/.test(stsSecret)) throw new Error('Invalid --sts-secret');
    webhook = { kind: 'sts', workload: stsWorkload, secret: stsSecret };
  }
  return {
    label,
    webhook,
    roots: options.roots,
    reports: options.reports,
    marker: options.marker,
  };
}

function validRoot(root) {
  return (
    typeof root === 'string' &&
    /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(root) &&
    !root.includes('..')
  );
}

function testMode() {
  if (process.env.DRIFT_NOTIFY_TEST !== '1') return false;
  if (process.env.GITHUB_ACTIONS === 'true')
    throw new NotifyError('config_failed', 'test_mode_in_actions');
  return true;
}

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const ANY_ADDRESS_KEY = { has: () => true };

function validAddress(address) {
  return (
    typeof address === 'string' &&
    address.length > 0 &&
    sanitizeAddress(address, ANY_ADDRESS_KEY) === address
  );
}

function validActions(actions) {
  return (
    Array.isArray(actions) && actions.length > 0 && actions.every(action => ACTIONS.has(action))
  );
}

function validError(value) {
  return (
    /^[a-z][a-z0-9_]*$/.test(value) ||
    /^http_[45]\d\d$/.test(value) ||
    PERMISSION_ERROR.test(value) ||
    HTTP_PERMISSION_ERROR.test(value)
  );
}

const ATTRIBUTE_HASH_LENGTH = 16;

function attributeNamesHash(names) {
  return createHash('sha256')
    .update([...names].sort().join('\n'))
    .digest('hex')
    .slice(0, ATTRIBUTE_HASH_LENGTH);
}

function parseAddressLine(line) {
  const match =
    /^(.+): ([a-z]+(?:,[a-z]+)*)(?: \[([A-Za-z0-9_, -]+)\]| \[attributes=([0-9a-f]{16})\])?$/.exec(
      line
    );
  if (!match) return null;
  const address = match[1];
  const actions = match[2].split(',');
  if (!validAddress(address) || !validActions(actions)) return null;
  const attributes =
    match[3] !== undefined
      ? attributeNamesHash(
          match[3]
            .split(',')
            .map(name => name.trim())
            .filter(Boolean)
        )
      : (match[4] ?? null);
  return { address, actions, attributes };
}

function malformedReport(root) {
  return {
    root,
    state: 'unchecked',
    stage: 'report',
    changes: [],
    failures: [{ address: null, error: 'malformed_report' }],
  };
}

function parseReportFile(expectedRoot, path) {
  let text;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch {
    return {
      root: expectedRoot,
      state: 'unchecked',
      stage: 'report',
      changes: [],
      failures: [{ address: null, error: 'missing_report' }],
    };
  }
  if (!text.trim()) return malformedReport(expectedRoot);
  const lines = text
    .split('\n')
    .map(line => line.trimEnd())
    .filter(Boolean);
  if (lines.length < 2 || !lines[0].startsWith('root: ') || !lines[1].startsWith('state: ')) {
    return malformedReport(expectedRoot);
  }
  const root = lines[0].slice(6);
  const state = lines[1].slice(7);
  if (
    !validRoot(root) ||
    root !== expectedRoot ||
    !['clean', 'drift', 'unchecked'].includes(state)
  ) {
    return malformedReport(expectedRoot);
  }
  if (state === 'unchecked') return parseUncheckedReport(root, lines.slice(2));
  return parseCleanDriftReport(root, state, lines.slice(2));
}

const CHANGE_CATEGORIES = ['import', 'create', 'update', 'delete', 'replace', 'forget', 'move'];
const COUNTS_LINE = new RegExp(
  `^counts: ${CHANGE_CATEGORIES.map(category => `${category}=(\\d+)`).join(' ')}$`
);

function parseCleanDriftReport(root, state, lines) {
  let countsSeen = false;
  let counts = [];
  const changes = [];
  for (const line of lines) {
    if (line.startsWith('counts: ')) {
      const match = COUNTS_LINE.exec(line);
      if (countsSeen || !match) return malformedReport(root);
      countsSeen = true;
      counts = match.slice(1).map(Number);
      continue;
    }
    const change = parseAddressLine(line);
    if (!change || state === 'clean') return malformedReport(root);
    changes.push(change);
  }
  if (!countsSeen) return malformedReport(root);
  const listed = Object.fromEntries(CHANGE_CATEGORIES.map(category => [category, 0]));
  for (const change of changes) {
    for (const action of change.actions) {
      if (!Object.hasOwn(listed, action)) return malformedReport(root);
      listed[action] += 1;
    }
  }
  if (CHANGE_CATEGORIES.some((category, index) => listed[category] !== counts[index])) {
    return malformedReport(root);
  }
  if (state === 'drift' && changes.length === 0) return malformedReport(root);
  return { root, state, stage: null, changes, failures: [] };
}

function parseUncheckedReport(root, lines) {
  let stage = null;
  let pendingAddress = null;
  const failures = [];
  for (const line of lines) {
    if (line.startsWith('stage: ')) {
      const value = line.slice(7);
      if (stage !== null || !/^[a-z_]+$/.test(value)) return malformedReport(root);
      stage = value;
    } else if (line.startsWith('resource: ')) {
      const value = line.slice(10);
      if (!validAddress(value) || pendingAddress !== null) return malformedReport(root);
      pendingAddress = value;
    } else if (line.startsWith('error: ')) {
      const value = line.slice(7);
      if (!validError(value)) return malformedReport(root);
      failures.push({ address: pendingAddress, error: value });
      pendingAddress = null;
    } else {
      return malformedReport(root);
    }
  }
  if (stage === null || pendingAddress !== null || failures.length === 0)
    return malformedReport(root);
  return { root, state: 'unchecked', stage, changes: [], failures };
}

function sortedChanges(report) {
  return [...report.changes].sort(
    (a, b) =>
      a.address.localeCompare(b.address) ||
      a.actions.join(',').localeCompare(b.actions.join(',')) ||
      (a.attributes ?? '').localeCompare(b.attributes ?? '')
  );
}

function sortedReports(reports) {
  return [...reports].sort((a, b) => (a.root < b.root ? -1 : a.root > b.root ? 1 : 0));
}

function normalizedReport(report) {
  if (report.state === 'unchecked') {
    const seen = new Map();
    for (const failure of report.failures) {
      const entry = { address: failure.address ?? null, error: failure.error };
      seen.set(`${entry.address ?? ''}\u0000${entry.error}`, entry);
    }
    const failures = [...seen.values()].sort(
      (a, b) => (a.address ?? '').localeCompare(b.address ?? '') || a.error.localeCompare(b.error)
    );
    return {
      root: report.root,
      state: report.state,
      stage: report.stage,
      changes: [],
      failures,
    };
  }
  const changes = sortedChanges(report).map(change => ({
    address: change.address,
    actions: change.actions,
    attributes: change.attributes ?? null,
  }));
  return {
    root: report.root,
    state: report.state,
    stage: report.stage,
    changes,
    failures: [],
  };
}

function fingerprintOf(reports) {
  if (reports.every(report => report.state === 'clean')) return CLEAN_FINGERPRINT;
  const normalized = sortedReports(reports).map(normalizedReport);
  const payload = normalized.length === 1 ? normalized[0] : normalized;
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function overallState(reports) {
  if (reports.some(report => report.state === 'drift')) return 'drift';
  if (reports.some(report => report.state === 'unchecked')) return 'unchecked';
  return 'clean';
}

const MAX_SLACK_TEXT = 40_000;
const MORE_RESERVE = 40;

function detailOps(report, multi) {
  const ops = [];
  if (multi) ops.push({ text: `${report.root}:`, item: false });
  if (report.state === 'drift') {
    const changes = sortedChanges(report);
    for (const change of changes.slice(0, MAX_LISTED)) {
      ops.push({ text: `${change.address}: ${change.actions.join(',')}`, item: true });
    }
    return { ops, items: changes.length };
  }
  ops.push({ text: `stage: ${report.stage}`, item: false });
  const named = report.failures.filter(failure => failure.address);
  for (const failure of named.slice(0, MAX_LISTED)) {
    ops.push({ text: `${failure.address}: ${failure.error}`, item: true });
  }
  const unnamed = [
    ...new Set(report.failures.filter(failure => !failure.address).map(failure => failure.error)),
  ];
  for (const error of unnamed.slice(0, MAX_LISTED)) {
    ops.push({ text: `error: ${error}`, item: true });
  }
  return { ops, items: named.length + unnamed.length };
}

function buildMessage(
  reports,
  { label, run = null, monday = false, changed = true, previousUnreadable = false } = {}
) {
  const sorted = sortedReports(reports);
  const state = overallState(sorted);
  const suffix = monday && !changed ? ' (weekly reminder)' : '';
  const lines = [`bot: ${label} infra drift: state=${state}${suffix}`];
  if (run) lines.push(`run: ${run}`);
  for (const report of sorted) lines.push(`root: ${report.root} state=${report.state}`);
  if (previousUnreadable) lines.push('note: previous fingerprint unreadable; posting anyway');

  const multi = sorted.length > 1;
  const ops = [];
  let totalItems = 0;
  for (const report of sorted) {
    if (report.state === 'clean') continue;
    const detail = detailOps(report, multi);
    ops.push(...detail.ops);
    totalItems += detail.items;
  }

  const visibleLength = text => slackEscape(text).length;
  let length = lines.reduce((sum, line, index) => sum + (index ? 1 : 0) + visibleLength(line), 0);
  let addedItems = 0;
  let stopped = false;
  for (const op of ops) {
    if (stopped) break;
    const next = length + 1 + visibleLength(op.text);
    if (next + MORE_RESERVE > MAX_SLACK_TEXT) {
      stopped = true;
      break;
    }
    lines.push(op.text);
    length = next;
    if (op.item) addedItems += 1;
  }
  const omitted = totalItems - addedItems;
  if (omitted > 0) lines.push(`... and ${omitted} more`);
  return lines.join('\n');
}

function validateUrl(raw, { test, httpsOnly, hostSuffix, allowedPath }) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol !== 'https:' && !(test && url.protocol === 'http:')) return null;
  if (url.protocol === 'http:' && httpsOnly) return null;
  if (!test && url.port) return null;
  if (hostSuffix) {
    const host = url.hostname.toLowerCase();
    if (!host.endsWith(hostSuffix)) return null;
  }
  if (allowedPath && !url.pathname.startsWith(allowedPath)) return null;
  return url;
}

export async function readLimitedBody(stream, maxBytes) {
  if (!stream) return { body: '', tooLarge: false, failed: false };
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { body: null, tooLarge: true, failed: false };
      }
      chunks.push(Buffer.from(value));
    }
  } catch {
    await reader.cancel().catch(() => {});
    return { body: null, tooLarge: false, failed: true };
  }
  return { body: Buffer.concat(chunks, total).toString('utf8'), tooLarge: false, failed: false };
}

async function fetchWithLimit(url, options, { readBody = true, maxBytes = MAX_BYTES } = {}) {
  let response;
  try {
    response = await fetch(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { status: 0, body: null };
  }
  if (!readBody) {
    try {
      await response.body?.cancel();
    } catch {
      // The status already decides whether Slack accepted the post.
    }
    return { status: response.status, body: null };
  }
  const limited = await readLimitedBody(response.body, maxBytes);
  if (limited.failed) return { status: 0, body: null };
  if (limited.tooLarge) return { status: response.status, body: null, tooLarge: true };
  return { status: response.status, body: limited.body, tooLarge: false };
}

function fetchWebhookFromEnv(name, test) {
  const raw = process.env[name] || '';
  const url = validateUrl(raw, {
    test,
    httpsOnly: !test,
    hostSuffix: test ? null : 'hooks.slack.com',
    allowedPath: '/services/',
  });
  if (!url) throw new NotifyError('webhook_fetch_failed', 'webhook_unprovisioned');
  return raw;
}

async function fetchWebhookFromSts({ workload, secret }, test) {
  const oidcUrl = validateUrl(process.env.ACTIONS_ID_TOKEN_REQUEST_URL || '', {
    test,
    httpsOnly: !test,
    hostSuffix: test ? null : '.actions.githubusercontent.com',
  });
  const oidcToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || '';
  if (!oidcUrl || !oidcToken) throw new NotifyError('webhook_fetch_failed', 'oidc_env_missing');
  oidcUrl.searchParams.set('audience', STS_AUDIENCE);
  const oidc = await fetchWithLimit(oidcUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${oidcToken}`, Accept: 'application/json' },
  });
  if (oidc.status !== 200 || oidc.body === null) {
    throw new NotifyError(
      'webhook_fetch_failed',
      oidc.status ? 'oidc_request_failed' : 'oidc_unreachable'
    );
  }
  let oidcPayload;
  try {
    oidcPayload = JSON.parse(oidc.body);
  } catch {
    throw new NotifyError('webhook_fetch_failed', 'oidc_invalid_response');
  }
  const oidcJwt = isObject(oidcPayload) ? oidcPayload.value : null;
  if (typeof oidcJwt !== 'string' || !oidcJwt) {
    throw new NotifyError('webhook_fetch_failed', 'oidc_invalid_response');
  }

  const stsBase = test
    ? validateUrl(process.env.STS_URL || '', { test: true })
    : validateUrl(STS_DEFAULT_URL, { test: false, httpsOnly: true });
  if (!stsBase) throw new NotifyError('webhook_fetch_failed', 'sts_url_invalid');
  const bundleUrl = new URL('/v1/bundle', stsBase);
  const sts = await fetchWithLimit(bundleUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${oidcJwt}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: '{}',
  });
  if (sts.status === 401) throw new NotifyError('webhook_fetch_failed', 'sts_identity_rejected');
  if (sts.status === 503) throw new NotifyError('webhook_fetch_failed', 'sts_unavailable');
  if (sts.status !== 200 || sts.body === null) {
    throw new NotifyError(
      'webhook_fetch_failed',
      sts.status ? `sts_http_${sts.status}` : 'sts_unreachable'
    );
  }
  let bundle;
  try {
    bundle = JSON.parse(sts.body);
  } catch {
    throw new NotifyError('webhook_fetch_failed', 'sts_invalid_response');
  }
  if (
    !isObject(bundle) ||
    bundle.status !== 'ok' ||
    typeof bundle.etag !== 'string' ||
    !bundle.etag ||
    typeof bundle.fetchedAt !== 'string' ||
    !bundle.fetchedAt ||
    typeof bundle.stale !== 'boolean' ||
    !Array.isArray(bundle.missing) ||
    !isObject(bundle.secrets)
  ) {
    throw new NotifyError('webhook_fetch_failed', 'sts_invalid_response');
  }
  if (bundle.environment !== 'production' || bundle.workload !== workload) {
    throw new NotifyError('webhook_fetch_failed', 'sts_unexpected_identity');
  }
  if (bundle.missing.includes(secret)) {
    throw new NotifyError('webhook_fetch_failed', 'webhook_unprovisioned');
  }
  const entry = bundle.secrets[secret];
  const version = isObject(entry) ? entry.version : null;
  if (
    !isObject(entry) ||
    typeof entry.value !== 'string' ||
    !entry.value ||
    !Number.isInteger(version) ||
    version < 0
  ) {
    throw new NotifyError('webhook_fetch_failed', 'sts_invalid_response');
  }
  if (
    !validateUrl(entry.value, {
      test,
      httpsOnly: !test,
      hostSuffix: test ? null : 'hooks.slack.com',
      allowedPath: '/services/',
    })
  ) {
    throw new NotifyError('webhook_fetch_failed', 'webhook_unprovisioned');
  }
  return entry.value;
}

async function fetchWebhook({ webhook }, test) {
  if (webhook.kind === 'env') return fetchWebhookFromEnv(webhook.name, test);
  return fetchWebhookFromSts(webhook, test);
}

function validateApiBase(raw, test) {
  const url = validateUrl(raw || 'https://api.github.com', { test, httpsOnly: !test });
  if (!url) throw new Error('invalid api url');
  return url;
}

function markersFromArtifacts(artifactsPayload) {
  if (!isObject(artifactsPayload) || !Array.isArray(artifactsPayload.artifacts)) {
    return { malformed: true, markers: [] };
  }
  const markers = [];
  for (const artifact of artifactsPayload.artifacts) {
    if (!isObject(artifact)) return { malformed: true, markers: [] };
    if (artifact.expired === true || typeof artifact.name !== 'string') continue;
    const match = STALE_ARTIFACT.exec(artifact.name);
    if (!match) continue;
    const createdAt = Date.parse(artifact.created_at || '');
    if (!Number.isFinite(createdAt)) return { malformed: true, markers: [] };
    const id = Number(artifact.id);
    markers.push({ fingerprint: match[1], createdAt, id: Number.isFinite(id) ? id : 0 });
  }
  return { malformed: false, markers };
}

function newerMarker(current, candidate) {
  if (!current) return candidate;
  if (
    candidate.createdAt > current.createdAt ||
    (candidate.createdAt === current.createdAt && candidate.id > current.id)
  ) {
    return candidate;
  }
  return current;
}

async function findPreviousFingerprint({ repository, token, currentRunId, test, now }) {
  const unreadable = { fingerprint: null, createdAt: null, unreadable: true };
  const none = { fingerprint: null, createdAt: null, unreadable: false };
  if (!token) return unreadable;
  let api;
  try {
    api = validateApiBase(process.env.GITHUB_API_URL, test);
  } catch {
    return unreadable;
  }
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repository || '');
  if (!match) return unreadable;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  let best = null;
  const finished = () =>
    best ? { fingerprint: best.fingerprint, createdAt: best.createdAt, unreadable: false } : none;
  const fetchArtifacts = async runId => {
    const artifactsUrl = new URL(
      `/repos/${encodeURIComponent(match[1])}/${encodeURIComponent(match[2])}/actions/runs/${runId}/artifacts`,
      api
    );
    artifactsUrl.searchParams.set('per_page', String(ARTIFACTS_PER_PAGE));
    const artifacts = await fetchWithLimit(artifactsUrl, { method: 'GET', headers });
    if (artifacts.status !== 200 || artifacts.body === null) return null;
    try {
      return JSON.parse(artifacts.body);
    } catch {
      return null;
    }
  };
  const consider = async runId => {
    const payload = await fetchArtifacts(runId);
    if (!payload) return false;
    const markers = markersFromArtifacts(payload);
    if (markers.malformed) return false;
    for (const marker of markers.markers) best = newerMarker(best, marker);
    return true;
  };

  if (/^[1-9]\d*$/.test(String(currentRunId ?? ''))) {
    if (!(await consider(currentRunId))) return unreadable;
  }
  const runsUrl = new URL(
    `/repos/${encodeURIComponent(match[1])}/${encodeURIComponent(match[2])}/actions/workflows/infra-apply.yml/runs`,
    api
  );
  runsUrl.searchParams.set('event', 'schedule');
  runsUrl.searchParams.set('branch', 'main');
  runsUrl.searchParams.set('status', 'completed');
  runsUrl.searchParams.set('per_page', String(RUNS_PAGE_SIZE));
  const cutoff = now.getTime() - ARTIFACT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

  for (let page = 1; page <= MAX_RUN_PAGES; page += 1) {
    runsUrl.searchParams.set('page', String(page));
    const runs = await fetchWithLimit(runsUrl, { method: 'GET', headers });
    if (runs.status !== 200 || runs.body === null) return unreadable;
    let runsPayload;
    try {
      runsPayload = JSON.parse(runs.body);
    } catch {
      return unreadable;
    }
    if (!isObject(runsPayload) || !Array.isArray(runsPayload.workflow_runs)) return unreadable;
    const rawRuns = runsPayload.workflow_runs;
    if (rawRuns.length === 0) return finished();
    let reachedCutoff = false;
    const candidates = [];
    for (const run of rawRuns) {
      if (!isObject(run)) return unreadable;
      const created = Date.parse(run.created_at || '');
      if (!Number.isFinite(created)) return unreadable;
      if (created < cutoff) {
        reachedCutoff = true;
        continue;
      }
      if (
        run.event === 'schedule' &&
        run.head_branch === 'main' &&
        run.status === 'completed' &&
        (run.path === undefined || run.path === '.github/workflows/infra-apply.yml') &&
        /^[1-9]\d*$/.test(String(run.id)) &&
        String(run.id) !== String(currentRunId ?? '')
      ) {
        candidates.push(run);
      }
    }
    candidates.sort((a, b) => {
      const time = Date.parse(b.created_at || '') - Date.parse(a.created_at || '');
      return Number.isFinite(time) && time !== 0 ? time : Number(b.id) - Number(a.id);
    });
    for (const run of candidates) {
      if (!(await consider(run.id))) return unreadable;
    }
    if (reachedCutoff || rawRuns.length < RUNS_PAGE_SIZE) return finished();
  }
  return unreadable;
}

const SLACK_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '*': '＊',
  _: '＿',
  '~': '～',
  '`': '｀',
};

function slackEscape(text) {
  return text.replace(/[&<>*_~`]/g, char => SLACK_ESCAPES[char]);
}

async function postSlack(webhook, text) {
  const result = await fetchWithLimit(
    webhook,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: slackEscape(text) }),
    },
    { readBody: false }
  );
  if (result.status < 200 || result.status >= 300) {
    throw new NotifyError('slack_post_failed');
  }
}

function writeOutputs(values) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  fs.appendFileSync(
    file,
    Object.entries(values)
      .map(([key, value]) => `${key}=${value}\n`)
      .join('')
  );
}

function currentTime() {
  const raw = process.env.DRIFT_NOTIFY_NOW;
  const now = raw ? new Date(raw) : new Date();
  if (!raw) return now;
  if (!Number.isFinite(now.getTime())) throw new NotifyError('config_failed', 'invalid_now');
  return now;
}

function runLink() {
  const server = (process.env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
  const repository = process.env.GITHUB_REPOSITORY || '';
  const runId = process.env.GITHUB_RUN_ID || '';
  if (!/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(server)) return null;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) return null;
  if (!/^[1-9]\d*$/.test(runId)) return null;
  return `${server}/${repository}/actions/runs/${runId}`;
}

async function run() {
  const options = parseArgs(process.argv.slice(2));
  const test = testMode();
  const reports = options.roots.map((root, index) => parseReportFile(root, options.reports[index]));
  const state = overallState(reports);
  const fingerprint = fingerprintOf(reports);
  const now = currentTime();
  const previousResult = await findPreviousFingerprint({
    repository: process.env.GITHUB_REPOSITORY,
    token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
    currentRunId: process.env.GITHUB_RUN_ID,
    test,
    now,
  });
  const previous = previousResult.fingerprint;
  const changed = previous !== fingerprint;
  const today = now.toISOString().slice(0, 10);
  const previousDay =
    previousResult.createdAt === null
      ? null
      : new Date(previousResult.createdAt).toISOString().slice(0, 10);
  const unchecked = reports.some(report => report.state === 'unchecked');
  const reminder = !unchecked && now.getUTCDay() === 1 && previousDay !== today;
  if (!unchecked && !changed && !reminder) {
    writeOutputs({ post: 'false' });
    process.stdout.write(
      `${JSON.stringify({
        posted: false,
        reason: 'unchanged',
        fingerprint,
        state,
        previousUnreadable: previousResult.unreadable,
      })}\n`
    );
    return;
  }
  const webhook = await fetchWebhook(options, test);
  const message = buildMessage(reports, {
    label: options.label,
    run: runLink(),
    monday: reminder,
    changed,
    previousUnreadable: previousResult.unreadable,
  });
  await postSlack(webhook, message);
  writeOutputs({ post: 'true', fingerprint });
  if (options.marker)
    fs.writeFileSync(resolve(options.marker), `${fingerprint}\n`, { mode: 0o600 });
  process.stdout.write(
    `${JSON.stringify({
      posted: true,
      reason: changed ? 'changed' : reminder ? 'monday' : 'unchecked',
      fingerprint,
      state,
      previousUnreadable: previousResult.unreadable,
    })}\n`
  );
}

function main() {
  run().catch(error => {
    if (error instanceof NotifyError) {
      process.stderr.write(`::error::${error.code}${error.reason ? `: ${error.reason}` : ''}\n`);
      process.exitCode = error.code === 'config_failed' ? 64 : 1;
      return;
    }
    process.stderr.write(`::error::notify_failed\n`);
    process.exitCode = 1;
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
