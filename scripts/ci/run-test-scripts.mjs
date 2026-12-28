#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readdirSync, realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RECORD_WRITE_TIMEOUT_MS,
  buildScriptCommandRecord,
  createExecutionRecordEmitter,
  createExecutionTreeResolver,
  decodeScriptOutput,
  executionRecordsEnabled,
  warnExecutionRecord,
} from './execution-record.mjs';

// Parallel runner for `pnpm run test:scripts`. Each entry is an independent
// unit suite with no shared mutable state; running them concurrently cuts wall
// time from the sum (~97s) to the slowest single suite.
const SUITES = [
  ['test:web-rewrites', ['pnpm', 'run', 'test:web-rewrites']],
  ['test:web-next-config', ['node', '--test', 'apps/web/next.config.test.mjs']],
  [
    'check-permission-policy-contracts',
    [
      'node',
      '--test',
      'scripts/check-permission-policy-etag.test.mjs',
      'scripts/check-permission-policy-v2-contract.test.mjs',
    ],
  ],
  ['test:firewall-rules', ['pnpm', 'run', 'test:firewall-rules']],
  // `test:dev-local` as one entry serializes ~45 files behind the slowest
  // file's process tree (36.9s). One entry per file runs the exact same files
  // under this runner's concurrency; the root script is unchanged for direct
  // invocation.
  ...readdirSync('dev', { recursive: true })
    .filter(name => name.endsWith('.test.ts'))
    .sort()
    .map(name => {
      const file = join('dev', name);
      return [`test:dev-local:${file}`, ['node_modules/.bin/tsx', '--test', file]];
    }),
  ['test:oxlint-plugins', ['pnpm', 'run', 'test:oxlint-plugins']],
  ['test:mobile-artifacts', ['pnpm', 'run', 'test:mobile-artifacts']],
  ['test:mobile-sbom', ['pnpm', 'run', 'test:mobile-sbom']],
  ['test:kilo-app-release', ['pnpm', 'run', 'test:kilo-app-release']],
  ['test:kilo-mcp-release', ['pnpm', 'run', 'test:kilo-mcp-release']],
  ['test:kilo-extension-release', ['pnpm', 'run', 'test:kilo-extension-release']],
  ['test:dependency-security', ['pnpm', 'run', 'test:dependency-security']],
  ['test:pqc-attest', ['pnpm', 'run', 'test:pqc-attest']],
  ['js-yaml-version', ['node', '--test', 'scripts/js-yaml-version.test.mjs']],
  ['dependency-cruiser-version', ['node', '--test', 'scripts/dependency-cruiser-version.test.mjs']],
  ['chromatic-version', ['node', '--test', 'scripts/chromatic-version.test.mjs']],
  ['test:validate', ['pnpm', 'run', 'test:validate']],
  ['main-module-guard', ['node', '--test', 'scripts/main-module-guard.test.mjs']],
  ['android-prefs-commit-guard', ['node', '--test', 'scripts/android-prefs-commit-guard.test.mjs']],
  ['android-prefs-json-guard', ['node', '--test', 'scripts/android-prefs-json-guard.test.mjs']],
  ['execution-record-jest', ['node', '--test', 'scripts/ci/execution-record-jest.test.mjs']],
];

const executionTreeFor = createExecutionTreeResolver();

