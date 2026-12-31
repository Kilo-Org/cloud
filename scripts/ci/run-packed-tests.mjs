#!/usr/bin/env node
// Execute one packed workspace bin. Fixed concurrency: 2 lanes on warm
// runners, 1 on vendor fallback; never derived from the host CPU count.
// Budget: 8 GiB per active workspace process tree, container pids stay far
// below 2048 (each member caps its test workers at a fixed 4 or lower where
// its own config demands it: Vitest through its environment variable, Jest
// through a --maxWorkers flag, since Jest otherwise scales with CPU count).
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeCheckCacheKey, createCheckCacheKeyScan } from './check-cache-key.mjs';
import {
  buildScriptCommandRecord,
  createExecutionRecordEmitter,
  createExecutionTreeResolver,
  executionRecordsEnabled,
  flushOutput,
} from './execution-record.mjs';
import {
  PACKED_CONCURRENCY,
  VENDOR_CONCURRENCY,
  commandFor,
  logicalId,
  weightFor,
} from './pack-selected-tests.mjs';

export { PACKED_CONCURRENCY, VENDOR_CONCURRENCY };

export const EXTRA_CLOSURES = {
  'auto-routing': ['auto-routing-benchmark...'],
  'kilo-code-review-worker': ['cloudflare-sts...'],
  'cloudflare-git-token-service': ['cloudflare-sts...'],
  'github-app-relay': ['cloudflare-sts...'],
  'cloudflare-scim-sync': ['cloudflare-sts...'],
  'cloudflare-session-sync': ['cloudflare-sts...'],
  kiloclaw: ['kiloclaw-controller...'],
  'kilo-mcp': ['@kilocode/worker-utils...'],
  'cloudflare-o11y': ['cloudflare-internal-read-proxy...'],
  'cloudflare-session-ingest': ['notifications...', 'cloudflare-security-auto-analysis...'],
  'cloudflare-sts': [
    'cloudflare-git-token-service...',
    'kilo-chat...',
    'cloudflare-session-ingest...',
    'cloud-agent-next...',
    'cloudflare-ai-attribution...',
    'auto-routing-benchmark...',
    'auto-routing...',
    'kilo-code-review-worker...',
    'cloudflare-scim-sync...',
    'cloudflare-session-sync...',
    'user-data-export...',
  ],
  '@kilocode/uts-contracts': ['@kilocode/app-shared...'],
  '@kilocode/worker-uts-auth': ['@kilocode/app-shared...'],
  'cloudflare-uts': ['web...', 'cloudflare-sts...'],
  'cloudflare-uts-feed': ['cloudflare-uts...'],
};

export function installFiltersFor(names) {
  const filters = [];
  const add = f => {
    if (!filters.includes(f)) filters.push(f);
  };
  // Same order as the legacy step for one workspace: its closure, the root
  // project, then the extra closures.
  for (const name of names) add(`${name}...`);
  add('kilocode-monorepo');
  for (const name of names) for (const extra of EXTRA_CLOSURES[name] ?? []) add(extra);
  return filters;
}

export const MEMBER_TIMEOUT_MS = 8 * 60 * 1000;
// The bin must finish (records, save flags, summary) before the 30-minute
// job timeout, so the executor stops at 25 minutes whatever is left.
export const BIN_DEADLINE_MS = 25 * 60 * 1000;

// Per-member timeout from the member's measured weight: four times the
// expected seconds, at least 3 minutes, at most 8. The heaviest packed
// member weighs about 70s, so a full lane of worst-case timeouts still
// drains inside the bin deadline.
export function memberTimeoutMs(member) {
  return Math.min(MEMBER_TIMEOUT_MS, Math.max(3 * 60 * 1000, 4 * weightFor(member) * 1000));
}
const MAX_MEMBERS = 9;

