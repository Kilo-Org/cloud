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
let scenario = 'new';
const git = async (args, options) => {
  calls.push(args);
  if (args.includes('remote') && args.includes('get-url')) return ok(originUrl + '\\n');
  if (args.includes('ls-remote'))
    return ok(
      (scenario === 'head' ? localHead : remoteTip) + '\\trefs/heads/feature/work\\n'
    );
  if (args[0] === 'fetch') return ok();
  if (args[0] === 'update-ref' || args[0] === 'branch') return ok();
  if (args.includes('rev-parse')) {
    const ref = args.at(-1) ?? '';
    if (ref === 'HEAD^{commit}') return ok(localHead + '\\n');
    if (ref.endsWith('^^{commit}')) return ok(parent + '\\n');
    if (ref === localHead + '^{tree}') return ok(localTree + '\\n');
    if (ref === remoteTip + '^{tree}')
      return ok(
        (scenario === 'reconcile-missing-oid' || scenario === 'reconcile-invalid-oid'
          ? localTree
          : otherTree) + '\\n'
      );
    if (ref.endsWith('^{tree}'))
      return ok((scenario === 'tree' ? localTree : otherTree) + '\\n');
    if (ref.startsWith('refs/remotes/'))
      return ok(
        (scenario === 'head' ? localHead : scenario === 'tree' ? '9'.repeat(40) : parent) + '\\n'
      );
    return { ...ok(), exitCode: 1 };
  }
  if (args.includes('merge-base')) return ok();
  if (args.includes('diff-tree'))
    return {
      ...raw(':100644 100644 ' + oldBlobSha + ' ' + blobSha + ' M\\0file.ts\\0'),
      ...(scenario === 'truncated-diff' ? { stdoutTruncated: true } : {}),
    };
  if (args.includes('cat-file') && args.includes('commit'))
    return raw(
      'tree ' +
        localTree +
        '\\nparent ' +
        parent +
        '\\nauthor Test 0 +0000\\ncommitter Test 0 +0000\\ngpgsig test-signature\\n\\nheadline\\n\\nbody\\n'
    );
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
const run = async ({ remoteUrl, origin, scenario: runScenario = 'new' }) => {
  calls = [];
  originUrl = origin;
  scenario = runScenario;
  const requests = [];
  const outcome = await publishSignedCommit({
    workspacePath: '/workspace',
    ...(remoteUrl === undefined ? {} : { remoteUrl }),
    branch: 'feature/work',
    upstream: undefined,
    env: { GH_TOKEN: 'token' },
    log: () => {},
    fetchImpl: async (url, init) => {
      const requestUrl = String(url);
      const headers = new Headers(init?.headers);
      requests.push({
        url: requestUrl,
        method: init?.method,
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        hasBody: init?.body !== undefined,
        contentType: headers.get('content-type'),
      });
      if (requestUrl.endsWith('/graphql')) {
        if (scenario === 'reconcile-missing-oid' || scenario === 'reconcile-tree-mismatch')
          return Response.json({ data: { createCommitOnBranch: { commit: {} } } });
        if (scenario === 'reconcile-invalid-oid')
          return Response.json({
            data: { createCommitOnBranch: { commit: { oid: 'not-a-commit' } } },
          });
        return Response.json({ data: { createCommitOnBranch: { commit: { oid: signedOid } } } });
      }
      if (requestUrl.includes('/commits/'))
        return Response.json({ commit: { verification: { verified: true } } });
      return Response.json({ message: 'unexpected request' }, { status: 500 });
    },
  });
  return { outcome, calls, requests };
};
const supplied = await run({
  remoteUrl: 'https://github.com/kilo-org/supplied.git',
  origin: 'https://github.com/acme/other.git',
});
const fallback = await run({ origin: 'https://github.com/kilo-org/fallback.git' });
const headPublished = await run({
  remoteUrl: 'https://github.com/kilo-org/head-published.git',
  origin: 'https://github.com/acme/other.git',
  scenario: 'head',
});
const treePublished = await run({
  remoteUrl: 'https://github.com/kilo-org/tree-published.git',
  origin: 'https://github.com/acme/other.git',
  scenario: 'tree',
});
const reconciledMissingOid = await run({
  remoteUrl: 'https://github.com/kilo-org/reconcile-missing-oid.git',
  origin: 'https://github.com/acme/other.git',
  scenario: 'reconcile-missing-oid',
});
const reconciledInvalidOid = await run({
  remoteUrl: 'https://github.com/kilo-org/reconcile-invalid-oid.git',
  origin: 'https://github.com/acme/other.git',
  scenario: 'reconcile-invalid-oid',
});
const reconciledTreeMismatch = await run({
  remoteUrl: 'https://github.com/kilo-org/reconcile-mismatch.git',
  origin: 'https://github.com/acme/other.git',
  scenario: 'reconcile-tree-mismatch',
});
const truncatedDiff = await run({
  remoteUrl: 'https://github.com/kilo-org/truncated-diff.git',
  origin: 'https://github.com/acme/other.git',
  scenario: 'truncated-diff',
});
console.log(
  JSON.stringify({
    supplied,
    fallback,
    headPublished,
    treePublished,
    reconciledMissingOid,
    reconciledInvalidOid,
    reconciledTreeMismatch,
    truncatedDiff,
  })
);
`;

type PublishRun = {
  outcome: {
    kind: string;
    commitOid?: string;
    commitMessage?: string;
    localSync?: string;
    reason?: string;
    unknown?: boolean;
  };
  calls: string[][];
  requests: Array<{
    url: string;
    method?: string;
    body?: { variables: { input: { branch: { repositoryNameWithOwner: string } } } };
    hasBody: boolean;
    contentType: string | null;
  }>;
};

let result: {
  supplied: PublishRun;
  fallback: PublishRun;
  headPublished: PublishRun;
  treePublished: PublishRun;
  reconciledMissingOid: PublishRun;
  reconciledInvalidOid: PublishRun;
  reconciledTreeMismatch: PublishRun;
  truncatedDiff: PublishRun;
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
    expect(supplied.requests[0]?.body?.variables.input.branch.repositoryNameWithOwner).toBe(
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
    expect(fallback.requests[0]?.body?.variables.input.branch.repositoryNameWithOwner).toBe(
      'kilo-org/fallback'
    );
  });

  for (const scenario of ['headPublished', 'treePublished'] as const) {
    it(`skips the redundant fetch when syncing an already-published commit (${scenario})`, () => {
      const published = result[scenario];
      const remoteUrl = published.calls.find(args => args.includes('ls-remote'))?.[2] ?? '';
      expect(published.outcome).toMatchObject({ kind: 'committed', localSync: 'synced' });
      expect(published.calls.filter(args => args[0] === 'fetch')).toEqual([
        [
          'fetch',
          '--no-tags',
          remoteUrl,
          '+refs/heads/feature/work:refs/remotes/origin/feature/work',
        ],
      ]);
      expect(
        published.calls.some(
          args =>
            args[0] === 'update-ref' &&
            args[3] === 'refs/heads/feature/work' &&
            args[4] === published.outcome.commitOid
        )
      ).toBe(true);
      expect(published.calls).toContainEqual(['branch', '--set-upstream-to=origin/feature/work']);
    });
  }
});

describe('publishSignedCommit reconciliation', () => {
  for (const scenario of ['reconciledMissingOid', 'reconciledInvalidOid'] as const) {
    it(`verifies and syncs the remote commit when the mutation OID is unusable (${scenario})`, () => {
      const published = result[scenario];
      expect(published.outcome).toMatchObject({
        kind: 'committed',
        commitOid: remoteTip,
        commitMessage: 'headline\n\nbody',
        localSync: 'synced',
      });
      const verificationRequests = published.requests.filter(request =>
        request.url.includes(`/commits/${remoteTip}`)
      );
      expect(verificationRequests).toHaveLength(1);
      expect(verificationRequests[0]).toMatchObject({
        method: 'GET',
        hasBody: false,
        contentType: null,
      });
      expect(verificationRequests[0]?.body).toBeUndefined();
      expect(
        published.calls.some(
          args =>
            args[0] === 'update-ref' &&
            args[3] === 'refs/heads/feature/work' &&
            args[4] === remoteTip
        )
      ).toBe(true);
      expect(published.calls).toContainEqual(['branch', '--set-upstream-to=origin/feature/work']);
    });
  }

  it('rejects a reconciled commit whose tree differs from the local head', () => {
    const published = result.reconciledTreeMismatch;
    expect(published.outcome).toMatchObject({ kind: 'failed', unknown: true });
    expect(published.requests.some(request => request.url.includes('/commits/'))).toBe(false);
    expect(published.calls.some(args => args[0] === 'update-ref' || args[0] === 'branch')).toBe(
      false
    );
  });
});

describe('publishSignedCommit diff guard', () => {
  it('rejects truncated diff output without publishing', () => {
    const published = result.truncatedDiff;
    expect(published.outcome).toMatchObject({
      kind: 'unavailable',
      reason: 'the changed paths could not be read',
    });
    expect(published.requests).toEqual([]);
  });
});
