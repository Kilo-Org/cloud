import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const localHead = 'c'.repeat(40);
const parent = 'd'.repeat(40);
const remoteTip = 'e'.repeat(40);
const signedOid = 'f'.repeat(40);
const blobSha = 'a'.repeat(40);
const localTree = '1'.repeat(40);
const otherTree = '2'.repeat(40);
const oldBlobSha = '3'.repeat(40);
const contents = 'hello signed world\n';

const script = `
import { mock } from 'bun:test';
const actual = await import(${JSON.stringify(join(import.meta.dir, 'utils.js'))});
const localHead = ${JSON.stringify(localHead)};
const parent = ${JSON.stringify(parent)};
const remoteTip = ${JSON.stringify(remoteTip)};
const signedOid = ${JSON.stringify(signedOid)};
const blobSha = ${JSON.stringify(blobSha)};
const localTree = ${JSON.stringify(localTree)};
const otherTree = ${JSON.stringify(otherTree)};
const oldBlobSha = ${JSON.stringify(oldBlobSha)};
const contents = Buffer.from(${JSON.stringify(contents)});
const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });
const raw = value => ({ ...ok(), stdoutBytes: Buffer.from(value) });
let calls = [];
let originUrl = '';
const git = async (args, options) => {
  calls.push(args);
  if (args.includes('remote') && args.includes('get-url')) return ok(originUrl + '\\n');
  if (args.includes('ls-remote')) return ok(remoteTip + '\\trefs/heads/feature/work\\n');
  if (args[0] === 'fetch') return ok();
  if (args[0] === 'update-ref' || args[0] === 'branch') return ok();
  if (args.includes('rev-parse')) {
    const ref = args.at(-1) ?? '';
    if (ref === 'HEAD^{commit}') return ok(localHead + '\\n');
    if (ref.endsWith('^^{commit}')) return ok(parent + '\\n');
    if (ref === localHead + '^{tree}') return ok(localTree + '\\n');
    if (ref.endsWith('^{tree}')) return ok(otherTree + '\\n');
    if (ref.startsWith('refs/remotes/')) return ok(parent + '\\n');
    return { ...ok(), exitCode: 1 };
  }
  if (args.includes('merge-base')) return ok();
  if (args.includes('diff-tree'))
    return raw(':100644 100644 ' + oldBlobSha + ' ' + blobSha + ' M\\0file.ts\\0');
  if (args.includes('cat-file') && args.includes('commit'))
    return raw('tree ' + localTree + '\\n\\nheadline\\n\\nbody\\n');
  if (args.includes('cat-file') && args.some(arg => arg.startsWith('--batch-check'))) {
    const shas = String(options?.stdin ?? '').trim().split('\\n').filter(Boolean);
    return raw(shas.map(sha => sha + ' blob ' + contents.length + '\\n').join(''));
  }
  if (args.includes('cat-file') && args.includes('--batch')) {
    const shas = String(options?.stdin ?? '').trim().split('\\n').filter(Boolean);
    return {
      ...ok(),
      stdoutBytes: Buffer.concat(
        shas.flatMap(sha => [
          Buffer.from(sha + ' blob ' + contents.length + '\\n'),
          contents,
          Buffer.from('\\n'),
        ])
      ),
    };
  }
  return ok();
};
await mock.module(${JSON.stringify(join(import.meta.dir, 'utils.js'))}, () => ({ ...actual, git }));
const { publishSignedCommit } = await import(${JSON.stringify(join(import.meta.dir, 'github-signed-commit.js'))});
const run = async ({ remoteUrl, origin, upstreamName }) => {
  calls = [];
  originUrl = origin;
  const requests = [];
  const outcome = await publishSignedCommit({
    workspacePath: '/workspace',
    ...(remoteUrl === undefined ? {} : { remoteUrl }),
    branch: 'feature/work',
    upstreamName,
    env: { GH_TOKEN: 'token' },
    log: () => {},
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return Response.json({ data: { createCommitOnBranch: { commit: { oid: signedOid } } } });
    },
  });
  return { outcome, calls, requests };
};
const supplied = await run({
  remoteUrl: 'https://github.com/kilo-org/supplied.git',
  origin: 'https://github.com/acme/other.git',
});
const fallback = await run({ origin: 'https://github.com/kilo-org/fallback.git' });
const tracked = await run({
  origin: 'https://github.com/kilo-org/fallback.git',
  upstreamName: 'origin/feature/work',
});
const nonOrigin = await run({
  origin: 'https://github.com/kilo-org/fallback.git',
  upstreamName: 'backup/feature/work',
});
console.log(JSON.stringify({ supplied, fallback, tracked, nonOrigin }));
`;