export function parsePackedRow(json) {
  const row = typeof json === 'string' ? JSON.parse(json) : json;
  if (
    !row ||
    !Number.isInteger(row.bin) ||
    row.bin < 1 ||
    !Array.isArray(row.members) ||
    row.members.length === 0 ||
    row.members.length > MAX_MEMBERS
  )
    throw new Error('invalid packed row');
  const seen = new Set();
  for (const m of row.members) {
    if (!m.name || !m.dir || ![0, 1].includes(m.lane)) throw new Error('invalid packed member');
    const id = logicalId(m);
    if (seen.has(id)) throw new Error(`duplicate packed member ${id}`);
    seen.add(id);
    commandFor(m, ['services/session-sync/scripts/x.test.mjs']);
  }
  return row;
}

export function computeKeys(
  row,
  {
    os,
    arch,
    cwd = process.cwd(),
    keyFn = computeCheckCacheKey,
    scanFn = createCheckCacheKeyScan,
  } = {}
) {
  // One shared repository scan for the whole bin; each key is exactly the
  // standalone key for that member (equivalence pinned in check-cache-key tests).
  const scan = scanFn(cwd);
  return row.members.map(m =>
    keyFn({ kind: 'test', target: m.name, shard: m.suite ?? '', os, arch, cwd, scan })
  );
}

export function prepareMisses(row, keys, hits) {
  const misses = row.members.filter((_, i) => !(keys[i]?.cacheable && hits[i] === true));
  return {
    misses,
    installWorkspaces: [...new Set(misses.map(m => m.name))],
    installFilters: installFiltersFor(misses.map(m => m.name)),
    installRequired: misses.length > 0,
  };
}

// Measured on a 16-vCPU merge-pool-shaped host: cap 4 halves the heavy rows
// versus cap 2 (kiloclaw 44s -> 24s, session-ingest 46s -> 24s) while two
// lanes stay at 8 test workers total, far inside the process budget. Cap 8
// was rejected: it only rescues one row and saturates the host.
export const PACKED_WORKER_CAP = 4;
// Runner command files belong to the executor step, never to a member: a
// test writing to them could forge step outputs. No legacy workspace test
// command reads them (the legacy steps run the same test commands, and the
// workflow reads its own outputs outside the test process).
const RUNNER_FILE_ENV = [
  'GITHUB_OUTPUT',
  'GITHUB_ENV',
  'GITHUB_PATH',
  'GITHUB_STATE',
  'GITHUB_STEP_SUMMARY',
];
// A workspace whose own vitest config caps workers below the packed cap
// keeps its lower limit: VITEST_MAX_WORKERS would otherwise replace it.
// cloudflare-uts caps at 2 so parallel workerd runtimes do not starve cold
// Durable Object calls on busy runners. The config-scan test fails when a
// packable workspace gains a lower limit that is not listed here.
export const CONFIG_WORKER_LIMITS = { 'cloudflare-uts': 2 };

export function packedWorkerCap(member) {
  if (
    member.name === 'event-service' ||
    (member.name === 'cloudflare-sts' && member.suite?.startsWith('node-'))
  )
    return 1;
  const limit = CONFIG_WORKER_LIMITS[member.name];
  return limit === undefined ? PACKED_WORKER_CAP : Math.min(PACKED_WORKER_CAP, limit);
}

// Jest ignores VITEST_MAX_WORKERS and scales with the CPU count by default,
// so a packed Jest member gets the same fixed cap as a CLI flag (its test
// scripts are plain `jest`, so pnpm forwards the flag to Jest). Detection
// reads the member's own manifest, so a workspace that switches runners
// follows automatically; the lower-config-limit rule above still applies
// through packedWorkerCap.
export function isJestWorkspace(member, cwd) {
  try {
    const manifest = JSON.parse(readFileSync(join(cwd, member.dir, 'package.json'), 'utf8'));
    const script = manifest.scripts?.test ?? '';
    return /(^|\s)jest(\s|$)/.test(script) && !script.includes('vitest');
  } catch {
    return false;
  }
}

export function withWorkerLimit(member, argv, cwd) {
  return isJestWorkspace(member, cwd) ? [...argv, `--maxWorkers=${packedWorkerCap(member)}`] : argv;
}

