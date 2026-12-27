import { spawnSync as spawnSyncProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, writeSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const EXECUTION_RECORD_SCHEMA = 'ci-execution-record-v1';
export const EXECUTION_RECORD_BATCH_SCHEMA = 'ci-execution-record-batch-v1';
export const EXECUTION_RECORD_TRUNCATION_SCHEMA = 'ci-execution-record-truncation-v1';
export const EXECUTION_RECORD_MARKER = '[execution-record]';
export const EXECUTION_RECORDS_ENV = 'CI_EXECUTION_RECORDS';
export const DEFAULT_MAX_JOB_RECORD_BYTES = 524_288;

const MAX_FILE_CHARS = 512;
const MAX_ID_CHARS = 256;
const MAX_SHA_CHARS = 128;
const MAX_PROFILE_CHARS = 128;
const MAX_FINGERPRINT_INPUT_CHARS = 2000;
const TRUNCATION_MARKER_RESERVED_BYTES = 256;
const SUPPORTED_REPORT_RUNNERS = new Set(['jest', 'vitest']);
const RECOVERY_VALUES = new Set(['none', 'recovered', 'persistent', 'inconclusive']);
const SKIPPED_STATUSES = new Set(['skipped', 'pending', 'todo', 'disabled']);

const ANSI_ESCAPE_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, 'g');
const CREDENTIAL_KEY_RE =
  '(?:[A-Za-z0-9_-]*?(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password))';

const SECRET_SCRUB_PATTERNS = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  [
    new RegExp(`\\b(${CREDENTIAL_KEY_RE}["']?\\s*[:=]\\s*")((?:\\\\.|[^"\\\\\\r\\n])+)("?)`, 'gi'),
    '$1[REDACTED]$3',
  ],
  [
    new RegExp(`\\b(${CREDENTIAL_KEY_RE}["']?\\s*[:=]\\s*')((?:\\\\.|[^'\\\\\\r\\n])+)('?)`, 'gi'),
    '$1[REDACTED]$3',
  ],
  [new RegExp(`\\b(${CREDENTIAL_KEY_RE}\\s*[:=]\\s*)([^\\s&"',;]+)`, 'gi'), '$1[REDACTED]'],
  [
    /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{12,})/g,
    '[REDACTED]',
  ],
];

function stripAnsi(value) {
  return value.replace(ANSI_ESCAPE_PATTERN, '');
}

export function redactSensitiveText(value) {
  let scrubbed = stripAnsi(value);
  for (const [pattern, replacement] of SECRET_SCRUB_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, replacement);
  }
  return scrubbed;
}

function clamp(value, maxChars) {
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

function replaceControlCharacters(value) {
  let cleaned = '';
  for (const character of value) {
    const code = character.codePointAt(0);
    cleaned += code < 0x20 || code === 0x7f ? ' ' : character;
  }
  return cleaned;
}

function boundedText(value, maxChars, fallback) {
  if (typeof value !== 'string') return fallback;
  const cleaned = replaceControlCharacters(value).trim();
  if (cleaned.length === 0) return fallback;
  return clamp(cleaned, maxChars);
}

function boundedOptionalText(value, maxChars) {
  if (typeof value !== 'string') return null;
  const cleaned = replaceControlCharacters(value).trim();
  if (cleaned.length === 0) return null;
  return clamp(cleaned, maxChars);
}

function boundedId(value, maxChars, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return boundedText(String(value), maxChars, fallback);
  }
  return boundedText(value, maxChars, fallback);
}

function pathToPosix(value) {
  return sep === '/' ? value : value.split(sep).join('/');
}