type PublishRun = {
  outcome: {
    kind: string;
    reason?: string;
    commitOid?: string;
    commitMessage?: string;
    localSync?: string;
  };
  calls: string[][];
  requests: Array<{
    url: string;
    body: { variables: { input: { branch: { repositoryNameWithOwner: string } } } };
  }>;
};

let result: {
  supplied: PublishRun;
  fallback: PublishRun;
  tracked: PublishRun;
  nonOrigin: PublishRun;
};
let homeDirectory = '';

beforeAll(async () => {
  homeDirectory = await mkdtemp(join(tmpdir(), 'signed-commit-publish-'));
  const child = Bun.spawnSync({
    cmd: [process.execPath, '-e', script],
    cwd: import.meta.dir,
    env: { ...process.env, HOME: homeDirectory },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 20_000,
  });
  const stderr = child.stderr.toString();
  expect(child.exitCode, stderr).toBe(0);
  result = JSON.parse(child.stdout.toString()) as typeof result;
});

afterAll(async () => {
  if (homeDirectory !== '') await rm(homeDirectory, { recursive: true, force: true });
});

describe('publishSignedCommit upstream validation', () => {
  it('reuses the resolved upstream without another rev-parse lookup', () => {
    const { tracked } = result;
    expect(tracked.outcome).toMatchObject({
      kind: 'committed',
      commitOid: signedOid,
      localSync: 'synced',
    });
    expect(
      tracked.calls.filter(args => args[0] === 'rev-parse' && args.at(-1) === '@{u}')
    ).toEqual([]);
  });

  it('rejects a resolved non-origin upstream without another rev-parse lookup', () => {
    const { nonOrigin } = result;
    expect(nonOrigin.outcome).toEqual({
      kind: 'unavailable',
      reason: 'the branch tracks a remote other than origin',
    });
    expect(
      nonOrigin.calls.filter(args => args[0] === 'rev-parse' && args.at(-1) === '@{u}')
    ).toEqual([]);
  });
});

describe('publishSignedCommit remote URL resolution', () => {
  it('publishes and syncs through a supplied remote URL without reading origin', () => {
    const { supplied } = result;
    expect(supplied.outcome).toMatchObject({
      kind: 'committed',
      commitOid: signedOid,
      commitMessage: 'headline\n\nbody',
      localSync: 'synced',
    });
    expect(supplied.calls.some(args => args.includes('remote') && args.includes('get-url'))).toBe(
      false
    );
    expect(supplied.calls.find(args => args.includes('ls-remote'))).toEqual([
      'ls-remote',
      '--heads',
      'https://github.com/kilo-org/supplied.git',
      'refs/heads/feature/work',
    ]);
    expect(supplied.calls.filter(args => args[0] === 'fetch')).toEqual([
      [
        'fetch',
        '--no-tags',
        'https://github.com/kilo-org/supplied.git',
        '+refs/heads/feature/work:refs/remotes/origin/feature/work',
      ],
      [
        'fetch',
        '--no-tags',
        'https://github.com/kilo-org/supplied.git',
        '+refs/heads/feature/work:refs/remotes/origin/feature/work',
      ],
    ]);
    expect(supplied.requests[0]?.body.variables.input.branch.repositoryNameWithOwner).toBe(
      'kilo-org/supplied'
    );
  });

  it('falls back to the configured origin remote when no remote URL is supplied', () => {
    const { fallback } = result;
    expect(fallback.outcome).toMatchObject({
      kind: 'committed',
      commitOid: signedOid,
      localSync: 'synced',
    });
    expect(
      fallback.calls.find(args => args.includes('remote') && args.includes('get-url'))
    ).toEqual(['remote', 'get-url', 'origin']);
    expect(fallback.calls.find(args => args.includes('ls-remote'))).toEqual([
      'ls-remote',
      '--heads',
      'https://github.com/kilo-org/fallback.git',
      'refs/heads/feature/work',
    ]);
    expect(fallback.calls.filter(args => args[0] === 'fetch')).toEqual([
      [
        'fetch',
        '--no-tags',
        'https://github.com/kilo-org/fallback.git',
        '+refs/heads/feature/work:refs/remotes/origin/feature/work',
      ],
      [
        'fetch',
        '--no-tags',
        'https://github.com/kilo-org/fallback.git',
        '+refs/heads/feature/work:refs/remotes/origin/feature/work',
      ],
    ]);
    expect(fallback.requests[0]?.body.variables.input.branch.repositoryNameWithOwner).toBe(
      'kilo-org/fallback'
    );
  });
});
