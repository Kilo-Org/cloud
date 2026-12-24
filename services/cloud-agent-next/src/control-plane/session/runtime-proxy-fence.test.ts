import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isDurableObjectRetryDeadline } from '@kilocode/worker-utils';
import {
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
} from '@kilocode/worker-utils/runtime-authorization';
import { shouldCaptureCloudAgentException } from '../../sentry.js';
import { RuntimeTokenDestinationRequiredError } from '../../session/runtime-authorization-persistence.js';
import { SessionIngestRuntimeDeniedError } from '../../session-ingest-runtime-token.js';
import {
  classifyRuntimeProxyFenceError,
  DEFAULT_RUNTIME_PROXY_FENCE_TIMEOUT_MS,
  isRuntimeProxyScopeViewDenialError,
  logRuntimeProxyFenceFailure,
  readRuntimeProxyFence,
  RUNTIME_PROXY_FENCE_LOG_TAG,
  RuntimeProxyFenceTransportError,
  RuntimeProxyScopeViewDenialError,
} from './runtime-proxy-fence.js';
import type {
  ControlRuntimeCredentialProxyFenceScope,
  RuntimeProxyScopeViewUnavailableReason,
} from '../sandbox/session-peers.js';
import type { ScopeGrantView } from '../sandbox/scope-view.js';

const { loggerWarnMock, loggerWithFieldsMock } = vi.hoisted(() => ({
  loggerWarnMock: vi.fn(),
  loggerWithFieldsMock: vi.fn(),
}));

vi.mock('../../logger.js', () => {
  const logger = {
    withFields: loggerWithFieldsMock,
    warn: loggerWarnMock,
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  };
  loggerWithFieldsMock.mockReturnValue(logger);
  return { logger };
});