function parseShard(argv) {
  let value;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--') {
      continue;
    } else if (arg === '--shard') {
      if (index + 1 >= argv.length) throw new Error('missing value for --shard');
      value = argv[++index];
    } else if (arg.startsWith('--shard=')) {
      value = arg.slice('--shard='.length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (value === undefined) return null;
  const match = /^(\d+)\/(\d+)$/.exec(value);
  if (!match) throw new Error(`invalid --shard value: ${value}`);
  const shard = Number(match[1]);
  const total = Number(match[2]);
  if (total < 1 || shard < 1 || shard > total) {
    throw new Error(`invalid --shard value: ${value}`);
  }
  return { shard, total };
}

export async function runTestScripts({
  argv = process.argv.slice(2),
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  suites = SUITES,
  recordWriteState = null,
} = {}) {
  const shard = parseShard(argv);
  const selected = shard
    ? [...suites]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .filter((_, index) => index % shard.total === shard.shard - 1)
    : suites;
  if (shard && selected.length === 0 && suites.length > 0) {
    stderr.write(`[test:scripts] shard ${shard.shard}/${shard.total} matched no suites\n`);
    return 1;
  }

  const concurrency = Math.max(2, Math.min(selected.length, availableParallelism()));
  let nextIndex = 0;
  const failures = [];
  const recordsEnabled = executionRecordsEnabled(env);
  let recordEmitter = null;
  let recordWarned = false;
  const recordShard = shard ? `${shard.shard}/${shard.total}` : null;
  const recordContext = {
    repoRoot: env.GITHUB_WORKSPACE ?? process.cwd(),
    project: 'scripts',
    variant: 'named-command',
    shard: recordShard,
    tree: null,
    profile: {
      runtime: 'node-script',
      configuration: 'named-command',
      toolchain: 'node',
      cache: 'unknown',
      fixture: 'none',
    },
  };
  if (recordsEnabled) {
    recordContext.tree = executionTreeFor(recordContext.repoRoot);
  }
  const warnRecordOnce = error => {
    if (!recordWarned) {
      recordWarned = true;
      warnExecutionRecord(error);
    }
  };

  async function emitScriptRecord({ name, code, signal, elapsedMs, ok, output }) {
    if (!recordsEnabled) return;
    try {
      if (recordEmitter === null) {
        recordEmitter = createExecutionRecordEmitter({
          stream: process.stdout,
          onError: warnRecordOnce,
        });
      }
      await recordEmitter.emit([
        buildScriptCommandRecord({
          name,
          exitCode: code,
          signal,
          elapsedMs,
          output: ok ? '' : output,
          context: recordContext,
          env,
        }),
      ]);
    } catch (error) {
      warnRecordOnce(error);
    }
  }

  function runOne([name, [cmd, ...args]]) {
    return new Promise(resolve => {
      const started = Date.now();
      const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks = [];
      child.stdout.on('data', chunk => chunks.push(chunk));
      child.stderr.on('data', chunk => chunks.push(chunk));
      child.on('close', async (code, signal) => {
        const elapsedMs = Date.now() - started;
        const ok = code === 0 && signal === null;
        const status = ok ? 'PASS' : `FAIL (${signal ?? code})`;
        stdout.write(`[test:scripts] ${status} ${name} (${(elapsedMs / 1000).toFixed(1)}s)\n`);
        const output = decodeScriptOutput(chunks, ok);
        await new Promise(resolve => setImmediate(resolve));
        await emitScriptRecord({ name, code, signal, elapsedMs, ok, output });
        if (!ok) {
          failures.push({ name, output });
        }
        resolve();
      });
    });
  }

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (nextIndex < selected.length) {
        const idx = nextIndex++;
        await runOne(selected[idx]);
      }
    })
  );

  const finish = status => {
    if (recordWriteState && recordEmitter?.hasPendingWrite()) recordWriteState.pending = true;
    return status;
  };
  if (failures.length > 0) {
    for (const failure of failures) {
      stderr.write(`\n--- FAILED: ${failure.name} ---\n${failure.output}\n`);
    }
    return finish(1);
  }
  return finish(0);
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

function flushOutput(stream) {
  if (!stream || typeof stream.write !== 'function') return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    let timer = null;
    let onError = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (onError !== null && typeof stream.off === 'function') stream.off('error', onError);
      resolve();
    };
    onError = () => finish();
    timer = setTimeout(finish, RECORD_WRITE_TIMEOUT_MS);
    try {
      if (typeof stream.once === 'function') stream.once('error', onError);
      stream.write('', () => finish());
    } catch {
      finish();
    }
  });
}

// Exit invariant: every wait on an output stream on this path is bounded by a
// timer (record writes and the stderr flush use RECORD_WRITE_TIMEOUT_MS); after
// the bound the process exits explicitly with the computed status, so nothing
// here can wait without a bound.
export async function runTestScriptsCli(options = {}) {
  const recordWriteState = { pending: false };
  const status = await runTestScripts({ ...options, recordWriteState });
  if (recordWriteState.pending) {
    await flushOutput(process.stderr);
    process.exit(status);
  }
  process.exitCode = status;
}

if (isMainModule()) await runTestScriptsCli();
