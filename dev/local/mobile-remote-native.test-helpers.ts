import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { artifactName } from './mobile-remote-native';

const tempCacheRoot = path.join(
  fileURLToPath(new URL('../../', import.meta.url)),
  'node_modules',
  '.cache'
);

function makeTempDir(prefix: string): string {
  fs.mkdirSync(tempCacheRoot, { recursive: true });
  return fs.mkdtempSync(path.join(tempCacheRoot, prefix));
}

export const HEAD = 'a'.repeat(40);
export const OTHER = 'b'.repeat(40);
export const repositoryId = 101;
export const workflowId = 201;
export const workflowPath = '.github/workflows/mobile-native-build.yml';
export const nativeName = artifactName('android', 'provenance');
export const producerBranch = 'feature/native';
export const dispatchedRunId = 999;

export function trustedRun(id = 301) {
  return {
    id,
    workflow_id: workflowId,
    path: workflowPath,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    head_sha: HEAD,
    head_branch: 'main',
    repository: { id: repositoryId },
    head_repository: { id: repositoryId },
    pull_requests: [
      { number: 6115, head: { repo: { id: repositoryId } }, base: { repo: { id: repositoryId } } },
    ],
  };
}

export function nativeArtifact(id = 401, runId = 301) {
  return {
    id,
    name: nativeName,
    expired: false,
    created_at: '2026-10-27T00:00:00Z',
    expires_at: '2027-01-25T00:00:00Z',
    workflow_run: {
      id: runId,
      repository_id: repositoryId,
      head_repository_id: repositoryId,
      head_sha: HEAD,
    },
  };
}