function isInsideParent(parent, child) {
  const rel = relative(parent, child);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

function repoRelativeFile(filePath, root, context) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) return null;
  const resolvedRoot = typeof root === 'string' && root.length > 0 ? resolve(root) : null;
  const raw = filePath.trim();
  const candidates = [resolve(raw)];
  if (resolvedRoot) candidates.push(resolve(resolvedRoot, raw));
  const bases = [];
  for (const base of [context?.repoRoot, context?.workspaceRoot, resolvedRoot]) {
    if (typeof base !== 'string' || base.length === 0) continue;
    const resolvedBase = resolve(base);
    if (!bases.includes(resolvedBase)) bases.push(resolvedBase);
  }
  for (const candidate of candidates) {
    for (const base of bases) {
      if (!isInsideParent(base, candidate)) continue;
      return clamp(pathToPosix(relative(base, candidate)), MAX_FILE_CHARS);
    }
  }
  return 'outside-root';
}

function normalizeFingerprintText(value, bases) {
  let text = redactSensitiveText(typeof value === 'string' ? value : String(value ?? ''));
  for (const base of bases) {
    if (typeof base !== 'string' || base.length === 0) continue;
    const posixBase = pathToPosix(resolve(base));
    text = text.split(posixBase).join('<root>');
    text = text.split(resolve(base)).join('<root>');
  }
  text = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter(line => !/^\s+at\s/.test(line))
    .join('\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
  return clamp(text, MAX_FINGERPRINT_INPUT_CHARS);
}

function suiteFailureText(entry) {
  const parts = [];
  for (const field of ['failureMessage', 'message']) {
    const value = entry[field];
    if (typeof value === 'string' && value.trim().length > 0) parts.push(value);
  }
  if (entry.testExecError !== undefined && entry.testExecError !== null) {
    if (typeof entry.testExecError === 'string') {
      parts.push(entry.testExecError);
    } else if (typeof entry.testExecError === 'object') {
      for (const field of ['message', 'stack', 'name', 'code']) {
        const value = entry.testExecError[field];
        if (typeof value === 'string' && value.trim().length > 0) parts.push(value);
      }
    }
  }
  if (Array.isArray(entry.errors)) {
    for (const error of entry.errors) {
      if (typeof error === 'string' && error.trim().length > 0) parts.push(error);
      else if (error !== null && typeof error === 'object') {
        for (const field of ['message', 'stack', 'name', 'code']) {
          const value = error[field];
          if (typeof value === 'string' && value.trim().length > 0) parts.push(value);
        }
      }
    }
  }
  return parts.join('\n');
}

export function failureFingerprintFor({
  file,
  assertions = [],
  message = '',
  root = null,
  workspaceRoot = null,
} = {}) {
  const bases = [workspaceRoot, root].filter(base => typeof base === 'string' && base.length > 0);
  const parts = [];
  const list = Array.isArray(assertions) ? assertions : [];
  for (const assertion of list) {
    if (assertion === null || typeof assertion !== 'object') continue;
    const failed = assertion.status === 'failed';
    const messages = Array.isArray(assertion.failureMessages)
      ? assertion.failureMessages.filter(entry => typeof entry === 'string')
      : [];
    if (!failed && messages.length === 0) continue;
    const name =
      typeof assertion.fullName === 'string' && assertion.fullName.trim().length > 0
        ? assertion.fullName
        : typeof assertion.title === 'string'
          ? assertion.title
          : '';
    if (name.trim().length > 0) parts.push(`name:${normalizeFingerprintText(name, bases)}`);
    for (const entry of messages) {
      parts.push(`message:${normalizeFingerprintText(entry, bases)}`);
    }
  }
  if (parts.length === 0 && typeof message === 'string' && message.trim().length > 0) {
    parts.push(`message:${normalizeFingerprintText(message, bases)}`);
  }
  if (parts.length === 0) parts.push('message:<none>');
  const canonical = `${typeof file === 'string' ? file : 'unknown-file'}\n${parts.join('\n')}`;
  return createHash('sha256').update(canonical).digest('hex');
}

function validDurationMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const rounded = Math.round(value);
  return rounded > 0 ? rounded : null;
}

function assertionsOf(entry) {
  return Array.isArray(entry.assertionResults)
    ? entry.assertionResults.filter(assertion => assertion && typeof assertion === 'object')
    : [];
}

function hasExecutedAssertion(assertions) {
  return assertions.some(
    assertion => typeof assertion.status === 'string' && !SKIPPED_STATUSES.has(assertion.status)
  );
}

