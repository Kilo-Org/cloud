import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishSignedCommit } from '../../../wrapper/src/github-signed-commit.js';
import type * as Utils from '../../../wrapper/src/utils.js';

vi.mock('../../../wrapper/src/utils.js', async () => {
  const actual = await vi.importActual<typeof Utils>('../../../wrapper/src/utils.js');
  return { ...actual, git: vi.fn() };
});

import { git } from '../../../wrapper/src/utils.js';

const mockGit = vi.mocked(git);

const ok = (stdout = '', stderr = ''): Utils.ExecResult => ({ stdout, stderr, exitCode: 0 });
const raw = (stdout: string): Utils.ExecResult => ({ ...ok(), stdoutBytes: Buffer.from(stdout) });
const requestUrl = (url: string | URL | Request): string =>
  typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;

const branch = 'feature/topic';
const localHead = 'c'.repeat(40);
const parent = 'd'.repeat(40);
const remoteSignedCommit = 'e'.repeat(40);
const blobSha = 'a'.repeat(40);
const localTree = '1'.repeat(40);
const parentTree = '2'.repeat(40);
const changedBlob = Buffer.from('hello signed world\n');
const commitMessage = 'test commit\n\nbody line\n';

function logicalGitArgs(args: string[]): string[] {
  let index = 0;
  while (index < args.length) {
    if (args[index] === '--no-pager' || args[index] === '--no-optional-locks') {
      index += 1;
    } else if (args[index] === '-c') {
      index += 2;
    } else {
      break;
    }
  }
  return args.slice(index);
}

