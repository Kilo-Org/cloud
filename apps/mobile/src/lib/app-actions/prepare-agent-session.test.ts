/* eslint-disable require-await, @typescript-eslint/require-await -- the fake deps settle immediately; the callbacks exist only to be asserted */
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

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
  removeOutboxRow: Mock<(fingerprint: string) => Promise<boolean>>;
  invalidate: Mock<() => Promise<void>>;
  whenLoaded: Mock<() => Promise<boolean>>;
  writeSafeRetry: Mock<
    (row: { operationKey: string; fingerprint: string; input: unknown }) => Promise<void>
  >;
};

function createDeps(): PrepareAgentSessionDeps & CleanupSpies {
  return {
    getKey: vi.fn(() => 'operation-key-1'),
    rotateKey: vi.fn(),
    getStoredOperationKey: vi.fn(() => null),
    writeSafeRetry: vi.fn(async () => undefined),
    removeOutboxRow: vi.fn(async () => true),
    whenLoaded: vi.fn(async () => true),
    invalidate: vi.fn(async () => undefined),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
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

describe('prepareAgentSession auth fence', () => {
  const abortedOutcome = {
    ok: false,
    reason: 'aborted',
    retryable: false,
    message: '',
    trialRefusal: false,
  };

  const stubAuthTransitionGuards = (): void => {
    setSignOutActive(false);
  };

  it('returns a classified failure without dispatching when the outbox load rejects', async () => {
    stubAuthTransitionGuards();
    const deps = createDeps();
    const rejection = new Error('sqlcipher_unavailable');
    deps.whenLoaded.mockRejectedValue(rejection);

    const outcome = await prepareAgentSession(INTENT, deps);

    expect(outcome).toMatchObject({
      ok: false,
      reason: 'prepare-failed',
      retryable: true,
      trialRefusal: false,
      error: rejection,
    });
    expect(deps.writeSafeRetry).not.toHaveBeenCalled();
    expect(prepareSessionMutate).not.toHaveBeenCalled();
    expect(deps.rotateKey).not.toHaveBeenCalled();
    expect(deps.invalidate).not.toHaveBeenCalled();
  });

  it('aborts without writing the outbox or dispatching when the auth epoch changes during the outbox load', async () => {
    stubAuthTransitionGuards();
    const deps = createDeps();
    deps.whenLoaded.mockImplementation(async () => {
      bumpAuthEpoch();
      return true;
    });

    await expect(prepareAgentSession(INTENT, deps)).resolves.toEqual(abortedOutcome);

    expect(prepareSessionMutate).not.toHaveBeenCalled();
    expect(deps.writeSafeRetry).not.toHaveBeenCalled();
    expect(deps.rotateKey).not.toHaveBeenCalled();
    expect(deps.invalidate).not.toHaveBeenCalled();
  });

  it('aborts without writing or dispatching when the outbox load rejects after the auth epoch changes', async () => {
    stubAuthTransitionGuards();
    const deps = createDeps();
    deps.whenLoaded.mockImplementation(async () => {
      bumpAuthEpoch();
      throw new Error('sqlcipher_unavailable');
    });

    await expect(prepareAgentSession(INTENT, deps)).resolves.toEqual(abortedOutcome);

    expect(deps.writeSafeRetry).not.toHaveBeenCalled();
    expect(prepareSessionMutate).not.toHaveBeenCalled();
    expect(deps.rotateKey).not.toHaveBeenCalled();
    expect(deps.invalidate).not.toHaveBeenCalled();
  });

  it('aborts when sign-out starts while persisting the safe-retry row', async () => {
    stubAuthTransitionGuards();
    const deps = createDeps();
    deps.writeSafeRetry.mockImplementation(async () => {
      setSignOutActive(true);
    });

    try {
      await expect(prepareAgentSession(INTENT, deps)).resolves.toEqual(abortedOutcome);
      expect(prepareSessionMutate).not.toHaveBeenCalled();
      expect(deps.rotateKey).not.toHaveBeenCalled();
      expect(deps.invalidate).not.toHaveBeenCalled();
    } finally {
      stubAuthTransitionGuards();
    }
  });

  it('does not rotate, clean up, or invalidate when the auth epoch changes during prepareSession', async () => {
    stubAuthTransitionGuards();
    const deps = createDeps();
    prepareSessionMutate.mockImplementation(async () => {
      bumpAuthEpoch();
      return { kiloSessionId: SESSION_ID };
    });

    await expect(prepareAgentSession(INTENT, deps)).resolves.toEqual(abortedOutcome);

    expect(deps.rotateKey).not.toHaveBeenCalled();
    expect(deps.removeOutboxRow).not.toHaveBeenCalled();
    expect(deps.invalidate).not.toHaveBeenCalled();
  });

  it('returns aborted instead of a classified failure when the auth epoch changes during a rejecting prepareSession', async () => {
    stubAuthTransitionGuards();
    const deps = createDeps();
    prepareSessionMutate.mockImplementation(async () => {
      bumpAuthEpoch();
      throw terminalError();
    });

    await expect(prepareAgentSession(INTENT, deps)).resolves.toEqual(abortedOutcome);

    expect(deps.rotateKey).not.toHaveBeenCalled();
    expect(deps.removeOutboxRow).not.toHaveBeenCalled();
  });
});
