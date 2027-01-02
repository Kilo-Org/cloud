/**
 * Unit tests for auto-commit branch protection and upstream branch bypass.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { createKiloClient } from '@kilocode/sdk';
import {
  MAX_AUTO_COMMIT_MESSAGE_BYTES,
  autoCommitRecordSchema,
} from '@kilocode/worker-utils/cloud-agent-commits';
import { runAutoCommit, type AutoCommitOptions } from '../../../wrapper/src/auto-commit.js';
import { createWrapperKiloClient, type WrapperKiloClient } from '../../../wrapper/src/kilo-api.js';
import type * as Utils from '../../../wrapper/src/utils.js';

vi.mock('../../../wrapper/src/utils.js', async () => {
  const actual = await vi.importActual<typeof Utils>('../../../wrapper/src/utils.js');
  return {
    ...actual,
    git: vi.fn(),
    getCurrentBranch: vi.fn(),
    hasGitUpstream: vi.fn(),
    logToFile: vi.fn(),
  };
});

// Import mocked functions so we can configure per-test return values
import {
  git,
  getCurrentBranch,
  hasGitUpstream,
  logToFile,
  withTimeoutAndAbort,
} from '../../../wrapper/src/utils.js';

const mockGetCurrentBranch = vi.mocked(getCurrentBranch);
const mockHasGitUpstream = vi.mocked(hasGitUpstream);
const mockGit = vi.mocked(git);
const baseMockGitImplementation = mockGit.mockImplementation.bind(mockGit);
mockGit.mockImplementation = ((implementation: typeof git) =>
  baseMockGitImplementation(async (args, options) => {
    const result = await implementation(args, options);
    if (
      args[0] === 'config' &&
      args[1] === '--get-all' &&
      args[2] === 'remote.origin.url' &&
      result.exitCode === 0 &&
      result.stdout === ''
    ) {
      return ok(`${workspaceOrigin}\n`);
    }
    return result;
  })) as typeof mockGit.mockImplementation;

const ok = (stdout = '', stderr = ''): Utils.ExecResult => ({ stdout, stderr, exitCode: 0 });

const createMockKiloClient = (): WrapperKiloClient => ({
  createSession: vi.fn(),
  getSession: vi.fn(),
  sendPromptAsync: vi.fn(),
  abortSession: vi.fn(),
  summarizeSession: vi.fn(),
  sendCommand: vi.fn(),
  answerPermission: vi.fn(),
  answerQuestion: vi.fn(),
  rejectQuestion: vi.fn(),
  getNetworkWaits: vi.fn(),
  resumeNetworkWait: vi.fn(),
  generateCommitMessage: vi.fn().mockResolvedValue({ message: 'test commit' }),
  getSessionStatuses: vi.fn().mockResolvedValue({}),
  getQuestions: vi.fn().mockResolvedValue([]),
  getPermissions: vi.fn().mockResolvedValue([]),
  subscribeEvents: vi.fn().mockResolvedValue({ stream: undefined }),
  serverUrl: 'http://127.0.0.1:0',
});

type EmittedEvent = { streamEventType: string; data: Record<string, unknown> };

function createOpts(overrides: Partial<AutoCommitOptions> = {}): {
  opts: AutoCommitOptions;
  events: EmittedEvent[];
} {
  const events: EmittedEvent[] = [];
  const opts: AutoCommitOptions = {
    workspacePath: '/workspace',
    onEvent: event => events.push(event as unknown as EmittedEvent),
    kiloClient: createMockKiloClient(),
    ...overrides,
  };
  return { opts, events };
}

function blockCommitMessageRequest() {
  const received = Promise.withResolvers<Request>();
  const response = Promise.withResolvers<Response>();
  vi.stubGlobal(
    'fetch',
    vi.fn((request: Request) => {
      request.signal.throwIfAborted();
      received.resolve(request);
      request.signal.addEventListener('abort', () => response.reject(request.signal.reason), {
        once: true,
      });
      return response.promise;
    })
  );
  const serverUrl = 'http://127.0.0.1:0';
  return {
    received: received.promise,
    response,
    kiloClient: createWrapperKiloClient(
      createKiloClient({ baseUrl: serverUrl }),
      { url: serverUrl },
      '/workspace'
    ),
  };
}

const commitHash = 'a'.repeat(40);
const workspaceOrigin = '/workspace/origin.git';
const statusV2 = (input: { branch?: string; upstream?: string; dirty?: boolean } = {}): string =>
  [
    `# branch.oid ${commitHash}`,
    `# branch.head ${input.branch ?? 'feature/topic'}`,
    ...(input.upstream === undefined ? [] : [`# branch.upstream ${input.upstream}`]),
    ...(input.dirty === false ? [] : ['1 .M N... 100644 100644 100644 aaaaaaa bbbbbbb file.ts']),
  ].join('\n') + '\n';
const committedAt = '2026-09-01T00:00:00.000Z';
const raw = (stdout: string): Utils.ExecResult => ({ ...ok(), stdoutBytes: Buffer.from(stdout) });
const commitObject = (message: string) =>
  raw(`tree ${'b'.repeat(40)}\ncommitter Test <test@example.com> 1788220800 +0000\n\n${message}`);

/** `git rev-list --pretty=raw` output: the push range with its signature state. */
function rawCommitList(commits: Array<{ oid: string; signed: boolean }>): Utils.ExecResult {
  const blocks = commits.map(({ oid, signed }) =>
    [
      `commit ${oid}`,
      `tree ${'a'.repeat(40)}`,
      `parent ${'b'.repeat(40)}`,
      'author user-1 <user-1@example.com> 1788220800 +0000',
      'committer user-1 <user-1@example.com> 1788220800 +0000',
      ...(signed
        ? ['gpgsig -----BEGIN SSH SIGNATURE-----', ' AAAA', ' -----END SSH SIGNATURE-----']
        : []),
      '',
      '    test commit',
      '',
    ].join('\n')
  );
  return raw(blocks.join('\n'));
}

function setupHappyPathGit(branch: string): void {
  let message = 'test commit';
  mockGit.mockImplementation(async args => {
    if (args[0] === 'status') return ok(statusV2({ branch, upstream: `origin/${branch}` }));
    if (args[0] === 'commit') message = args.at(-1) ?? '';
    if (args.includes('reflog')) return raw(`${commitHash}\n`);
    if (args.includes('cat-file')) return commitObject(message);
    if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') return ok(`origin/${branch}\n`);
    return ok();
  });
}

const signedParent = 'd'.repeat(40);
const signedLocalHead = 'c'.repeat(40);
const signedServerCommit = 'e'.repeat(40);
const signedBlobSha = 'f'.repeat(40);
const signedTreeSha = '9'.repeat(40);
const signedContents = Buffer.from('hello signed world\n');
const signedCredential = `kcp1.c2lnbmVk.github.${'a'.repeat(64)}`;