function entryDurationMs(entry, assertions) {
  if (!hasExecutedAssertion(assertions)) return null;
  if (Object.hasOwn(entry, 'duration')) {
    return validDurationMs(entry.duration);
  }
  if (typeof entry.startTime === 'number' && typeof entry.endTime === 'number') {
    if (!Number.isFinite(entry.startTime) || !Number.isFinite(entry.endTime)) return null;
    const delta = entry.endTime - entry.startTime;
    return delta > 0 ? validDurationMs(delta) : null;
  }
  return null;
}

function hasSuiteLevelFailure(entry) {
  if (typeof entry.failureMessage === 'string' && entry.failureMessage.trim().length > 0) {
    return true;
  }
  if (entry.testExecError !== undefined && entry.testExecError !== null) return true;
  if (entry.state === 'fail') return true;
  if (Array.isArray(entry.errors) && entry.errors.length > 0) return true;
  return false;
}

export function executionStatusOfEntry(entry) {
  const assertions = assertionsOf(entry);
  const statuses = assertions
    .map(assertion => assertion.status)
    .filter(status => typeof status === 'string');
  if (entry.status === 'failed' || statuses.includes('failed') || hasSuiteLevelFailure(entry)) {
    return 'failed';
  }
  if (!hasExecutedAssertion(assertions)) return 'skipped';
  if (statuses.includes('passed')) return 'passed';
  return 'incomplete';
}

