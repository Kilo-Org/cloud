import { spawnSync as spawnSyncProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const EXECUTION_RECORD_SCHEMA = 'ci-execution-record-v1';
export const EXECUTION_RECORD_BATCH_SCHEMA = 'ci-execution-record-batch-v1';
export const EXECUTION_RECORD_TRAILER_SCHEMA = 'ci-execution-record-trailer-v1';
export const EXECUTION_RECORD_TRUNCATION_SCHEMA = 'ci-execution-record-truncation-v1';
export const EXECUTION_RECORD_MARKER = '[execution-record]';
export const EXECUTION_RECORDS_ENV = 'CI_EXECUTION_RECORDS';
export const DEFAULT_MAX_JOB_RECORD_BYTES = 524_288;
export const RECORD_WRITE_TIMEOUT_MS = 2_000;
export const RECORD_FLUSH_MAX_MS = 30_000;
export const MAX_REDACTION_INPUT_CHARS = 8_192;

const MAX_FILE_CHARS = 512;
const MAX_ID_CHARS = 256;
const MAX_SHA_CHARS = 128;
const MAX_PROFILE_CHARS = 128;
const MAX_FINGERPRINT_INPUT_CHARS = 2000;
const SUPPORTED_REPORT_RUNNERS = new Set(['jest', 'vitest']);
const RECOVERY_VALUES = new Set(['none', 'recovered', 'persistent', 'inconclusive']);
const SKIPPED_STATUSES = new Set(['skipped', 'pending', 'todo', 'disabled']);
const RECORD_STATUSES = new Set(['passed', 'failed', 'skipped', 'incomplete', 'no-tests']);

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_ESCAPE_PATTERN = new RegExp(
  `${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`,
  'g'
);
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
  let scrubbed = stripAnsi(clamp(String(value ?? ''), MAX_REDACTION_INPUT_CHARS));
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

function normalizeFingerprintText(value, bases, redact = redactSensitiveText) {
  const raw = typeof value === 'string' ? value : String(value ?? '');
  let text = redact(clamp(raw, MAX_REDACTION_INPUT_CHARS));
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
  redact = redactSensitiveText,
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
    if (name.trim().length > 0) parts.push(`name:${normalizeFingerprintText(name, bases, redact)}`);
    for (const entry of messages) {
      parts.push(`message:${normalizeFingerprintText(entry, bases, redact)}`);
    }
  }
  if (parts.length === 0 && typeof message === 'string' && message.trim().length > 0) {
    parts.push(`message:${normalizeFingerprintText(message, bases, redact)}`);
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
  let onError = null;
  try {
    onError = () => {};
    process.stderr.once('error', onError);
    process.stderr.write(`${EXECUTION_RECORD_MARKER} warning: ${message}\n`, () => {
      queueMicrotask(() => process.stderr.off?.('error', onError));
    });
  } catch {
    if (onError !== null) process.stderr.off?.('error', onError);
    // A failed warning is dropped silently and never changes the exit status.
  }
}

export function flushOutput(stream) {
  if (!stream || typeof stream.write !== 'function') return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    let idleTimer = null;
    let overallTimer = null;
    let progressTimer = null;
    let onError = null;
    let onDrain = null;
    let lastLength = stream.writableLength ?? 0;
    let lastBytes = stream.bytesWritten ?? 0;
    const finish = (removeErrorListener = true) => {
      if (settled) {
        if (removeErrorListener && onError !== null && typeof stream.off === 'function') {
          stream.off('error', onError);
        }
        return;
      }
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(overallTimer);
      clearInterval(progressTimer);
      if (removeErrorListener && onError !== null && typeof stream.off === 'function') {
        stream.off('error', onError);
      }
      if (onDrain !== null && typeof stream.off === 'function') stream.off('drain', onDrain);
      resolve();
    };
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(finish, RECORD_WRITE_TIMEOUT_MS);
    };
    onError = () => {
      if (settled) {
        if (typeof stream.off === 'function') stream.off('error', onError);
        return;
      }
      finish();
    };
    onDrain = () => armIdle();
    overallTimer = setTimeout(finish, RECORD_FLUSH_MAX_MS);
    progressTimer = setInterval(() => {
      const length = stream.writableLength ?? 0;
      const bytes = stream.bytesWritten ?? 0;
      if (length < lastLength || bytes > lastBytes) {
        lastLength = length;
        lastBytes = bytes;
        armIdle();
      }
    }, 100);
    armIdle();
    try {
      if (typeof stream.once === 'function') stream.once('error', onError);
      if (typeof stream.on === 'function') stream.on('drain', onDrain);
      stream.write('', error => {
        if (error) {
          queueMicrotask(() => {
            if (typeof stream.off === 'function') stream.off('error', onError);
          });
          finish(false);
        } else {
          finish();
        }
      });
    } catch {
      finish();
    }
  });
}

