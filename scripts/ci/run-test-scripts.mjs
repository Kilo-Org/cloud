#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readdirSync, realpathSync, rmSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createExecutableTempDir } from './executable-temp-dir.mjs';
import {
  RECORD_FLUSH_MAX_MS,
  RECORD_WRITE_TIMEOUT_MS,
  buildScriptCommandRecord,
  createExecutionRecordEmitter,
  createExecutionTreeResolver,
  decodeScriptOutput,
  executionRecordsEnabled,
  flushOutput,
} from './execution-record.mjs';

const ignoreStdioError = () => {
  // A closed drain drops output silently; it must never crash the runner.
};
process.stdout.on('error', ignoreStdioError);
process.stderr.on('error', ignoreStdioError);

// Parallel runner for `pnpm run test:scripts`. Each entry is an independent
// unit suite with no shared mutable state; running them concurrently cuts wall
// time from the sum (~97s) to the slowest single suite.
const SUITES = [
  ['test:web-rewrites', ['pnpm', 'run', 'test:web-rewrites']],
  ['test:web-next-config', ['node', '--test', 'apps/web/next.config.test.mjs']],
  ['test:dev-env', ['node', '--test', 'scripts/dev-env.test.mjs']],
  [
    'check-permission-policy-contracts',
    [
      'node',
      '--test',
      'scripts/check-permission-policy-etag.test.mjs',
      'scripts/check-permission-policy-v2-contract.test.mjs',
    ],
  ],
  [
    'check-web-dependency-cycles',
    ['node', '--test', 'scripts/check-web-dependency-cycles.test.mjs'],
  ],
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
  ['ci-wiring-inventory', ['node', '--test', 'scripts/ci-wiring-inventory.test.mjs']],
  ['test:validate', ['pnpm', 'run', 'test:validate']],
  ['main-module-guard', ['node', '--test', 'scripts/main-module-guard.test.mjs']],
  ['android-prefs-commit-guard', ['node', '--test', 'scripts/android-prefs-commit-guard.test.mjs']],
  ['android-prefs-json-guard', ['node', '--test', 'scripts/android-prefs-json-guard.test.mjs']],
  ['execution-record-jest', ['node', '--test', 'scripts/ci/execution-record-jest.test.mjs']],
  ['stress-changed-tests', ['node', '--test', 'scripts/ci/stress-changed-tests.test.mjs']],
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

export function selectScriptPartition(suites, shard) {
  if (!shard) return suites;
  return [...suites]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .filter((_, index) => index % shard.total === shard.shard - 1);
}

export function expectedScriptCommands(shardValue, suites = SUITES) {
  const shard = shardValue == null ? null : parseShard(['--shard', shardValue]);
  return selectScriptPartition(suites, shard).map(([name]) => name);
}

// Each suite is its own Node or tsx process tree. A host that shows more CPUs
// must not start more suites at once than the job's process limit allows.
export const MAX_SCRIPT_CONCURRENCY = 16;

export function scriptConcurrency(selectedCount, parallelism = availableParallelism()) {
  return Math.max(2, Math.min(selectedCount, parallelism, MAX_SCRIPT_CONCURRENCY));
}

export async function runTestScripts({
  argv = process.argv.slice(2),
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  suites = SUITES,
  recordWriteTimeoutMs = RECORD_WRITE_TIMEOUT_MS,
} = {}) {
  const shard = parseShard(argv);
  const selected = selectScriptPartition(suites, shard);
  if (shard && selected.length === 0 && suites.length > 0) {
    stderr.write(`[test:scripts] shard ${shard.shard}/${shard.total} matched no suites\n`);
    return 1;
  }

  const concurrency = scriptConcurrency(selected.length);
  let nextIndex = 0;
  const failures = [];
  const recordsEnabled = executionRecordsEnabled(env);
  let recordEmitter = null;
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
  async function emitScriptRecord({ name, code, signal, elapsedMs, ok, output }) {
    if (!recordsEnabled) return;
    try {
      if (recordEmitter === null) {
        recordEmitter = createExecutionRecordEmitter({
          stream: process.stdout,
          maxWriteMs: recordWriteTimeoutMs,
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
    } catch {
      // Record emission is best effort; a missing batch trailer is the loss signal.
    }
  }

  function runOne([name, [cmd, ...args]]) {
    return new Promise(resolve => {
      const started = Date.now();
      const suiteTmp = createExecutableTempDir('test-scripts-', recordContext.repoRoot);
      const child = spawn(cmd, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          TMPDIR: suiteTmp,
          TEMP: suiteTmp,
          TMP: suiteTmp,
        },
      });
      const chunks = [];
      child.stdout.on('data', chunk => chunks.push(chunk));
      child.stderr.on('data', chunk => chunks.push(chunk));
      child.on('close', async (code, signal) => {
        const elapsedMs = Date.now() - started;
        const ok = code === 0 && signal === null;
        const status = ok ? 'PASS' : `FAIL (${signal ?? code})`;
        stdout.write(`[test:scripts] ${status} ${name} (${(elapsedMs / 1000).toFixed(1)}s)\n`);
        const output = decodeScriptOutput(chunks, ok);
        try {
          rmSync(suiteTmp, { recursive: true, force: true });
        } catch {
          // A suite may leave a read-only fixture behind; the temp cache is disposable.
        }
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

  if (failures.length > 0) {
    for (const failure of failures) {
      stderr.write(`\n--- FAILED: ${failure.name} ---\n${failure.output}\n`);
    }
    return 1;
  }
  return 0;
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

// Exit rule: after the child finished and the records were attempted, call the
// bounded flush (10,000 ms overall), then process.exit(status) ALWAYS. There
// is no natural-exit branch, so no output-stream wait outlives this point.
export async function runTestScriptsCli(options = {}) {
  const status = await runTestScripts(options);
  await flushOutput(undefined, options.recordFlushTimeoutMs ?? RECORD_FLUSH_MAX_MS);
  process.exit(status);
}

if (isMainModule()) await runTestScriptsCli();
