/* eslint-disable require-await, @typescript-eslint/require-await, max-lines -- the fake deps settle immediately; the environment, key-resolution, and auth-fencing suites share one harness */
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  prepareAgentSession,
  type PrepareAgentSessionDeps,
  type PrepareAgentSessionInput,
} from './prepare-agent-session';

const SESSION_ID = 'ses_12345678901234567890123456';

const prepareSessionMutate = vi.hoisted(() => vi.fn());
const prepareSessionOrganizationMutate = vi.hoisted(() => vi.fn());

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cloudAgentNext: { prepareSession: { mutate: prepareSessionMutate } },
    organizations: {
      cloudAgentNext: { prepareSession: { mutate: prepareSessionOrganizationMutate } },
    },
  },
  useTRPC: () => ({}),
}));

// Mirror of the real retryability predicate (covered by its own suite); the
// module itself reaches React Native, which this project cannot load. Only the
// terminal `BAD_REQUEST` shape below is used by these tests.
vi.mock('@/components/agents/mobile-session-manager', () => {
  const TRANSIENT_CODES: Record<string, true> = {
    INTERNAL_SERVER_ERROR: true,
    BAD_GATEWAY: true,
    SERVICE_UNAVAILABLE: true,
    GATEWAY_TIMEOUT: true,
    TIMEOUT: true,
    TOO_MANY_REQUESTS: true,
  };
  return {
    isCloudPrepareRetryableError: (error: unknown): boolean => {
      if (typeof error !== 'object' || error === null || !('data' in error)) {
        return true;
      }
      const { data } = error;
      if (typeof data !== 'object' || data === null || !('code' in data)) {
        return true;
      }
      return typeof data.code === 'string' && TRANSIENT_CODES[data.code] === true;
    },
  };
});

const INTENT: PrepareAgentSessionInput = {
  kind: 'new',
  prompt: 'Fix the flaky test',
  mode: 'code',
  model: 'anthropic/claude',
  autoCommit: false,
};

/** A terminal `prepareSession` rejection: a typed code the user cannot retry. */
function terminalError(): Error {
  return Object.assign(new Error('session_creation_failed'), { data: { code: 'BAD_REQUEST' } });
}

/** The deps whose calls the assertions read. */
type CleanupSpies = {
  getKey: Mock<(fingerprint: string) => string>;
  rotateKey: Mock<() => void>;
  getStoredOperationKey: Mock<(fingerprint: string) => string | null>;
  writeSafeRetry: Mock<
    (row: { operationKey: string; fingerprint: string; input: unknown }) => Promise<string>
  >;
  removeOutboxRow: Mock<(fingerprint: string) => Promise<boolean>>;
  whenLoaded: Mock<() => Promise<boolean>>;
  invalidate: Mock<() => Promise<void>>;
};

function createDeps(): PrepareAgentSessionDeps & CleanupSpies {
  return {
    getKey: vi.fn(() => 'operation-key-1'),
    rotateKey: vi.fn(),
    getStoredOperationKey: vi.fn(() => null),
    writeSafeRetry: vi.fn(async row => row.operationKey),
    removeOutboxRow: vi.fn(async () => true),
    whenLoaded: vi.fn(async () => true),
    invalidate: vi.fn(async () => undefined),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setSignOutActive(false);
  prepareSessionMutate.mockResolvedValue({ kiloSessionId: SESSION_ID });
  prepareSessionOrganizationMutate.mockResolvedValue({ kiloSessionId: SESSION_ID });
});