function lineFor(message) {
  return `${EXECUTION_RECORD_MARKER} ${JSON.stringify(message)}\n`;
}

function recordPriority(record) {
  if (record.attempt > 1) return 0;
  if (record.status === 'failed') return 1;
  if (record.status === 'incomplete' || record.recovery !== 'none') return 2;
  return 3;
}

const PROCESS_COMMAND_PREFIX = createHash('sha256')
  .update(`${process.pid}:${Date.now()}:${Math.random()}`)
  .digest('hex')
  .slice(0, 6);
let nextProcessCommandNumber = 1;

function nextCommandId() {
  const id = `c${PROCESS_COMMAND_PREFIX}-${nextProcessCommandNumber}`;
  nextProcessCommandNumber += 1;
  return id;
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

function batchTrailerFor(header, rows, truncated, droppedRows) {
  const { schema: _schema, ...identity } = header;
  return {
    schema: EXECUTION_RECORD_TRAILER_SCHEMA,
    ...identity,
    rows,
    truncated,
    droppedRows,
  };
}

function isNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validTrailerMessage(parsed) {
  return (
    typeof parsed.command === 'string' &&
    parsed.command.length > 0 &&
    Number.isInteger(parsed.rows) &&
    parsed.rows >= 0 &&
    Number.isInteger(parsed.droppedRows) &&
    parsed.droppedRows >= 0 &&
    typeof parsed.truncated === 'boolean'
  );
}

function validRowMessage(parsed) {
  const command =
    typeof parsed.command === 'string' && parsed.command.length > 0 ? parsed.command : null;
  if (command === null) return { valid: false, command: null };
  const valid =
    (parsed.file === null ||
      (typeof parsed.file === 'string' &&
        parsed.file.length > 0 &&
        parsed.file.length <= MAX_FILE_CHARS)) &&
    typeof parsed.variant === 'string' &&
    parsed.variant.length > 0 &&
    parsed.variant.length <= MAX_PROFILE_CHARS &&
    Number.isInteger(parsed.attempt) &&
    parsed.attempt >= 1 &&
    typeof parsed.status === 'string' &&
    RECORD_STATUSES.has(parsed.status) &&
    (parsed.durationMs === null || isNonNegativeNumber(parsed.durationMs)) &&
    (parsed.commandDurationMs === null || isNonNegativeNumber(parsed.commandDurationMs)) &&
    (parsed.failureFingerprint === null ||
      (typeof parsed.failureFingerprint === 'string' &&
        /^[0-9a-f]{64}$/.test(parsed.failureFingerprint))) &&
    typeof parsed.recovery === 'string' &&
    RECOVERY_VALUES.has(parsed.recovery);
  if (!valid) return { valid: false, command };
  return {
    valid: true,
    command,
    row: {
      command,
      file: parsed.file,
      variant: parsed.variant,
      attempt: parsed.attempt,
      status: parsed.status,
      durationMs: parsed.durationMs,
      commandDurationMs: parsed.commandDurationMs,
      failureFingerprint: parsed.failureFingerprint,
      recovery: parsed.recovery,
    },
  };
}

function payloadCommand(payload) {
  const match = /"command"\s*:\s*"([^"\\]+)"/.exec(payload);
  return match === null ? null : match[1];
}