export function resolveExecutionTree(repoRoot, spawnSyncImpl = spawnSyncProcess) {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return null;
  try {
    const result = spawnSyncImpl('git', ['-C', resolve(repoRoot), 'rev-parse', 'HEAD^{tree}'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    });
    if (
      !result ||
      result.error !== undefined ||
      (result.signal !== null && result.signal !== undefined) ||
      result.status !== 0 ||
      typeof result.stdout !== 'string'
    ) {
      return null;
    }
    const value = result.stdout.trim();
    return /^[0-9a-f]{40,64}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function createExecutionTreeResolver(spawnSyncImpl = spawnSyncProcess) {
  const cache = new Map();
  return repoRoot => {
    const key = typeof repoRoot === 'string' ? resolve(repoRoot) : '';
    if (cache.has(key)) return cache.get(key);
    const tree = resolveExecutionTree(repoRoot, spawnSyncImpl);
    cache.set(key, tree);
    return tree;
  };
}

const FAILURE_LINE_PATTERNS = [
  /^\s*(?:✖|✗|not ok\b)/i,
  /\b(?:FAIL|FAILED)\b/,
  /\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Error):/,
  /^\s*(?:expected|actual|operator|code)\b/i,
  /\bERR_[A-Z_]+\b/,
  /^\s*#\s*fail\b/i,
  /\b(?:failing tests|panic:)\b/i,
];

export function decodeScriptOutput(chunks, ok) {
  if (ok) return '';
  return Buffer.concat(Array.isArray(chunks) ? chunks : []).toString('utf8');
}

export function extractFailureLines(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const extracted = [];
  for (const rawLine of value.replace(/\r\n?/g, '\n').split('\n')) {
    const line = stripAnsi(rawLine).trim();
    if (line.length === 0 || /^at\s/.test(line)) continue;
    if (!FAILURE_LINE_PATTERNS.some(pattern => pattern.test(line))) continue;
    const withoutDurations = line
      .replace(/\b\d+(?:\.\d+)?\s*(?:ms|secs?|seconds?|s)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (withoutDurations.length > 0) extracted.push(withoutDurations);
  }
  if (extracted.length === 0) return null;
  return clamp(extracted.join('\n'), MAX_FINGERPRINT_INPUT_CHARS);
}

function resolutionForVariant(variant, project, file) {
  if (typeof variant === 'string' && variant.length > 0 && variant !== 'auto') {
    return boundedText(variant, MAX_PROFILE_CHARS, 'default');
  }
  if (typeof project === 'string' && project.endsWith('apps/mobile')) {
    const name = typeof file === 'string' ? file : '';
    return /\.mounted\.test\.tsx$/.test(name) ? 'mobile-mounted' : 'mobile-pure';
  }
  return 'default';
}

function normalizeProfile(raw, runner, variant) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const defaultRuntime =
    runner === 'jest' ? 'node-jest' : runner === 'vitest' ? 'node-vitest' : 'node-script';
  return {
    runtime: boundedText(source.runtime, 64, defaultRuntime),
    configuration: boundedText(source.configuration, MAX_PROFILE_CHARS, variant),
    toolchain: boundedText(source.toolchain, MAX_PROFILE_CHARS, 'node'),
    cache: boundedText(source.cache, 64, 'unknown'),
    fixture: boundedText(source.fixture, 64, 'none'),
  };
}

function recoveryForFile(recovery, keys) {
  if (typeof recovery === 'string' && RECOVERY_VALUES.has(recovery)) return recovery;
  if (recovery === null || typeof recovery !== 'object') return 'none';
  const byFile = recovery.byFile;
  if (byFile && typeof byFile === 'object') {
    for (const key of keys) {
      if (typeof key !== 'string') continue;
      const value = byFile[key];
      if (typeof value === 'string' && RECOVERY_VALUES.has(value)) return value;
    }
  }
  if (typeof recovery.default === 'string' && RECOVERY_VALUES.has(recovery.default)) {
    return recovery.default;
  }
  return 'none';
}

function boundedTree(value) {
  const text = boundedOptionalText(value, MAX_SHA_CHARS);
  return text !== null && /^[0-9a-f]{40,64}$/.test(text) ? text : null;
}

function baseFields(context, project, attempt) {
  const job = boundedText(context?.job, MAX_ID_CHARS, 'local');
  const shardValue =
    context?.shard === null || context?.shard === undefined
      ? null
      : boundedId(context.shard, 64, null);
  const commandId = boundedText(
    context?.commandId,
    MAX_ID_CHARS,
    `${job}:${project}:${shardValue ?? '0'}:attempt${attempt}`
  );
  const testedSha = boundedText(context?.testedSha, MAX_SHA_CHARS, 'local');
  return {
    schema: EXECUTION_RECORD_SCHEMA,
    repo: boundedText(context?.repo, MAX_ID_CHARS, 'local'),
    workflow: boundedText(context?.workflow, MAX_ID_CHARS, 'local'),
    event: boundedText(context?.event, MAX_ID_CHARS, 'local'),
    runId: boundedText(context?.runId, MAX_SHA_CHARS, 'local'),
    runAttempt: boundedId(context?.runAttempt, 64, '1'),
    job,
    shard: shardValue,
    commandId,
    testedSha,
    tree: boundedTree(context?.tree),
  };
}

function makeRecord({
  base,
  runner,
  project,
  variant,
  file,
  attempt,
  status,
  durationMs,
  commandDurationMs,
  failureFingerprint,
  recovery,
  profile,
}) {
  return {
    ...base,
    runner,
    project,
    variant,
    file,
    attempt,
    status,
    durationMs,
    commandDurationMs,
    failureFingerprint,
    recovery,
    profile,
  };
}

function validateReportArgs({ runner, root, attempt }) {
  if (!SUPPORTED_REPORT_RUNNERS.has(runner)) {
    throw new Error(`unsupported execution-record runner: ${String(runner)}`);
  }
  if (typeof root !== 'string' || root.length === 0) {
    throw new Error('execution-record root must be a directory');
  }
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error('execution-record attempt must be a positive integer');
  }
}

/**
 * Normalize a Jest/Vitest JSON report into bounded per-file execution records.
 * Malformed or missing reports never throw: they produce an incomplete record.
 */