function setupGit(input: { remoteHead?: string | null; remoteTree?: string } = {}): {
  calls: string[][];
  setRemoteHead: (head: string | null, tree?: string) => void;
  setProbeFailure: (failLsRemote: boolean, failFetch?: boolean) => void;
  setLocalUpdateFailure: (fail: boolean) => void;
  setTrackingUpdateFailure: (failure: 'nonzero' | 'terminated' | null) => void;
  setCommitText: (text: string) => void;
} {
  const calls: string[][] = [];
  let remoteHead = input.remoteHead === undefined ? parent : input.remoteHead;
  let remoteTree = input.remoteTree;
  let failProbeLsRemote = false;
  let failProbeFetch = false;
  let failLocalUpdate = false;
  let trackingUpdateFailure: 'nonzero' | 'terminated' | null = null;
  let commitText = `tree ${localTree}\nparent ${parent}\nauthor Test <test@example.com> 0 +0000\ncommitter Test <test@example.com> 0 +0000\ngpgsig synthetic-test-signature\n\n${commitMessage}`;
  let lsRemoteCalls = 0;

  const treeFor = (commit: string): string | undefined => {
    if (commit === localHead) return localTree;
    if (commit === parent) return parentTree;
    if (commit === remoteHead) return remoteTree ?? '3'.repeat(40);
    return undefined;
  };

  mockGit.mockImplementation(async (args, options) => {
    const command = logicalGitArgs(args);
    calls.push(command);
    if (command.includes('remote') && command.includes('get-url'))
      return ok('https://github.com/kilo-org/repo.git\n');
    if (command.includes('ls-remote')) {
      lsRemoteCalls += 1;
      if (lsRemoteCalls > 1 && failProbeLsRemote) return { ...ok(), exitCode: 1 };
      return ok(remoteHead === null ? '' : `${remoteHead}\trefs/heads/${branch}\n`);
    }
    if (command[0] === 'fetch') return failProbeFetch ? { ...ok(), exitCode: 1 } : ok();
    if (command[0] === 'update-ref') {
      if (failLocalUpdate && command.includes(`refs/heads/${branch}`))
        return { ...ok(), exitCode: 1 };
      if (trackingUpdateFailure !== null && command.includes(`refs/remotes/origin/${branch}`)) {
        return trackingUpdateFailure === 'nonzero'
          ? { ...ok(), exitCode: 1 }
          : { ...ok(), terminationReason: 'timeout' };
      }
      return ok();
    }
    if (command.includes('rev-list')) return ok(`${localHead}\n`);
    if (command.includes('rev-parse')) {
      const ref = command.at(-1) ?? '';
      if (ref === 'HEAD^{commit}') return ok(`${localHead}\n`);
      if (ref.endsWith('^^{commit}')) return ok(`${parent}\n`);
      if (ref.endsWith('^{tree}')) {
        const tree = treeFor(ref.slice(0, -'^{tree}'.length));
        return tree === undefined ? { ...ok(), exitCode: 1 } : ok(`${tree}\n`);
      }
      if (ref.startsWith('refs/remotes/'))
        return remoteHead === null ? { ...ok(), exitCode: 1 } : ok(`${remoteHead}\n`);
      return { ...ok(), exitCode: 1 };
    }
    if (command.includes('merge-base')) return ok();
    if (command.includes('diff-tree'))
      return raw(`:100644 100644 ${'2'.repeat(40)} ${blobSha} M\0file.ts\0`);
    if (command.includes('cat-file') && command.includes('commit')) {
      const target = command.at(-1);
      return raw(
        target === remoteSignedCommit ? commitText : `tree ${localTree}\n\n${commitMessage}`
      );
    }
    if (command.includes('cat-file') && command.some(arg => arg.startsWith('--batch-check'))) {
      const shas = String(options?.stdin ?? '')
        .trim()
        .split('\n')
        .filter(Boolean);
      return raw(shas.map(sha => `${sha} blob ${changedBlob.length}\n`).join(''));
    }
    if (command.includes('cat-file') && command.includes('--batch')) {
      const shas = String(options?.stdin ?? '')
        .trim()
        .split('\n')
        .filter(Boolean);
      return {
        ...ok(),
        stdoutBytes: Buffer.concat(
          shas.flatMap(sha => [
            Buffer.from(`${sha} blob ${changedBlob.length}\n`),
            changedBlob,
            Buffer.from('\n'),
          ])
        ),
      };
    }
    return ok();
  });

  return {
    calls,
    setRemoteHead: (head, tree) => {
      remoteHead = head;
      remoteTree = tree;
    },
    setProbeFailure: (failLsRemote, failFetch = false) => {
      failProbeLsRemote = failLsRemote;
      failProbeFetch = failFetch;
    },
    setLocalUpdateFailure: fail => {
      failLocalUpdate = fail;
    },
    setTrackingUpdateFailure: failure => {
      trackingUpdateFailure = failure;
    },
    setCommitText: text => {
      commitText = text;
    },
  };
}

function publish(fetchImpl: typeof fetch, signal?: AbortSignal) {
  return publishSignedCommit({
    workspacePath: '/workspace',
    branch,
    upstream: `origin/${branch}`,
    env: { GH_TOKEN: 'token' },
    ...(signal === undefined ? {} : { signal }),
    log: () => {},
    fetchImpl,
  });
}

function fixedResponse(response: Response): typeof fetch {
  return vi.fn(async () => response) as unknown as typeof fetch;
}

const verificationUrl = `https://api.github.com/repos/kilo-org/repo/commits/${remoteSignedCommit}`;
const verifiedCommitResponse = (verified: boolean) =>
  Response.json({ commit: { verification: { verified } } });

const encoder = new TextEncoder();

function truncatedJsonResponse(): Response {
  return new Response('{"data":{"createCommitOnBranch":{"commit":{"oid":"', {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function erroredStreamResponse(error: Error, status = 200): Response {
  let pulls = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(encoder.encode('{"data":'));
        else controller.error(error);
      },
    }),
    { status }
  );
}

function stalledStreamResponse(input: {
  onStalled: () => void;
  onCancel: () => void;
  status?: number;
}): {
  response: Response;
  errorBody: (error: Error) => void;
} {
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(encoder.encode('{"data":'));
      },
      pull() {
        input.onStalled();
        return new Promise<void>(() => {});
      },
      cancel() {
        input.onCancel();
      },
    }),
    { status: input.status ?? 200 }
  );
  return {
    response,
    errorBody: error => {
      try {
        streamController?.error(error);
      } catch {
        // The reader may already have cancelled or released the stream.
      }
    },
  };
}