export function memberEnv(member, baseEnv, tmp) {
  const env = {
    ...baseEnv,
    TMPDIR: tmp,
    VITEST_MAX_WORKERS: String(packedWorkerCap(member)),
  };
  for (const name of RUNNER_FILE_ENV) delete env[name];
  return env;
}

export async function runPacked({
  row,
  keys = [],
  hits = [],
  env = process.env,
  cwd = process.cwd(),
  concurrency = env.PACKED_VENDOR_FALLBACK === '1' ? VENDOR_CONCURRENCY : PACKED_CONCURRENCY,
  timeoutMs = null,
  binDeadlineMs = BIN_DEADLINE_MS,
  graceMs = 5000,
  closeGraceMs = 3000,
  commandResolver = m => commandFor(m),
  stdout = process.stdout,
  stderr = process.stderr,
  summaryPath = env.GITHUB_STEP_SUMMARY,
  outputPath = env.GITHUB_OUTPUT,
  onSignal = null,
} = {}) {
  parsePackedRow(row);
  const results = new Map();
  const children = new Set();
  const binStarted = Date.now();
  let binDeadlineHit = false;
  let cancelledSignal = null;
  const killGroup = (child, signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        /* best effort */
      }
    }
  };
  let signalKillTimer = null;
  const handleSignal = signal => {
    if (cancelledSignal) return;
    cancelledSignal = signal;
    for (const child of children) killGroup(child, 'SIGTERM');
    signalKillTimer = setTimeout(() => {
      for (const child of children) killGroup(child, 'SIGKILL');
    }, graceMs);
    signalKillTimer.unref?.();
    onSignal?.(signal);
  };
  const onInt = () => handleSignal('SIGINT');
  const onTerm = () => handleSignal('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  const deadlineTimer = setTimeout(() => {
    binDeadlineHit = true;
    for (const child of children) killGroup(child, 'SIGKILL');
  }, binDeadlineMs);
  deadlineTimer.unref?.();

  const treeFor = createExecutionTreeResolver();
  const recordsEnabled = executionRecordsEnabled(env);
  let emitter = null;
  async function emitRecord(member, result) {
    if (!recordsEnabled) return;
    try {
      emitter ??= createExecutionRecordEmitter({ stream: stdout });
      const record = buildScriptCommandRecord({
        name: logicalId(member),
        exitCode:
          result.status === 'passed' || result.status === 'cached' ? 0 : result.exitCode || 1,
        signal: result.signal ?? null,
        elapsedMs: result.durationMs ?? 0,
        output: result.output ?? '',
        context: {
          repoRoot: env.GITHUB_WORKSPACE ?? cwd,
          project: member.dir,
          variant: 'named-command',
          shard: member.suite ?? null,
          job: 'workspace-tests',
          tree: treeFor(env.GITHUB_WORKSPACE ?? cwd),
          profile: {
            runtime: 'node-script',
            configuration: 'named-command',
            toolchain: 'node',
            cache: result.status === 'cached' ? 'hit' : 'miss',
            fixture: 'none',
          },
        },
        env,
      });
      if (result.status === 'cached') record.status = 'skipped';
      await emitter.emit([record]);
    } catch {
      /* best effort */
    }
  }

  function runMember(member, index) {
    return new Promise(resolve => {
      const id = logicalId(member);
      if (cancelledSignal) {
        const r = { id, status: 'cancelled', signal: cancelledSignal, durationMs: 0 };
        results.set(id, r);
        return resolve(r);
      }
      if (binDeadlineHit || Date.now() - binStarted >= binDeadlineMs) {
        const r = { id, status: 'failed', reason: 'bin-deadline', exitCode: 1, durationMs: 0 };
        results.set(id, r);
        return resolve(r);
      }
      if (keys[index]?.cacheable && hits[index] === true) {
        const r = { id, status: 'cached', durationMs: 0, key: keys[index].key };
        results.set(id, r);
        return resolve(r);
      }
      const started = Date.now();
      let argv;
      let tmp;
      let child;
      try {
        argv = withWorkerLimit(member, commandResolver(member), cwd);
        tmp = mkdtempSync(join(tmpdir(), 'packed-test-'));
        child = spawn(argv[0], argv.slice(1), {
          cwd,
          env: memberEnv(member, env, tmp),
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        if (tmp) {
          try {
            rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
          } catch {
            /* best effort */
          }
        }
        const r = {
          id,
          status: 'failed',
          exitCode: 1,
          durationMs: Date.now() - started,
          output: String(error),
        };
        results.set(id, r);
        return resolve(r);
      }
      children.add(child);
      // Retain only a bounded tail for failure fingerprints; the full stream
      // still goes to the job log as it arrives.
      const MAX_CAPTURED_BYTES = 256 * 1024;
      const chunks = [];
      let capturedBytes = 0;
      let timedOut = false;
      let settled = false;
      let closeTimer = null;
      let killTimer = null;
      const timer = setTimeout(
        () => {
          timedOut = true;
          killGroup(child, 'SIGTERM');
          killTimer = setTimeout(() => killGroup(child, 'SIGKILL'), graceMs);
          killTimer.unref?.();
        },
        timeoutMs ?? memberTimeoutMs(member)
      );
      const prefix = data => {
        chunks.push(data);
        capturedBytes += data.length;
        while (capturedBytes > MAX_CAPTURED_BYTES && chunks.length > 1)
          capturedBytes -= chunks.shift().length;
        stdout.write(data);
      };
      child.stdout?.on('data', prefix);
      child.stderr?.on('data', prefix);
      const finish = (code, signal, extraOutput = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(closeTimer);
        clearTimeout(killTimer);
        children.delete(child);
        const output = Buffer.concat(chunks).toString() + extraOutput;
        let r;
        if (cancelledSignal)
          r = {
            id,
            status: 'cancelled',
            signal: cancelledSignal,
            durationMs: Date.now() - started,
            output,
          };
        else if (binDeadlineHit)
          r = {
            id,
            status: 'failed',
            reason: 'bin-deadline',
            exitCode: code || 1,
            signal,
            durationMs: Date.now() - started,
            output,
          };
        else if (timedOut)
          r = {
            id,
            status: 'timed-out',
            exitCode: code,
            signal,
            durationMs: Date.now() - started,
            output,
          };
        else if (code === 0 && !signal)
          r = { id, status: 'passed', exitCode: 0, durationMs: Date.now() - started, output };
        else
          r = {
            id,
            status: 'failed',
            exitCode: code,
            signal,
            durationMs: Date.now() - started,
            output,
          };
        if (keys[index]?.key) r.key = keys[index].key;
        // Store the outcome before any cleanup: a helper still writing to
        // the member's TMPDIR can make removal fail, and that must never
        // change the member's result or lose the bin's receipt.
        results.set(id, r);
        try {
          killGroup(child, 'SIGKILL');
          rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        } catch {
          /* best effort: the result above stands */
        }
        resolve(r);
      };
      child.on('error', error => {
        // An error can fire while the child still lives (a failed kill);
        // stop the group before the lane advances past it.
        killGroup(child, 'SIGKILL');
        finish(1, null, String(error));
      });
      // The member is done at `exit`; a helper that inherited stdout can
      // delay `close` forever, so stop the group and only wait briefly.
      child.on('exit', (code, signal) => {
        killGroup(child, 'SIGTERM');
        closeTimer = setTimeout(() => {
          killGroup(child, 'SIGKILL');
          finish(code, signal);
        }, closeGraceMs);
        closeTimer.unref?.();
      });
      child.on('close', (code, signal) => finish(code, signal));
    });
  }

  const indexed = row.members.map((m, i) => ({ m, i }));
  const lanes =
    concurrency === 1 ? [indexed] : [0, 1].map(lane => indexed.filter(({ m }) => m.lane === lane));
  try {
    await Promise.all(
      lanes.map(async lane => {
        for (const { m, i } of lane) {
          const r = await runMember(m, i);
          await emitRecord(m, r);
          r.output = '';
          // Lane continues after ordinary failures/timeouts; only cancellation stops dispatch (handled in runMember).
        }
      })
    );
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    clearTimeout(signalKillTimer);
    clearTimeout(deadlineTimer);
    for (const child of children) killGroup(child, 'SIGKILL');
  }

  const ordered = row.members.map(m => results.get(logicalId(m)));
  const anyFailure = ordered.some(r => !['passed', 'cached'].includes(r.status));
  // Marker files for independently savable successful misses.
  for (const [i, r] of ordered.entries()) {
    if (r.status === 'passed' && keys[i]?.cacheable && keys[i].key) {
      try {
        mkdirSync(join(cwd, '.ci-check-cache'), { recursive: true });
        writeFileSync(join(cwd, '.ci-check-cache', `${keys[i].key}.pass`), '');
      } catch {
        /* best effort */
      }
    }
  }
  const lines = ['| workspace | status | duration | cache |', '| --- | --- | ---: | --- |'];
  for (const r of ordered) {
    lines.push(
      `| ${r.id} | ${r.status} | ${((r.durationMs ?? 0) / 1000).toFixed(1)}s | ${r.status === 'cached' ? 'hit' : 'miss'} |`
    );
    if (!['passed', 'cached'].includes(r.status))
      stderr.write(
        `::error::packed member ${r.id} ${r.status} exit=${r.exitCode ?? ''} signal=${r.signal ?? ''}${r.reason ? ` reason=${r.reason}` : ''}\n`
      );
  }
  if (summaryPath) {
    try {
      appendFileSync(summaryPath, `### Packed bin ${row.bin}\n${lines.join('\n')}\n`);
    } catch {
      /* best effort */
    }
  }
  const outputs = [];
  ordered.forEach((r, i) =>
    outputs.push(`save_${i + 1}=${r.status === 'passed' && keys[i]?.cacheable ? 'true' : 'false'}`)
  );
  if (!anyFailure && !cancelledSignal)
    outputs.push(`bin_${String(row.bin).padStart(2, '0')}=${ordered.map(r => r.id).join(',')}`);
  if (outputPath) {
    try {
      appendFileSync(outputPath, outputs.join('\n') + '\n');
    } catch {
      /* best effort */
    }
  } else stdout.write(outputs.join('\n') + '\n');
  await flushOutput([stdout, stderr]).catch(() => {});
  const exitCode =
    cancelledSignal === 'SIGINT' ? 130 : cancelledSignal === 'SIGTERM' ? 143 : anyFailure ? 1 : 0;
  return { exitCode, results: ordered, cancelledSignal };
}

function parseList(value) {
  try {
    const v = JSON.parse(value || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function writeOut(env, text) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, text);
  else process.stdout.write(text);
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const mode = argv[0];
  const row = parsePackedRow(env.PACKED_ROW ?? '');
  if (mode === 'keys') {
    const keys = computeKeys(row, { os: env.CHECK_OS, arch: env.CHECK_ARCH });
    const out = [];
    for (let i = 0; i < MAX_MEMBERS; i++) {
      out.push(
        `key_${i + 1}=${keys[i]?.key ?? ''}`,
        `cacheable_${i + 1}=${keys[i]?.cacheable ? 'true' : 'false'}`
      );
    }
    out.push(`keys=${JSON.stringify(keys)}`);
    writeOut(env, out.join('\n') + '\n');
    return 0;
  }
  const keys = parseList(env.KEYS);
  const hits = parseList(env.HITS).map(v => v === true || v === 'true');
  if (mode === 'prepare') {
    const p = prepareMisses(row, keys, hits);
    writeOut(
      env,
      `misses=${JSON.stringify(p.misses)}\ninstall_workspaces=${JSON.stringify(p.installWorkspaces)}\ninstall_filters=${JSON.stringify(p.installFilters)}\ninstall_required=${p.installRequired}\n`
    );
    return 0;
  }
  if (mode === 'run') {
    const { exitCode } = await runPacked({ row, keys, hits, env });
    return exitCode;
  }
  throw new Error(`unknown mode ${mode}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    code => process.exit(code),
    error => {
      console.error(`::error::run-packed-tests: ${error.message}`);
      process.exit(1);
    }
  );
}
