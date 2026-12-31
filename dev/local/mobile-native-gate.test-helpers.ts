import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NATIVE_WORKFLOW_PATH } from './mobile-native-gate';

export const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

export const IOS_ARTIFACT = 'mobile-native-ios-ioshash';
export const ANDROID_ARTIFACT = 'mobile-native-android-androidhash';
export const IOS_CLAIM = 'mobile-native-claim-ios-ioshash';
export const ANDROID_CLAIM = 'mobile-native-claim-android-androidhash';

function makeScratchDir(prefix: string): string {
  const root = path.join(process.cwd(), 'node_modules', '.cache', 'kilo-test-tmp');
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, prefix));
}

export function artifact(
  id: number,
  runOverrides: Record<string, unknown> = {},
  name = IOS_ARTIFACT
): string {
  return JSON.stringify({
    id,
    name,
    expired: false,
    created_at: '2026-10-27T00:00:00Z',
    expires_at: '2099-01-25T00:00:00Z',
    workflow_run: {
      id: id + 1000,
      repository_id: 101,
      head_repository_id: 101,
      head_sha: 'a'.repeat(40),
    },
    run: {
      id: id + 1000,
      workflow_id: 201,
      path: NATIVE_WORKFLOW_PATH,
      event: 'push',
      status: 'completed',
      conclusion: 'success',
      head_sha: 'a'.repeat(40),
      head_branch: 'main',
      repository: { id: 101 },
      head_repository: { id: 101 },
      pull_requests: [{ number: 6115, head: { repo: { id: 101 } }, base: { repo: { id: 101 } } }],
      ...runOverrides,
    },
  });
}

export function gateOutputs(plan: {
  prefix?: string;
  ios?: { need: boolean };
  android?: { need: boolean };
}): Record<string, string> {
  const outputs: Record<string, string> = { prefix: plan.prefix ?? '' };
  for (const platform of ['ios', 'android'] as const) {
    const platformPlan = plan[platform] ?? { need: false };
    outputs[`need_${platform}`] = String(platformPlan.need);
  }
  return outputs;
}