export function normalizeExecutionReport({
  runner,
  project,
  variant,
  root,
  attempt,
  report,
  exitCode: _exitCode = 0,
  elapsedMs = null,
  context = {},
}) {
  validateReportArgs({ runner, root, attempt });
  const projectName = boundedText(project, MAX_ID_CHARS, 'local');
  const base = baseFields(context, projectName, attempt);
  const commandDurationMs = validDurationMs(elapsedMs);
  const workspaceRoot =
    typeof context?.workspaceRoot === 'string' ? context.workspaceRoot : context?.repoRoot;
  const validReport =
    report !== null && typeof report === 'object' && Array.isArray(report.testResults);

  const buildOne = ({
    file,
    status,
    durationMs,
    fingerprint,
    commandDurationApplied,
    variantName,
    recovery,
  }) => {
    const resolvedVariant = resolutionForVariant(variantName, projectName, file);
    return makeRecord({
      base,
      runner,
      project: projectName,
      variant: resolvedVariant,
      file,
      attempt,
      status,
      durationMs,
      commandDurationMs: commandDurationApplied ? commandDurationMs : null,
      failureFingerprint: fingerprint,
      recovery,
      profile: normalizeProfile(context?.profile, runner, resolvedVariant),
    });
  };

  if (!validReport) {
    const resolvedVariant = resolutionForVariant(variant, projectName, null);
    return [
      makeRecord({
        base,
        runner,
        project: projectName,
        variant: resolvedVariant,
        file: null,
        attempt,
        status: 'incomplete',
        durationMs: null,
        commandDurationMs,
        failureFingerprint: null,
        recovery: recoveryForFile(context?.recovery, []),
        profile: normalizeProfile(context?.profile, runner, resolvedVariant),
      }),
    ];
  }

  const results = report.testResults;
  if (results.length === 0) {
    const resolvedVariant = resolutionForVariant(variant, projectName, null);
    return [
      makeRecord({
        base,
        runner,
        project: projectName,
        variant: resolvedVariant,
        file: null,
        attempt,
        status: 'no-tests',
        durationMs: null,
        commandDurationMs,
        failureFingerprint: null,
        recovery: recoveryForFile(context?.recovery, []),
        profile: normalizeProfile(context?.profile, runner, resolvedVariant),
      }),
    ];
  }

  const records = [];
  for (const entry of results) {
    if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string') {
      continue;
    }
    const file = repoRelativeFile(entry.name, root, context);
    if (file === null) continue;
    const status = executionStatusOfEntry(entry);
    const assertions = assertionsOf(entry);
    const failureFingerprint =
      status === 'failed'
        ? failureFingerprintFor({
            file,
            assertions,
            message: suiteFailureText(entry),
            root,
            workspaceRoot,
          })
        : null;
    const keys = [entry.name, resolve(root, entry.name), resolve(entry.name), file];
    const record = buildOne({
      file,
      status,
      durationMs: entryDurationMs(entry, assertions),
      fingerprint: failureFingerprint,
      commandDurationApplied: records.length === 0,
      variantName: variant,
      recovery: recoveryForFile(context?.recovery, keys),
    });
    records.push(record);
  }
  if (records.length === 0) {
    const resolvedVariant = resolutionForVariant(variant, projectName, null);
    return [
      makeRecord({
        base,
        runner,
        project: projectName,
        variant: resolvedVariant,
        file: null,
        attempt,
        status: 'incomplete',
        durationMs: null,
        commandDurationMs,
        failureFingerprint: null,
        recovery: recoveryForFile(context?.recovery, []),
        profile: normalizeProfile(context?.profile, runner, resolvedVariant),
      }),
    ];
  }
  return records;
}