describe('prepareAgentSession post-create cleanup', () => {
  it('reports the created session when the post-create outbox cleanup rejects', async () => {
    const deps = createDeps();
    deps.removeOutboxRow.mockRejectedValue(new Error('sqlcipher_busy'));

    const outcome = await prepareAgentSession(INTENT, deps);

    expect(outcome).toEqual({ ok: true, sessionId: SESSION_ID });
    expect(deps.rotateKey).toHaveBeenCalledOnce();
    expect(deps.invalidate).toHaveBeenCalledOnce();
  });

  it('rotates the key before the cleanup that fails', async () => {
    const deps = createDeps();
    const order: string[] = [];
    deps.rotateKey.mockImplementation(() => {
      order.push('rotateKey');
    });
    deps.removeOutboxRow.mockImplementation(async () => {
      order.push('removeOutboxRow');
      throw new Error('sqlcipher_busy');
    });

    await prepareAgentSession(INTENT, deps);

    expect(order).toEqual(['rotateKey', 'removeOutboxRow']);
  });

  it('returns the classified create failure when the failure handler cleanup rejects', async () => {
    const deps = createDeps();
    const rejection = terminalError();
    prepareSessionMutate.mockRejectedValue(rejection);
    deps.removeOutboxRow.mockRejectedValue(new Error('sqlcipher_busy'));

    const outcome = await prepareAgentSession(INTENT, deps);

    expect(outcome).toMatchObject({
      ok: false,
      reason: 'prepare-failed',
      retryable: false,
      error: rejection,
    });
    expect(deps.rotateKey).toHaveBeenCalledOnce();
  });

  it('keeps the intent retry copy for an interrupted clone', async () => {
    const deps = createDeps();
    prepareSessionMutate.mockRejectedValue(
      Object.assign(new Error('source_digest_changed'), { data: { code: 'CONFLICT' } })
    );

    const outcome = await prepareAgentSession(
      { ...INTENT, kind: 'continue', cloneFromKiloSessionId: 'ses_1234567890123456789012345' },
      deps
    );

    // The worker settles the rejected create, so replaying the same operation
    // key would only answer `session_creation_failed`; the intent ends here and
    // the next attempt starts a fresh clone.
    expect(outcome).toMatchObject({
      ok: false,
      retryable: false,
      message: "Couldn't clone this session. Try again.",
    });
    expect(deps.rotateKey).toHaveBeenCalledOnce();
  });
});

describe('prepareAgentSession environment', () => {
  it('carries the chosen environment and the picker flag in the create body', async () => {
    const deps = createDeps();

    await prepareAgentSession(
      {
        ...INTENT,
        requestedEnvironment: { id: '11111111-1111-4111-8111-111111111111' },
        requireEnvironmentChoice: true,
      },
      deps
    );

    expect(prepareSessionMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedEnvironment: { id: '11111111-1111-4111-8111-111111111111' },
        requireEnvironmentChoice: true,
      })
    );
  });

  it('sends neither field when the form has no environment pick', async () => {
    const deps = createDeps();

    await prepareAgentSession(INTENT, deps);

    const body = prepareSessionMutate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body).not.toHaveProperty('requestedEnvironment');
    expect(body).not.toHaveProperty('requireEnvironmentChoice');
  });

  it('treats a different environment as a different retry intent', async () => {
    const first = createDeps();
    await prepareAgentSession(
      { ...INTENT, requestedEnvironment: { id: '11111111-1111-4111-8111-111111111111' } },
      first
    );
    const second = createDeps();
    await prepareAgentSession(
      { ...INTENT, requestedEnvironment: { id: '22222222-2222-4222-8222-222222222222' } },
      second
    );
    const withoutEnvironment = createDeps();
    await prepareAgentSession(INTENT, withoutEnvironment);

    const fingerprints = [
      first.getKey.mock.calls[0]?.[0],
      second.getKey.mock.calls[0]?.[0],
      withoutEnvironment.getKey.mock.calls[0]?.[0],
    ];
    expect(new Set(fingerprints).size).toBe(3);
  });
});