describe('publishSignedCommit response handling', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('treats a truncated 200 OK JSON body as an uncertain failure', async () => {
    setupGit();
    const outcome = await publish(fixedResponse(truncatedJsonResponse()));

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub API returned an invalid JSON response (HTTP 200)',
      unknown: true,
    });
  });

  it('treats an empty 200 OK body as an uncertain failure', async () => {
    setupGit();
    const outcome = await publish(fixedResponse(new Response('', { status: 200 })));

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub API returned an empty response (HTTP 200)',
      unknown: true,
    });
  });

  it('treats a mid-stream response body error as an uncertain failure', async () => {
    setupGit();
    let requestSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined;
      return erroredStreamResponse(new Error('socket hang up'));
    }) as unknown as typeof fetch;

    const outcome = await publish(fetchImpl);

    expect(outcome).toEqual({ kind: 'failed', reason: 'socket hang up', unknown: true });
    if (requestSignal === undefined) throw new Error('missing request signal');
    expect(getEventListeners(requestSignal, 'abort')).toHaveLength(0);
  });

  it('keeps a 403 GraphQL rejection definitive when reading the response body fails', async () => {
    setupGit();
    const outcome = await publish(
      fixedResponse(erroredStreamResponse(new Error('socket hang up'), 403))
    );

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub API returned an unexpected response (HTTP 403)',
      unknown: false,
    });
  });

  it('keeps a 429 branch-creation rejection definitive when reading the response body times out', async () => {
    vi.useFakeTimers();
    setupGit({ remoteHead: null });
    const stalled = Promise.withResolvers<void>();
    let cancelled = false;
    const { response, errorBody } = stalledStreamResponse({
      status: 429,
      onStalled: () => stalled.resolve(),
      onCancel: () => {
        cancelled = true;
      },
    });
    let requestSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined;
      return response;
    }) as unknown as typeof fetch;

    const pending = publish(fetchImpl);
    await stalled.promise;
    requestSignal?.addEventListener(
      'abort',
      () => {
        errorBody(new Error('request timed out'));
      },
      { once: true }
    );
    await vi.advanceTimersByTimeAsync(20_000);
    const outcome = await pending;

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub could not create the branch: HTTP 429',
      unknown: false,
    });
    expect(cancelled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats a response body timeout as an uncertain failure and cancels the reader', async () => {
    vi.useFakeTimers();
    setupGit();
    const stalled = Promise.withResolvers<void>();
    let cancelled = false;
    const { response, errorBody } = stalledStreamResponse({
      onStalled: () => stalled.resolve(),
      onCancel: () => {
        cancelled = true;
      },
    });
    let requestSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined;
      return response;
    }) as unknown as typeof fetch;

    const pending = publish(fetchImpl);
    await stalled.promise;
    expect(cancelled).toBe(false);
    requestSignal?.addEventListener(
      'abort',
      () => {
        errorBody(new Error('request timed out'));
      },
      { once: true }
    );
    await vi.advanceTimersByTimeAsync(20_000);
    const outcome = await pending;

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub API request timed out',
      unknown: true,
    });
    expect(cancelled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('propagates an AbortSignal cancellation while reading the response body', async () => {
    vi.useFakeTimers();
    setupGit();
    const controller = new AbortController();
    const stalled = Promise.withResolvers<void>();
    let cancelled = false;
    const { response, errorBody } = stalledStreamResponse({
      onStalled: () => stalled.resolve(),
      onCancel: () => {
        cancelled = true;
      },
    });
    let requestSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined;
      return response;
    }) as unknown as typeof fetch;

    const pending = publish(fetchImpl, controller.signal);
    await stalled.promise;
    requestSignal?.addEventListener(
      'abort',
      () => {
        errorBody(new Error('caller aborted'));
      },
      { once: true }
    );
    controller.abort(new Error('task cancelled'));
    const outcome = await pending;

    expect(outcome).toEqual({ kind: 'failed', reason: 'cancelled', unknown: true });
    expect(cancelled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats a 502 GraphQL response as an uncertain failure', async () => {
    setupGit();
    const outcome = await publish(
      fixedResponse(Response.json({ message: 'Bad Gateway' }, { status: 502 }))
    );

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub API returned an unexpected response (HTTP 502)',
      unknown: true,
    });
  });

  it('strips Git config environment variables from every git invocation', async () => {
    setupGit();
    const fetchImpl = (async () =>
      Response.json({ message: 'Bad Gateway' }, { status: 502 })) as unknown as typeof fetch;

    const outcome = await publishSignedCommit({
      workspacePath: '/workspace',
      branch,
      upstream: `origin/${branch}`,
      env: {
        GH_TOKEN: 'token',
        GIT_CONFIG: '/tmp/caller-git-config',
        GIT_CONFIG_PARAMETERS: "'caller.config=value'",
      },
      log: () => {},
      fetchImpl,
    });

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub API returned an unexpected response (HTTP 502)',
      unknown: true,
    });
    expect(mockGit).toHaveBeenCalled();
    for (const [, options] of mockGit.mock.calls) {
      expect(options?.env?.GIT_CONFIG).toBeUndefined();
      expect(options?.env?.GIT_CONFIG_PARAMETERS).toBeUndefined();
    }
  });

  it('treats a 502 branch-creation response as an uncertain failure', async () => {
    setupGit({ remoteHead: null });
    const requests: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      requests.push(requestUrl(url));
      return Response.json({ message: 'Bad Gateway' }, { status: 502 });
    }) as unknown as typeof fetch;

    const outcome = await publish(fetchImpl);

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub could not create the branch: Bad Gateway',
      unknown: true,
    });
    expect(requests).toEqual(['https://api.github.com/repos/kilo-org/repo/git/refs']);
  });

  it('treats an unexpected 200 OK GraphQL payload as an uncertain failure', async () => {
    setupGit();
    const outcome = await publish(
      fixedResponse(Response.json({ data: 'not-an-object' }, { status: 200 }))
    );

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub API returned an unexpected response (HTTP 200)',
      unknown: true,
    });
  });

  it('treats a 200 OK GraphQL response missing the commit OID as an uncertain failure', async () => {
    setupGit();
    const outcome = await publish(
      fixedResponse(Response.json({ data: { createCommitOnBranch: null } }, { status: 200 }))
    );

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub API returned an unexpected response (HTTP 200)',
      unknown: true,
    });
  });

  it('reconciles a missing commit OID when the signed commit landed remotely', async () => {
    const fixture = setupGit();
    let mutations = 0;
    const fetchImpl = (async (url: string | URL | Request) => {
      const urlString = requestUrl(url);
      if (urlString === verificationUrl) return verifiedCommitResponse(true);
      if (!urlString.endsWith('/graphql')) throw new Error(`unexpected request ${urlString}`);
      mutations += 1;
      fixture.setRemoteHead(remoteSignedCommit, localTree);
      return Response.json({ data: { createCommitOnBranch: null } }, { status: 200 });
    }) as unknown as typeof fetch;

    const outcome = await publish(fetchImpl);

    expect(outcome).toEqual({
      kind: 'committed',
      commitOid: remoteSignedCommit,
      commitMessage: 'test commit\n\nbody line',
      localSync: 'synced',
    });
    expect(mutations).toBe(1);
    expect(fixture.calls).toContainEqual([
      'update-ref',
      '-m',
      'kilo-autocommit: published signed commit',
      `refs/heads/${branch}`,
      remoteSignedCommit,
      localHead,
    ]);
  });

  it('treats a 200 OK GraphQL response with an invalid commit OID as an uncertain failure', async () => {
    setupGit();
    const outcome = await publish(
      fixedResponse(
        Response.json(
          { data: { createCommitOnBranch: { commit: { oid: 'not-a-commit' } } } },
          { status: 200 }
        )
      )
    );

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub returned an invalid commit object',
      unknown: true,
    });
  });

  it('keeps a 200 OK GraphQL STALE_DATA rejection definitive', async () => {
    setupGit();
    const outcome = await publish(
      fixedResponse(
        Response.json({
          errors: [{ type: 'STALE_DATA', message: 'The expectedHeadOid is not the current head' }],
        })
      )
    );

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'The expectedHeadOid is not the current head',
      unknown: false,
      remoteBranchChanged: true,
    });
  });

  it.each([403, 429])('keeps a %s GraphQL rejection definitive', async status => {
    setupGit();
    const outcome = await publish(
      fixedResponse(Response.json({ message: 'rejected' }, { status }))
    );

    expect(outcome).toEqual({
      kind: 'failed',
      reason: `GitHub API returned an unexpected response (HTTP ${status})`,
      unknown: false,
    });
  });

  it('detects a commit that landed remotely after an uncertain 200 OK response', async () => {
    const fixture = setupGit({ remoteHead: parent });
    const requests: Array<{ url: string; body: unknown }> = [];
    let graphqlResponse: () => Response = truncatedJsonResponse;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const urlString = requestUrl(url);
      requests.push({
        url: urlString,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      if (urlString === verificationUrl) return verifiedCommitResponse(true);
      if (!urlString.endsWith('/graphql')) throw new Error(`unexpected request ${urlString}`);
      return graphqlResponse();
    }) as unknown as typeof fetch;

    const first = await publish(fetchImpl);
    expect(first).toEqual({
      kind: 'failed',
      reason: 'GitHub API returned an invalid JSON response (HTTP 200)',
      unknown: true,
    });
    expect(requests).toHaveLength(1);

    fixture.setRemoteHead(remoteSignedCommit, localTree);
    graphqlResponse = () => {
      throw new Error('the already-published commit must not be published twice');
    };
    const callsBeforeRetry = fixture.calls.length;
    const second = await publish(fetchImpl);

    expect(second).toEqual({
      kind: 'committed',
      commitOid: remoteSignedCommit,
      commitMessage: '',
      localSync: 'synced',
    });
    expect(requests).toHaveLength(1);
    const retryCalls = fixture.calls.slice(callsBeforeRetry);
    expect(retryCalls.some(args => args[0] === 'fetch')).toBe(true);
    expect(
      retryCalls.some(args => args[0] === 'update-ref' && args.includes(`refs/heads/${branch}`))
    ).toBe(true);
    expect(retryCalls).toContainEqual([
      'update-ref',
      `refs/remotes/origin/${branch}`,
      remoteSignedCommit,
    ]);
  });

  it('reconciles a commit applied before a truncated 200 OK response without retrying the mutation', async () => {
    const fixture = setupGit();
    let mutations = 0;
    const fetchImpl = (async (url: string | URL | Request) => {
      if (requestUrl(url) === verificationUrl) return verifiedCommitResponse(true);
      if (!requestUrl(url).endsWith('/graphql')) throw new Error('unexpected request');
      mutations += 1;
      fixture.setRemoteHead(remoteSignedCommit, localTree);
      return truncatedJsonResponse();
    }) as unknown as typeof fetch;

    const outcome = await publish(fetchImpl);

    expect(outcome).toEqual({
      kind: 'committed',
      commitOid: remoteSignedCommit,
      commitMessage: 'test commit\n\nbody line',
      localSync: 'synced',
    });
    expect(mutations).toBe(1);
    expect(fixture.calls).toContainEqual([
      'update-ref',
      '-m',
      'kilo-autocommit: published signed commit',
      `refs/heads/${branch}`,
      remoteSignedCommit,
      localHead,
    ]);
  });

  it('reconciles a commit applied before a 502 GraphQL response in the same invocation', async () => {
    const fixture = setupGit();
    let mutations = 0;
    const fetchImpl = (async (url: string | URL | Request) => {
      if (requestUrl(url) === verificationUrl) return verifiedCommitResponse(true);
      if (!requestUrl(url).endsWith('/graphql')) throw new Error('unexpected request');
      mutations += 1;
      fixture.setRemoteHead(remoteSignedCommit, localTree);
      return Response.json({ message: 'Bad Gateway' }, { status: 502 });
    }) as unknown as typeof fetch;

    const outcome = await publish(fetchImpl);

    expect(outcome).toEqual({
      kind: 'committed',
      commitOid: remoteSignedCommit,
      commitMessage: 'test commit\n\nbody line',
      localSync: 'synced',
    });
    expect(mutations).toBe(1);
  });

  it('reconciles a commit applied before the mutation times out', async () => {
    vi.useFakeTimers();
    const fixture = setupGit();
    let mutations = 0;
    const requested = Promise.withResolvers<void>();
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (requestUrl(url) === verificationUrl) return verifiedCommitResponse(true);
      if (!requestUrl(url).endsWith('/graphql')) throw new Error('unexpected request');
      mutations += 1;
      fixture.setRemoteHead(remoteSignedCommit, localTree);
      requested.resolve();
      return await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('request aborted')), {
          once: true,
        });
      });
    }) as unknown as typeof fetch;

    const pending = publish(fetchImpl);
    await requested.promise;
    await vi.advanceTimersByTimeAsync(20_000);
    const outcome = await pending;

    expect(outcome).toEqual({
      kind: 'committed',
      commitOid: remoteSignedCommit,
      commitMessage: 'test commit\n\nbody line',
      localSync: 'synced',
    });
    expect(mutations).toBe(1);
  });

  it('preserves the unknown outcome when the mutation did not apply', async () => {
    const fixture = setupGit();
    const fetchImpl = (async () =>
      Response.json({ message: 'Bad Gateway' }, { status: 502 })) as unknown as typeof fetch;

    const outcome = await publish(fetchImpl);

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub API returned an unexpected response (HTTP 502)',
      unknown: true,
    });
    expect(fixture.calls.some(args => args[0] === 'update-ref')).toBe(false);
  });

  it('rejects a remote commit whose tree differs from the local head during reconciliation', async () => {
    const fixture = setupGit();
    const requested: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      const urlString = requestUrl(url);
      requested.push(urlString);
      if (urlString === verificationUrl) return verifiedCommitResponse(true);
      if (!urlString.endsWith('/graphql')) throw new Error(`unexpected request ${urlString}`);
      fixture.setRemoteHead(remoteSignedCommit, '4'.repeat(40));
      return Response.json({ message: 'Bad Gateway' }, { status: 502 });
    }) as unknown as typeof fetch;

    const outcome = await publish(fetchImpl);

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub API returned an unexpected response (HTTP 502)',
      unknown: true,
    });
    expect(requested).toEqual(['https://api.github.com/graphql']);
    expect(fixture.calls.some(args => args[0] === 'update-ref')).toBe(false);
  });

  it('does not recover from a tree-only match without a trusted signature', async () => {
    const fixture = setupGit();
    fixture.setCommitText(
      `tree ${localTree}\nauthor Test <test@example.com> 0 +0000\ncommitter Test <test@example.com> 0 +0000\nparent ${parent}\n\n${commitMessage}`
    );
    const fetchImpl = (async (url: string | URL | Request) => {
      if (!requestUrl(url).endsWith('/graphql')) throw new Error('unexpected request');
      fixture.setRemoteHead(remoteSignedCommit, localTree);
      return Response.json({ message: 'Bad Gateway' }, { status: 502 });
    }) as unknown as typeof fetch;

    const outcome = await publish(fetchImpl);

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub API returned an unexpected response (HTTP 502)',
      unknown: true,
    });
    expect(fixture.calls.some(args => args[0] === 'update-ref')).toBe(false);
  });

  it('rejects a matching tree with a different parent or message', async () => {
    for (const commitText of [
      `tree ${localTree}\nparent ${'9'.repeat(40)}\nauthor Test <test@example.com> 0 +0000\ncommitter Test <test@example.com> 0 +0000\ngpgsig synthetic-test-signature\n\n${commitMessage}`,
      `tree ${localTree}\nparent ${parent}\nauthor Test <test@example.com> 0 +0000\ncommitter Test <test@example.com> 0 +0000\ngpgsig synthetic-test-signature\n\ndifferent message\n`,
    ]) {
      vi.resetAllMocks();
      const fixture = setupGit();
      fixture.setCommitText(commitText);
      const fetchImpl = (async (url: string | URL | Request) => {
        if (!requestUrl(url).endsWith('/graphql')) throw new Error('unexpected request');
        fixture.setRemoteHead(remoteSignedCommit, localTree);
        return Response.json({ message: 'Bad Gateway' }, { status: 502 });
      }) as unknown as typeof fetch;

      const outcome = await publish(fetchImpl);
      expect(outcome).toMatchObject({ kind: 'failed', unknown: true });
      expect(fixture.calls.some(args => args[0] === 'update-ref')).toBe(false);
    }
  });

  it('preserves the unknown outcome when probing the remote fails', async () => {
    for (const failure of [
      { lsRemote: true, fetch: false },
      { lsRemote: false, fetch: true },
    ]) {
      vi.resetAllMocks();
      const fixture = setupGit();
      const fetchImpl = (async (url: string | URL | Request) => {
        if (!requestUrl(url).endsWith('/graphql')) throw new Error('unexpected request');
        fixture.setRemoteHead(remoteSignedCommit, localTree);
        fixture.setProbeFailure(failure.lsRemote, failure.fetch);
        return Response.json({ message: 'Bad Gateway' }, { status: 502 });
      }) as unknown as typeof fetch;

      const outcome = await publish(fetchImpl);

      expect(outcome).toEqual({
        kind: 'failed',
        reason: 'GitHub API returned an unexpected response (HTTP 502)',
        unknown: true,
      });
      expect(fixture.calls.some(args => args[0] === 'update-ref')).toBe(false);
    }
  });

  it('reports deferred synchronization when the local branch changed concurrently', async () => {
    const fixture = setupGit();
    const fetchImpl = (async (url: string | URL | Request) => {
      if (requestUrl(url) === verificationUrl) return verifiedCommitResponse(true);
      if (!requestUrl(url).endsWith('/graphql')) throw new Error('unexpected request');
      fixture.setRemoteHead(remoteSignedCommit, localTree);
      fixture.setLocalUpdateFailure(true);
      return Response.json({ message: 'Bad Gateway' }, { status: 502 });
    }) as unknown as typeof fetch;

    const outcome = await publish(fetchImpl);

    expect(outcome).toEqual({
      kind: 'committed',
      commitOid: remoteSignedCommit,
      commitMessage: 'test commit\n\nbody line',
      localSync: 'deferred',
    });
    expect(
      fixture.calls.some(
        args => args[0] === 'update-ref' && args.includes(`refs/remotes/origin/${branch}`)
      )
    ).toBe(false);
  });

  it('requests GitHub commit verification as a bodyless GET', async () => {
    const fixture = setupGit();
    let verificationInit: RequestInit | undefined;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const urlString = requestUrl(url);
      if (urlString === verificationUrl) {
        verificationInit = init;
        return verifiedCommitResponse(true);
      }
      if (!urlString.endsWith('/graphql')) throw new Error(`unexpected request ${urlString}`);
      fixture.setRemoteHead(remoteSignedCommit, localTree);
      return Response.json({ message: 'Bad Gateway' }, { status: 502 });
    }) as unknown as typeof fetch;

    const outcome = await publish(fetchImpl);

    expect(outcome).toEqual({
      kind: 'committed',
      commitOid: remoteSignedCommit,
      commitMessage: 'test commit\n\nbody line',
      localSync: 'synced',
    });
    if (verificationInit === undefined) throw new Error('missing verification request');
    expect(verificationInit.method).toBe('GET');
    expect(verificationInit).not.toHaveProperty('body');
    const headerNames = Object.keys(verificationInit.headers ?? {}).map(name => name.toLowerCase());
    expect(headerNames).not.toContain('content-type');
  });

  it.each([
    ['a non-zero exit', 'nonzero'],
    ['a terminated process', 'terminated'],
  ] as const)(
    'reports deferred synchronization without setting upstream when the remote-tracking update fails with %s',
    async (_label, failure) => {
      const fixture = setupGit();
      const fetchImpl = (async (url: string | URL | Request) => {
        if (requestUrl(url) === verificationUrl) return verifiedCommitResponse(true);
        if (!requestUrl(url).endsWith('/graphql')) throw new Error('unexpected request');
        fixture.setRemoteHead(remoteSignedCommit, localTree);
        fixture.setTrackingUpdateFailure(failure);
        return Response.json({ message: 'Bad Gateway' }, { status: 502 });
      }) as unknown as typeof fetch;

      const outcome = await publishSignedCommit({
        workspacePath: '/workspace',
        branch,
        upstream: undefined,
        env: { GH_TOKEN: 'token' },
        log: () => {},
        fetchImpl,
      });

      expect(outcome).toEqual({
        kind: 'committed',
        commitOid: remoteSignedCommit,
        commitMessage: 'test commit\n\nbody line',
        localSync: 'deferred',
      });
      expect(fixture.calls).toContainEqual([
        'update-ref',
        `refs/remotes/origin/${branch}`,
        remoteSignedCommit,
      ]);
      expect(fixture.calls.some(args => args[0] === 'branch')).toBe(false);
    }
  );

  it('reconciles when GitHub verifies the published commit and never runs local verify-commit', async () => {
    const fixture = setupGit();
    const requested: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      const urlString = requestUrl(url);
      requested.push(urlString);
      if (urlString === verificationUrl) return verifiedCommitResponse(true);
      if (!urlString.endsWith('/graphql')) throw new Error('unexpected request');
      fixture.setRemoteHead(remoteSignedCommit, localTree);
      return Response.json({ message: 'Bad Gateway' }, { status: 502 });
    }) as unknown as typeof fetch;

    const outcome = await publish(fetchImpl);

    expect(outcome).toEqual({
      kind: 'committed',
      commitOid: remoteSignedCommit,
      commitMessage: 'test commit\n\nbody line',
      localSync: 'synced',
    });
    expect(requested).toEqual(['https://api.github.com/graphql', verificationUrl]);
    expect(fixture.calls.some(args => args[0] === 'verify-commit')).toBe(false);
  });

  it.each([
    {
      label: 'GitHub reports the commit as unverified',
      response: () => verifiedCommitResponse(false),
    },
    {
      label: 'GitHub verification returns a non-2xx response',
      response: () => Response.json({ message: 'Not Found' }, { status: 404 }),
    },
    {
      label: 'GitHub verification fails with a network error',
      response: () => {
        throw new Error('socket hang up');
      },
    },
  ])('preserves the unknown outcome when $label', async ({ response }) => {
    const fixture = setupGit();
    const fetchImpl = (async (url: string | URL | Request) => {
      if (requestUrl(url) === verificationUrl) return response();
      if (!requestUrl(url).endsWith('/graphql')) throw new Error('unexpected request');
      fixture.setRemoteHead(remoteSignedCommit, localTree);
      return Response.json({ message: 'Bad Gateway' }, { status: 502 });
    }) as unknown as typeof fetch;

    const outcome = await publish(fetchImpl);

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'GitHub API returned an unexpected response (HTTP 502)',
      unknown: true,
    });
    expect(fixture.calls.some(args => args[0] === 'update-ref')).toBe(false);
  });
});