export function runGateCli(options: {
  eventName?: string;
  changedFiles?: string[];
  artifacts?: string[];
  claims?: string[];
  runId?: string;
  published?: string;
  failLookups?: boolean;
  eventScope?: unknown;
  missingEventPath?: boolean;
  eventContents?: string;
  consumerSha?: string;
}): {
  outputs: Record<string, string>;
  ghLog: string;
} {
  const dir = makeScratchDir('kilo-native-gate-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const ghLog = path.join(dir, 'gh.log');
  const output = path.join(dir, 'github_output');
  fs.writeFileSync(output, '');
  const eventPath = path.join(dir, 'event.json');
  fs.writeFileSync(
    eventPath,
    options.eventContents ??
      JSON.stringify(
        options.eventScope ?? { number: 6115, pull_request: { head: { repo: { id: 101 } } } }
      )
  );
  const unexpected = path.join(dir, 'unexpected.log');
  fs.writeFileSync(unexpected, '');
  const artifacts = (options.artifacts ?? []).map(item => JSON.parse(item));
  const claims = (options.claims ?? []).map(item => JSON.parse(item));
  fs.writeFileSync(
    path.join(bin, 'gh'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ghLog)}, args.join(' ') + '\\n');
const artifacts = ${JSON.stringify([...artifacts, ...claims])};
const endpoint = args[1];
const base = 'repos/Kilo-Org/kilocode';
let result;
if (args[0] === 'api' && (args.length === 2 || (endpoint === base + '/pulls/6115/files?per_page=100' && args.length === 5))) {
  if (endpoint === base) result = {id: 101, default_branch: 'main'};
  else if (endpoint === base + '/actions/workflows/mobile-native-build.yml') {
    result = {id: 201, path: ${JSON.stringify(NATIVE_WORKFLOW_PATH)}, state: 'active'};
  } else if (endpoint === base + '/pulls/6115/files?per_page=100' && JSON.stringify(args.slice(2)) === JSON.stringify(['--paginate', '--jq', '.[].filename'])) {
    process.stdout.write(${JSON.stringify((options.changedFiles ?? []).join('\n'))});
    process.exit(0);
  } else if (endpoint.startsWith(base + '/actions/artifacts?name=')) {
    if (${Boolean(options.failLookups)}) {
      process.stderr.write('gh: API rate limit exceeded');
      process.exit(1);
    }
    const query = new URLSearchParams(endpoint.split('?')[1]);
    const name = query.get('name');
    if (query.get('per_page') === '100' && name && /^(pr6115-[a-f0-9]{8}-)?mobile-native-(claim-)?(ios-ioshash|android-androidhash)$/.test(name)) {
      result = {artifacts: artifacts.filter(item => item.name === name).map(({run, ...item}) => ({...item, name}))};
    }
  } else if (endpoint.startsWith(base + '/actions/runs/')) {
    const id = Number(endpoint.slice((base + '/actions/runs/').length));
    result = artifacts.find(item => item.workflow_run.id === id)?.run;
  }
}
if (result === undefined) {
  fs.appendFileSync(${JSON.stringify(unexpected)}, JSON.stringify(args) + '\\n');
  process.stderr.write('unexpected offline gh command: ' + JSON.stringify(args));
  process.exit(91);
}
process.stdout.write(JSON.stringify(result));
`,
    { mode: 0o755 }
  );
  const gateArgs = options.published
    ? ['--published', options.published]
    : ['ioshash', 'androidhash'];
  try {
    execFileSync(
      process.execPath,
      ['--import', 'tsx', 'dev/local/mobile-native-gate.ts', ...gateArgs],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          GITHUB_EVENT_NAME: options.eventName ?? 'pull_request',
          GITHUB_REPOSITORY: 'Kilo-Org/kilocode',
          GITHUB_SHA: options.consumerSha ?? 'a'.repeat(40),
          GITHUB_RUN_ID: options.runId ?? '',
          GITHUB_EVENT_PATH: options.missingEventPath ? '' : eventPath,
          PR_NUMBER: '6115',
          PLATFORM: 'all',
          GITHUB_OUTPUT: output,
          KILO_NATIVE_LOOKUP_RETRY_MS: '0',
          KILO_NATIVE_DISPATCH_POLL_MS: '0',
        },
      }
    );
    const outputs = Object.fromEntries(
      fs
        .readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => {
          const separator = line.indexOf('=');
          return [line.slice(0, separator), line.slice(separator + 1)];
        })
    );
    assert.equal(fs.readFileSync(unexpected, 'utf8'), '', 'all gh commands must stay offline');
    return { outputs, ghLog: fs.readFileSync(ghLog, 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
export function claim(
  id: number,
  runOverrides: Record<string, unknown> = {},
  artifactOverrides: Record<string, unknown> = {},
  name = IOS_CLAIM
): string {
  const now = Date.now();
  return JSON.stringify({
    id,
    name,
    expired: false,
    created_at: new Date(now - 60 * 1000).toISOString(),
    expires_at: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
    workflow_run: {
      id: id + 1000,
      repository_id: 101,
      head_repository_id: 101,
      head_sha: 'a'.repeat(40),
    },
    run: {
      id: id + 1000,
      workflow_id: 201,
      path: NATIVE_WORKFLOW_PATH,
      event: 'push',
      status: 'in_progress',
      conclusion: null,
      head_sha: 'a'.repeat(40),
      head_branch: 'main',
      repository: { id: 101 },
      head_repository: { id: 101 },
      pull_requests: [{ number: 6115, head: { repo: { id: 101 } }, base: { repo: { id: 101 } } }],
      ...runOverrides,
    },
    ...artifactOverrides,
  });
}
