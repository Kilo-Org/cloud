#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Parallel runner for `pnpm run test:scripts`. Each entry is an independent
// unit suite with no shared mutable state; running them concurrently cuts wall
// time from the sum (~97s) to the slowest single suite.
export const SUITES = [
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
  ['test:dev-local', ['pnpm', 'run', 'test:dev-local']],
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
];

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export function parseShard(argv) {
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

export function discoverDevLocalTests(root = REPO_ROOT) {
  let entries;
  try {
    entries = readdirSync(join(root, 'dev'), { recursive: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .map(entry => entry.replaceAll('\\', '/'))
    .filter(entry => entry.endsWith('.test.ts'))
    .map(entry => `dev/${entry}`)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

export function partitionForShard(items, shard, total) {
  return items.filter((_, index) => index % total === shard - 1);
}

export function selectSuites(shard, devTests) {
  if (!shard) return SUITES;
  const nonDevSuites = [...SUITES]
    .filter(([name]) => name !== 'test:dev-local')
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const selected = partitionForShard(nonDevSuites, shard.shard, shard.total);
  const shardDevTests = partitionForShard(
    devTests ?? discoverDevLocalTests(),
    shard.shard,
    shard.total
  );
  if (shardDevTests.length > 0) {
    selected.push([
      `test:dev-local:${shard.shard}/${shard.total}`,
      ['pnpm', 'exec', 'tsx', '--test', ...shardDevTests],
    ]);
  }
  return selected;
}

async function runSelected(selected) {
  const concurrency = Math.max(2, Math.min(selected.length, availableParallelism()));
  let nextIndex = 0;
  const failures = [];

  function runOne([name, [cmd, ...args]]) {
    return new Promise(resolve => {
      const started = Date.now();
      const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks = [];
      child.stdout.on('data', chunk => chunks.push(chunk));
      child.stderr.on('data', chunk => chunks.push(chunk));
      child.on('close', (code, signal) => {
        const elapsedMs = Date.now() - started;
        const ok = code === 0 && signal === null;
        const status = ok ? 'PASS' : `FAIL (${signal ?? code})`;
        process.stdout.write(
          `[test:scripts] ${status} ${name} (${(elapsedMs / 1000).toFixed(1)}s)\n`
        );
        if (!ok) {
          failures.push({ name, output: Buffer.concat(chunks).toString('utf8') });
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

  return failures;
}

async function main() {
  const shard = parseShard(process.argv.slice(2));
  const selected = selectSuites(shard);
  if (shard && selected.length === 0 && SUITES.length > 0) {
    process.stderr.write(`[test:scripts] shard ${shard.shard}/${shard.total} matched no suites\n`);
    process.exit(1);
  }

  const failures = await runSelected(selected);

  if (failures.length > 0) {
    for (const failure of failures) {
      process.stderr.write(`\n--- FAILED: ${failure.name} ---\n${failure.output}\n`);
    }
    process.exit(1);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