export function withOfflineArtifacts(
  artifacts: unknown[],
  runs: Record<string, unknown>,
  use: (invoke: (expression: string) => string, log: () => string, dir: string) => void,
  metadata: {
    repository?: unknown;
    workflow?: unknown;
  } = {}
): void {
  const dir = makeTempDir('kilo-native-provenance-');
  const logPath = path.join(dir, 'commands.jsonl');
  const unexpectedPath = path.join(dir, 'unexpected.jsonl');
  const fixture = {
    repository: metadata.repository ?? { id: repositoryId, default_branch: 'main' },
    workflow: metadata.workflow ?? { id: workflowId, path: workflowPath, state: 'active' },
    artifacts,
    runs,
  };
  fs.writeFileSync(logPath, '');
  fs.writeFileSync(unexpectedPath, '');
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
const fixture = ${JSON.stringify(fixture)};
const prefix = 'repos/{owner}/{repo}';
let result;
if (args.length === 2 && args[0] === 'api') {
  const endpoint = args[1];
  if (endpoint === prefix) result = fixture.repository;
  else if (endpoint === prefix + '/actions/workflows/mobile-native-build.yml') result = fixture.workflow;
  else if (endpoint === prefix + '/actions/artifacts?name=${nativeName}&per_page=100') result = {artifacts: fixture.artifacts};
  else if (endpoint.startsWith(prefix + '/actions/runs/')) {
    const id = endpoint.slice((prefix + '/actions/runs/').length);
    result = fixture.runs[id];
  }
}
if (result === undefined) {
  fs.appendFileSync(${JSON.stringify(unexpectedPath)}, JSON.stringify(args) + '\\n');
  process.stderr.write('unexpected offline gh command: ' + JSON.stringify(args));
  process.exit(91);
}
process.stdout.write(JSON.stringify(result));
`,
    { mode: 0o755 }
  );
  fs.writeFileSync(
    path.join(dir, 'git'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (JSON.stringify(args) === JSON.stringify(['rev-parse', 'HEAD'])) {
  process.stdout.write(${JSON.stringify(HEAD)} + '\\n');
} else if (JSON.stringify(args) === JSON.stringify(['rev-parse', '--abbrev-ref', 'HEAD'])) {
  process.stdout.write('HEAD\\n');
} else {
  fs.appendFileSync(${JSON.stringify(unexpectedPath)}, JSON.stringify(args) + '\\n');
  process.exit(92);
}
`,
    { mode: 0o755 }
  );
  try {
    const moduleUrl = new URL('./mobile-remote-native.ts', import.meta.url).href;
    const invoke = (expression: string) =>
      execFileSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '--eval',
          `import * as native from ${JSON.stringify(moduleUrl)}; Date.now = () => Date.parse('2026-10-28T00:00:00Z'); console.log(JSON.stringify(${expression}));`,
        ],
        {
          cwd: fileURLToPath(new URL('../../', import.meta.url)),
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH ?? ''}`,
            KILO_REMOTE_NATIVE: '',
            KILO_NATIVE_LOOKUP_RETRY_MS: '0',
            KILO_NATIVE_DISPATCH_POLL_MS: '0',
          },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      ).trim();
    use(invoke, () => fs.readFileSync(logPath, 'utf8'), dir);
    assert.equal(fs.readFileSync(unexpectedPath, 'utf8'), '', 'all commands must stay offline');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function producerApiRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 301,
    workflow_id: workflowId,
    path: workflowPath,
    event: 'workflow_dispatch',
    status: 'in_progress',
    conclusion: null,
    head_sha: HEAD,
    head_branch: producerBranch,
    repository: { id: repositoryId },
    head_repository: { id: repositoryId },
    pull_requests: [],
    ...overrides,
  };
}

export function dispatchedApiRun(): Record<string, unknown> {
  return producerApiRun({ id: dispatchedRunId, status: 'completed', conclusion: 'success' });
}

export function producerApiJob(
  runId: number,
  name: string,
  status: string,
  conclusion: string | null = null
): Record<string, unknown> {
  const slot = name === 'gate' ? 1 : name === 'ios' ? 2 : 3;
  return { id: runId * 10 + slot, run_id: runId, name, status, conclusion };
}

export function androidProducerJobs(
  runId = 301,
  status = 'in_progress',
  conclusion: string | null = null
): Record<string, unknown>[] {
  return [
    producerApiJob(runId, 'gate', 'completed', 'success'),
    producerApiJob(runId, 'ios', 'completed', 'skipped'),
    producerApiJob(runId, 'android', status, conclusion),
  ];
}

export function iosOnlyProducerJobs(runId: number): Record<string, unknown>[] {
  return [
    producerApiJob(runId, 'gate', 'completed', 'success'),
    producerApiJob(runId, 'ios', 'in_progress'),
    producerApiJob(runId, 'android', 'completed', 'skipped'),
  ];
}

export type ProducerScenario = {
  producerRuns: unknown[];
  runsBefore: Record<string, unknown>;
  runsAfter: Record<string, unknown>;
  jobs?: Record<string, unknown[]>;
  artifactsAfterProducer?: unknown[];
  artifactsAfterDispatch?: unknown[];
  artifactsAfterFirstLookup?: unknown[];
  watchExitCodes?: Record<string, number>;
  producerLookupFailures?: number;
  advanceLocalAfterWatch?: boolean;
  advanceRemoteAfterWatch?: boolean;
  remoteTipResponse?: unknown;
};

export function withProducerScenario(
  scenario: ProducerScenario,
  use: (invoke: (expression: string) => string, log: () => string, dir: string) => void
): void {
  const dir = makeTempDir('kilo-native-producer-');
  const logPath = path.join(dir, 'commands.jsonl');
  const unexpectedPath = path.join(dir, 'unexpected.jsonl');
  const fixture = {
    repository: { id: repositoryId, default_branch: 'main' },
    workflow: { id: workflowId, path: workflowPath, state: 'active' },
    producerRuns: scenario.producerRuns,
    runsBefore: scenario.runsBefore,
    runsAfter: scenario.runsAfter,
    jobs: scenario.jobs ?? {},
    artifactsAfterProducer: scenario.artifactsAfterProducer ?? [],
    artifactsAfterDispatch: scenario.artifactsAfterDispatch ?? [],
    artifactsAfterFirstLookup: scenario.artifactsAfterFirstLookup ?? null,
    watchExitCodes: scenario.watchExitCodes ?? {},
    producerLookupFailures: scenario.producerLookupFailures ?? 0,
    advanceRemoteAfterWatch: scenario.advanceRemoteAfterWatch ?? false,
    remoteTipResponse: scenario.remoteTipResponse ?? null,
  };
  fs.writeFileSync(logPath, '');
  fs.writeFileSync(unexpectedPath, '');
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dir = ${JSON.stringify(dir)};
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
const fixture = ${JSON.stringify(fixture)};
const prefix = 'repos/{owner}/{repo}';
const marker = name => fs.existsSync(path.join(dir, name));
const bump = name => {
  const file = path.join(dir, name);
  const next = (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0) + 1;
  fs.writeFileSync(file, String(next));
  return next;
};
const unexpected = () => {
  fs.appendFileSync(${JSON.stringify(unexpectedPath)}, JSON.stringify(args) + '\\n');
  process.stderr.write('unexpected offline gh command: ' + JSON.stringify(args));
  process.exit(91);
};
if (args[0] === 'run' && args[1] === 'watch') {
  const id = args[2];
  fs.writeFileSync(path.join(dir, 'watch-' + id), '');
  fs.writeFileSync(path.join(dir, id === '${dispatchedRunId}' ? 'dispatch-watched' : 'producer-watched'), '');
  process.exit(fixture.watchExitCodes[id] ?? 0);
}
if (args[0] === 'workflow' && args[1] === 'run') {
  fs.writeFileSync(path.join(dir, 'dispatched'), '');
  process.exit(0);
}
if (args[0] === 'run' && args[1] === 'list') {
  process.stdout.write(JSON.stringify(marker('dispatched') ? [{ databaseId: ${dispatchedRunId}, headSha: ${JSON.stringify(HEAD)} }] : []));
  process.exit(0);
}
if (args.length !== 2 || args[0] !== 'api') unexpected();
const endpoint = args[1];
if (endpoint.startsWith(prefix + '/actions/artifacts/') && endpoint.endsWith('/zip')) {
  process.stdout.write('fake-zip-bytes');
  process.exit(0);
}
let result;
if (endpoint === prefix + '/git/ref/heads/${producerBranch}') {
  if (fixture.remoteTipResponse !== null) result = fixture.remoteTipResponse;
  else {
    const sha = fixture.advanceRemoteAfterWatch && marker('producer-watched') ? ${JSON.stringify(OTHER)} : ${JSON.stringify(HEAD)};
    result = { ref: 'refs/heads/${producerBranch}', object: { sha, type: 'commit' } };
  }
}
else if (endpoint === prefix) result = fixture.repository;
else if (endpoint === prefix + '/actions/workflows/mobile-native-build.yml') result = fixture.workflow;
else if (endpoint === prefix + '/actions/workflows/mobile-native-build.yml/runs?head_sha=${HEAD}&per_page=30') {
  if (bump('producer-lookups') <= fixture.producerLookupFailures) {
    process.stderr.write('transient producer lookup failure');
    process.exit(1);
  }
  result = { workflow_runs: fixture.producerRuns };
} else if (endpoint === prefix + '/actions/artifacts?name=${nativeName}&per_page=100') {
  const lookups = bump('artifact-lookups');
  const artifacts = marker('dispatch-watched')
    ? fixture.artifactsAfterDispatch
    : marker('producer-watched')
      ? fixture.artifactsAfterProducer
      : fixture.artifactsAfterFirstLookup && lookups > 1
        ? fixture.artifactsAfterFirstLookup
        : [];
  result = { artifacts };
} else if (endpoint.startsWith(prefix + '/actions/runs/') && endpoint.endsWith('/jobs?per_page=100')) {
  const id = endpoint.slice((prefix + '/actions/runs/').length, -'/jobs?per_page=100'.length);
  const jobs = fixture.jobs[id];
  if (jobs !== undefined) result = { total_count: jobs.length, jobs };
} else if (endpoint.startsWith(prefix + '/actions/runs/')) {
  const id = endpoint.slice((prefix + '/actions/runs/').length);
  result = marker('watch-' + id) ? fixture.runsAfter[id] : fixture.runsBefore[id];
}
if (result === undefined) unexpected();
process.stdout.write(JSON.stringify(result));
`,
    { mode: 0o755 }
  );
  fs.writeFileSync(
    path.join(dir, 'git'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const advanced = ${scenario.advanceLocalAfterWatch ? 'true' : 'false'} && fs.existsSync(${JSON.stringify(dir)} + '/producer-watched');
const head = advanced ? ${JSON.stringify(OTHER)} : ${JSON.stringify(HEAD)};
if (JSON.stringify(args) === JSON.stringify(['rev-parse', 'HEAD'])) process.stdout.write(head + '\\n');
else if (JSON.stringify(args) === JSON.stringify(['rev-parse', '--abbrev-ref', 'HEAD'])) process.stdout.write(${JSON.stringify(producerBranch)} + '\\n');
else if (JSON.stringify(args) === JSON.stringify(['rev-parse', '@{u}'])) process.stdout.write(head + '\\n');
else {
  fs.appendFileSync(${JSON.stringify(unexpectedPath)}, JSON.stringify(args) + '\\n');
  process.exit(92);
}
`,
    { mode: 0o755 }
  );
  fs.writeFileSync(
    path.join(dir, 'unzip'),
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dest = args[args.indexOf('-d') + 1];
fs.mkdirSync(dest, { recursive: true });
fs.writeFileSync(path.join(dest, 'Kilo.apk'), 'apk-bytes');
`,
    { mode: 0o755 }
  );
  try {
    const moduleUrl = new URL('./mobile-remote-native.ts', import.meta.url).href;
    const invoke = (expression: string) =>
      execFileSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '--eval',
          `import * as native from ${JSON.stringify(moduleUrl)}; Date.now = () => Date.parse('2026-10-28T00:00:00Z'); console.log(JSON.stringify(${expression}));`,
        ],
        {
          cwd: fileURLToPath(new URL('../../', import.meta.url)),
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH ?? ''}`,
            KILO_REMOTE_NATIVE: '',
            KILO_NATIVE_LOOKUP_RETRY_MS: '0',
            KILO_NATIVE_DISPATCH_POLL_MS: '0',
          },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      ).trim();
    use(invoke, () => fs.readFileSync(logPath, 'utf8'), dir);
    assert.equal(fs.readFileSync(unexpectedPath, 'utf8'), '', 'all commands must stay offline');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function fetchScenarioApk(invoke: (expression: string) => string, dir: string): string {
  return invoke(
    `native.fetchAndroidApk({nativeHash: 'provenance', destDir: ${JSON.stringify(dir)}})`
  );
}
