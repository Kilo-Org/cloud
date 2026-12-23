import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
} from '@kilocode/worker-utils/runtime-authorization';
import { shouldCaptureCloudAgentException } from '../../sentry.js';
import { RuntimeTokenDestinationRequiredError } from '../../session/runtime-authorization-persistence.js';
import { SessionIngestRuntimeDeniedError } from '../../session-ingest-runtime-token.js';
import {
  classifyRuntimeProxyFenceError,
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
import { CONTROL_PLANE_TIMERS } from '../../shared/control-plane-timers.js';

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

  it('bounds a stalled Sandbox DO fence RPC by the default scope deadline', async () => {
    vi.useFakeTimers();
    const peer = {
      getRuntimeCredentialProxyFence: vi.fn(() => new Promise<never>(() => {})),
    };
    let settled = false;
    const promise = readRuntimeProxyFence({ getPeer: () => peer, request, correlation });
    promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    const assertion = expect(promise).rejects.toBeInstanceOf(RuntimeProxyFenceTransportError);

    await vi.advanceTimersByTimeAsync(CONTROL_PLANE_TIMERS.session.scopeResolutionMs - 1);
    expect(settled).toBe(false);
    expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(settled).toBe(true);
    expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);

    const error = await promise.catch((caught: unknown) => caught);
    expect((error as RuntimeProxyFenceTransportError).cause).toBeInstanceOf(DOMException);
    expect(((error as RuntimeProxyFenceTransportError).cause as DOMException).name).toBe(
      'TimeoutError'
    );
    expect(classifyRuntimeProxyFenceError(error)).toBe('retry');
    const logs = fenceLogCalls();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ stage: 'sandbox_rpc_failed' });
    expect(JSON.stringify(logs[0])).not.toContain(request.handle);
  });

  it('returns the fence for a slow peer inside the deadline and clears the timer', async () => {
    vi.useFakeTimers();
    let resolvePeer!: (value: ControlRuntimeCredentialProxyFenceScope) => void;
    const peer = {
      getRuntimeCredentialProxyFence: vi.fn(
        () =>
          new Promise<ControlRuntimeCredentialProxyFenceScope>(resolve => {
            resolvePeer = resolve;
          })
      ),
    };
    const promise = readRuntimeProxyFence({
      getPeer: () => peer,
      request,
      correlation,
      timeoutMs: 50,
    });

    await vi.advanceTimersByTimeAsync(49);
    resolvePeer({ ...fence, scopeView });
    await expect(promise).resolves.toEqual({ fence, scopeView });
    expect(vi.getTimerCount()).toBe(0);
    expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);
  });

  it('clears its deadline timer when the fence RPC settles early', async () => {
    vi.useFakeTimers();
    const peer = peerReturning({ ...fence });
    const result = await readRuntimeProxyFence({
      getPeer: () => peer,
      request,
      correlation,
      timeoutMs: 60_000,
    });
    expect(result).toEqual({ fence });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not retry and absorbs a late peer rejection after the deadline', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectPeer!: (error: unknown) => void;
      const peer = {
        getRuntimeCredentialProxyFence: vi.fn(
          () =>
            new Promise<never>((_, reject) => {
              rejectPeer = reject;
            })
        ),
      };
      const promise = readRuntimeProxyFence({
        getPeer: () => peer,
        request,
        correlation,
        timeoutMs: 25,
      });
      const assertion = expect(promise).rejects.toBeInstanceOf(RuntimeProxyFenceTransportError);
      await vi.advanceTimersByTimeAsync(25);
      await assertion;

      rejectPeer(new Error('late sandbox rpc rejection'));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(unhandled).toEqual([]);
      expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('does not invoke the peer when the call is already aborted', async () => {
    vi.useFakeTimers();
    const peer = peerReturning({ ...fence });
    const controller = new AbortController();
    controller.abort(new Error('cancelled upstream'));
    await expect(
      readRuntimeProxyFence({
        getPeer: () => peer,
        request,
        correlation,
        timeoutMs: 60_000,
        signal: controller.signal,
      })
    ).rejects.toBeInstanceOf(RuntimeProxyFenceTransportError);
    expect(peer.getRuntimeCredentialProxyFence).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(fenceLogCalls()[0]).toMatchObject({ stage: 'sandbox_rpc_failed' });
  });

  it('does not invoke the peer when the deadline has already expired', async () => {
    vi.useFakeTimers();
    const peer = peerReturning({ ...fence });
    await expect(
      readRuntimeProxyFence({
        getPeer: () => peer,
        request,
        correlation,
        timeoutMs: 0,
      })
    ).rejects.toBeInstanceOf(RuntimeProxyFenceTransportError);
    expect(peer.getRuntimeCredentialProxyFence).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(fenceLogCalls()[0]).toMatchObject({ stage: 'sandbox_rpc_failed' });
  });

  it('aborts an in-flight fence RPC when the caller signal fires, without retrying', async () => {
    vi.useFakeTimers();
    const peer = {
      getRuntimeCredentialProxyFence: vi.fn(() => new Promise<never>(() => {})),
    };
    const controller = new AbortController();
    const promise = readRuntimeProxyFence({
      getPeer: () => peer,
      request,
      correlation,
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    const assertion = expect(promise).rejects.toBeInstanceOf(RuntimeProxyFenceTransportError);
    await Promise.resolve();
    expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);

    const reason = new Error('aborted by caller');
    controller.abort(reason);
    await assertion;
    const error = await promise.catch((caught: unknown) => caught);
    expect((error as RuntimeProxyFenceTransportError).cause).toBe(reason);
    expect(peer.getRuntimeCredentialProxyFence).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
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