beforeEach(() => {
  loggerWarnMock.mockClear();
  loggerWithFieldsMock.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

const fence = {
  plane: 'control',
  allocationId: 'allocation_1',
  providerInstanceId: 'provider_1',
  connectionId: 'connection_1',
  wrapperInstanceId: 'wrapper_1',
} as const;

const scopeView: ScopeGrantView = {
  scopeId: 'scope_1',
  expectedOrganizationId: null,
  memberRoots: [],
};

const request = {
  ownerId: 'user_1',
  sessionId: 'workspace_1',
  kiloSessionId: 'kilo_1',
  directory: '/workspace/repo',
  handle: 'handle-secret',
};

const correlation = { sessionId: 'workspace_1', kiloSessionId: 'kilo_1', sandboxId: 'sbx_1' };

function peerReturning(resolution: ControlRuntimeCredentialProxyFenceScope | null) {
  return { getRuntimeCredentialProxyFence: vi.fn().mockResolvedValue(resolution) };
}

function peerFailing(error: unknown) {
  return { getRuntimeCredentialProxyFence: vi.fn().mockRejectedValue(error) };
}

function stalledPeer() {
  return {
    getRuntimeCredentialProxyFence: vi.fn(
      () => Promise.withResolvers<ControlRuntimeCredentialProxyFenceScope | null>().promise
    ),
  };
}

type Settlement<T> = { state: 'fulfilled'; value: T } | { state: 'rejected'; reason: unknown };

function trackSettlement<T>(promise: Promise<T>) {
  let settlement: Settlement<T> | undefined;
  const tracked = promise.then(
    value => {
      settlement = { state: 'fulfilled', value };
    },
    reason => {
      settlement = { state: 'rejected', reason };
    }
  );
  return { read: () => settlement, tracked };
}

function rejectedReason<T>(settlement: Settlement<T> | undefined): unknown {
  if (settlement?.state !== 'rejected') {
    throw new Error(
      settlement === undefined
        ? 'Expected the runtime proxy fence lookup to settle'
        : 'Expected the runtime proxy fence lookup to reject'
    );
  }
  return settlement.reason;
}

function fenceLogCalls() {
  return loggerWithFieldsMock.mock.calls
    .map(call => call[0] as Record<string, unknown>)
    .filter(fields => fields.logTag === RUNTIME_PROXY_FENCE_LOG_TAG);
}

describe('readRuntimeProxyFence', () => {
  it('returns the fence and scope view on success without logging a failure', async () => {
    const peer = peerReturning({ ...fence, scopeView });
    const result = await readRuntimeProxyFence({ getPeer: () => peer, request, correlation });
    expect(result).toEqual({ fence, scopeView });
    expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledWith(request);
    expect(fenceLogCalls()).toHaveLength(0);
  });

  it('returns the fence without a scope view when the handle is not adopted', async () => {
    const peer = peerReturning({ ...fence });
    const result = await readRuntimeProxyFence({ getPeer: () => peer, request, correlation });
    expect(result).toEqual({ fence });
    expect(fenceLogCalls()).toHaveLength(0);
  });

  it('returns null when the Sandbox DO has no fence', async () => {
    const peer = peerReturning(null);
    const result = await readRuntimeProxyFence({ getPeer: () => peer, request, correlation });
    expect(result).toBeNull();
    expect(fenceLogCalls()).toHaveLength(0);
  });

  it('returns null without an RPC when there is no sandbox peer', async () => {
    const result = await readRuntimeProxyFence({ getPeer: () => null, request, correlation });
    expect(result).toBeNull();
    expect(fenceLogCalls()).toHaveLength(0);
  });

  it.each([
    ['scope_mismatch', 'scope_mismatch'],
    ['missing_canonical_grant', 'missing_canonical_grant'],
  ] as const)(
    'denies a stale accepted handle (%s) without serving the scope view',
    async (reason: RuntimeProxyScopeViewUnavailableReason, stage: string) => {
      const peer = peerReturning({ ...fence, scopeView, scopeViewUnavailable: reason });
      const promise = readRuntimeProxyFence({ getPeer: () => peer, request, correlation });
      await expect(promise).rejects.toBeInstanceOf(RuntimeProxyScopeViewDenialError);
      const error = await promise.catch((caught: unknown) => caught);
      expect(isRuntimeProxyScopeViewDenialError(error)).toBe(true);
      expect((error as RuntimeProxyScopeViewDenialError).reason).toBe(reason);
      expect(classifyRuntimeProxyFenceError(error)).toBe('deny');

      const logs = fenceLogCalls();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        logTag: RUNTIME_PROXY_FENCE_LOG_TAG,
        stage,
        sessionId: 'workspace_1',
        allocationId: 'allocation_1',
      });
      expect(JSON.stringify(logs[0])).not.toContain(request.handle);
    }
  );

  it('reports transport after one retryable Sandbox DO RPC failure, without a caller retry', async () => {
    const rpcError = Object.assign(new Error('sandbox rpc reset'), { retryable: true });
    const peer = peerFailing(rpcError);
    const promise = readRuntimeProxyFence({ getPeer: () => peer, request, correlation });
    await expect(promise).rejects.toBeInstanceOf(RuntimeProxyFenceTransportError);
    expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);
    const error = await promise.catch((caught: unknown) => caught);
    expect(classifyRuntimeProxyFenceError(error)).toBe('retry');
    expect((error as RuntimeProxyFenceTransportError).cause).toBe(rpcError);

    const logs = fenceLogCalls();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      logTag: RUNTIME_PROXY_FENCE_LOG_TAG,
      stage: 'sandbox_rpc_failed',
      sessionId: 'workspace_1',
    });
    expect(JSON.stringify(logs[0])).not.toContain(request.handle);
  });

  it('does not retry a non-retryable Sandbox DO RPC failure', async () => {
    const peer = peerFailing(new Error('sandbox rpc rejected'));
    const promise = readRuntimeProxyFence({ getPeer: () => peer, request, correlation });
    await expect(promise).rejects.toBeInstanceOf(RuntimeProxyFenceTransportError);
    expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);
    expect(fenceLogCalls()[0]).toMatchObject({ stage: 'sandbox_rpc_failed' });
  });

  it('fails a stalled Sandbox DO fence lookup at the default deadline once, as a retryable 503 without logging the handle', async () => {
    vi.useFakeTimers();
    const peer = stalledPeer();
    const { read, tracked } = trackSettlement(
      readRuntimeProxyFence({ getPeer: () => peer, request, correlation })
    );

    await vi.advanceTimersByTimeAsync(DEFAULT_RUNTIME_PROXY_FENCE_TIMEOUT_MS - 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(read()).toBeUndefined();
    expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);
    expect(fenceLogCalls()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(read()).toBeDefined();
    const error = rejectedReason(read());
    expect(error).toBeInstanceOf(RuntimeProxyFenceTransportError);
    const transport = error as RuntimeProxyFenceTransportError;
    expect(transport.code).toBe('SERVICE_UNAVAILABLE');
    expect(isDurableObjectRetryDeadline(transport.cause)).toBe(true);
    expect((transport.cause as DOMException).name).toBe('TimeoutError');
    expect(classifyRuntimeProxyFenceError(error)).toBe('retry');
    expect(shouldCaptureCloudAgentException(error)).toBe(false);

    const logs = fenceLogCalls();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      logTag: RUNTIME_PROXY_FENCE_LOG_TAG,
      stage: 'sandbox_rpc_failed',
      sessionId: 'workspace_1',
      kiloSessionId: 'kilo_1',
      sandboxId: 'sbx_1',
    });
    expect(JSON.stringify(logs[0])).not.toContain(request.handle);

    await vi.advanceTimersByTimeAsync(DEFAULT_RUNTIME_PROXY_FENCE_TIMEOUT_MS * 5);
    expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);
    expect(fenceLogCalls()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    await tracked;
  });

  it('honors a custom timeoutMs deadline instead of the default', async () => {
    vi.useFakeTimers();
    const peer = stalledPeer();
    const { read, tracked } = trackSettlement(
      readRuntimeProxyFence({ getPeer: () => peer, request, correlation, timeoutMs: 25 })
    );

    await vi.advanceTimersByTimeAsync(24);
    await vi.advanceTimersByTimeAsync(0);
    expect(read()).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(read()).toBeDefined();
    const error = rejectedReason(read());
    expect(error).toBeInstanceOf(RuntimeProxyFenceTransportError);
    expect(isDurableObjectRetryDeadline((error as RuntimeProxyFenceTransportError).cause)).toBe(
      true
    );
    expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);
    expect(fenceLogCalls()).toHaveLength(1);
    await tracked;
  });

  it('rejects a pre-aborted caller signal without starting the RPC', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const reason = new Error('caller cancelled before the fence lookup');
    controller.abort(reason);
    const peer = stalledPeer();
    const { read, tracked } = trackSettlement(
      readRuntimeProxyFence({
        getPeer: () => peer,
        request,
        correlation,
        signal: controller.signal,
      })
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(read()).toBeDefined();
    const error = rejectedReason(read());
    expect(error).toBeInstanceOf(RuntimeProxyFenceTransportError);
    expect((error as RuntimeProxyFenceTransportError).cause).toBe(reason);
    expect(peer.getRuntimeCredentialProxyFence).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const logs = fenceLogCalls();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      logTag: RUNTIME_PROXY_FENCE_LOG_TAG,
      stage: 'sandbox_rpc_failed',
      sessionId: 'workspace_1',
    });
    expect(JSON.stringify(logs[0])).not.toContain(request.handle);
    await tracked;
  });

  it('cancels a stalled fence lookup on AbortSignal and clears its deadline timer', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const reason = new Error('caller cancelled during the fence lookup');
    const peer = stalledPeer();
    const { read, tracked } = trackSettlement(
      readRuntimeProxyFence({
        getPeer: () => peer,
        request,
        correlation,
        signal: controller.signal,
      })
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);
    expect(read()).toBeUndefined();

    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(read()).toBeDefined();
    const error = rejectedReason(read());
    expect(error).toBeInstanceOf(RuntimeProxyFenceTransportError);
    expect((error as RuntimeProxyFenceTransportError).cause).toBe(reason);
    expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(DEFAULT_RUNTIME_PROXY_FENCE_TIMEOUT_MS);
    expect(fenceLogCalls()).toHaveLength(1);
    expect(fenceLogCalls()[0]).toMatchObject({ stage: 'sandbox_rpc_failed' });
    await tracked;
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1])(
    'rejects invalid timeoutMs (%s) with a RangeError before contacting the peer',
    async timeoutMs => {
      const peer = peerReturning({ ...fence });
      await expect(
        readRuntimeProxyFence({ getPeer: () => peer, request, correlation, timeoutMs })
      ).rejects.toBeInstanceOf(RangeError);
      expect(peer.getRuntimeCredentialProxyFence).not.toHaveBeenCalled();
      expect(fenceLogCalls()).toHaveLength(0);
    }
  );

  it('cleans up its deadline timer and recovers immediately on the next lookup', async () => {
    vi.useFakeTimers();
    const stalled = stalledPeer();
    const first = trackSettlement(
      readRuntimeProxyFence({ getPeer: () => stalled, request, correlation, timeoutMs: 100 })
    );
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.read()).toBeDefined();
    rejectedReason(first.read());
    await first.tracked;
    expect(vi.getTimerCount()).toBe(0);

    const healthy = peerReturning({ ...fence, scopeView });
    const result = await readRuntimeProxyFence({
      getPeer: () => healthy,
      request,
      correlation,
      timeoutMs: 100,
    });
    expect(result).toEqual({ fence, scopeView });
    expect(healthy.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(fenceLogCalls()).toHaveLength(1);
  });
});

