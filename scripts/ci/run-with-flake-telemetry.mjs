#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  realpathSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RECORD_FLUSH_MAX_MS,
  RECORD_WRITE_TIMEOUT_MS,
  createExecutionRecordEmitter,
  createExecutionTreeResolver,
  executionFileFor,
  executionRecordsEnabled,
  executionStatusOfEntry,
  flushOutput,
  normalizeExecutionReport,
  redactSensitiveText,
} from './execution-record.mjs';
import { createExecutableTempDir } from './run-test-scripts.mjs';

const ignoreStdioError = () => {
  // A closed drain drops output silently; it must never crash the wrapper.
};
process.stdout.on('error', ignoreStdioError);
process.stderr.on('error', ignoreStdioError);

export const MAX_RERUN_FAILED_FILES = 3;
export const DEFAULT_FLAKE_REPORT_PATH = '/tmp/ci-flakes.jsonl';
export const DEFAULT_AXIOM_CI_FLAKES_DATASET = 'ci-flakes';
export const DEFAULT_AXIOM_API_URL = 'https://api.axiom.co';
export const AXIOM_TIMEOUT_MS = 5_000;

const SUPPORTED_RUNNERS = new Set(['jest', 'vitest']);
const DATASET_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const AXIOM_HOST_PATTERN = /^(?:[a-z0-9-]+\.)*axiom\.co$/i;
const MAX_EVENT_NAME_CHARS = 256;
const MAX_FILE_CHARS = 512;
const MAX_HASH_CHARS = 128;
const MAX_SHA_CHARS = 128;
const MAX_TEST_NAME_CHARS = 1024;
const MAX_WORKFLOW_CHARS = 256;
const MAX_EXCERPT_CHARS = 4000;