describe('prepareAgentSession stacked workspace payload', () => {
  const WORKTREE_ID = cloudAgentWorktreeIdSchema.parse(
    'worktree_11111111-1111-4111-8111-111111111111'
  );

  it('carries stackOnWorktreeId and baseBranch without repository or upstream fields', async () => {
    const deps = createDeps();

    await prepareAgentSession(
      {
        ...INTENT,
        repository: {
          platform: 'github',
          fullName: 'owner/repo',
          isPrivate: false,
        },
        stackedWorkspace: { worktreeId: WORKTREE_ID, baseBranch: 'feat/parent' },
      },
      deps
    );

    const body = prepareSessionMutate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body.stackOnWorktreeId).toBe(WORKTREE_ID);
    expect(body.baseBranch).toBe('feat/parent');
    expect(body).not.toHaveProperty('githubRepo');
    expect(body).not.toHaveProperty('gitlabProject');
    expect(body).not.toHaveProperty('bitbucketRepo');
    expect(body).not.toHaveProperty('publicRepoUrl');
    expect(body).not.toHaveProperty('upstreamBranch');
  });

  it('keeps non-stacked payloads and retry fingerprints unchanged', async () => {
    const first = createDeps();
    await prepareAgentSession(INTENT, first);
    const second = createDeps();
    await prepareAgentSession(
      {
        ...INTENT,
        repository: { platform: 'github', fullName: 'owner/repo', isPrivate: false },
        stackedWorkspace: { worktreeId: WORKTREE_ID, baseBranch: 'feat/parent' },
      },
      second
    );
    const stackedDeps = createDeps();
    await prepareAgentSession(
      {
        ...INTENT,
        stackedWorkspace: { worktreeId: WORKTREE_ID, baseBranch: 'feat/parent' },
      },
      stackedDeps
    );

    const nonStackedFingerprint = first.getKey.mock.calls[0]?.[0];
    const stackedFingerprint = second.getKey.mock.calls[0]?.[0];
    const sameStackedFingerprint = stackedDeps.getKey.mock.calls[0]?.[0];
    expect(nonStackedFingerprint).not.toContain('stackOnWorktreeId');
    expect(stackedFingerprint).toContain('stackOnWorktreeId');
    expect(stackedFingerprint).toBe(sameStackedFingerprint);

    const nonStackedBody = prepareSessionMutate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(nonStackedBody).not.toHaveProperty('stackOnWorktreeId');
    expect(nonStackedBody).not.toHaveProperty('baseBranch');
  });
});

describe('prepareAgentSession safe-retry key resolution', () => {
  it('dispatches and re-persists the key resolved by a concurrent writer', async () => {
    const deps = createDeps();
    const written: { operationKey: string; fingerprint: string; input: unknown }[] = [];
    deps.writeSafeRetry.mockImplementation(async row => {
      written.push(row);
      return written.length === 1 ? 'winner-key' : row.operationKey;
    });

    const outcome = await prepareAgentSession(INTENT, deps);

    expect(outcome).toEqual({ ok: true, sessionId: SESSION_ID });
    expect(written).toHaveLength(2);
    expect(written[0]?.operationKey).toBe('operation-key-1');
    expect(written[1]?.operationKey).toBe('winner-key');
    const persistedBody = written[1]?.input as {
      operationKey: string;
      initialMessageId?: string;
    };
    expect(persistedBody.operationKey).toBe('winner-key');
    const sentBody = prepareSessionMutate.mock.calls[0]?.[0] as {
      operationKey: string;
      initialMessageId?: string;
    };
    expect(sentBody.operationKey).toBe('winner-key');
    expect(sentBody.initialMessageId).toBe(persistedBody.initialMessageId);
  });
});