export function decodeExecutionRecordLines(text) {
  const records = [];
  const truncations = [];
  const orphans = [];
  const headers = new Map();
  const trailers = new Map();
  const rows = [];
  const batchStats = new Map();
  const statsFor = command => {
    let stats = batchStats.get(command);
    if (stats === undefined) {
      stats = {
        headerSeen: false,
        headerDamaged: false,
        trailerSeen: false,
        trailerDamaged: false,
        decodedRows: 0,
        rejectedRows: 0,
      };
      batchStats.set(command, stats);
    }
    return stats;
  };
  let unparsedMarkerLines = 0;
  let rejectedRows = 0;
  let unattributedDamagedTrailer = 0;
  for (const line of String(text ?? '').split('\n')) {
    const cleaned = stripAnsi(line);
    const markerIndex = cleaned.indexOf(EXECUTION_RECORD_MARKER);
    if (markerIndex === -1) continue;
    const payload = cleaned.slice(markerIndex + EXECUTION_RECORD_MARKER.length).trim();
    let parsed = null;
    if (payload.length > 0) {
      try {
        const candidate = JSON.parse(payload);
        if (candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) {
          parsed = candidate;
        }
      } catch {
        parsed = null;
      }
    }
    if (parsed === null) {
      unparsedMarkerLines += 1;
      const command = payloadCommand(payload);
      if (payload.includes(EXECUTION_RECORD_BATCH_SCHEMA)) {
        if (command !== null) statsFor(command).headerDamaged = true;
      } else if (payload.includes(EXECUTION_RECORD_TRAILER_SCHEMA)) {
        if (command === null) unattributedDamagedTrailer += 1;
        else statsFor(command).trailerDamaged = true;
      }
      continue;
    }
    if (parsed.schema === EXECUTION_RECORD_BATCH_SCHEMA) {
      if (typeof parsed.command === 'string' && parsed.command.length > 0) {
        headers.set(parsed.command, parsed);
        statsFor(parsed.command).headerSeen = true;
      } else {
        unparsedMarkerLines += 1;
      }
      continue;
    }
    if (parsed.schema === EXECUTION_RECORD_TRAILER_SCHEMA) {
      if (validTrailerMessage(parsed)) {
        trailers.set(parsed.command, parsed);
        statsFor(parsed.command).trailerSeen = true;
      } else {
        unparsedMarkerLines += 1;
        if (typeof parsed.command === 'string' && parsed.command.length > 0) {
          statsFor(parsed.command).trailerDamaged = true;
        } else {
          unattributedDamagedTrailer += 1;
        }
      }
      continue;
    }
    if (parsed.schema === EXECUTION_RECORD_TRUNCATION_SCHEMA) {
      truncations.push(parsed);
      continue;
    }
    const validated = validRowMessage(parsed);
    if (!validated.valid) {
      rejectedRows += 1;
      if (validated.command !== null) statsFor(validated.command).rejectedRows += 1;
      continue;
    }
    statsFor(validated.command);
    rows.push(validated.row);
  }
  for (const row of rows) {
    const source = headers.get(row.command) ?? trailers.get(row.command);
    if (source === undefined) {
      orphans.push(row);
      continue;
    }
    const {
      schema: _sourceSchema,
      command: _sourceCommand,
      rows: _trailerRows,
      truncated: _trailerTruncated,
      droppedRows: _trailerDroppedRows,
      ...identity
    } = source;
    const { command: _rowCommand, ...rowFields } = row;
    records.push({ schema: EXECUTION_RECORD_SCHEMA, ...identity, ...rowFields });
    statsFor(row.command).decodedRows += 1;
  }
  const batches = [];
  for (const [command, stats] of batchStats) {
    const header = headers.get(command);
    const trailer = trailers.get(command);
    const trailerSeen = trailer !== undefined;
    const headerDamaged = header === undefined || stats.headerDamaged;
    const trailerDamaged = stats.trailerDamaged || (!trailerSeen && unattributedDamagedTrailer > 0);
    batches.push({
      command,
      expectedRows: trailerSeen ? trailer.rows : null,
      decodedRows: stats.decodedRows,
      droppedRows: trailerSeen ? trailer.droppedRows : null,
      truncated: trailerSeen ? trailer.truncated : null,
      trailerSeen,
      headerDamaged,
      trailerDamaged,
      rejectedRows: stats.rejectedRows,
    });
  }
  const complete =
    batches.length > 0 &&
    unparsedMarkerLines === 0 &&
    rejectedRows === 0 &&
    orphans.length === 0 &&
    truncations.length === 0 &&
    batches.every(
      batch =>
        batch.trailerSeen &&
        !batch.headerDamaged &&
        !batch.trailerDamaged &&
        batch.truncated === false &&
        batch.droppedRows === 0 &&
        batch.expectedRows === batch.decodedRows
    );
  return {
    records,
    truncations,
    orphans,
    orphanCount: orphans.length,
    batches,
    unparsedMarkerLines,
    rejectedRows,
    complete,
  };
}