export function buildScriptCommandRecord({
  name,
  exitCode,
  signal = null,
  elapsedMs = null,
  output = '',
  context = {},
  root = null,
  env = process.env,
}) {
  const commandId = boundedText(name ?? context?.commandId, MAX_ID_CHARS, 'unknown-command');
  const project = boundedText(context?.project, MAX_ID_CHARS, 'scripts');
  const variant = boundedText(context?.variant, MAX_PROFILE_CHARS, 'named-command');
  const passed = exitCode === 0 && signal === null;
  const status = passed ? 'passed' : 'failed';
  const workspaceRoot =
    context?.repoRoot ?? context?.workspaceRoot ?? env?.GITHUB_WORKSPACE ?? root ?? null;
  const mergedContext = {
    ...context,
    repo: context?.repo ?? env?.GITHUB_REPOSITORY,
    workflow: context?.workflow ?? env?.GITHUB_WORKFLOW,
    event: context?.event ?? env?.GITHUB_EVENT_NAME,
    runId: context?.runId ?? env?.GITHUB_RUN_ID,
    runAttempt: context?.runAttempt ?? env?.GITHUB_RUN_ATTEMPT,
    job: context?.job ?? env?.GITHUB_JOB,
    testedSha: context?.testedSha ?? env?.GITHUB_SHA,
    tree: context?.tree ?? null,
    commandId,
  };
  const base = baseFields(mergedContext, project, 1);
  const extractedFailure = status === 'failed' ? extractFailureLines(output) : null;
  const fingerprint =
    extractedFailure !== null
      ? failureFingerprintFor({
          file: commandId,
          message: extractedFailure,
          root,
          workspaceRoot,
        })
      : null;
  return makeRecord({
    base,
    runner: 'script',
    project,
    variant,
    file: null,
    attempt: 1,
    status,
    durationMs: null,
    commandDurationMs: validDurationMs(elapsedMs),
    failureFingerprint: fingerprint,
    recovery: 'none',
    profile: normalizeProfile(context?.profile, 'script', variant),
  });
}

export function executionRecordKey(record) {
  return [
    record?.runner ?? '',
    record?.project ?? '',
    record?.variant ?? '',
    record?.file ?? '',
    record?.attempt ?? '',
    record?.commandId ?? '',
  ].join('|');
}

export function executionFileFor(filePath, root, workspaceRoot = null) {
  return repoRelativeFile(filePath, root, { repoRoot: workspaceRoot, workspaceRoot });
}

export function executionRecordsEnabled(env = process.env) {
  return env?.[EXECUTION_RECORDS_ENV]?.trim() === '1';
}

export function warnExecutionRecord(error) {
  const message = error instanceof Error ? error.message : String(error);
  try {
    writeSync(2, `${EXECUTION_RECORD_MARKER} warning: ${message}\n`);
  } catch {
    // A failed warning is dropped silently and never changes the exit status.
  }
}

export function createExecutionRecordStream({ fd = 1, onError } = {}) {
  const stream = createWriteStream('', { fd, autoClose: false });
  let handled = false;
  stream.on('error', error => {
    if (handled) return;
    handled = true;
    try {
      onError?.(error);
    } catch {
      // A recorder warning must never escape the recorder.
    }
  });
  return stream;
}

export function attachRecordStreamErrorHandler(stream, onError) {
  if (!stream || typeof stream.on !== 'function') return () => {};
  let handled = false;
  const handler = error => {
    if (handled) return;
    handled = true;
    try {
      onError?.(error);
    } catch {
      // A recorder warning must never escape the recorder.
    }
  };
  stream.on('error', handler);
  return () => {
    if (typeof stream.off === 'function') stream.off('error', handler);
    else if (typeof stream.removeListener === 'function') stream.removeListener('error', handler);
  };
}

function recordPriority(record) {
  if (record.attempt > 1) return 0;
  if (record.status === 'failed') return 1;
  if (record.status === 'incomplete' || record.recovery !== 'none') return 2;
  return 3;
}

function batchHeaderFor(record) {
  return {
    schema: EXECUTION_RECORD_BATCH_SCHEMA,
    repo: record.repo,
    workflow: record.workflow,
    event: record.event,
    runId: record.runId,
    runAttempt: record.runAttempt,
    job: record.job,
    shard: record.shard,
    commandId: record.commandId,
    testedSha: record.testedSha,
    tree: record.tree,
    runner: record.runner,
    project: record.project,
    profile: record.profile,
  };
}

function batchRowFor(record, command) {
  return {
    command,
    file: record.file,
    variant: record.variant,
    attempt: record.attempt,
    status: record.status,
    durationMs: record.durationMs,
    commandDurationMs: record.commandDurationMs,
    failureFingerprint: record.failureFingerprint,
    recovery: record.recovery,
  };
}