describe('prepareAgentSession auth fencing', () => {
  const ABORTED = {
    ok: false,
    reason: 'aborted',
    retryable: false,
    message: '',
    trialRefusal: false,
  };

  it('aborts before touching the outbox when the auth epoch changes during the load', async () => {
    const deps = createDeps();
    deps.whenLoaded.mockImplementation(async () => {
      bumpAuthEpoch();
      return true;
    });

    await expect(prepareAgentSession(INTENT, deps)).resolves.toEqual(ABORTED);
    expect(deps.writeSafeRetry).not.toHaveBeenCalled();
    expect(deps.getKey).not.toHaveBeenCalled();
    expect(prepareSessionMutate).not.toHaveBeenCalled();
  });

  it('handles a rejected outbox load as aborted when the account changed meanwhile', async () => {
    const deps = createDeps();
    deps.whenLoaded.mockImplementation(async () => {
      bumpAuthEpoch();
      throw new Error('sqlcipher_busy');
    });

    await expect(prepareAgentSession(INTENT, deps)).resolves.toEqual(ABORTED);
    expect(deps.getStoredOperationKey).not.toHaveBeenCalled();
    expect(deps.getKey).not.toHaveBeenCalled();
    expect(deps.writeSafeRetry).not.toHaveBeenCalled();
    expect(prepareSessionMutate).not.toHaveBeenCalled();
  });

  it('aborts without dispatching when sign-out starts while the safe-retry row is written', async () => {
    const deps = createDeps();
    deps.writeSafeRetry.mockImplementation(async row => {
      setSignOutActive(true);
      return row.operationKey;
    });

    await expect(prepareAgentSession(INTENT, deps)).resolves.toEqual(ABORTED);
    expect(prepareSessionMutate).not.toHaveBeenCalled();
  });

  it('returns aborted without rotating or cleaning up when the epoch changes during the mutate', async () => {
    const deps = createDeps();
    prepareSessionMutate.mockImplementation(async () => {
      bumpAuthEpoch();
      return { kiloSessionId: SESSION_ID };
    });

    await expect(prepareAgentSession(INTENT, deps)).resolves.toEqual(ABORTED);
    expect(deps.rotateKey).not.toHaveBeenCalled();
    expect(deps.removeOutboxRow).not.toHaveBeenCalled();
    expect(deps.invalidate).not.toHaveBeenCalled();
  });

  it('returns aborted without cleanup or failure when sign-out starts as the mutate rejects', async () => {
    const deps = createDeps();
    prepareSessionMutate.mockImplementation(async () => {
      setSignOutActive(true);
      throw terminalError();
    });

    await expect(prepareAgentSession(INTENT, deps)).resolves.toEqual(ABORTED);
    expect(deps.rotateKey).not.toHaveBeenCalled();
    expect(deps.removeOutboxRow).not.toHaveBeenCalled();
  });

  it('returns aborted without rotating or cleaning up when sign-out starts during cache invalidation', async () => {
    const deps = createDeps();
    deps.invalidate.mockImplementation(async () => {
      setSignOutActive(true);
    });

    await expect(prepareAgentSession(INTENT, deps)).resolves.toEqual(ABORTED);
    expect(deps.rotateKey).not.toHaveBeenCalled();
    expect(deps.removeOutboxRow).not.toHaveBeenCalled();
  });

  it('reports the created session when sign-out starts during post-create cleanup', async () => {
    const deps = createDeps();
    deps.removeOutboxRow.mockImplementation(async () => {
      setSignOutActive(true);
      return true;
    });

    await expect(prepareAgentSession(INTENT, deps)).resolves.toEqual({
      ok: true,
      sessionId: SESSION_ID,
    });
    expect(deps.rotateKey).toHaveBeenCalledOnce();
    expect(deps.removeOutboxRow).toHaveBeenCalledOnce();
  });

  it('keeps the terminal rejection when sign-out starts during its cleanup', async () => {
    const deps = createDeps();
    prepareSessionMutate.mockRejectedValue(terminalError());
    deps.removeOutboxRow.mockImplementation(async () => {
      setSignOutActive(true);
      return true;
    });

    await expect(prepareAgentSession(INTENT, deps)).resolves.toMatchObject({
      ok: false,
      reason: 'prepare-failed',
      retryable: false,
    });
    expect(deps.rotateKey).toHaveBeenCalledOnce();
    expect(deps.removeOutboxRow).toHaveBeenCalledOnce();
  });
});