export function createExecutionRecordEmitter({
  stream = process.stdout,
  maxBytes = DEFAULT_MAX_JOB_RECORD_BYTES,
  maxProcessBytes = DEFAULT_MAX_JOB_RECORD_BYTES,
  maxWriteMs = RECORD_WRITE_TIMEOUT_MS,
  onError,
  now = () => performance.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = handle => clearTimeout(handle),
} = {}) {
  const batchLimit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  const processLimit = Number.isFinite(maxProcessBytes)
    ? Math.max(0, Math.floor(maxProcessBytes))
    : 0;
  const writeLimit = Number.isFinite(maxWriteMs) ? Math.max(0, maxWriteMs) : 0;
  const seen = new Set();
  let bytesUsed = 0;
  let emittedRecords = 0;
  let droppedRecords = 0;
  let truncated = false;
  let stopped = false;
  let warned = false;
  let unsettled = false;
  const reportFailure = error => {
    if (warned) return;
    warned = true;
    try {
      onError?.(error);
    } catch {
      // A recorder warning must never escape the recorder.
    }
  };
  const writeOnce = text =>
    new Promise(resolve => {
      let settled = false;
      let timer = null;
      let drainHandler = null;
      let onError = null;
      const deadline = now() + writeLimit;
      const timeoutError = () => new Error(`record write exceeded ${writeLimit} ms`);
      const detachError = () => {
        if (onError === null) return;
        if (typeof stream?.off === 'function') stream.off('error', onError);
        else if (typeof stream?.removeListener === 'function')
          stream.removeListener('error', onError);
        onError = null;
        unsettled = false;
      };
      const finishFailure = (error, deferDetach = false, keepListener = false) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimer(timer);
        if (drainHandler !== null && typeof stream.off === 'function') {
          stream.off('drain', drainHandler);
        }
        if (keepListener) unsettled = true;
        else if (deferDetach) queueMicrotask(detachError);
        else detachError();
        stopped = true;
        if (!keepListener) reportFailure(error);
        resolve(false);
      };
      const arm = () => {
        const remaining = deadline - now();
        if (remaining <= 0) {
          finishFailure(timeoutError(), false, true);
          return;
        }
        timer = setTimer(() => {
          timer = null;
          if (now() >= deadline) finishFailure(timeoutError(), false, true);
          else arm();
        }, remaining);
      };
      const finishSuccess = () => {
        if (settled) return;
        if (now() >= deadline) {
          finishFailure(timeoutError());
          return;
        }
        settled = true;
        if (timer !== null) clearTimer(timer);
        if (drainHandler !== null && typeof stream.off === 'function') {
          stream.off('drain', drainHandler);
        }
        detachError();
        resolve(true);
      };
      onError = error => {
        if (settled) {
          detachError();
          return;
        }
        finishFailure(error);
      };
      if (stream && typeof stream.on === 'function') stream.on('error', onError);
      arm();
      try {
        const returned = stream.write(text, error => {
          if (settled) {
            unsettled = false;
            if (error) queueMicrotask(detachError);
            else detachError();
            return;
          }
          if (error) finishFailure(error, true);
          else finishSuccess();
        });
        if (!settled && returned === false && typeof stream.once === 'function') {
          drainHandler = () => finishSuccess();
          stream.once('drain', drainHandler);
        }
      } catch (error) {
        finishFailure(error);
      }
    });
  const buildBatch = (group, command, budget) => {
    const header = { ...group.header, command };
    const headerLine = lineFor(header);
    const headerBytes = Buffer.byteLength(headerLine, 'utf8');
    const total = group.records.length;
    let rows = '';
    let rowBytes = 0;
    let kept = 0;
    const keptRecords = [];
    const trailerFor = count =>
      lineFor(batchTrailerFor(header, count, total - count > 0, total - count));
    for (const record of group.records) {
      const rowLine = lineFor(batchRowFor(record, command));
      const rowLen = Buffer.byteLength(rowLine, 'utf8');
      const trailer = trailerFor(kept + 1);
      if (headerBytes + rowBytes + rowLen + Buffer.byteLength(trailer, 'utf8') <= budget) {
        rows += rowLine;
        rowBytes += rowLen;
        kept += 1;
        keptRecords.push(record);
      }
    }
    const dropped = total - kept;
    return {
      text: `${headerLine}${rows}${trailerFor(kept)}`,
      kept,
      dropped,
      keptRecords,
    };
  };
  const runEmit = async records => {
    if (!Array.isArray(records)) return { emitted: 0, dropped: 0, truncated };
    const ordered = records
      .map((record, index) => ({ record, index }))
      .filter(({ record }) => record !== null && typeof record === 'object')
      .sort(
        (left, right) =>
          recordPriority(left.record) - recordPriority(right.record) || left.index - right.index
      );
    const callKeys = new Set();
    if (stopped) {
      let skipped = 0;
      for (const { record } of ordered) {
        const key = executionRecordKey(record);
        if (seen.has(key) || callKeys.has(key)) continue;
        callKeys.add(key);
        skipped += 1;
      }
      droppedRecords += skipped;
      if (skipped > 0) truncated = true;
      return { emitted: 0, dropped: skipped, truncated: skipped > 0 };
    }
    const groups = new Map();
    for (const { record } of ordered) {
      const rowKey = executionRecordKey(record);
      if (seen.has(rowKey) || callKeys.has(rowKey)) continue;
      callKeys.add(rowKey);
      const header = batchHeaderFor(record);
      const key = JSON.stringify(header);
      let group = groups.get(key);
      if (group === undefined) {
        group = { header, records: [] };
        groups.set(key, group);
      }
      group.records.push(record);
    }
    let payload = '';
    let payloadBytes = 0;
    let emitted = 0;
    let dropped = 0;
    let truncatedThisCall = false;
    for (const group of groups.values()) {
      const command = nextCommandId();
      const budget = Math.max(
        0,
        Math.min(batchLimit - payloadBytes, processLimit - bytesUsed - payloadBytes)
      );
      const built = buildBatch(group, command, budget);
      payload += built.text;
      payloadBytes += Buffer.byteLength(built.text, 'utf8');
      emitted += built.kept;
      dropped += built.dropped;
      if (built.dropped > 0) truncatedThisCall = true;
      for (const record of built.keptRecords) seen.add(executionRecordKey(record));
    }
    if (groups.size === 0) return { emitted: 0, dropped: 0, truncated };
    bytesUsed += payloadBytes;
    emittedRecords += emitted;
    droppedRecords += dropped;
    if (truncatedThisCall) truncated = true;
    await writeOnce(payload);
    return { emitted, dropped, truncated: truncatedThisCall };
  };
  let active = false;
  const queue = [];
  const startNext = () => {
    const item = queue.shift();
    if (item === undefined) {
      active = false;
      return;
    }
    active = true;
    let promise;
    try {
      promise = Promise.resolve(item.run());
    } catch (error) {
      promise = Promise.reject(error);
    }
    const settle = (value, failed) => {
      if (queue.length === 0) active = false;
      if (failed) item.reject(value);
      else item.resolve(value);
      if (queue.length > 0) startNext();
    };
    promise.then(
      value => settle(value, false),
      error => settle(error, true)
    );
  };
  return {
    emit(records) {
      return new Promise((resolve, reject) => {
        queue.push({ run: () => runEmit(records), resolve, reject });
        if (!active) startNext();
      });
    },
    hasPendingWrite() {
      return unsettled;
    },
    stats() {
      return { emittedRecords, droppedRecords, truncated, bytesUsed };
    },
  };
}