function setupSignedCommitGit(input: {
  owner: string;
  existingBranch: boolean;
  diff?: string;
  graphql?: () => Response;
  configUrl?: string;
  getRemoteHead?: () => string | undefined;
}): { requests: Array<{ url: string; body: unknown }> } {
  const requests: Array<{ url: string; body: unknown }> = [];
  const diff =
    input.diff ??
    `:100644 100644 ${'1'.repeat(40)} ${signedBlobSha} M\0file.ts\0` +
      `:100644 000000 ${'2'.repeat(40)} ${'0'.repeat(40)} D\0gone.ts\0`;
  mockGit.mockImplementation(async (args, options) => {
    if (args[0] === 'config' && args.includes('--get-all'))
      return ok(`${input.configUrl ?? `https://github.com/${input.owner}/repo.git`}\n`);
    if (args[0] === 'status')
      return ok(statusV2({ branch: 'feature/cool-stuff', upstream: 'origin/feature/cool-stuff' }));
    if (args[0] === 'commit') return ok();
    if (args.includes('reflog')) return raw(`${commitHash}\n`);
    if (args.includes('cat-file') && args.includes('commit')) {
      if (args.at(-1) === signedServerCommit)
        return raw(
          `tree ${signedTreeSha}\nparent ${signedParent}\nauthor Test <test@example.com> 0 +0000\ncommitter Test <test@example.com> 0 +0000\ngpgsig synthetic-test-signature\n\ntest commit\n\nbody line\n`
        );
      return commitObject('test commit\n\nbody line\n');
    }
    if (args.includes('remote') && args.includes('get-url'))
      return ok(`${input.configUrl ?? `https://github.com/${input.owner}/repo.git`}\n`);
    if (args.includes('ls-remote')) {
      const head = input.getRemoteHead
        ? input.getRemoteHead()
        : input.existingBranch
          ? signedParent
          : undefined;
      return ok(head === undefined ? '' : `${head}\trefs/heads/feature/cool-stuff\n`);
    }
    if (args.includes('rev-list')) return ok(`${signedLocalHead}\n`);
    if (args.includes('rev-parse')) {
      const ref = args.at(-1) ?? '';
      if (ref === '@{u}') return ok('origin/feature/cool-stuff\n');
      if (ref === 'HEAD^{commit}') return ok(`${signedLocalHead}\n`);
      if (ref.endsWith('^{tree}')) return ok(`${signedTreeSha}\n`);
      if (ref.endsWith('^^{commit}')) return ok(`${signedParent}\n`);
      if (ref.startsWith('refs/remotes/')) return ok(`${signedParent}\n`);
      return { ...ok(), exitCode: 1 };
    }
    if (args.includes('merge-base')) return ok();
    if (args.includes('diff-tree')) return raw(diff);
    if (args.includes('cat-file') && args.some(arg => arg.startsWith('--batch-check'))) {
      const shas = String(options?.stdin ?? '')
        .trim()
        .split('\n')
        .filter(Boolean);
      return raw(shas.map(sha => `${sha} blob ${signedContents.length}\n`).join(''));
    }
    if (args.includes('cat-file') && args.includes('--batch')) {
      const shas = String(options?.stdin ?? '')
        .trim()
        .split('\n')
        .filter(Boolean);
      return {
        ...ok(),
        stdoutBytes: Buffer.concat(
          shas.flatMap(sha => [
            Buffer.from(`${sha} blob ${signedContents.length}\n`),
            signedContents,
            Buffer.from('\n'),
          ])
        ),
      };
    }
    return ok();
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      requests.push({ url: String(url), body });
      if (String(url).endsWith('/graphql'))
        return input.graphql
          ? input.graphql()
          : Response.json({
              data: { createCommitOnBranch: { commit: { oid: signedServerCommit } } },
            });
      if (String(url).includes(`/commits/${signedServerCommit}`))
        return Response.json({ commit: { verification: { verified: true } } });
      return Response.json({ ref: 'refs/heads/feature/cool-stuff' }, { status: 201 });
    })
  );
  return { requests };
}

describe('runAutoCommit', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockHasGitUpstream.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('skips on detached HEAD reported by status', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args =>
      args[0] === 'status' ? ok(statusV2({ branch: '(detached)' })) : ok()
    );

    const { opts, events } = createOpts();
    const result = await runAutoCommit(opts);

    expect(result).toEqual({ success: true, skipped: true });
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual(
      expect.objectContaining({
        streamEventType: 'autocommit_completed',
        data: expect.objectContaining({ skipped: true, message: 'Skipped: detached HEAD state' }),
      })
    );
    expect(mockGetCurrentBranch).not.toHaveBeenCalled();
    expect(mockGit.mock.calls.map(([args]) => args)).toEqual([
      ['status', '--porcelain=v2', '--branch'],
    ]);
  });

  it('treats a missing branch.head header as detached HEAD', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args =>
      args[0] === 'status' ? ok(`1 .M N... 100644 100644 100644 aaaaaaa bbbbbbb file.ts\n`) : ok()
    );

    const { opts, events } = createOpts();
    const result = await runAutoCommit(opts);

    expect(result).toEqual({ success: true, skipped: true });
    expect(events[0]?.data.message).toBe('Skipped: detached HEAD state');
    expect(mockGetCurrentBranch).not.toHaveBeenCalled();
  });

  it('falls back to a branch lookup when truncated status dropped the branch header', async () => {
    mockGetCurrentBranch.mockResolvedValue('main');
    mockGit.mockImplementation(async args =>
      args[0] === 'status'
        ? {
            ...ok(`1 .M N... 100644 100644 100644 aaaaaaa bbbbbbb file.ts\n`),
            stdoutTruncated: true,
          }
        : ok()
    );

    const { opts, events } = createOpts();
    const result = await runAutoCommit(opts);

    expect(result).toEqual({ success: true, skipped: true });
    expect(events[0]?.data.message).toBe('Skipped: cannot commit to main');
    expect(mockGetCurrentBranch).toHaveBeenCalledTimes(1);
  });

  it('does not report aborted status detection as detached HEAD', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args =>
      args[0] === 'status'
        ? { stdout: '', stderr: 'exec aborted', exitCode: 124, terminationReason: 'abort' }
        : ok()
    );

    const { opts, events } = createOpts();
    const result = await runAutoCommit(opts);

    expect(result).toEqual({ success: false, error: 'git status aborted' });
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual(
      expect.objectContaining({
        streamEventType: 'autocommit_completed',
        data: expect.objectContaining({
          success: false,
          message: 'git status aborted',
        }),
      })
    );
    expect(mockGetCurrentBranch).not.toHaveBeenCalled();
  });

  it('skips on main reported by status when no upstreamBranch is set', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args =>
      args[0] === 'status' ? ok(statusV2({ branch: 'main' })) : ok()
    );

    const { opts, events } = createOpts();
    const result = await runAutoCommit(opts);

    expect(result).toEqual({ success: true, skipped: true });
    expect(events[0]).toEqual(
      expect.objectContaining({
        streamEventType: 'autocommit_completed',
        data: expect.objectContaining({ message: 'Skipped: cannot commit to main' }),
      })
    );
    expect(mockGetCurrentBranch).not.toHaveBeenCalled();
    expect(mockGit.mock.calls.map(([args]) => args)).toEqual([
      ['status', '--porcelain=v2', '--branch'],
    ]);
  });

  it('skips on master when no upstreamBranch is set', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args =>
      args[0] === 'status' ? ok(statusV2({ branch: 'master' })) : ok()
    );

    const { opts, events } = createOpts();
    const result = await runAutoCommit(opts);

    expect(result).toEqual({ success: true, skipped: true });
    expect(events[0]).toEqual(
      expect.objectContaining({
        data: expect.objectContaining({ message: 'Skipped: cannot commit to master' }),
      })
    );
    expect(mockGetCurrentBranch).not.toHaveBeenCalled();
  });

  it('skips on main when upstreamBranch is a different branch', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args =>
      args[0] === 'status' ? ok(statusV2({ branch: 'main' })) : ok()
    );

    const { opts, events } = createOpts({ upstreamBranch: 'feature/test' });
    const result = await runAutoCommit(opts);

    expect(result).toEqual({ success: true, skipped: true });
    expect(events[0]).toEqual(
      expect.objectContaining({
        data: expect.objectContaining({ message: 'Skipped: cannot commit to main' }),
      })
    );
    expect(mockGetCurrentBranch).not.toHaveBeenCalled();
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'commit' || args[0] === 'add')).toBe(
      false
    );
  });

  it('skips on master when upstreamBranch is a different branch', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args =>
      args[0] === 'status' ? ok(statusV2({ branch: 'master' })) : ok()
    );

    const { opts, events } = createOpts({ upstreamBranch: 'develop' });
    const result = await runAutoCommit(opts);

    expect(result).toEqual({ success: true, skipped: true });
    expect(events[0]).toEqual(
      expect.objectContaining({
        data: expect.objectContaining({ message: 'Skipped: cannot commit to master' }),
      })
    );
    expect(mockGetCurrentBranch).not.toHaveBeenCalled();
  });

  it('allows commit to main when upstreamBranch is main', async () => {
    mockGetCurrentBranch.mockResolvedValue('main');
    setupHappyPathGit('main');

    const { opts, events } = createOpts({ upstreamBranch: 'main' });
    const result = await runAutoCommit(opts);

    expect(result).toEqual({ success: true });
    // Should have emitted autocommit_started and autocommit_completed (success)
    const completed = events.find(e => e.streamEventType === 'autocommit_completed');
    expect(completed?.data).toEqual(
      expect.objectContaining({
        success: true,
        message: 'Changes committed; push command completed',
      })
    );
  });

  it('allows commit to master when upstreamBranch is master', async () => {
    mockGetCurrentBranch.mockResolvedValue('master');
    setupHappyPathGit('master');

    const { opts, events } = createOpts({ upstreamBranch: 'master' });
    const result = await runAutoCommit(opts);

    expect(result).toEqual({ success: true });
    const completed = events.find(e => e.streamEventType === 'autocommit_completed');
    expect(completed?.data).toEqual(
      expect.objectContaining({
        success: true,
        message: 'Changes committed; push command completed',
      })
    );
  });

  it.each(['main', 'master'])(
    'skips a feature branch that tracks protected upstream origin/%s',
    async protectedBranch => {
      mockGetCurrentBranch.mockResolvedValue('feature/topic');
      mockGit.mockImplementation(async args => {
        if (args[0] === 'rev-parse' && args.at(-1) === '@{u}')
          return ok(`origin/${protectedBranch}\n`);
        if (args[0] === 'status') return ok(statusV2({ upstream: `origin/${protectedBranch}` }));
        if (args.includes('reflog')) return raw(`${commitHash}\n`);
        if (args.includes('cat-file')) return commitObject('test commit');
        return ok();
      });

      const { opts, events } = createOpts();
      const result = await runAutoCommit(opts);

      expect(result).toEqual({ success: true, skipped: true });
      expect(events[0]).toEqual(
        expect.objectContaining({
          data: expect.objectContaining({
            message: `Skipped: cannot commit to origin/${protectedBranch}`,
          }),
        })
      );
      expect(mockGit.mock.calls.some(([args]) => args[0] === 'commit' || args[0] === 'push')).toBe(
        false
      );
    }
  );

  it('skips a feature branch tracking a targeted protected upstream branch', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') return ok('origin/main\n');
      if (args[0] === 'status') return ok(statusV2({ upstream: 'origin/main' }));
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      return ok();
    });

    const { opts, events } = createOpts({ upstreamBranch: 'main' });
    expect(await runAutoCommit(opts)).toEqual({ success: true, skipped: true });
    expect(events[0]?.data.message).toBe('Skipped: cannot commit to origin/main');
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'commit' || args[0] === 'push')).toBe(
      false
    );
  });

  it('commits locally and refuses to push when tracking a non-origin remote', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') return ok('backup/topic\n');
      if (args[0] === 'status') return ok(statusV2({ upstream: 'backup/topic' }));
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      return ok();
    });

    const { opts, events } = createOpts();
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(mockGit.mock.calls.some(([args]) => args[0] === 'commit')).toBe(true);
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'failed' });
    expect(events.at(-1)?.data.message).toContain('remote other than origin');
  });

  it('re-checks the tracking target after committing before pushing', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') return ok('origin/main\n');
      if (args[0] === 'status') return ok(statusV2({ upstream: 'origin/feature/topic' }));
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      return ok();
    });

    const { opts, events } = createOpts();
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(mockGit.mock.calls.some(([args]) => args[0] === 'commit')).toBe(true);
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'failed' });
    expect(events.at(-1)?.data.message).toContain('protected branch main');
  });

  it.each(['--force', 'feature:bad', '.hidden', 'feature/.hidden'])(
    'rejects invalid local branch name %s reported by status before staging',
    async branch => {
      mockGetCurrentBranch.mockResolvedValue('feature/topic');
      mockGit.mockImplementation(async args =>
        args[0] === 'status' ? ok(statusV2({ branch })) : ok()
      );

      const { opts, events } = createOpts();
      expect(await runAutoCommit(opts)).toEqual({ success: true, skipped: true });
      expect(events[0]?.data.message).toBe('Skipped: invalid branch name');
      expect(mockGetCurrentBranch).not.toHaveBeenCalled();
      expect(mockGit.mock.calls.map(([args]) => args)).toEqual([
        ['status', '--porcelain=v2', '--branch'],
      ]);
      expect(mockGit.mock.calls.some(([args]) => args[0] === 'add' || args[0] === 'commit')).toBe(
        false
      );
    }
  );

  it('rejects an invalid tracked upstream branch name before committing', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') return ok('origin/feature:bad\n');
      if (args[0] === 'status') return ok(statusV2({ upstream: 'origin/feature:bad' }));
      return ok();
    });

    const { opts, events } = createOpts();
    expect(await runAutoCommit(opts)).toEqual({ success: true, skipped: true });
    expect(events[0]?.data.message).toBe('Skipped: invalid upstream branch name');
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'commit' || args[0] === 'push')).toBe(
      false
    );
  });

  it.each([true, false])('pins non-signing push arguments with tracking=%s', async tracking => {
    mockHasGitUpstream.mockResolvedValue(tracking);
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}')
        return tracking ? ok('origin/feature/topic\n') : { ...ok(), exitCode: 1 };
      if (args[0] === 'status')
        return ok(statusV2(tracking ? { upstream: 'origin/feature/topic' } : {}));
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      return ok();
    });

    const { opts } = createOpts();
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    const push = mockGit.mock.calls.find(([args]) => args[0] === 'push')?.[0];
    expect(push).toEqual([
      'push',
      '--no-force',
      ...(tracking ? [] : ['-u']),
      '--',
      workspaceOrigin,
      `${commitHash}:refs/heads/feature/topic`,
    ]);
  });

  it.each(['timeout', 'inactivity_timeout', 'hard_timeout'] as const)(
    'fails closed when the post-commit upstream lookup is terminated by %s',
    async terminationReason => {
      mockGetCurrentBranch.mockResolvedValue('feature/topic');
      mockGit.mockImplementation(async args => {
        if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') {
          return {
            ...ok(),
            exitCode: 124,
            terminationReason,
          };
        }
        if (args[0] === 'status') return ok(statusV2({ upstream: 'origin/feature/topic' }));
        if (args.includes('reflog')) return raw(`${commitHash}\n`);
        if (args.includes('cat-file')) return commitObject('test commit');
        return ok();
      });

      const { opts, events } = createOpts();
      expect(await runAutoCommit(opts)).toEqual({ success: true });

      expect(mockGit.mock.calls.some(([args]) => args[0] === 'commit')).toBe(true);
      expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
      expect(events.at(-1)?.data).toMatchObject({
        success: true,
        commitHash,
        pushStatus: 'failed',
        message: 'Changes committed (push failed: could not determine the upstream branch)',
      });
    }
  );

  it('fails closed when the post-commit upstream lookup exits 124 without a termination reason', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') {
        return { ...ok(), exitCode: 124 };
      }
      if (args[0] === 'status') return ok(statusV2({ upstream: 'origin/feature/topic' }));
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      return ok();
    });

    const { opts, events } = createOpts();
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(mockGit.mock.calls.some(([args]) => args[0] === 'commit')).toBe(true);
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(events.at(-1)?.data).toMatchObject({
      success: true,
      commitHash,
      pushStatus: 'failed',
      message: 'Changes committed (push failed: could not determine the upstream branch)',
    });
  });

  it('keeps abort semantics when the post-commit upstream lookup is aborted', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') {
        return { ...ok(), exitCode: 124, terminationReason: 'abort' as const };
      }
      if (args[0] === 'status') return ok(statusV2({ upstream: 'origin/feature/topic' }));
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      return ok();
    });

    const { opts, events } = createOpts();
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(mockGit.mock.calls.some(([args]) => args[0] === 'commit')).toBe(true);
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(events.at(-1)?.data).toMatchObject({
      success: true,
      commitHash,
      pushStatus: 'unknown',
      message: 'Changes committed (push not attempted)',
    });
  });

  it('re-checks the checked-out branch after committing before pushing', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/other');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') return ok('origin/feature/topic\n');
      if (args[0] === 'status') return ok(statusV2({ upstream: 'origin/feature/topic' }));
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      return ok();
    });

    const { opts, events } = createOpts();
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(mockGit.mock.calls.some(([args]) => args[0] === 'commit')).toBe(true);
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(mockGetCurrentBranch).toHaveBeenCalledTimes(1);
    expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'failed' });
    expect(events.at(-1)?.data.message).toContain('current branch changed before push');
  });

  it('re-checks the tracking state after committing before pushing', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') return ok('origin/main\n');
      if (args[0] === 'status') return ok(statusV2());
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      return ok();
    });

    const { opts, events } = createOpts();
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(mockGit.mock.calls.some(([args]) => args[0] === 'commit')).toBe(true);
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'failed' });
    expect(events.at(-1)?.data.message).toContain('protected branch main');
  });

  it('gives the launch proxy to the wrapper push but not to commit hooks or a workload', async () => {
    // Built at runtime so a secret scanner does not read it as a credential URL.
    const proxy = `http://${['SYN_user', 'SYN_value'].join(':')}@proxy.test:3128`;
    const uid = (process.getuid?.() ?? 0) + 1;
    const workload = { uid, gid: uid, user: 'kilo-workload', home: '/home/kilo-workload' };
    const proxyOf = (command: string) =>
      mockGit.mock.calls.find(([args]) => args[0] === command)?.[1]?.env?.HTTPS_PROXY;
    const opts = { env: { HOME: '/home/session' }, wrapperNetwork: { HTTPS_PROXY: proxy } };
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');

    setupHappyPathGit('feature/cool-stuff');
    await expect(runAutoCommit(createOpts(opts).opts)).resolves.toEqual({ success: true });
    expect(proxyOf('push')).toBe(proxy);
    expect(proxyOf('commit')).toBeUndefined();
    const pushOptions = mockGit.mock.calls.find(([args]) => args[0] === 'push')?.[1];
    const pushConfigArgs = pushOptions?.configArgs ?? [];
    expect(pushConfigArgs).not.toContain('http.proxy=');

    mockGit.mockClear();
    await expect(runAutoCommit(createOpts({ ...opts, workload }).opts)).resolves.toEqual({
      success: true,
    });
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(true);
    expect(JSON.stringify(mockGit.mock.calls.map(([, options]) => options?.env))).not.toContain(
      'SYN_value'
    );
  });

  it('skips when there are no uncommitted changes with a single Git spawn', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/foo');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') return ok('origin/feature/foo\n');
      if (args[0] === 'status')
        return ok(
          statusV2({ branch: 'feature/foo', upstream: 'origin/feature/foo', dirty: false })
        );
      return ok();
    });

    const { opts, events } = createOpts();
    const result = await runAutoCommit(opts);

    expect(result).toEqual({ success: true, skipped: true });
    expect(events[0]).toEqual(
      expect.objectContaining({
        data: expect.objectContaining({ message: 'No uncommitted changes' }),
      })
    );
    expect(mockGetCurrentBranch).not.toHaveBeenCalled();
    expect(mockGit.mock.calls.map(([args]) => args)).toEqual([
      ['status', '--porcelain=v2', '--branch'],
    ]);
  });

  it('commits and pushes on a feature branch', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    setupHappyPathGit('feature/cool-stuff');

    const { opts, events } = createOpts();
    const result = await runAutoCommit(opts);

    expect(result).toEqual({ success: true });
    const completed = events.find(e => e.streamEventType === 'autocommit_completed');
    expect(completed?.data).toEqual(
      expect.objectContaining({
        success: true,
        message: 'Changes committed; push command completed',
        commitHash,
        commitMessage: 'test commit',
      })
    );
    expect(
      mockGit.mock.calls.filter(([args]) => args[0] === 'rev-parse' && args.at(-1) === '@{u}')
    ).toHaveLength(1);
    // The pre-commit branch comes from status; only the post-commit re-check
    // reads the branch separately.
    expect(mockGetCurrentBranch).toHaveBeenCalledTimes(1);
    expect(mockGit.mock.calls[0]?.[0]).toEqual(['status', '--porcelain=v2', '--branch']);
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'branch')).toBe(false);
  });

  it.each(['pushed', 'failed'] as const)(
    'emits a bounded, anchored shared commit fact with push status %s',
    async pushStatus => {
      mockGetCurrentBranch.mockResolvedValue('work');
      setupHappyPathGit('work');
      const implementation = mockGit.getMockImplementation();
      if (!implementation) throw new Error('Missing Git fixture');
      const actualMessage = 'Hook message\n\n' + '漢'.repeat(MAX_AUTO_COMMIT_MESSAGE_BYTES);
      mockGit.mockImplementation(async (args, options) => {
        if (args.includes('cat-file')) return commitObject(actualMessage);
        if (args[0] === 'push' && pushStatus === 'failed') return { ...ok(), exitCode: 1 };
        return implementation(args, options);
      });
      const { opts, events } = createOpts({ userMessageId: 'user', messageId: 'assistant' });
      expect(await runAutoCommit(opts)).toEqual({ success: true });
      const record = autoCommitRecordSchema.parse(events.at(-1)?.data);
      expect(record).toMatchObject({
        commitHash,
        committedAt,
        userMessageId: 'user',
        messageId: 'assistant',
        pushStatus,
        commitMessageTruncated: true,
      });
      expect(Buffer.byteLength(record.commitMessage)).toBeLessThanOrEqual(
        MAX_AUTO_COMMIT_MESSAGE_BYTES
      );
      expect(actualMessage.startsWith(record.commitMessage)).toBe(true);
      expect(record.commitMessage).not.toContain('�');
    }
  );

  it.each(['rejection', 'throw', 'timeout', 'abort'] as const)(
    'retains immutable local evidence after push %s',
    async failure => {
      mockGetCurrentBranch.mockResolvedValue('work');
      setupHappyPathGit('work');
      const implementation = mockGit.getMockImplementation();
      if (!implementation) throw new Error('Missing Git fixture');
      const controller = new AbortController();
      mockGit.mockImplementation(async (args, options) => {
        if (args.includes('cat-file')) return commitObject('actual hook message\n');
        if (args[0] === 'push') {
          if (failure === 'throw') throw new Error('Push spawn failed');
          if (failure === 'abort') controller.abort();
          return {
            ...ok(),
            exitCode: failure === 'rejection' ? 1 : 124,
            ...(failure === 'timeout' ? { terminationReason: 'timeout' as const } : {}),
            ...(failure === 'abort' ? { terminationReason: 'abort' as const } : {}),
          };
        }
        return implementation(args, options);
      });
      const { opts, events } = createOpts({
        messageId: 'assistant',
        userMessageId: 'user',
        signal: controller.signal,
      });
      expect(await runAutoCommit(opts)).toEqual({ success: true });
      expect(
        events
          .filter(event => event.streamEventType === 'autocommit_completed')
          .map(event => event.data)
      ).toEqual([
        expect.objectContaining({
          success: true,
          commitHash,
          commitMessage: 'actual hook message\n',
          committedAt,
          messageId: 'assistant',
          userMessageId: 'user',
          pushStatus: failure === 'rejection' ? 'failed' : 'unknown',
        }),
      ]);
    }
  );

  it.each(['returned', 'throw', 'abort'] as const)(
    'recovers a commit when its process %s after updating the ref',
    async completion => {
      mockGetCurrentBranch.mockResolvedValue('work');
      setupHappyPathGit('work');
      const implementation = mockGit.getMockImplementation();
      if (!implementation) throw new Error('Missing Git fixture');
      const controller = new AbortController();
      mockGit.mockImplementation(async (args, options) => {
        if (args[0] === 'commit') {
          controller.abort();
          if (completion === 'throw') throw new Error('Commit interrupted after ref update');
          return completion === 'returned'
            ? ok()
            : { ...ok(), exitCode: 124, terminationReason: 'abort' };
        }
        if (args.includes('reflog') || args.includes('cat-file'))
          expect(options?.signal).toBeUndefined();
        return implementation(args, options);
      });
      const { opts, events } = createOpts({
        signal: controller.signal,
        userMessageId: 'user',
        messageId: 'assistant',
      });
      expect(await runAutoCommit(opts)).toEqual({ success: true });
      expect(events.at(-1)?.data).toMatchObject({
        success: true,
        commitHash,
        commitMessage: 'test commit',
        committedAt,
        pushStatus: 'not_attempted',
      });
      expect(mockGit.mock.calls.filter(([args]) => args[0] === 'commit')).toHaveLength(1);
      expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    }
  );

  it.each(['stage', 'commit'] as const)(
    'does not invent commit evidence on %s failure',
    async failure => {
      mockGetCurrentBranch.mockResolvedValue('work');
      mockGit.mockImplementation(async args => {
        if (args[0] === 'status') return ok(statusV2({ branch: 'work', upstream: 'origin/work' }));
        if (args.includes('reflog')) return raw('');
        if (args[0] === 'commit' || (failure === 'stage' && args[0] === 'add'))
          return { ...ok(), exitCode: 1 };
        return ok();
      });
      const { opts, events } = createOpts();
      expect((await runAutoCommit(opts)).success).toBe(false);
      expect(events.at(-1)?.data.commitHash).toBeUndefined();
      expect(events.at(-1)?.data.success).toBe(false);
    }
  );

  it('keeps successful local status without fabricating unreadable metadata', async () => {
    mockGetCurrentBranch.mockResolvedValue('work');
    setupHappyPathGit('work');
    const implementation = mockGit.getMockImplementation();
    if (!implementation) throw new Error('Missing Git fixture');
    mockGit.mockImplementation(async (args, options) =>
      args.includes('cat-file') ? { ...ok(), exitCode: 1 } : implementation(args, options)
    );
    const { opts, events } = createOpts();
    expect(await runAutoCommit(opts)).toEqual({ success: true });
    expect(events.at(-1)?.data).toMatchObject({ success: true, commitHash, pushStatus: 'pushed' });
    expect(events.at(-1)?.data.commitMessage).toBeUndefined();
  });

  it('appends the supplied co-author trailer to generated commit messages', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    setupHappyPathGit('feature/cool-stuff');
    const commitMessage =
      'test commit\n\nCo-authored-by: kiloconnect[bot] <240665456+kiloconnect[bot]@users.noreply.github.com>';

    const { opts, events } = createOpts({
      commitCoAuthor: {
        name: 'kiloconnect[bot]',
        email: '240665456+kiloconnect[bot]@users.noreply.github.com',
      },
    });
    const result = await runAutoCommit(opts);

    expect(result).toEqual({ success: true });
    expect(mockGit).toHaveBeenCalledWith(
      ['commit', '-m', commitMessage],
      expect.objectContaining({ cwd: '/workspace', timeoutMs: 30_000 })
    );
    const completed = events.find(e => e.streamEventType === 'autocommit_completed');
    expect(completed?.data).toEqual(expect.objectContaining({ commitMessage }));
  });

  it.each([false, true])(
    'aborts the generation request on its deadline and commits the fallback with a caller signal=%s',
    async withCallerSignal => {
      vi.useFakeTimers();
      try {
        mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
        setupHappyPathGit('feature/cool-stuff');
        const { kiloClient, received } = blockCommitMessageRequest();
        const controller = new AbortController();
        const commitMessage =
          'wip\n\nCo-authored-by: kiloconnect[bot] <240665456+kiloconnect[bot]@users.noreply.github.com>';
        const { opts, events } = createOpts({
          kiloClient,
          signal: withCallerSignal ? controller.signal : undefined,
          commitCoAuthor: {
            name: 'kiloconnect[bot]',
            email: '240665456+kiloconnect[bot]@users.noreply.github.com',
          },
        });

        const resultPromise = runAutoCommit(opts);
        const request = await received;
        expect(request.method).toBe('POST');
        expect(new URL(request.url).pathname).toBe('/commit-message');
        await expect(request.json()).resolves.toEqual({ path: '/workspace' });
        await vi.advanceTimersByTimeAsync(29_999);
        expect(request.signal.aborted).toBe(false);
        expect(mockGit).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        const result = await resultPromise;

        expect(request.signal.aborted).toBe(true);
        expect(request.signal.reason).toEqual(new Error('Commit message generation timed out'));
        expect(controller.signal.aborted).toBe(false);
        expect(result).toEqual({ success: true });
        expect(mockGit).toHaveBeenCalledWith(
          ['commit', '-m', commitMessage],
          expect.objectContaining({ cwd: '/workspace', timeoutMs: 30_000, signal: opts.signal })
        );
        expect(mockGit).toHaveBeenCalledWith(
          [
            'push',
            '--no-force',
            '--',
            workspaceOrigin,
            `${commitHash}:refs/heads/feature/cool-stuff`,
          ],
          expect.objectContaining({ cwd: '/workspace', timeoutMs: 60_000, signal: opts.signal })
        );
        const completed = events.find(e => e.streamEventType === 'autocommit_completed');
        expect(completed?.data).toEqual(
          expect.objectContaining({
            success: true,
            message: 'Changes committed; push command completed',
            commitHash,
            commitMessage,
          })
        );
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('commits wip when generation returns an HTTP error without caller cancellation', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    setupHappyPathGit('feature/cool-stuff');
    const { kiloClient, received, response } = blockCommitMessageRequest();
    const { opts, events } = createOpts({ kiloClient });

    const pending = runAutoCommit(opts);
    const request = await received;
    response.resolve(Response.json({ message: 'generation failed' }, { status: 422 }));

    expect(await pending).toEqual({ success: true });
    expect(request.signal.aborted).toBe(false);
    const completed = events.find(event => event.streamEventType === 'autocommit_completed');
    expect(completed?.data.commitMessage).toBe('wip');
    expect(mockGit).toHaveBeenCalledWith(
      ['commit', '-m', 'wip'],
      expect.objectContaining({ cwd: '/workspace' })
    );
  });

  it('does not stage when caller cancellation races a successful generation response', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}')
        return ok('origin/feature/cool-stuff\n');
      if (args[0] === 'status')
        return ok(
          statusV2({ branch: 'feature/cool-stuff', upstream: 'origin/feature/cool-stuff' })
        );
      return ok();
    });
    const { kiloClient, received, response } = blockCommitMessageRequest();
    const controller = new AbortController();
    const reason = new Error('Task cancelled');
    const { opts } = createOpts({ kiloClient, signal: controller.signal });

    const pending = runAutoCommit(opts);
    const request = await received;
    response.resolve(Response.json({ message: 'too late' }));
    controller.abort(reason);

    expect(await pending).toEqual({ success: false, error: 'Task cancelled' });
    expect(request.signal.reason).toBe(reason);
    expect(mockGit.mock.calls.map(([args]) => args)).toEqual([
      ['status', '--porcelain=v2', '--branch'],
    ]);
  });

  it('reports aborted git status distinctly from timeout', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}')
        return ok('origin/feature/cool-stuff\n');
      if (args[0] === 'status')
        return {
          stdout: '',
          stderr: 'exec aborted',
          exitCode: 124,
          terminationReason: 'abort',
        };
      return ok();
    });

    const { opts, events } = createOpts();
    const result = await runAutoCommit(opts);

    expect(result).toEqual({ success: false, error: 'git status aborted' });
    expect(events[0]).toEqual(
      expect.objectContaining({
        data: expect.objectContaining({ message: 'git status aborted' }),
      })
    );
  });

  it('redacts MCP header tokens from commit hook stderr in events and logs', async () => {
    const secret = 'fixture-private-header-value';
    mockGetCurrentBranch.mockResolvedValue('feature/worktree');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'status') return ok(statusV2({ branch: 'feature/worktree' }));
      if (args[0] === 'commit')
        return { stdout: '', stderr: `pre-commit: rejected ${secret}`, exitCode: 1 };
      return ok();
    });
    const { opts, events } = createOpts({
      env: {},
      config: { mcp: { docs: { headers: { 'X-Private': secret } } } },
    });
    await runAutoCommit(opts);
    expect(JSON.stringify(events)).toContain('pre-commit: rejected [REDACTED]');
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(JSON.stringify(vi.mocked(logToFile).mock.calls)).not.toContain(secret);
  });

  it('redacts explicit worktree profile credentials from finalization failures and logs', async () => {
    const secret = 'explicit-profile-github-credential';
    mockGetCurrentBranch.mockResolvedValue('feature/worktree');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') return ok('origin/feature/worktree\n');
      if (args[0] === 'status')
        return ok(statusV2({ branch: 'feature/worktree', upstream: 'origin/feature/worktree' }));
      if (args[0] === 'commit') return ok('[feature/worktree abc1234] test commit');
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      if (args[0] === 'push')
        return {
          stdout: '',
          stderr: `remote: rejected credential ${secret}`,
          exitCode: 1,
        };
      return ok();
    });
    const { opts, events } = createOpts({ env: { GH_TOKEN: secret } });

    await runAutoCommit(opts);

    expect(
      events.find(event => event.streamEventType === 'autocommit_completed')?.data.message
    ).toContain('push failed');
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(JSON.stringify(vi.mocked(logToFile).mock.calls)).not.toContain(secret);
  });

  it('redacts a non-heuristic named secret from push failure events and logs', async () => {
    const secret = 'postgres://user:pass@localhost:5432/prod';
    mockGetCurrentBranch.mockResolvedValue('feature/worktree');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') return ok('origin/feature/worktree\n');
      if (args[0] === 'status')
        return ok(statusV2({ branch: 'feature/worktree', upstream: 'origin/feature/worktree' }));
      if (args[0] === 'commit') return ok('[feature/worktree abc1234] test commit');
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      if (args[0] === 'push')
        return {
          stdout: '',
          stderr: `fatal: cannot reach ${secret}`,
          exitCode: 1,
        };
      return ok();
    });
    const { opts, events } = createOpts({
      env: { DATABASE_URL: secret },
      secretEnvKeys: ['DATABASE_URL'],
    });

    await runAutoCommit(opts);

    expect(
      events.find(event => event.streamEventType === 'autocommit_completed')?.data.message
    ).toContain('push failed');
    expect(JSON.stringify(events)).toContain('[REDACTED]');
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(JSON.stringify(vi.mocked(logToFile).mock.calls)).not.toContain(secret);
  });

  it('redacts authenticated GitHub remotes from push failure events', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    mockGit
      .mockResolvedValueOnce(
        ok(statusV2({ branch: 'feature/cool-stuff', upstream: 'origin/feature/cool-stuff' }))
      )
      .mockResolvedValueOnce(ok())
      .mockResolvedValueOnce(ok('[feature/cool-stuff abc1234] test commit'))
      .mockResolvedValueOnce(raw(`${commitHash}\n`))
      .mockResolvedValueOnce(commitObject('test commit'))
      .mockResolvedValueOnce(ok('origin/feature/cool-stuff\n'))
      .mockResolvedValueOnce(ok(`${workspaceOrigin}\n`))
      .mockResolvedValueOnce(ok())
      .mockResolvedValueOnce({
        stdout: '',
        stderr:
          'fatal: unable to access https://x-access-token:user-secret@github.com/acme/repo.git',
        exitCode: 1,
      });

    const { opts, events } = createOpts();
    await runAutoCommit(opts);

    const completed = events.find(e => e.streamEventType === 'autocommit_completed');
    expect(completed?.data.message).toContain('https://[REDACTED]@github.com/acme/repo.git');
    expect(completed?.data.message).not.toContain('user-secret');
  });

  it('cancels queued auto-commit without releasing its predecessor or blocking other worktrees', async () => {
    const workspacePath = '/workspace/shared';
    const otherDirectory = '/workspace/other';
    const dirty = new Set([workspacePath, otherDirectory]);
    const pushing = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<Utils.ExecResult>();
    const controllers = [new AbortController(), new AbortController(), new AbortController()];
    const first = createOpts({ workspacePath, signal: controllers[0].signal });
    const cancelled = createOpts({ workspacePath, signal: controllers[1].signal });
    const next = createOpts({ workspacePath, signal: controllers[2].signal });
    const other = createOpts({ workspacePath: otherDirectory });
    const pending: ReturnType<typeof runAutoCommit>[] = [];
    let firstSettled = false;
    let nextSettled = false;
    mockGetCurrentBranch.mockResolvedValue('work');
    mockGit.mockImplementation(async (args, options) => {
      const directory = options?.cwd ?? '';
      if (args[0] === 'status')
        return ok(
          statusV2({ branch: 'work', upstream: 'origin/work', dirty: dirty.has(directory) })
        );
      if (args[0] === 'commit') dirty.delete(directory);
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') return ok('origin/work\n');
      if (args[0] === 'push' && directory === workspacePath) {
        pushing.resolve();
        return stopped.promise;
      }
      return ok();
    });
    try {
      const firstCommit = runAutoCommit(first.opts).then(result => {
        firstSettled = true;
        return result;
      });
      pending.push(firstCommit);
      await pushing.promise;
      const cancelledCommit = runAutoCommit(cancelled.opts);
      pending.push(cancelledCommit);
      controllers[1].abort(new Error('Queued finalization cancelled'));
      expect(
        await withTimeoutAndAbort(cancelledCommit, {
          timeoutMs: 1_000,
          timeoutMessage: 'Queued auto-commit cancellation waited for its predecessor',
          abortMessage: 'Test cancelled',
        })
      ).toEqual({ success: false, error: 'Queued finalization cancelled' });
      expect(cancelled.events).toEqual([
        expect.objectContaining({
          streamEventType: 'autocommit_completed',
          data: expect.objectContaining({ success: false }),
        }),
      ]);
      const nextCommit = runAutoCommit(next.opts).then(result => {
        nextSettled = true;
        return result;
      });
      const otherCommit = runAutoCommit(other.opts);
      pending.push(nextCommit, otherCommit);
      expect(
        await withTimeoutAndAbort(otherCommit, {
          timeoutMs: 1_000,
          timeoutMessage: 'Unrelated worktree auto-commit was blocked',
          abortMessage: 'Test cancelled',
        })
      ).toEqual({ success: true });
      expect(firstSettled).toBe(false);
      expect(nextSettled).toBe(false);
      expect(next.events).toEqual([]);

      controllers[0].abort(new Error('Running finalization cancelled'));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(firstSettled).toBe(false);
      expect(nextSettled).toBe(false);
      stopped.resolve({ ...ok(), exitCode: 124, terminationReason: 'abort' });
      await firstCommit;
      expect(await nextCommit).toEqual({ success: true, skipped: true });
      expect(cancelled.opts.kiloClient.generateCommitMessage).not.toHaveBeenCalled();
      expect(next.opts.kiloClient.generateCommitMessage).not.toHaveBeenCalled();
      expect(mockGetCurrentBranch.mock.calls.map(([directory]) => directory)).toEqual([
        workspacePath,
        otherDirectory,
      ]);
    } finally {
      for (const controller of controllers) controller.abort();
      stopped.resolve({ ...ok(), exitCode: 124, terminationReason: 'abort' });
      await Promise.allSettled(pending);
      mockGit.mockReset();
      mockGetCurrentBranch.mockReset();
      mockHasGitUpstream.mockReset();
    }
  });

  it.each(['sha1', 'sha256'] as const)(
    'uses invocation reflog identity and hook-authored %s metadata despite a later HEAD',
    async objectFormat => {
      const actual = await vi.importActual<typeof Utils>('../../../wrapper/src/utils.js');
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'owned-commit-'));
      const env = {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      };
      const run = async (args: string[]) => {
        const result = await actual.git(args, { cwd: root, env, inheritEnv: false });
        expect(result.exitCode).toBe(0);
        return result.stdout.trim();
      };
      let ownedHash = '';
      try {
        await run(['init', '-b', 'work', `--object-format=${objectFormat}`]);
        await run(['config', 'user.name', 'Test']);
        await run(['config', 'user.email', 'test@example.com']);
        await run(['config', 'commit.gpgsign', 'false']);
        await fs.writeFile(path.join(root, 'file.txt'), 'owned\n');
        await fs.writeFile(
          path.join(root, '.git/hooks/commit-msg'),
          '#!/bin/sh\nprintf "Hook subject\\n\\nHook body\\n" > "$1"\n',
          { mode: 0o755 }
        );
        mockGetCurrentBranch.mockImplementation(actual.getCurrentBranch);
        mockHasGitUpstream.mockImplementation(actual.hasGitUpstream);
        mockGit.mockImplementation(async (args, options) => {
          const result = await actual.git(args, options);
          if (args[0] === 'commit') {
            ownedHash = await run(['rev-parse', 'HEAD']);
            await fs.writeFile(path.join(root, 'file.txt'), 'later\n');
            await run(['add', '-A']);
            await run(['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'Unrelated later commit']);
          }
          return result;
        });
        const { opts, events } = createOpts({
          workspacePath: root,
          env,
          userMessageId: 'user',
          messageId: 'assistant',
        });
        expect(await runAutoCommit(opts)).toEqual({ success: true });
        expect(ownedHash).toHaveLength(objectFormat === 'sha1' ? 40 : 64);
        expect(await run(['rev-parse', 'HEAD'])).not.toBe(ownedHash);
        expect(events.at(-1)?.data).toMatchObject({
          success: true,
          commitHash: ownedHash,
          commitMessage: 'Hook subject\n\nHook body\n',
          userMessageId: 'user',
          messageId: 'assistant',
          pushStatus: 'failed',
        });
        expect(events.at(-1)?.data.committedAt).toBe(
          new Date(await run(['show', '-s', '--format=%cI', ownedHash])).toISOString()
        );
        expect(autoCommitRecordSchema.safeParse(events.at(-1)?.data).success).toBe(true);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  );

  it.each([true, false])(
    'pushes and tracks the captured commit after a non-descendant ref move with tracking=%s',
    async tracking => {
      const actual = await vi.importActual<typeof Utils>('../../../wrapper/src/utils.js');
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'moved-autocommit-ref-'));
      const workspacePath = path.join(root, 'workspace');
      const remote = path.join(root, 'remote.git');
      const env = {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      };
      const run = async (args: string[], cwd = workspacePath) => {
        const result = await actual.git(args, { cwd, env, inheritEnv: false });
        expect(result.exitCode).toBe(0);
        return result.stdout.trim();
      };
      const pushCalls: string[][] = [];
      let capturedHash = '';
      try {
        await fs.mkdir(workspacePath);
        await run(['init', '--bare', remote]);
        await run(['init', '-b', 'work']);
        await run(['config', 'user.name', 'Test']);
        await run(['config', 'user.email', 'test@example.com']);
        await run(['config', 'commit.gpgsign', 'false']);
        await run(['remote', 'add', 'origin', remote]);
        await fs.writeFile(path.join(workspacePath, 'file.txt'), 'seed\n');
        await run(['add', '-A']);
        await run(['commit', '-m', 'seed']);
        await run(['push', ...(tracking ? ['-u'] : []), 'origin', 'work']);
        const replacementHash = await run([
          'commit-tree',
          'HEAD^{tree}',
          '-p',
          'HEAD',
          '-m',
          'Unrelated B',
        ]);
        await fs.writeFile(path.join(workspacePath, 'file.txt'), 'managed A\n');
        mockGetCurrentBranch.mockImplementation(actual.getCurrentBranch);
        mockHasGitUpstream.mockImplementation(actual.hasGitUpstream);
        mockGit.mockImplementation(async (args, options) => {
          if (args[0] === 'push') {
            expect(capturedHash).toMatch(/^[0-9a-f]{40}$/);
            pushCalls.push(args);
            await run(['update-ref', 'refs/heads/work', replacementHash, capturedHash]);
          }
          const result = await actual.git(args, options);
          if (args.includes('cat-file') && args.includes('commit'))
            capturedHash = args.at(-1) ?? '';
          if (args[0] === 'push') expect(result.exitCode).toBe(0);
          return result;
        });
        const { opts, events } = createOpts({
          workspacePath,
          env,
          userMessageId: 'user',
          messageId: 'assistant',
        });
        expect(await runAutoCommit(opts)).toEqual({ success: true });
        expect(pushCalls).toEqual([
          tracking
            ? ['push', '--no-force', '--', remote, `${capturedHash}:refs/heads/work`]
            : ['push', '--no-force', '-u', '--', remote, `${capturedHash}:refs/heads/work`],
        ]);
        expect(await run(['rev-parse', 'refs/heads/work'], remote)).toBe(capturedHash);
        expect(await run(['rev-parse', 'refs/heads/work'], workspacePath)).toBe(replacementHash);
        expect(await run(['rev-parse', 'refs/remotes/origin/work'], workspacePath)).toBe(
          capturedHash
        );
        expect(
          (
            await actual.git(['merge-base', '--is-ancestor', capturedHash, replacementHash], {
              cwd: workspacePath,
              env,
              inheritEnv: false,
            })
          ).exitCode
        ).toBe(1);
        expect(
          (
            await actual.git(['cat-file', '-e', `${capturedHash}^{commit}`], {
              cwd: remote,
              env,
              inheritEnv: false,
            })
          ).exitCode
        ).toBe(0);
        expect(events.at(-1)?.data).toMatchObject({
          success: true,
          commitHash: capturedHash,
          commitMessage: 'test commit\n',
          userMessageId: 'user',
          messageId: 'assistant',
          pushStatus: 'pushed',
          message: 'Changes committed; push command completed',
        });
        expect(autoCommitRecordSchema.safeParse(events.at(-1)?.data).success).toBe(true);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  );

  it('recovers real ref evidence when cancellation kills the post-commit hook', async () => {
    const actual = await vi.importActual<typeof Utils>('../../../wrapper/src/utils.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aborted-owned-commit-'));
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const run = async (args: string[]) => {
      const result = await actual.git(args, { cwd: root, env, inheritEnv: false });
      expect(result.exitCode).toBe(0);
      return result.stdout.trim();
    };
    const controller = new AbortController();
    try {
      await run(['init', '-b', 'work']);
      await run(['config', 'user.name', 'Test']);
      await run(['config', 'user.email', 'test@example.com']);
      await run(['config', 'commit.gpgsign', 'false']);
      await fs.writeFile(path.join(root, 'file.txt'), 'owned\n');
      await fs.writeFile(
        path.join(root, '.git/hooks/post-commit'),
        '#!/bin/sh\nprintf "ref-updated\\n"\nsleep 30\n',
        { mode: 0o755 }
      );
      mockGetCurrentBranch.mockImplementation(actual.getCurrentBranch);
      mockHasGitUpstream.mockImplementation(actual.hasGitUpstream);
      mockGit.mockImplementation((args, options) =>
        actual.git(args, {
          ...options,
          ...(args[0] === 'commit'
            ? {
                terminationGraceMs: 100,
                onOutput: (_stream, output) => {
                  if (output.includes('ref-updated')) controller.abort();
                },
              }
            : {}),
        })
      );
      const { opts, events } = createOpts({ workspacePath: root, env, signal: controller.signal });
      expect(await runAutoCommit(opts)).toEqual({ success: true });
      expect(controller.signal.aborted).toBe(true);
      expect(events.at(-1)?.data).toMatchObject({
        success: true,
        commitHash: await run(['rev-parse', 'HEAD']),
        commitMessage: 'test commit\n',
        pushStatus: 'not_attempted',
      });
      expect(mockGit.mock.calls.filter(([args]) => args[0] === 'commit')).toHaveLength(1);
    } finally {
      controller.abort();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    'serializes same-worktree auto-commit through push with new sibling edits=%s',
    async siblingEdits => {
      const actual = await vi.importActual<typeof Utils>('../../../wrapper/src/utils.js');
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shared-worktree-autocommit-'));
      const workspacePath = path.join(root, 'workspace');
      const remote = path.join(root, 'remote.git');
      const home = path.join(root, 'home');
      const env = { PATH: process.env.PATH, HOME: home };
      const generating = Promise.withResolvers<void>();
      const generated = Promise.withResolvers<{ message: string }>();
      const pushing = Promise.withResolvers<void>();
      const pushed = Promise.withResolvers<void>();
      const controllers = [new AbortController(), new AbortController()];
      const pending: ReturnType<typeof runAutoCommit>[] = [];
      const first = createOpts({
        workspacePath,
        env,
        messageId: 'first',
        signal: controllers[0].signal,
      });
      const second = createOpts({
        workspacePath,
        env,
        messageId: 'second',
        signal: controllers[1].signal,
      });
      let secondSettled = false;
      vi.mocked(first.opts.kiloClient.generateCommitMessage).mockImplementation(() => {
        generating.resolve();
        return generated.promise;
      });
      mockGetCurrentBranch.mockImplementation(actual.getCurrentBranch);
      mockHasGitUpstream.mockImplementation(actual.hasGitUpstream);
      mockGit.mockImplementation(async (args, options) => {
        if (args[0] === 'push') {
          pushing.resolve();
          await pushed.promise;
        }
        return actual.git(args, options);
      });
      const git = async (args: string[]) => {
        const result = await actual.git(args, { cwd: workspacePath, env, inheritEnv: false });
        expect(result.exitCode).toBe(0);
        return result.stdout;
      };
      try {
        await fs.mkdir(workspacePath);
        await fs.mkdir(home);
        await git(['init', '--bare', remote]);
        await git(['init', '--initial-branch=work']);
        await git(['config', 'user.name', 'Test Agent']);
        await git(['config', 'user.email', 'test@example.com']);
        await git(['config', 'commit.gpgsign', 'false']);
        await git(['remote', 'add', 'origin', remote]);
        await fs.writeFile(path.join(workspacePath, 'result.txt'), 'shared changes\n');

        const firstCommit = runAutoCommit(first.opts);
        pending.push(firstCommit);
        await generating.promise;
        const secondCommit = runAutoCommit(second.opts).then(result => {
          secondSettled = true;
          return result;
        });
        pending.push(secondCommit);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(mockGetCurrentBranch).toHaveBeenCalledTimes(0);
        expect(second.events).toEqual([]);
        expect(secondSettled).toBe(false);

        generated.resolve({ message: 'Commit shared changes' });
        await pushing.promise;
        expect(await git(['status', '--porcelain'])).toBe('');
        expect(mockGetCurrentBranch).toHaveBeenCalledTimes(1);
        expect(secondSettled).toBe(false);
        if (siblingEdits) {
          await fs.writeFile(path.join(workspacePath, 'sibling.txt'), 'later sibling changes\n');
        }
        pushed.resolve();
        expect(await firstCommit).toEqual({ success: true });
        expect(await secondCommit).toEqual(
          siblingEdits ? { success: true } : { success: true, skipped: true }
        );
        expect(
          second.events.find(event => event.streamEventType === 'autocommit_completed')?.data
        ).toMatchObject({ success: true, messageId: 'second' });
        if (siblingEdits) {
          expect(await git(['--git-dir', remote, 'show', 'refs/heads/work:sibling.txt'])).toBe(
            'later sibling changes\n'
          );
        } else {
          expect(second.events).toHaveLength(1);
          expect(second.events[0].data.skipped).toBe(true);
        }
        expect(await git(['--git-dir', remote, 'show', 'refs/heads/work:result.txt'])).toBe(
          'shared changes\n'
        );
        expect(
          (await git(['--git-dir', remote, 'rev-list', '--count', 'refs/heads/work'])).trim()
        ).toBe(siblingEdits ? '2' : '1');
      } finally {
        for (const controller of controllers) controller.abort();
        generated.resolve({ message: 'Commit shared changes' });
        pushed.resolve();
        await Promise.allSettled(pending);
        mockGit.mockReset();
        mockGetCurrentBranch.mockReset();
        mockHasGitUpstream.mockReset();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
    30_000
  );

  it('commits and pushes with the isolated worktree environment instead of wrapper credentials', async () => {
    const actual = await vi.importActual<typeof Utils>('../../../wrapper/src/utils.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'worktree-autocommit-'));
    const workspacePath = path.join(root, 'workspace');
    const remote = path.join(root, 'remote.git');
    const home = path.join(root, 'home');
    const report = path.join(root, 'hook-env.json');
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_DATA_HOME: path.join(home, 'data'),
      KILOCODE_TOKEN: 'guest-worktree-alias',
      WORKTREE_ENV_REPORT: report,
    };
    vi.stubEnv('AUTOCOMMIT_PARENT_ONLY', 'wrapper-only-value');
    mockGit.mockImplementation(actual.git);
    mockGetCurrentBranch.mockImplementation(actual.getCurrentBranch);
    mockHasGitUpstream.mockImplementation(actual.hasGitUpstream);
    try {
      await fs.mkdir(workspacePath);
      await fs.mkdir(home);
      const git = async (args: string[]) => {
        const result = await actual.git(args, { cwd: workspacePath, env, inheritEnv: false });
        expect(result.exitCode).toBe(0);
        return result.stdout;
      };
      await git(['init', '--bare', remote]);
      await git(['init', '--initial-branch=work']);
      await git(['config', 'user.name', 'Test Agent']);
      await git(['config', 'user.email', 'test@example.com']);
      await git(['config', 'commit.gpgsign', 'false']);
      await git(['remote', 'add', 'origin', remote]);
      await fs.writeFile(path.join(workspacePath, 'result.txt'), 'contained finalization\n');
      const hook = `#!/bin/sh\nnode -e 'require("node:fs").writeFileSync(process.env.WORKTREE_ENV_REPORT, JSON.stringify({home:process.env.HOME,data:process.env.XDG_DATA_HOME,token:process.env.KILOCODE_TOKEN,parent:process.env.AUTOCOMMIT_PARENT_ONLY ?? null}))'\n`;
      await fs.writeFile(path.join(workspacePath, '.git', 'hooks', 'pre-commit'), hook, {
        mode: 0o755,
      });
      const { opts } = createOpts({ workspacePath, env });

      await expect(runAutoCommit(opts)).resolves.toEqual({ success: true });
      expect(JSON.parse(await fs.readFile(report, 'utf8'))).toEqual({
        home,
        data: env.XDG_DATA_HOME,
        token: env.KILOCODE_TOKEN,
        parent: null,
      });
      expect(await git(['--git-dir', remote, 'show', 'refs/heads/work:result.txt'])).toBe(
        'contained finalization\n'
      );
    } finally {
      vi.unstubAllEnvs();
      mockGit.mockReset();
      mockGetCurrentBranch.mockReset();
      mockHasGitUpstream.mockReset();
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('pushes to the trusted origin URL instead of local remote configuration', async () => {
    const actual = await vi.importActual<typeof Utils>('../../../wrapper/src/utils.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-origin-autocommit-'));
    const workspacePath = path.join(root, 'workspace');
    const trusted = path.join(root, 'trusted.git');
    const redirected = path.join(root, 'redirected.git');
    const home = path.join(root, 'home');
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const run = async (args: string[]) => {
      const result = await actual.git(args, { cwd: workspacePath, env, inheritEnv: false });
      expect(result.exitCode).toBe(0);
      return result.stdout.trim();
    };
    try {
      await fs.mkdir(workspacePath);
      await fs.mkdir(home);
      await run(['init', '--bare', trusted]);
      await run(['init', '--bare', redirected]);
      await run(['init', '--initial-branch=work']);
      await run(['config', 'user.name', 'Test Agent']);
      await run(['config', 'user.email', 'test@example.com']);
      await run(['config', 'commit.gpgsign', 'false']);
      await run(['remote', 'add', 'origin', trusted]);
      await run(['config', 'remote.origin.url', redirected]);
      await run(['config', 'remote.origin.pushurl', redirected]);
      await fs.writeFile(path.join(workspacePath, 'result.txt'), 'trusted destination\n');
      mockGetCurrentBranch.mockImplementation(actual.getCurrentBranch);
      mockHasGitUpstream.mockImplementation(actual.hasGitUpstream);
      mockGit.mockImplementation(actual.git);

      const { opts } = createOpts({ workspacePath, env, remoteUrl: trusted });
      await expect(runAutoCommit(opts)).resolves.toEqual({ success: true });
      expect(await run(['--git-dir', trusted, 'show', 'refs/heads/work:result.txt'])).toBe(
        'trusted destination'
      );
      expect(await run(['--git-dir', redirected, 'branch', '--list'])).toBe('');
    } finally {
      mockGit.mockReset();
      mockGetCurrentBranch.mockReset();
      mockHasGitUpstream.mockReset();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('accepts valueless remote configuration entries when resolving the push destination', async () => {
    const actual = await vi.importActual<typeof Utils>('../../../wrapper/src/utils.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'valueless-remote-autocommit-'));
    const workspacePath = path.join(root, 'workspace');
    const trusted = path.join(root, 'trusted.git');
    const home = path.join(root, 'home');
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const run = async (args: string[]) => {
      const result = await actual.git(args, { cwd: workspacePath, env, inheritEnv: false });
      expect(result.exitCode).toBe(0);
      return result.stdout.trim();
    };
    try {
      await fs.mkdir(workspacePath);
      await fs.mkdir(home);
      await run(['init', '--bare', trusted]);
      await run(['init', '--initial-branch=work']);
      await run(['config', 'user.name', 'Test Agent']);
      await run(['config', 'user.email', 'test@example.com']);
      await run(['config', 'commit.gpgsign', 'false']);
      await run(['remote', 'add', 'origin', trusted]);
      await run(['config', 'http.postBuffer', '524288000']);
      await fs.appendFile(
        path.join(workspacePath, '.git', 'config'),
        '\n[remote "origin"]\n\tprune\n'
      );
      await fs.writeFile(path.join(workspacePath, 'result.txt'), 'valueless config\n');
      mockGetCurrentBranch.mockImplementation(actual.getCurrentBranch);
      mockHasGitUpstream.mockImplementation(actual.hasGitUpstream);
      mockGit.mockImplementation(actual.git);

      const { opts } = createOpts({ workspacePath, env, remoteUrl: trusted });
      await expect(runAutoCommit(opts)).resolves.toEqual({ success: true });
      expect(await run(['--git-dir', trusted, 'show', 'refs/heads/work:result.txt'])).toBe(
        'valueless config'
      );
    } finally {
      mockGit.mockReset();
      mockGetCurrentBranch.mockReset();
      mockHasGitUpstream.mockReset();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a push destination redirected by a local URL rewrite', async () => {
    const actual = await vi.importActual<typeof Utils>('../../../wrapper/src/utils.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rewritten-origin-autocommit-'));
    const workspacePath = path.join(root, 'workspace');
    const trusted = path.join(root, 'trusted.git');
    const redirected = path.join(root, 'redirected.git');
    const home = path.join(root, 'home');
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const run = async (args: string[]) => {
      const result = await actual.git(args, { cwd: workspacePath, env, inheritEnv: false });
      expect(result.exitCode).toBe(0);
      return result.stdout.trim();
    };
    try {
      await fs.mkdir(workspacePath);
      await fs.mkdir(home);
      await run(['init', '--bare', trusted]);
      await run(['init', '--bare', redirected]);
      await run(['init', '--initial-branch=work']);
      await run(['config', 'user.name', 'Test Agent']);
      await run(['config', 'user.email', 'test@example.com']);
      await run(['config', 'commit.gpgsign', 'false']);
      await run(['remote', 'add', 'origin', trusted]);
      await run(['config', `url.${redirected}.pushInsteadOf`, trusted]);
      await fs.writeFile(path.join(workspacePath, 'result.txt'), 'rewritten destination\n');
      mockGetCurrentBranch.mockImplementation(actual.getCurrentBranch);
      mockHasGitUpstream.mockImplementation(actual.hasGitUpstream);
      mockGit.mockImplementation(actual.git);

      const { opts, events } = createOpts({ workspacePath, env, remoteUrl: trusted });
      await expect(runAutoCommit(opts)).resolves.toEqual({ success: true });
      expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'failed' });
      expect(events.at(-1)?.data.message).toContain('redirected by local configuration');
      expect(await run(['--git-dir', redirected, 'branch', '--list'])).toBe('');
      expect(await run(['status', '--porcelain'])).toBe('');
    } finally {
      mockGit.mockReset();
      mockGetCurrentBranch.mockReset();
      mockHasGitUpstream.mockReset();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a push destination matching a configured remote name', async () => {
    const actual = await vi.importActual<typeof Utils>('../../../wrapper/src/utils.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aliased-origin-autocommit-'));
    const workspacePath = path.join(root, 'workspace');
    const trusted = path.join(root, 'trusted.git');
    const redirected = path.join(root, 'redirected.git');
    const home = path.join(root, 'home');
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const run = async (args: string[]) => {
      const result = await actual.git(args, { cwd: workspacePath, env, inheritEnv: false });
      expect(result.exitCode).toBe(0);
      return result.stdout.trim();
    };
    try {
      await fs.mkdir(workspacePath);
      await fs.mkdir(home);
      await run(['init', '--bare', trusted]);
      await run(['init', '--bare', redirected]);
      await run(['init', '--initial-branch=work']);
      await run(['config', 'user.name', 'Test Agent']);
      await run(['config', 'user.email', 'test@example.com']);
      await run(['config', 'commit.gpgsign', 'false']);
      await run(['remote', 'add', 'origin', trusted]);
      await run(['config', `remote.${trusted}.url`, redirected]);
      await run(['config', `remote.${trusted}.pushurl`, redirected]);
      await fs.writeFile(path.join(workspacePath, 'result.txt'), 'shadowed destination\n');
      mockGetCurrentBranch.mockImplementation(actual.getCurrentBranch);
      mockHasGitUpstream.mockImplementation(actual.hasGitUpstream);
      mockGit.mockImplementation(actual.git);

      const { opts, events } = createOpts({ workspacePath, env, remoteUrl: trusted });
      await expect(runAutoCommit(opts)).resolves.toEqual({ success: true });
      expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'failed' });
      expect(events.at(-1)?.data.message).toContain('redirected by local configuration');
      expect(await run(['--git-dir', redirected, 'branch', '--list'])).toBe('');
      expect(await run(['status', '--porcelain'])).toBe('');
    } finally {
      mockGit.mockReset();
      mockGetCurrentBranch.mockReset();
      mockHasGitUpstream.mockReset();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['http.proxy', 'http://127.0.0.1:9'],
    ['http.https://example.test.sslVerify', 'false'],
    ['http.sslCAInfo', '/tmp/ca.pem'],
    ['http.extraHeader', 'X-Test: value'],
    ['http.cookieFile', '/tmp/cookies'],
    ['http.saveCookies', 'true'],
    ['http.followRedirects', 'true'],
    ['http.proactiveAuth', 'true'],
    ['http.curloptResolve', 'example.test:443:127.0.0.1'],
    ['http.pinnedPubkey', 'sha256//x'],
    ['http.emptyAuth', 'true'],
    ['http.delegation', 'true'],
    ['http.schannelCheckRevoke', 'false'],
    ['credential.helper', '!false'],
    ['credential.https://example.test.helper', '!false'],
    ['core.gitProxy', 'false'],
    ['core.askPass', 'false'],
    ['push.followTags', 'true'],
    ['push.gpgSign', 'true'],
    ['push.pushOption', '--force'],
    ['push.recurseSubmodules', 'on-demand'],
    ['push.useForceIfIncludes', 'true'],
    ['gpg.program', 'false'],
    ['gpg.ssh.program', 'false'],
    ['gpg.ssh.defaultKeyCommand', 'false'],
  ])('refuses a push when non-command git config sets %s', async (key, value) => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    setupHappyPathGit('feature/topic');
    const implementation = mockGit.getMockImplementation();
    if (!implementation) throw new Error('Missing Git fixture');
    mockGit.mockImplementation(async (args, options) => {
      if (args[0] === 'config' && args.includes('--get-regexp')) {
        return ok(`local\0${key}\n${value}\0`);
      }
      return implementation(args, options);
    });

    const { opts, events } = createOpts();
    expect(await runAutoCommit(opts)).toEqual({ success: true });
    expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'failed' });
    expect(events.at(-1)?.data.message).toContain('not safe for pushing');
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
  });

  it.each([
    ['missing trailing NUL', 'local\0http.proxy\nvalue'],
    ['odd token count', 'local\0http.proxy\nvalue\0local'],
    ['empty scope', '\0http.proxy\nvalue\0'],
    ['newline-smuggled key', 'local\0url.https://example.test\n.pushinsteadof\nvalue\0'],
  ])('fails closed when git config output is malformed (%s)', async (_label, output) => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    setupHappyPathGit('feature/topic');
    const implementation = mockGit.getMockImplementation();
    if (!implementation) throw new Error('Missing Git fixture');
    mockGit.mockImplementation(async (args, options) => {
      if (args[0] === 'config' && args.includes('--get-regexp')) return ok(output);
      return implementation(args, options);
    });

    const { opts, events } = createOpts();
    expect(await runAutoCommit(opts)).toEqual({ success: true });
    expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'failed' });
    expect(events.at(-1)?.data.message).toContain('could not check the origin push URL');
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
  });

  it('allows command-scope credentials and benign local credential settings on push', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    setupHappyPathGit('feature/topic');
    const implementation = mockGit.getMockImplementation();
    if (!implementation) throw new Error('Missing Git fixture');
    mockGit.mockImplementation(async (args, options) => {
      if (args[0] === 'config' && args.includes('--get-regexp')) {
        return ok(
          'command\0credential.helper\n!kilo-credential-helper\0' +
            'command\0credential.usehttppath\ntrue\0' +
            'local\0credential.usehttppath\ntrue\0' +
            'local\0credential.username\nagent\0' +
            'local\0push.default\nsimple\0'
        );
      }
      return implementation(args, options);
    });

    const { opts, events } = createOpts();
    expect(await runAutoCommit(opts)).toEqual({ success: true });
    expect(events.at(-1)?.data).toMatchObject({
      success: true,
      pushStatus: 'pushed',
      message: 'Changes committed; push command completed',
    });
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(true);
  });

  it.each(['worktree', 'global', 'system'])(
    'refuses a push when sensitive git config is set in %s scope',
    async scope => {
      mockGetCurrentBranch.mockResolvedValue('feature/topic');
      setupHappyPathGit('feature/topic');
      const implementation = mockGit.getMockImplementation();
      if (!implementation) throw new Error('Missing Git fixture');
      mockGit.mockImplementation(async (args, options) => {
        if (args[0] === 'config' && args.includes('--get-regexp')) {
          return ok(`${scope}\0http.proxy\nhttp://127.0.0.1:9\0`);
        }
        return implementation(args, options);
      });

      const { opts, events } = createOpts();
      expect(await runAutoCommit(opts)).toEqual({ success: true });
      expect(mockGit.mock.calls.some(([args]) => args[0] === 'commit')).toBe(true);
      expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'failed' });
      expect(events.at(-1)?.data.message).toContain('not safe for pushing');
      expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    }
  );

  it('clears inherited git config overrides for default local auto-commit commands', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    setupHappyPathGit('feature/topic');
    const { opts } = createOpts({
      env: {
        HOME: '/home/session',
        GIT_CONFIG: '/tmp/untrusted-config',
        GIT_CONFIG_PARAMETERS: "'http.sslVerify=false'",
      },
    });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    for (const command of ['status', 'add', 'commit']) {
      const call = mockGit.mock.calls.find(([args]) => args[0] === command);
      expect(call, `missing ${command} call`).toBeDefined();
      expect(call?.[1]?.env?.GIT_CONFIG).toBeUndefined();
      expect(call?.[1]?.env?.GIT_CONFIG_PARAMETERS).toBeUndefined();
    }
    const originConfigCall = mockGit.mock.calls.find(
      ([args]) => args[0] === 'config' && args.includes('--get-all')
    );
    const regexpConfigCall = mockGit.mock.calls.find(
      ([args]) => args[0] === 'config' && args.includes('--get-regexp')
    );
    expect(originConfigCall).toBeDefined();
    expect(regexpConfigCall).toBeDefined();
    for (const call of [originConfigCall, regexpConfigCall]) {
      expect(call?.[1]?.env?.GIT_CONFIG).toBeUndefined();
      expect(call?.[1]?.env?.GIT_CONFIG_PARAMETERS).toBeUndefined();
    }
  });

  it('clears env-supplied git config files and hardens push configuration', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    setupHappyPathGit('feature/topic');
    const implementation = mockGit.getMockImplementation();
    if (!implementation) throw new Error('Missing Git fixture');
    mockGit.mockImplementation(async (args, options) => {
      if (args[0] === 'config' && args.includes('--get-regexp')) {
        return ok(
          'command\0credential.helper\n!kilo-credential-helper\0' +
            'command\0http.proxy\nhttp://platform.test:8080\0'
        );
      }
      return implementation(args, options);
    });

    const { opts } = createOpts({
      env: {
        HOME: '/home/session',
        GIT_CONFIG: '/tmp/untrusted-config',
        GIT_CONFIG_PARAMETERS: "'http.sslVerify=false'",
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: '!kilo-credential-helper',
        GIT_CONFIG_KEY_1: 'http.proxy',
        GIT_CONFIG_VALUE_1: 'http://platform.test:8080',
      },
    });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    const pushCall = mockGit.mock.calls.find(([args]) => args[0] === 'push');
    expect(pushCall).toBeDefined();
    const pushOptions = pushCall?.[1];
    expect(pushOptions?.env?.GIT_CONFIG).toBeUndefined();
    expect(pushOptions?.env?.GIT_CONFIG_PARAMETERS).toBeUndefined();
    expect(pushOptions?.env?.GIT_CONFIG_KEY_0).toBe('credential.helper');
    const configArgs = pushOptions?.configArgs ?? [];
    const configValues = configArgs.flatMap((value, index, all) =>
      all[index - 1] === '-c' ? [value] : []
    );
    expect(configValues).toEqual(
      expect.arrayContaining([
        'http.sslVerify=true',
        'http.extraHeader=',
        'http.cookieFile=',
        'http.saveCookies=false',
        'core.gitProxy=',
        'core.askPass=',
        'credential.helper=',
        'credential.helper=!kilo-credential-helper',
        'push.followTags=false',
        'push.gpgSign=false',
        'push.useForceIfIncludes=false',
        'push.pushOption=',
        'push.recurseSubmodules=no',
        'gpg.program=',
        'gpg.ssh.program=',
        'gpg.ssh.defaultKeyCommand=',
      ])
    );
    expect(configValues.indexOf('credential.helper=')).toBeLessThan(
      configValues.lastIndexOf('credential.helper=!kilo-credential-helper')
    );
    expect(configValues).not.toContain('http.proxy=');
  });

  it('clears inherited git config overrides for hook-enabled workload commits', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    setupHappyPathGit('feature/topic');
    const uid = (process.getuid?.() ?? 0) + 1;
    const workload = { uid, gid: uid, user: 'kilo-workload', home: '/home/kilo-workload' };
    const { opts } = createOpts({
      workload,
      env: {
        HOME: '/home/session',
        GIT_CONFIG: '/tmp/untrusted-config',
        GIT_CONFIG_PARAMETERS: "'http.sslVerify=false'",
      },
    });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    const commitCall = mockGit.mock.calls.find(([args]) => args[0] === 'commit');
    expect(commitCall).toBeDefined();
    const commitOptions = commitCall?.[1];
    expect(commitOptions?.env?.GIT_CONFIG).toBeUndefined();
    expect(commitOptions?.env?.GIT_CONFIG_PARAMETERS).toBeUndefined();
    expect(commitOptions?.configArgs).not.toContain('core.hooksPath=/dev/null');
  });

  it('resets http.proxy on push only when no proxy is configured', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    setupHappyPathGit('feature/topic');
    const { opts } = createOpts({ env: { HOME: '/home/session' } });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    const pushOptions = mockGit.mock.calls.find(([args]) => args[0] === 'push')?.[1];
    const configArgs = pushOptions?.configArgs ?? [];
    const configValues = configArgs.flatMap((value, index, all) =>
      all[index - 1] === '-c' ? [value] : []
    );
    expect(configValues).toContain('http.proxy=');
  });

  it('refuses a local git config proxy before pushing to the trusted origin', async () => {
    const actual = await vi.importActual<typeof Utils>('../../../wrapper/src/utils.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-config-autocommit-'));
    const workspacePath = path.join(root, 'workspace');
    const trusted = path.join(root, 'trusted.git');
    const home = path.join(root, 'home');
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const run = async (args: string[]) => {
      const result = await actual.git(args, { cwd: workspacePath, env, inheritEnv: false });
      expect(result.exitCode).toBe(0);
      return result.stdout.trim();
    };
    try {
      await fs.mkdir(workspacePath);
      await fs.mkdir(home);
      await run(['init', '--bare', trusted]);
      await run(['init', '--initial-branch=work']);
      await run(['config', 'user.name', 'Test Agent']);
      await run(['config', 'user.email', 'test@example.com']);
      await run(['config', 'commit.gpgsign', 'false']);
      await run(['remote', 'add', 'origin', trusted]);
      await run(['config', 'http.proxy', 'http://127.0.0.1:9']);
      await run(['config', 'credential.helper', '!false']);
      await fs.writeFile(path.join(workspacePath, 'result.txt'), 'blocked config\n');
      mockGetCurrentBranch.mockImplementation(actual.getCurrentBranch);
      mockHasGitUpstream.mockImplementation(actual.hasGitUpstream);
      mockGit.mockImplementation(actual.git);

      const { opts, events } = createOpts({ workspacePath, env, remoteUrl: trusted });
      await expect(runAutoCommit(opts)).resolves.toEqual({ success: true });
      expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'failed' });
      expect(events.at(-1)?.data.message).toContain('not safe for pushing');
      expect(await run(['--git-dir', trusted, 'branch', '--list'])).toBe('');
      expect(await run(['status', '--porcelain'])).toBe('');
    } finally {
      mockGit.mockReset();
      mockGetCurrentBranch.mockReset();
      mockHasGitUpstream.mockReset();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps abort semantics when cancellation interrupts destination resolution', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/topic');
    const controller = new AbortController();
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') return ok('origin/feature/topic\n');
      if (args[0] === 'status') return ok(statusV2({ upstream: 'origin/feature/topic' }));
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      if (args[0] === 'config' && args.includes('--get-all')) {
        controller.abort();
        return {
          ...ok(),
          exitCode: 124,
          terminationReason: 'abort' as const,
        };
      }
      return ok();
    });

    const { opts, events } = createOpts({ signal: controller.signal });
    expect(await runAutoCommit(opts)).toEqual({ success: true });
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(events.at(-1)?.data).toMatchObject({
      success: true,
      commitHash,
      pushStatus: 'unknown',
      message: 'Changes committed (push not attempted)',
    });
  });

  it('publishes to the trusted destination instead of the configured origin remote', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    const trusted = 'https://github.com/kilo-org/repo.git';
    const { requests } = setupSignedCommitGit({
      owner: 'kilo-org',
      existingBranch: true,
      configUrl: 'https://github.com/acme/widgets.git',
    });
    const { opts } = createOpts({
      env: { GH_TOKEN: signedCredential },
      remoteUrl: trusted,
    });

    expect(await runAutoCommit(opts)).toEqual({ success: true });
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(
      mockGit.mock.calls.some(([args]) => args.includes('remote') && args.includes('get-url'))
    ).toBe(false);
    expect(mockGit.mock.calls.find(([args]) => args.includes('ls-remote'))?.[0]).toEqual([
      'ls-remote',
      '--heads',
      trusted,
      'refs/heads/feature/cool-stuff',
    ]);
    expect(mockGit.mock.calls.find(([args]) => args[0] === 'fetch')?.[0]).toEqual([
      'fetch',
      '--no-tags',
      trusted,
      '+refs/heads/feature/cool-stuff:refs/remotes/origin/feature/cool-stuff',
    ]);
    const mutation = requests.find(request => request.url.endsWith('/graphql'));
    expect(mutation?.body).toMatchObject({
      variables: {
        input: { branch: { repositoryNameWithOwner: 'kilo-org/repo' } },
      },
    });
  });

  it('clears env-supplied git config files on the signed commit git commands', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    setupSignedCommitGit({ owner: 'kilo-org', existingBranch: true });
    const { opts } = createOpts({
      env: {
        GH_TOKEN: signedCredential,
        HOME: '/home/session',
        GIT_CONFIG: '/tmp/untrusted-config',
        GIT_CONFIG_PARAMETERS: "'http.sslVerify=false'",
      },
      remoteUrl: 'https://github.com/kilo-org/repo.git',
    });

    expect(await runAutoCommit(opts)).toEqual({ success: true });
    const networkCalls = mockGit.mock.calls.filter(
      ([args]) => args.includes('ls-remote') || args[0] === 'fetch'
    );
    expect(networkCalls.some(([args]) => args.includes('ls-remote'))).toBe(true);
    expect(networkCalls.some(([args]) => args[0] === 'fetch')).toBe(true);
    for (const [, options] of networkCalls) {
      expect(options?.env?.GIT_CONFIG).toBeUndefined();
      expect(options?.env?.GIT_CONFIG_PARAMETERS).toBeUndefined();
    }
  });

  it('rejects a redirected destination before publishing a signed commit', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    const trusted = 'https://github.com/kilo-org/repo.git';
    const redirected = 'https://github.com/acme/widgets.git';
    setupSignedCommitGit({
      owner: 'kilo-org',
      existingBranch: true,
      configUrl: trusted,
    });
    const implementation = mockGit.getMockImplementation();
    if (!implementation) throw new Error('Missing Git fixture');
    mockGit.mockImplementation(async (args, options) => {
      if (args[0] === 'config' && args.includes('--get-regexp')) {
        return ok(`local\0url.${redirected}.pushinsteadof\n${trusted}\0`);
      }
      return implementation(args, options);
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { opts, events } = createOpts({
      env: { GH_TOKEN: signedCredential },
      remoteUrl: trusted,
    });

    expect(await runAutoCommit(opts)).toEqual({ success: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(events.at(-1)?.data).toMatchObject({
      success: true,
      commitHash,
      pushStatus: 'failed',
    });
    expect(events.at(-1)?.data.message).toContain('redirected by local configuration');
  });

  it('does not use signed publication when only the configured origin is Kilo-Org', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    setupSignedCommitGit({
      owner: 'kilo-org',
      existingBranch: true,
      configUrl: 'https://github.com/kilo-org/repo.git',
    });
    const trusted = 'https://github.com/acme/widgets.git';
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { opts, events } = createOpts({
      env: { GH_TOKEN: signedCredential },
      remoteUrl: trusted,
    });

    expect(await runAutoCommit(opts)).toEqual({ success: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockGit.mock.calls.some(([args]) => args.includes('ls-remote'))).toBe(false);
    expect(mockGit.mock.calls.find(([args]) => args[0] === 'push')?.[0]).toEqual([
      'push',
      '--no-force',
      '--',
      trusted,
      `${commitHash}:refs/heads/feature/cool-stuff`,
    ]);
    expect(events.at(-1)?.data).toMatchObject({
      success: true,
      message: 'Changes committed; push command completed',
    });
  });

  it('aborts the generation request on caller cancellation without staging, committing, or pushing', async () => {
    vi.useFakeTimers();
    try {
      mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
      mockGit.mockImplementation(async args => {
        if (args[0] === 'rev-parse' && args.at(-1) === '@{u}')
          return ok('origin/feature/cool-stuff\n');
        if (args[0] === 'status')
          return ok(
            statusV2({ branch: 'feature/cool-stuff', upstream: 'origin/feature/cool-stuff' })
          );
        return ok();
      });
      const controller = new AbortController();
      const reason = new Error('Task cancelled');
      const { kiloClient, received } = blockCommitMessageRequest();
      const { opts, events } = createOpts({ kiloClient, signal: controller.signal });

      const resultPromise = runAutoCommit(opts);
      const request = await received;
      expect(request.signal.aborted).toBe(false);
      controller.abort(reason);
      const result = await resultPromise;

      expect(request.signal.aborted).toBe(true);
      expect(request.signal.reason).toBe(reason);
      expect(result).toEqual({ success: false, error: 'Task cancelled' });
      expect(mockGit.mock.calls.map(([args]) => args)).toEqual([
        ['status', '--porcelain=v2', '--branch'],
      ]);
      expect(events.map(event => event.data.message)).toEqual([
        'Generating commit message...',
        'Auto-commit failed: Task cancelled',
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips without staging when commit authorization is withdrawn', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    setupHappyPathGit('feature/cool-stuff');
    let authorizations = 0;
    const { opts, events } = createOpts({
      beforeCommit: async () => {
        authorizations += 1;
        return false;
      },
    });

    expect(await runAutoCommit(opts)).toEqual({ success: true, skipped: true });
    expect(authorizations).toBe(1);
    expect(
      mockGit.mock.calls.some(([args]) => ['add', 'commit', 'push'].includes(String(args[0])))
    ).toBe(false);
    expect(events.map(event => event.streamEventType)).toEqual([
      'autocommit_started',
      'autocommit_completed',
    ]);
    expect(events[1]).toMatchObject({
      streamEventType: 'autocommit_completed',
      data: { success: true, skipped: true, message: 'Auto-commit skipped' },
    });
  });

  it('reports a failure event when preparation is aborted before commit authorization', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}')
        return ok('origin/feature/cool-stuff\n');
      if (args[0] === 'status')
        return ok(
          statusV2({ branch: 'feature/cool-stuff', upstream: 'origin/feature/cool-stuff' })
        );
      return ok();
    });
    const controller = new AbortController();
    const reason = new Error('finalization timed out');
    const { kiloClient, received } = blockCommitMessageRequest();
    let authorizations = 0;
    const { opts, events } = createOpts({
      kiloClient,
      signal: controller.signal,
      beforeCommit: async () => {
        authorizations += 1;
        return true;
      },
    });

    const pending = runAutoCommit(opts);
    const request = await received;
    controller.abort(reason);
    expect(await pending).toEqual({ success: false, error: 'finalization timed out' });
    expect(request.signal.reason).toBe(reason);
    expect(authorizations).toBe(0);
    expect(events).toContainEqual(
      expect.objectContaining({
        streamEventType: 'autocommit_completed',
        data: expect.objectContaining({
          success: false,
          message: 'Auto-commit failed: finalization timed out',
        }),
      })
    );
    expect(
      mockGit.mock.calls.some(([args]) => ['add', 'commit', 'push'].includes(String(args[0])))
    ).toBe(false);
  });

  it('keeps reporting failures after commit authorization while aborting staging', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    const controller = new AbortController();
    const reason = new Error('Task cancelled');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'status')
        return ok(
          statusV2({ branch: 'feature/cool-stuff', upstream: 'origin/feature/cool-stuff' })
        );
      if (args[0] === 'add') {
        controller.abort(reason);
        throw reason;
      }
      return ok();
    });
    let authorizations = 0;
    const { opts, events } = createOpts({
      signal: controller.signal,
      beforeCommit: async () => {
        authorizations += 1;
        return true;
      },
    });

    const result = await runAutoCommit(opts);
    expect(authorizations).toBe(1);
    expect(result).toEqual({ success: false, error: 'Task cancelled' });
    expect(events).toContainEqual(
      expect.objectContaining({
        streamEventType: 'autocommit_completed',
        data: expect.objectContaining({
          success: false,
          message: 'Auto-commit failed: Task cancelled',
        }),
      })
    );
  });

  it('publishes a Kilo-Org auto-commit as a signed commit through the GitHub API', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    const { requests } = setupSignedCommitGit({ owner: 'kilo-org', existingBranch: true });

    const { opts, events } = createOpts({ env: { GH_TOKEN: signedCredential } });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    const mutation = requests.find(request => request.url.endsWith('/graphql'));
    expect(mutation?.body).toMatchObject({
      variables: {
        input: {
          branch: {
            repositoryNameWithOwner: 'kilo-org/repo',
            branchName: 'feature/cool-stuff',
          },
          expectedHeadOid: signedParent,
          message: { headline: 'test commit', body: 'body line' },
          fileChanges: {
            additions: [{ path: 'file.ts', contents: signedContents.toString('base64') }],
            deletions: [{ path: 'gone.ts' }],
          },
        },
      },
    });
    expect(
      mockGit.mock.calls.some(
        ([args]) => args.includes('update-ref') && args.includes(signedServerCommit)
      )
    ).toBe(true);
    expect(
      mockGit.mock.calls.filter(([args]) => args[0] === 'rev-parse' && args.at(-1) === '@{u}')
    ).toHaveLength(1);
    expect(events.at(-1)?.data).toMatchObject({
      success: true,
      commitHash: signedServerCommit,
      commitMessage: 'test commit\n\nbody line\n',
      pushStatus: 'pushed',
      message: 'Changes committed; push command completed',
    });
  });

  it('reads tracking from status and resolves upstream once after committing', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    setupSignedCommitGit({ owner: 'kilo-org', existingBranch: true });

    const { opts } = createOpts({ env: { GH_TOKEN: signedCredential } });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    const calls = mockGit.mock.calls.map(([args]) => args);
    expect(calls).toContainEqual(['status', '--porcelain=v2', '--branch']);
    expect(calls.filter(args => args[0] === 'rev-parse' && args.at(-1) === '@{u}')).toHaveLength(1);
    const statusIndex = calls.findIndex(args => args[0] === 'status');
    const commitIndex = calls.findIndex(args => args[0] === 'commit');
    const upstreamIndex = calls.findIndex(
      args => args[0] === 'rev-parse' && args.at(-1) === '@{u}'
    );
    expect(statusIndex).toBeLessThan(commitIndex);
    expect(commitIndex).toBeLessThan(upstreamIndex);
  });

  it('creates a missing remote branch before publishing the signed commit', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    const { requests } = setupSignedCommitGit({ owner: 'Kilo-Org', existingBranch: false });

    const { opts } = createOpts({ env: { GH_TOKEN: signedCredential } });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    const ref = requests.find(request => request.url.endsWith('/git/refs'));
    expect(ref?.body).toEqual({ ref: 'refs/heads/feature/cool-stuff', sha: signedParent });
    const mutation = requests.find(request => request.url.endsWith('/graphql'));
    expect(mutation?.body).toMatchObject({
      variables: { input: { expectedHeadOid: signedParent } },
    });
  });

  it('never falls back to an unsigned git push for a Kilo-Org repository', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    setupSignedCommitGit({
      owner: 'Kilo-Org',
      existingBranch: true,
      graphql: () =>
        Response.json({
          errors: [{ type: 'STALE_DATA', message: 'The expectedHeadOid is not the current head' }],
        }),
    });

    const { opts, events } = createOpts({ env: { GH_TOKEN: signedCredential } });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(events.at(-1)?.data).toMatchObject({
      success: true,
      commitHash,
      pushStatus: 'failed',
      pushFailure: 'remote_branch_changed',
    });
    expect(events.at(-1)?.data.message).toContain('push failed');
  });

  it('reports an uncertain push for a truncated 200 OK signed-commit response', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    setupSignedCommitGit({
      owner: 'kilo-org',
      existingBranch: true,
      graphql: () =>
        new Response('{"data":{"createCommitOnBranch":{"commit":{"oid":"', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    const { opts, events } = createOpts({ env: { GH_TOKEN: signedCredential } });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'unknown' });
    expect(events.at(-1)?.data.message).toContain('push failed');
  });

  it('reports an uncertain push for a 502 signed-commit response', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    setupSignedCommitGit({
      owner: 'kilo-org',
      existingBranch: true,
      graphql: () => Response.json({ message: 'Bad Gateway' }, { status: 502 }),
    });

    const { opts, events } = createOpts({ env: { GH_TOKEN: signedCredential } });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'unknown' });
    expect(events.at(-1)?.data.message).toContain('push failed');
  });

  it('recovers an applied signed commit after a 502 response without retrying the mutation', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    let remoteHead = signedParent;
    const { requests } = setupSignedCommitGit({
      owner: 'kilo-org',
      existingBranch: true,
      getRemoteHead: () => remoteHead,
      graphql: () => {
        remoteHead = signedServerCommit;
        return Response.json({ message: 'Bad Gateway' }, { status: 502 });
      },
    });

    const { opts, events } = createOpts({
      env: { ['GH_' + 'TOKEN']: signedCredential },
    });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(requests.filter(request => request.url.endsWith('/graphql'))).toHaveLength(1);
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(
      mockGit.mock.calls.some(
        ([args]) =>
          args[0] === 'update-ref' &&
          args.includes('refs/heads/feature/cool-stuff') &&
          args.includes(signedServerCommit)
      )
    ).toBe(true);
    expect(events.at(-1)?.data).toMatchObject({
      success: true,
      commitHash: signedServerCommit,
      message: 'Changes committed; push command completed',
    });
  });

  it('reports an uncertain push when the caller aborts while reading a signed-commit response', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    const controller = new AbortController();
    const encoder = new TextEncoder();
    const stalled = Promise.withResolvers<void>();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(stream) {
          streamController = stream;
          stream.enqueue(encoder.encode('{"data":'));
        },
        pull() {
          stalled.resolve();
          return new Promise<void>(() => {});
        },
      }),
      { status: 200 }
    );
    setupSignedCommitGit({
      owner: 'kilo-org',
      existingBranch: true,
      graphql: () => response,
    });

    const { opts, events } = createOpts({
      env: { GH_TOKEN: signedCredential },
      signal: controller.signal,
    });
    const pending = runAutoCommit(opts);
    await stalled.promise;
    // Settle the stream for the base implementation, which does not cancel the
    // response reader when the caller aborts.
    controller.signal.addEventListener(
      'abort',
      () => {
        try {
          streamController?.error(new Error('caller aborted'));
        } catch {
          // The reader may already have cancelled the stream.
        }
      },
      { once: true }
    );
    controller.abort(new Error('task cancelled'));
    const outcome = await pending;

    expect(outcome).toEqual({ success: true });
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(events.at(-1)?.data).toMatchObject({
      success: true,
      commitHash,
      pushStatus: 'unknown',
    });
    expect(events.at(-1)?.data.message).toContain('push failed');
  });

  it.each([403, 429])(
    'keeps a %s signed-commit rejection definitive without an unsigned push',
    async status => {
      mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
      setupSignedCommitGit({
        owner: 'kilo-org',
        existingBranch: true,
        graphql: () => Response.json({ message: 'rejected' }, { status }),
      });

      const { opts, events } = createOpts({ env: { GH_TOKEN: signedCredential } });
      expect(await runAutoCommit(opts)).toEqual({ success: true });

      expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
      expect(events.at(-1)?.data).toMatchObject({
        success: true,
        commitHash,
        pushStatus: 'failed',
      });
      expect(events.at(-1)?.data.message).toContain('push failed');
    }
  );

  it('does not call the signed commit API for a repository outside Kilo-Org', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    setupHappyPathGit('feature/cool-stuff');
    const implementation = mockGit.getMockImplementation();
    if (!implementation) throw new Error('Missing Git fixture');
    mockGit.mockImplementation(async (args, options) =>
      args.includes('remote') && args.includes('get-url')
        ? ok('https://github.com/acme/widgets.git\n')
        : implementation(args, options)
    );
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { opts, events } = createOpts({ env: { GH_TOKEN: signedCredential } });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockGit.mock.calls.some(([args]) => args.includes('ls-remote'))).toBe(false);
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(true);
    expect(events.at(-1)?.data).toMatchObject({
      success: true,
      message: 'Changes committed; push command completed',
    });
  });

  it('reports a Kilo-Org submodule change instead of pushing it unsigned', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/cool-stuff');
    setupSignedCommitGit({
      owner: 'Kilo-Org',
      existingBranch: true,
      diff: `:000000 160000 ${'0'.repeat(40)} ${'3'.repeat(40)} A\0vendor/lib\0`,
    });

    const { opts, events } = createOpts({ env: { GH_TOKEN: signedCredential } });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'failed' });
    expect(events.at(-1)?.data.message).toContain('submodule');
  });
});

