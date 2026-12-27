import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const EXECUTION_RECORD_SCHEMA = 'ci-execution-record-v1';
export const EXECUTION_RECORD_TRUNCATION_SCHEMA = 'ci-execution-record-truncation-v1';
export const EXECUTION_RECORD_MARKER = '[execution-record]';
export const EXECUTION_RECORDS_ENV = 'CI_EXECUTION_RECORDS';
export const DEFAULT_MAX_JOB_RECORD_BYTES = 65_536;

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

function boundedText(value, maxChars, fallback) {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (cleaned.length === 0) return fallback;
  return clamp(cleaned, maxChars);
}

function boundedOptionalText(value, maxChars) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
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
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function entryDurationMs(entry) {
  if (Object.hasOwn(entry, 'duration')) {
    return validDurationMs(entry.duration);
  }
  if (typeof entry.startTime === 'number' && typeof entry.endTime === 'number') {
    if (!Number.isFinite(entry.startTime) || !Number.isFinite(entry.endTime)) return null;
    const delta = entry.endTime - entry.startTime;
    return delta >= 0 ? Math.round(delta) : null;
  }
  return null;
}

function assertionsOf(entry) {
  return Array.isArray(entry.assertionResults)
    ? entry.assertionResults.filter(assertion => assertion && typeof assertion === 'object')
    : [];
}

function statusOfEntry(entry) {
  const assertions = assertionsOf(entry);
  if (entry.status === 'failed' || assertions.some(assertion => assertion.status === 'failed')) {
    return 'failed';
  }
  if (
    entry.status === 'passed' ||
    (assertions.length > 0 && assertions.every(assertion => assertion.status === 'passed'))
  ) {
    return 'passed';
  }
  if (
    SKIPPED_STATUSES.has(entry.status) ||
    (assertions.length > 0 && assertions.every(assertion => SKIPPED_STATUSES.has(assertion.status)))
  ) {
    return 'skipped';
  }
  return 'incomplete';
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
    tree: boundedText(context?.tree, MAX_SHA_CHARS, testedSha),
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
  exitCode = 0,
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
    const status = statusOfEntry(entry);
    const assertions = assertionsOf(entry);
    const failureFingerprint =
      status === 'failed'
        ? failureFingerprintFor({
            file,
            assertions,
            message: typeof entry.message === 'string' ? entry.message : '',
            root,
            workspaceRoot,
          })
        : null;
    const keys = [entry.name, resolve(root, entry.name), resolve(entry.name), file];
    const record = buildOne({
      file,
      status,
      durationMs: entryDurationMs(entry),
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
  if (exitCode !== 0 && records.every(record => record.status === 'passed')) {
    // A non-zero exit with an all-passing report is untrustworthy for telemetry.
    for (const record of records) {
      if (record.status === 'passed') record.status = 'incomplete';
    }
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
    tree: context?.tree ?? env?.GITHUB_TREE ?? context?.testedSha ?? env?.GITHUB_SHA,
    commandId,
  };
  const base = baseFields(mergedContext, project, 1);
  const fingerprint =
    status === 'failed'
      ? failureFingerprintFor({
          file: commandId,
          message: typeof output === 'string' ? output : '',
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
  process.stderr.write(`${EXECUTION_RECORD_MARKER} warning: ${message}\n`);
}

export function createExecutionRecordEmitter({
  stream = process.stdout,
  maxBytes = DEFAULT_MAX_JOB_RECORD_BYTES,
} = {}) {
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  const recordBudget = Math.max(0, limit - TRUNCATION_MARKER_RESERVED_BYTES);
  const seen = new Set();
  let bytesUsed = 0;
  let emittedRecords = 0;
  let droppedRecords = 0;
  let truncated = false;

  return {
    emit(records) {
      if (!Array.isArray(records)) return { emitted: 0, dropped: 0, truncated };
      let emitted = 0;
      for (const record of records) {
        if (record === null || typeof record !== 'object') continue;
        const key = executionRecordKey(record);
        if (seen.has(key)) continue;
        const line = `${EXECUTION_RECORD_MARKER} ${JSON.stringify(record)}\n`;
        const lineBytes = Buffer.byteLength(line, 'utf8');
        if (bytesUsed + lineBytes > recordBudget) {
          droppedRecords += 1;
          if (!truncated) {
            truncated = true;
            const marker = `${EXECUTION_RECORD_MARKER} ${JSON.stringify({
              schema: EXECUTION_RECORD_TRUNCATION_SCHEMA,
              truncated: true,
              limitBytes: limit,
              emittedRecords,
            })}\n`;
            stream.write(marker);
          }
          continue;
        }
        stream.write(line);
        seen.add(key);
        bytesUsed += lineBytes;
        emittedRecords += 1;
        emitted += 1;
      }
      return { emitted, dropped: droppedRecords, truncated };
    },
    stats() {
      return { emittedRecords, droppedRecords, truncated, bytesUsed };
    },
  };
}