describe('classifyRuntimeProxyFenceError', () => {
  it('denies a scope-view denial', () => {
    expect(
      classifyRuntimeProxyFenceError(new RuntimeProxyScopeViewDenialError('scope_mismatch'))
    ).toBe('deny');
  });

  it('denies a missing token destination as permanent, matched by instanceof', () => {
    expect(classifyRuntimeProxyFenceError(new RuntimeTokenDestinationRequiredError())).toBe('deny');
    // The same message from any other error keeps the retryable default.
    const plain = new Error('Runtime token destination required');
    expect(classifyRuntimeProxyFenceError(plain)).toBe('retry');
    plain.name = 'RuntimeTokenDestinationRequiredError';
    expect(classifyRuntimeProxyFenceError(plain)).toBe('retry');
  });

  it('denies a refused runtime Session Ingest parent, never a retry or a scope fallback', () => {
    expect(classifyRuntimeProxyFenceError(new SessionIngestRuntimeDeniedError())).toBe('deny');
  });

  it('retries a fence transport failure', () => {
    expect(
      classifyRuntimeProxyFenceError(new RuntimeProxyFenceTransportError(new Error('x')))
    ).toBe('retry');
  });

  it('falls back only for a revoked or expired local runtime authorization', () => {
    expect(classifyRuntimeProxyFenceError(new RuntimeAuthorizationRevokedError())).toEqual({
      type: 'denied',
      reason: 'revoked',
    });
    expect(classifyRuntimeProxyFenceError(new RuntimeAuthorizationExpiredError())).toEqual({
      type: 'denied',
      reason: 'expired',
    });
  });

  it('retries an unrecognized failure', () => {
    expect(classifyRuntimeProxyFenceError(new Error('storage read failed'))).toBe('retry');
    expect(classifyRuntimeProxyFenceError(null)).toBe('retry');
  });

  it('matches the authorization errors by instanceof, not by name', () => {
    const impostor = new Error('not a real revoked error');
    impostor.name = 'RuntimeAuthorizationRevokedError';
    expect(classifyRuntimeProxyFenceError(impostor)).toBe('retry');
  });
});

describe('expected fence failures are not unhandled internal exceptions', () => {
  it('does not capture the retryable transport failure in Sentry', () => {
    const error = new RuntimeProxyFenceTransportError(new Error('sandbox rpc reset'));
    expect(error.code).toBe('SERVICE_UNAVAILABLE');
    expect(shouldCaptureCloudAgentException(error)).toBe(false);
  });
});

describe('logRuntimeProxyFenceFailure', () => {
  it('emits only bounded correlation fields, never the handle', () => {
    logRuntimeProxyFenceFailure({
      stage: 'scope_mismatch',
      sessionId: 'workspace_1',
      kiloSessionId: 'kilo_1',
      sandboxId: 'sbx_1',
      allocationId: 'allocation_1',
    });
    expect(loggerWithFieldsMock).toHaveBeenCalledWith({
      logTag: RUNTIME_PROXY_FENCE_LOG_TAG,
      stage: 'scope_mismatch',
      sessionId: 'workspace_1',
      kiloSessionId: 'kilo_1',
      sandboxId: 'sbx_1',
      allocationId: 'allocation_1',
    });
    expect(loggerWarnMock).toHaveBeenCalledWith('Runtime credential proxy fence resolution failed');
  });
});