export function decodeExecutionRecordLines(text) {
  const records = [];
  const truncations = [];
  const headers = new Map();
  const rows = [];
  for (const line of String(text ?? '').split('\n')) {
    if (!line.startsWith(`${EXECUTION_RECORD_MARKER} `)) continue;
    let parsed;
    try {
      parsed = JSON.parse(line.slice(EXECUTION_RECORD_MARKER.length + 1));
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== 'object') continue;
    if (parsed.schema === EXECUTION_RECORD_BATCH_SCHEMA) {
      if (typeof parsed.command === 'string') headers.set(parsed.command, parsed);
      continue;
    }
    if (parsed.schema === EXECUTION_RECORD_TRUNCATION_SCHEMA) {
      truncations.push(parsed);
      continue;
    }
    if (typeof parsed.command === 'string') rows.push(parsed);
  }
  for (const row of rows) {
    const header = headers.get(row.command);
    if (header === undefined) continue;
    const { schema: _headerSchema, command: _headerCommand, ...identity } = header;
    const { command: _rowCommand, ...rowFields } = row;
    records.push({ schema: EXECUTION_RECORD_SCHEMA, ...identity, ...rowFields });
  }
  return { records, truncations };
}

export function createExecutionRecordEmitter({
  stream = process.stdout,
  maxBytes = DEFAULT_MAX_JOB_RECORD_BYTES,
} = {}) {
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  const recordBudget = Math.max(0, limit - TRUNCATION_MARKER_RESERVED_BYTES);
  const seen = new Set();
  const headers = new Map();
  let nextCommandNumber = 1;
  let bytesUsed = 0;
  let emittedRecords = 0;
  let droppedRecords = 0;
  let truncated = false;

  return {
    emit(records) {
      if (!Array.isArray(records)) return { emitted: 0, dropped: 0, truncated };
      const ordered = records
        .map((record, index) => ({ record, index }))
        .filter(({ record }) => record !== null && typeof record === 'object')
        .sort(
          (left, right) =>
            recordPriority(left.record) - recordPriority(right.record) || left.index - right.index
        );
      let emitted = 0;
      let truncatedThisCall = false;
      for (const { record } of ordered) {
        const key = executionRecordKey(record);
        if (seen.has(key)) continue;
        const headerKey = JSON.stringify(batchHeaderFor(record));
        let headerEntry = headers.get(headerKey);
        if (headerEntry === undefined) {
          headerEntry = {
            command: `c${nextCommandNumber}`,
            header: { ...batchHeaderFor(record), command: `c${nextCommandNumber}` },
            emitted: false,
          };
          nextCommandNumber += 1;
          headers.set(headerKey, headerEntry);
        }
        const headerLine = headerEntry.emitted
          ? ''
          : `${EXECUTION_RECORD_MARKER} ${JSON.stringify(headerEntry.header)}\n`;
        const rowLine = `${EXECUTION_RECORD_MARKER} ${JSON.stringify(
          batchRowFor(record, headerEntry.command)
        )}\n`;
        const needed = Buffer.byteLength(headerLine, 'utf8') + Buffer.byteLength(rowLine, 'utf8');
        if (bytesUsed + needed > recordBudget) {
          droppedRecords += 1;
          truncated = true;
          truncatedThisCall = true;
          continue;
        }
        if (headerLine.length > 0) stream.write(headerLine);
        stream.write(rowLine);
        headerEntry.emitted = true;
        seen.add(key);
        bytesUsed += needed;
        emittedRecords += 1;
        emitted += 1;
      }
      if (truncatedThisCall) {
        const marker = `${EXECUTION_RECORD_MARKER} ${JSON.stringify({
          schema: EXECUTION_RECORD_TRUNCATION_SCHEMA,
          truncated: true,
          limitBytes: limit,
          emittedRecords,
          droppedRecords,
        })}\n`;
        stream.write(marker);
      }
      return { emitted, dropped: droppedRecords, truncated };
    },
    stats() {
      return { emittedRecords, droppedRecords, truncated, bytesUsed };
    },
  };
}