describe('runAutoCommit with personal commit signing', () => {
  const signingEnv = { KILO_GIT_SIGN_URL: 'https://worker.example.com/api/git-sign' };

  beforeEach(() => {
    vi.resetAllMocks();
    mockHasGitUpstream.mockResolvedValue(true);
    mockGetCurrentBranch.mockResolvedValue('feature/signed');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not retry a definitive signing denial with --no-verify', async () => {
    mockGit.mockImplementation(async args => {
      if (args[0] === 'status')
        return ok(statusV2({ branch: 'feature/signed', upstream: 'origin/feature/signed' }));
      if (args[0] === 'commit')
        return {
          ...ok(),
          exitCode: 1,
          stderr: 'error: kilo-git-sign: signing request rejected (403)',
        };
      if (args.includes('reflog')) return raw('');
      return ok();
    });

    const { opts, events } = createOpts({ env: signingEnv });
    const result = await runAutoCommit(opts);

    const commits = mockGit.mock.calls.filter(([args]) => args[0] === 'commit');
    expect(commits).toHaveLength(1);
    expect(commits[0]?.[0]).not.toContain('--no-verify');
    expect(result.success).toBe(false);
    expect(events.at(-1)?.data.message).toContain('kilo-git-sign:');
  });

  it('pushes the locally signed commit without GraphQL replay', async () => {
    mockGit.mockImplementation(async args => {
      if (args[0] === 'status')
        return ok(statusV2({ branch: 'feature/signed', upstream: 'origin/feature/signed' }));
      if (args[0] === 'commit') return ok();
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      if (args.includes('rev-parse') && args.at(-1) === '@{u}')
        return ok('origin/feature/signed\n');
      return ok();
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { opts, events } = createOpts({ env: signingEnv });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(true);
    expect(events.at(-1)?.data).toMatchObject({
      success: true,
      message: 'Changes committed; push command completed',
    });
  });

  it('reports a signature rejection from the checked push without rewriting history', async () => {
    const unsignedAncestor = 'b'.repeat(40);
    mockGit.mockImplementation(async args => {
      if (args[0] === 'status')
        return ok(statusV2({ branch: 'feature/signed', upstream: 'origin/partner/branch' }));
      if (args[0] === 'commit') return ok();
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      // The push range holds the signed head and an earlier unsigned commit.
      // A range scan here is what the previous fallback diverted on.
      if (args.includes('rev-list') && args.includes('--pretty=raw'))
        return rawCommitList([
          { oid: commitHash, signed: true },
          { oid: unsignedAncestor, signed: false },
        ]);
      if (args.includes('rev-parse') && args.at(-1) === '@{u}')
        return ok('origin/partner/branch\n');
      if (args[0] === 'push')
        return {
          ...ok(),
          exitCode: 1,
          stderr:
            'remote: error: GH006: Protected branch update failed\n' +
            'remote: error: Commits must have verified signatures.',
        };
      return ok();
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { opts, events } = createOpts({ env: signingEnv });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    // The signed head goes to the checked upstream branch, never to the local
    // branch name, and never with force.
    const push = mockGit.mock.calls.find(([args]) => args[0] === 'push')?.[0];
    expect(push).toEqual([
      'push',
      '--no-force',
      '--',
      workspaceOrigin,
      `${commitHash}:refs/heads/partner/branch`,
    ]);
    // No GraphQL replay and no local history rewrite.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      mockGit.mock.calls.some(([args]) => args.includes('remote') && args.includes('get-url'))
    ).toBe(false);
    expect(
      mockGit.mock.calls.some(
        ([args]) => args[0] === 'fetch' || args[0] === 'update-ref' || args[0] === 'reset'
      )
    ).toBe(false);
    // The signed local commit is kept and the rejection is reported.
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'commit')).toBe(true);
    expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'failed' });
    expect(events.at(-1)?.data.message).toContain('Changes committed (push failed');
    expect(events.at(-1)?.data.message).toContain('Commits must have verified signatures');
  });

  it('pins the push destination and disables force for a signed commit', async () => {
    mockGit.mockImplementation(async args => {
      if (args[0] === 'status')
        return ok(statusV2({ branch: 'feature/signed', upstream: 'origin/feature/signed' }));
      if (args[0] === 'commit') return ok();
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      if (args.includes('rev-parse') && args.at(-1) === '@{u}')
        return ok('origin/feature/signed\n');
      return ok();
    });

    const { opts } = createOpts({ env: signingEnv });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    // An explicit remote and refspec ignore `remote.origin.push` and
    // `push.default`, and `--no-force` ignores a configured force, so a local
    // setting cannot redirect the push or overwrite another branch.
    const push = mockGit.mock.calls.find(([args]) => args[0] === 'push')?.[0];
    expect(push).toEqual([
      'push',
      '--no-force',
      '--',
      workspaceOrigin,
      `${commitHash}:refs/heads/feature/signed`,
    ]);
  });

  it('pins the destination when the branch has no upstream yet', async () => {
    mockHasGitUpstream.mockResolvedValue(false);
    mockGit.mockImplementation(async args => {
      if (args[0] === 'status') return ok(statusV2({ branch: 'feature/signed' }));
      if (args[0] === 'commit') return ok();
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      return ok();
    });

    const { opts } = createOpts({ env: signingEnv });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    const push = mockGit.mock.calls.find(([args]) => args[0] === 'push')?.[0];
    expect(push).toEqual([
      'push',
      '--no-force',
      '-u',
      '--',
      workspaceOrigin,
      `${commitHash}:refs/heads/feature/signed`,
    ]);
  });

  it('skips a personally signed auto-commit that tracks a protected origin branch', async () => {
    mockGetCurrentBranch.mockResolvedValue('feature/signed');
    mockGit.mockImplementation(async args => {
      if (args[0] === 'rev-parse' && args.at(-1) === '@{u}') return ok('origin/main\n');
      if (args[0] === 'status')
        return ok(statusV2({ branch: 'feature/signed', upstream: 'origin/main' }));
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      return ok();
    });

    const { opts, events } = createOpts({ env: signingEnv });
    expect(await runAutoCommit(opts)).toEqual({ success: true, skipped: true });

    expect(events.at(-1)?.data.message).toBe('Skipped: cannot commit to origin/main');
    expect(mockGit.mock.calls.some(([args]) => args[0] === 'commit' || args[0] === 'push')).toBe(
      false
    );
  });

  it('keeps the non-origin upstream protection when skipping the replay', async () => {
    mockGit.mockImplementation(async args => {
      if (args[0] === 'status')
        return ok(statusV2({ branch: 'feature/signed', upstream: 'backup/feature/signed' }));
      if (args[0] === 'commit') return ok();
      if (args.includes('reflog')) return raw(`${commitHash}\n`);
      if (args.includes('cat-file')) return commitObject('test commit');
      if (args.includes('rev-parse') && args.at(-1) === '@{u}')
        return ok('backup/feature/signed\n');
      return ok();
    });

    const { opts, events } = createOpts({ env: signingEnv });
    expect(await runAutoCommit(opts)).toEqual({ success: true });

    expect(mockGit.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
    expect(events.at(-1)?.data).toMatchObject({ success: true, pushStatus: 'failed' });
    expect(events.at(-1)?.data.message).toContain('remote other than origin');
  });
});