export function parseCliArgs(argv) {
  let runner;
  let root = process.cwd();
  let index = 0;
  for (; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      index += 1;
      break;
    }
    if (arg === '--runner') {
      runner = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--runner=')) {
      runner = arg.slice('--runner='.length);
    } else if (arg === '--root') {
      root = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--root=')) {
      root = arg.slice('--root='.length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!SUPPORTED_RUNNERS.has(runner)) {
    throw new Error('--runner must be jest or vitest');
  }
  if (typeof root !== 'string' || root.length === 0) {
    throw new Error('--root requires a directory');
  }
  const command = argv.slice(index);
  if (command.length === 0) {
    throw new Error('missing test command after --');
  }
  return { runner, root, command };
}

export function reporterArgsFor(runner, reportPath) {
  if (runner === 'jest') {
    return ['--json', `--outputFile=${reportPath}`];
  }
  if (runner === 'vitest') {
    return ['--reporter=default', '--reporter=json', `--outputFile.json=${reportPath}`];
  }
  throw new Error(`unsupported runner: ${runner}`);
}

export function runnerBinaryPath(runner, root) {
  return join(resolve(root), 'node_modules', '.bin', runner);
}

export function buildRerunInvocation(
  runner,
  root,
  failedFilePaths,
  { pnpmFilter = null, cwd = root } = {}
) {
  if (!SUPPORTED_RUNNERS.has(runner)) {
    throw new Error(`unsupported runner: ${runner}`);
  }
  if (!Array.isArray(failedFilePaths) || failedFilePaths.length === 0) {
    throw new Error('a rerun needs at least one failed test file');
  }
  const runnerArgs =
    runner === 'jest' ? ['--runTestsByPath', ...failedFilePaths] : ['run', ...failedFilePaths];
  if (typeof pnpmFilter === 'string' && pnpmFilter.length > 0) {
    return {
      command: 'pnpm',
      args: ['--filter', pnpmFilter, 'exec', runner, ...runnerArgs],
      cwd: resolve(cwd),
    };
  }
  return { command: runnerBinaryPath(runner, root), args: runnerArgs, cwd: resolve(root) };
}

function pnpmFilterOf(command) {
  if (basename(command[0]) !== 'pnpm') return null;
  for (let index = 1; index < command.length; index += 1) {
    const arg = command[index];
    if (arg === '--') return null;
    if (arg === '--filter' || arg === '-F') {
      const value = command[index + 1];
      return typeof value === 'string' && value.length > 0 ? value : null;
    }
    if (arg.startsWith('--filter=')) {
      const value = arg.slice('--filter='.length);
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

export function parseRunnerReportFile(reportPath) {
  if (!existsSync(reportPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(reportPath, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.testResults)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function isEmptyTestReport(report) {
  return report.testResults.length === 0 || report.numTotalTests === 0;
}

export function failedTestFilesFromReport(report) {
  if (report === null || typeof report !== 'object' || !Array.isArray(report.testResults)) {
    return null;
  }
  const failed = [];
  for (const entry of report.testResults) {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      typeof entry.name !== 'string' ||
      entry.name.length === 0
    ) {
      continue;
    }
    const assertions = Array.isArray(entry.assertionResults)
      ? entry.assertionResults.filter(assertion => assertion && typeof assertion === 'object')
      : [];
    const failedAssertions = assertions.filter(assertion => assertion.status === 'failed');
    if (entry.status !== 'failed' && failedAssertions.length === 0) continue;
    failed.push({
      name: entry.name,
      message: typeof entry.message === 'string' ? entry.message : '',
      assertions: failedAssertions,
    });
  }
  return failed;
}

function clamp(value, maxChars) {
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

function nonEmptyEnv(env, name, fallback) {
  const value = env?.[name];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

function pathToPosix(value) {
  return sep === '/' ? value : value.split(sep).join('/');
}

function relativeTestFile(filePath, root, env) {
  const absoluteFile = resolve(filePath);
  const bases = [nonEmptyEnv(env, 'GITHUB_WORKSPACE', ''), resolve(root)].filter(Boolean);
  for (const base of bases) {
    const rel = relative(resolve(base), absoluteFile);
    if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) {
      return clamp(pathToPosix(rel), MAX_FILE_CHARS);
    }
  }
  return clamp(pathToPosix(absoluteFile), MAX_FILE_CHARS);
}

export function redactFlakeExcerpt(value) {
  return redactSensitiveText(value);
}

function errorTextOf(failedFile) {
  const messages = failedFile.assertions.flatMap(assertion =>
    Array.isArray(assertion.failureMessages)
      ? assertion.failureMessages.filter(message => typeof message === 'string')
      : []
  );
  const raw = messages.length > 0 ? messages.join('\n') : failedFile.message;
  return clamp(redactFlakeExcerpt(raw).trim(), MAX_EXCERPT_CHARS);
}

function testNameOf(failedFile, relativeFile) {
  const names = failedFile.assertions
    .map(assertion => {
      if (typeof assertion.fullName === 'string' && assertion.fullName.trim().length > 0) {
        return assertion.fullName.trim();
      }
      if (typeof assertion.title === 'string' && assertion.title.trim().length > 0) {
        return assertion.title.trim();
      }
      return '';
    })
    .filter(Boolean);
  const uniqueNames = [...new Set(names)];
  const label = uniqueNames.length > 0 ? uniqueNames.join('; ') : relativeFile;
  return clamp(label, MAX_TEST_NAME_CHARS);
}

/**
 * Build the strict `ci-flake-v1` recovery records consumed by kilo-workflow's
 * `CiFlakeEventSchema`: one record per recovered failed test file.
 */
export function buildFlakeEvents({
  failedFiles,
  root,
  env = process.env,
  timestamp,
  attempt2DurationMs,
}) {
  return failedFiles.map(failedFile => {
    const testFile = relativeTestFile(failedFile.name, root, env);
    const testName = testNameOf(failedFile, testFile);
    const attempt1Excerpt = errorTextOf(failedFile);
    const attempt1ErrorHash = createHash('sha256')
      .update(`${testFile}\n${testName}\n${attempt1Excerpt}`)
      .digest('hex')
      .slice(0, MAX_HASH_CHARS);
    return {
      attempt1ErrorHash,
      attempt1Excerpt,
      attempt2DurationMs: Math.max(0, Math.round(attempt2DurationMs)),
      event: clamp(nonEmptyEnv(env, 'GITHUB_EVENT_NAME', 'local'), MAX_EVENT_NAME_CHARS),
      job: clamp(nonEmptyEnv(env, 'GITHUB_JOB', 'local'), MAX_EVENT_NAME_CHARS),
      repo: clamp(nonEmptyEnv(env, 'GITHUB_REPOSITORY', 'local'), MAX_EVENT_NAME_CHARS),
      sha: clamp(nonEmptyEnv(env, 'GITHUB_SHA', 'local'), MAX_SHA_CHARS),
      testFile,
      testName,
      timestamp,
      workflow: clamp(nonEmptyEnv(env, 'GITHUB_WORKFLOW', 'local'), MAX_WORKFLOW_CHARS),
    };
  });
}

function log(message) {
  process.stderr.write(`[flake-telemetry] ${message}\n`);
}

function restoreStdioBlocking() {
  try {
    process.stdout?._handle?.setBlocking?.(false);
  } catch {
    // Stdio may be a file or closed stream; nothing to restore.
  }
  try {
    process.stderr?._handle?.setBlocking?.(false);
  } catch {
    // Stdio may be a file or closed stream; nothing to restore.
  }
}

export function resolveFlakeReportPath(env = process.env) {
  return nonEmptyEnv(env, 'CI_FLAKE_REPORT_PATH', DEFAULT_FLAKE_REPORT_PATH);
}

export function resolveAxiomDataset(env = process.env) {
  const raw = env?.AXIOM_CI_FLAKES_DATASET;
  if (raw === undefined) return DEFAULT_AXIOM_CI_FLAKES_DATASET;
  const trimmed = String(raw).trim();
  return DATASET_PATTERN.test(trimmed) ? trimmed : null;
}

export function resolveAxiomBaseUrl(env = process.env, allowInsecureTestUrl = false) {
  const raw = nonEmptyEnv(env, 'AXIOM_API_URL', DEFAULT_AXIOM_API_URL);
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (!allowInsecureTestUrl) {
    if (parsed.protocol !== 'https:') return null;
    if (!AXIOM_HOST_PATTERN.test(parsed.hostname)) return null;
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function writeFlakeJsonl(events, reportPath) {
  if (events.length === 0) return;
  try {
    mkdirSync(dirname(reportPath), { recursive: true });
    appendFileSync(
      reportPath,
      `${events.map(event => JSON.stringify(event)).join('\n')}\n`,
      'utf8'
    );
  } catch (error) {
    log(`could not write ${reportPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function postFlakeEvents(
  events,
  { env = process.env, fetchImpl = globalThis.fetch, allowInsecureTestUrl = false } = {}
) {
  const token = nonEmptyEnv(env, 'AXIOM_API_TOKEN', '');
  if (!token) return { posted: false, reason: 'token_unset' };
  const dataset = resolveAxiomDataset(env);
  if (!dataset) {
    log('skipping Axiom ingest: AXIOM_CI_FLAKES_DATASET is not a valid dataset name');
    return { posted: false, reason: 'invalid_dataset' };
  }
  const baseUrl = resolveAxiomBaseUrl(env, allowInsecureTestUrl === true);
  if (!baseUrl) {
    log('skipping Axiom ingest: AXIOM_API_URL must be an https axiom.co URL');
    return { posted: false, reason: 'invalid_url' };
  }
  const url = `${baseUrl}/v1/datasets/${dataset}/ingest`;
  try {
    if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable');
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(events),
      signal: AbortSignal.timeout(AXIOM_TIMEOUT_MS),
    });
    if (!response || response.ok !== true) {
      log(`Axiom ingest failed with status ${response?.status ?? 'unknown'}`);
      return { posted: false, reason: 'http_error', status: response?.status ?? null };
    }
    return { posted: true };
  } catch (error) {
    log(`Axiom ingest failed: ${error instanceof Error ? error.message : String(error)}`);
    return { posted: false, reason: 'network_error' };
  }
}

export async function emitFlakeTelemetry(
  events,
  { env = process.env, fetchImpl = globalThis.fetch } = {}
) {
  writeFlakeJsonl(events, resolveFlakeReportPath(env));
  return await postFlakeEvents(events, { env, fetchImpl });
}

function exitCodeOf(result) {
  if (result?.error) {
    log(
      `failed to spawn test runner: ${result.error instanceof Error ? result.error.message : String(result.error)}`
    );
  }
  if (typeof result?.status === 'number') return result.status;
  if (typeof result?.signal === 'string') {
    const signalNumber = osConstants.signals[result.signal];
    return typeof signalNumber === 'number' ? 128 + signalNumber : 1;
  }
  return 1;
}

const executionTreeFor = createExecutionTreeResolver();

function wrapperExecutionContext({ runner, cwd, env, project, attempt }) {
  const job = nonEmptyEnv(env, 'GITHUB_JOB', 'local');
  const shard = nonEmptyEnv(env, 'SHARD', '');
  const repoRoot = nonEmptyEnv(env, 'GITHUB_WORKSPACE', resolve(cwd));
  return {
    repoRoot,
    repo: nonEmptyEnv(env, 'GITHUB_REPOSITORY', 'local'),
    workflow: nonEmptyEnv(env, 'GITHUB_WORKFLOW', 'local'),
    event: nonEmptyEnv(env, 'GITHUB_EVENT_NAME', 'local'),
    runId: nonEmptyEnv(env, 'GITHUB_RUN_ID', 'local'),
    runAttempt: nonEmptyEnv(env, 'GITHUB_RUN_ATTEMPT', '1'),
    job,
    shard: shard.length > 0 ? shard : null,
    commandId: `${job}:${project}:${shard.length > 0 ? shard : '0'}:attempt${attempt}`,
    testedSha: nonEmptyEnv(env, 'GITHUB_SHA', 'local'),
    tree: executionTreeFor(repoRoot),
    profile: {
      runtime: runner === 'jest' ? 'node-jest' : 'node-vitest',
      configuration: 'auto',
      toolchain: 'node',
      cache: nonEmptyEnv(env, 'CI_CACHE_CLASS', 'unknown'),
      fixture: 'none',
    },
  };
}

function wrapperProjectName(root, env) {
  const base = nonEmptyEnv(env, 'GITHUB_WORKSPACE', resolve(process.cwd()));
  const rel = relative(resolve(base), resolve(root));
  if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) {
    return pathToPosix(rel);
  }
  return basename(resolve(root));
}

/**
 * Attempt 1 runs the original command with a JSON report appended. A failure
 * in 1-3 test files reruns only those files once and records a recovered flake;
 * four or more failed files is systemic and fails fast with no retry.
 */
export async function runWithFlakeTelemetry({
  runner,
  root = process.cwd(),
  cwd = process.cwd(),
  command,
  env = process.env,
  spawn = spawnSync,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
  recordStream = null,
  recordWriteTimeoutMs = RECORD_WRITE_TIMEOUT_MS,
  createTempDir = createExecutableTempDir,
  makeReportDir = mkdtempSync,
  removeTempDir = rmSync,
}) {
  if (!SUPPORTED_RUNNERS.has(runner)) {
    throw new Error(`unsupported runner: ${runner}`);
  }
  if (!Array.isArray(command) || command.length === 0) {
    throw new Error('missing test command');
  }
  const runnerRoot = resolve(root);
  let executableTemp;
  let childEnv;
  let reportDir;
  let reportPath;
  let rerunReportPath;
  let recordsEnabled = false;
  try {
    recordsEnabled = executionRecordsEnabled(env);
  } catch {
    recordsEnabled = false;
  }
  let recordEmitter = null;
  const emitRecordsSafely = async build => {
    if (!recordsEnabled) return;
    try {
      const records = build();
      if (recordEmitter === null) {
        recordEmitter = createExecutionRecordEmitter({
          stream: recordStream ?? process.stdout,
          maxWriteMs: recordWriteTimeoutMs,
        });
      }
      await recordEmitter.emit(records);
    } catch {
      // Record emission is best effort; a missing batch trailer is the loss signal.
    }
  };
  const project = wrapperProjectName(runnerRoot, env);
  const workspaceRoot = nonEmptyEnv(env, 'GITHUB_WORKSPACE', resolve(cwd));
  const normalizeAttempt = ({ attempt, report, exitCode, elapsedMs, recovery, context = {} }) =>
    normalizeExecutionReport({
      runner,
      project,
      variant: 'auto',
      root: runnerRoot,
      attempt,
      report,
      exitCode,
      elapsedMs,
      context: {
        ...wrapperExecutionContext({ runner, cwd, env, project, attempt }),
        ...context,
        recovery,
      },
    });
  try {
    executableTemp = createTempDir({ env, cwd });
    childEnv = executableTemp.env;
    reportDir = makeReportDir(join(tmpdir(), 'ci-flake-telemetry-'));
    reportPath = join(reportDir, 'report.json');
    rerunReportPath = join(reportDir, 'rerun-report.json');
    const attempt1 = {
      command: command[0],
      args: [...command.slice(1), ...reporterArgsFor(runner, reportPath)],
    };
    const startedAt1 = Date.now();
    const result1 = spawn(attempt1.command, attempt1.args, {
      cwd: resolve(cwd),
      env: childEnv,
      stdio: 'inherit',
    });
    restoreStdioBlocking();
    const elapsed1Ms = Math.max(0, Math.round(Date.now() - startedAt1));
    const exit1 = exitCodeOf(result1);
    const report = parseRunnerReportFile(reportPath);
    if (exit1 === 0) {
      await emitRecordsSafely(() =>
        normalizeAttempt({
          attempt: 1,
          report,
          exitCode: 0,
          elapsedMs: elapsed1Ms,
          recovery: 'none',
        })
      );
      return report && isEmptyTestReport(report)
        ? { kind: 'no_tests', exitCode: 0 }
        : { kind: 'clean_pass', exitCode: 0 };
    }
    const failedFiles = failedTestFilesFromReport(report);
    if (failedFiles === null) {
      await emitRecordsSafely(() =>
        normalizeAttempt({
          attempt: 1,
          report,
          exitCode: exit1,
          elapsedMs: elapsed1Ms,
          recovery: 'none',
        })
      );
      return { kind: 'failed', exitCode: exit1, reason: 'unparseable_report' };
    }
    if (failedFiles.length === 0) {
      await emitRecordsSafely(() =>
        normalizeAttempt({
          attempt: 1,
          report,
          exitCode: exit1,
          elapsedMs: elapsed1Ms,
          recovery: 'none',
        })
      );
      return { kind: 'failed', exitCode: exit1, reason: 'no_failed_files' };
    }
    if (failedFiles.length > MAX_RERUN_FAILED_FILES) {
      log(
        `systemic failure: ${failedFiles.length} failed test files (limit ${MAX_RERUN_FAILED_FILES}); not retrying`
      );
      await emitRecordsSafely(() =>
        normalizeAttempt({
          attempt: 1,
          report,
          exitCode: exit1,
          elapsedMs: elapsed1Ms,
          recovery: 'none',
        })
      );
      return {
        kind: 'failed',
        exitCode: exit1,
        reason: 'systemic',
        failedFiles: failedFiles.map(file => file.name),
      };
    }
    log(`attempt 1 failed in ${failedFiles.length} test file(s); rerunning only those files once`);
    let rerun = buildRerunInvocation(
      runner,
      runnerRoot,
      failedFiles.map(file => file.name),
      { pnpmFilter: pnpmFilterOf(command), cwd }
    );
    if (recordsEnabled) {
      const rerunReporterArgs = [...reporterArgsFor(runner, rerunReportPath)];
      if (runner === 'vitest' && nonEmptyEnv(env, 'GITHUB_ACTIONS', '') === 'true') {
        rerunReporterArgs.push('--reporter=github-actions');
      }
      rerun = { ...rerun, args: [...rerun.args, ...rerunReporterArgs] };
    }
    // The web package's test script sets NODE_ENV=test; the direct/pnpm-exec
    // rerun must keep that environment or Jest runs under the wrong config.
    const rerunEnv = runner === 'jest' ? { ...childEnv, NODE_ENV: 'test' } : childEnv;
    const startedAt = Date.now();
    const result2 = spawn(rerun.command, rerun.args, {
      cwd: rerun.cwd,
      env: rerunEnv,
      stdio: 'inherit',
    });
    restoreStdioBlocking();
    const rerunElapsedMs = Math.max(0, Math.round(Date.now() - startedAt));
    const attempt2DurationMs = rerunElapsedMs;
    const exit2 = exitCodeOf(result2);
    const relativeOf = name => executionFileFor(name, runnerRoot, workspaceRoot);
    const failedRelative = new Set(
      failedFiles.map(file => relativeOf(file.name)).filter(rel => rel !== null)
    );
    const attempt1Relative = new Set();
    if (report !== null && Array.isArray(report.testResults)) {
      for (const entry of report.testResults) {
        if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string') continue;
        const rel = relativeOf(entry.name);
        if (rel !== null) attempt1Relative.add(rel);
      }
    }
    const recoveryByFileFromReport = retryReport => {
      const retryEntries = new Map();
      if (retryReport !== null && Array.isArray(retryReport.testResults)) {
        for (const entry of retryReport.testResults) {
          if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string') {
            continue;
          }
          const rel = relativeOf(entry.name);
          if (rel !== null && !retryEntries.has(rel)) retryEntries.set(rel, entry);
        }
      }
      const byFile = {};
      for (const file of failedFiles) {
        const rel = relativeOf(file.name);
        const match = rel !== null ? retryEntries.get(rel) : undefined;
        let value = 'inconclusive';
        if (match !== undefined) {
          const status = executionStatusOfEntry(match);
          if (status === 'failed') value = 'persistent';
          else if (status === 'passed') value = 'recovered';
        }
        byFile[rel ?? file.name] = value;
      }
      return byFile;
    };
    const retryRecords = ({ report: retryReport, exitCode, elapsedMs, byFile }) => {
      const records =
        retryReport === null
          ? []
          : normalizeAttempt({
              attempt: 2,
              report: retryReport,
              exitCode,
              elapsedMs,
              recovery: { byFile },
            }).filter(
              record =>
                record.file !== null &&
                (failedRelative.has(record.file) || !attempt1Relative.has(record.file))
            );
      const present = new Set(records.map(record => record.file));
      const missing = failedFiles.filter(file => !present.has(relativeOf(file.name)));
      if (missing.length > 0) {
        const synthetic = {
          testResults: missing.map(file => ({ name: file.name, status: 'incomplete' })),
        };
        const syntheticRecords = normalizeAttempt({
          attempt: 2,
          report: synthetic,
          exitCode,
          elapsedMs: records.length === 0 ? elapsedMs : null,
          recovery: { byFile },
        });
        for (const record of syntheticRecords) {
          record.status = 'incomplete';
          record.durationMs = null;
          record.failureFingerprint = null;
        }
        records.push(...syntheticRecords);
      }
      if (records.length > 0 && records.every(record => record.commandDurationMs === null)) {
        records[0].commandDurationMs =
          typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs >= 0
            ? Math.round(elapsedMs)
            : null;
      }
      return records;
    };
    if (exit2 !== 0) {
      await emitRecordsSafely(() => {
        const retryReport = parseRunnerReportFile(rerunReportPath);
        const byFile = recoveryByFileFromReport(retryReport);
        return [
          ...normalizeAttempt({
            attempt: 1,
            report,
            exitCode: exit1,
            elapsedMs: elapsed1Ms,
            recovery: { byFile },
          }),
          ...retryRecords({
            report: retryReport,
            exitCode: exit2,
            elapsedMs: rerunElapsedMs,
            byFile,
          }),
        ];
      });
      return {
        kind: 'failed',
        exitCode: exit1,
        reason: 'attempt2_failed',
        failedFiles: failedFiles.map(file => file.name),
      };
    }
    if (recordsEnabled) {
      await emitRecordsSafely(() => {
        const retryReport = parseRunnerReportFile(rerunReportPath);
        const byFile = recoveryByFileFromReport(retryReport);
        return [
          ...normalizeAttempt({
            attempt: 1,
            report,
            exitCode: exit1,
            elapsedMs: elapsed1Ms,
            recovery: { byFile },
          }),
          ...retryRecords({
            report: retryReport,
            exitCode: exit2,
            elapsedMs: rerunElapsedMs,
            byFile,
          }),
        ];
      });
    }
    const events = buildFlakeEvents({
      failedFiles,
      root: runnerRoot,
      env,
      timestamp: now().toISOString(),
      attempt2DurationMs,
    });
    await emitFlakeTelemetry(events, { env, fetchImpl });
    log(`recovered ${failedFiles.length} flaky test file(s) on rerun`);
    return { kind: 'flaked_and_recovered', exitCode: 0, events };
  } finally {
    if (reportDir !== undefined) {
      try {
        removeTempDir(reportDir, { recursive: true, force: true });
      } catch {
        // Cleanup is best effort; it must not mask the test outcome.
      }
    }
    executableTemp?.cleanup();
  }
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const { recordFlushTimeoutMs = RECORD_FLUSH_MAX_MS, ...runDeps } = deps;
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    await flushOutput(undefined, recordFlushTimeoutMs);
    return { kind: 'failed', exitCode: 2, reason: 'usage' };
  }
  const outcome = await runWithFlakeTelemetry({
    runner: parsed.runner,
    root: parsed.root,
    cwd: process.cwd(),
    command: parsed.command,
    env: process.env,
    ...runDeps,
  });
  await flushOutput(undefined, recordFlushTimeoutMs);
  return outcome;
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

// Exit rule: main() calls the bounded flush (10,000 ms overall) after the
// child finished and the records were attempted (the Axiom post above is
// awaited inside runWithFlakeTelemetry with its own 5,000 ms limit), then
// process.exit(status) ALWAYS. There is no natural-exit branch, so no
// output-stream wait outlives this point.
export async function runWithFlakeTelemetryCli(argv = process.argv.slice(2), deps = {}) {
  const outcome = await main(argv, deps);
  process.exit(outcome.exitCode);
}

if (isMainModule()) {
  await runWithFlakeTelemetryCli();
}
