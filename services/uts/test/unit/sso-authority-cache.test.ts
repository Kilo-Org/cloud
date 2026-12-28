import type {
  UtsOrgsListRequest,
  UtsOrgsListResponse,
  UtsSsoResolveRequest,
  UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  memoizeOrgsDirectory,
  memoizeSsoAuthority,
  resetOrgsDirectoryCache,
  resetSsoAuthorityCache,
} from '../../src/sso-authority/cache';
import { AUTHORITY_CALL_DEADLINE_MS } from '../../src/sso-authority/ports';
import { WEB_POST_DEFAULT_TIMEOUT_MS } from '../../src/web-internal';
import { WORKER_ATTEMPT_TIMEOUT_MS } from '@kilocode/worker-utils/sts-sender';

/**
 * The per-isolate SSO authority memo (FIX-01): no answer is retained across requests, so a
 * member removed, demoted, blocked, or placed under SSO enforcement after an earlier answer
 * can never keep acting on it. Concurrent reads of one key still coalesce onto the single
 * in-flight read (single-flight only), and a failed read refuses, never fails open.
 */

const ORGANIZATION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const request: UtsSsoResolveRequest = {
  kind: 'organization',
  appOrganizationId: ORGANIZATION,
};
const ok: UtsSsoResolveResponse = {
  outcome: 'ok',
  appOrganizationId: ORGANIZATION,
  orgName: 'Acme',
  workosOrganizationId: 'org_01ACME',
  workosConnectionIds: ['conn_01ACME'],
  workosConnectionId: 'conn_01ACME',
  verifiedDomains: ['acme.example'],
  enforcement: 'required',
};
const retry: UtsSsoResolveResponse = { outcome: 'retry' };

beforeEach(() => {
  vi.useFakeTimers();
  resetSsoAuthorityCache();
  resetOrgsDirectoryCache();
});
afterEach(() => vi.useRealTimers());

describe('authority call deadline', () => {
  it('derives the deadline from the STS attempt and Web POST timeouts', () => {
    expect(AUTHORITY_CALL_DEADLINE_MS).toBe(
      WORKER_ATTEMPT_TIMEOUT_MS + WEB_POST_DEFAULT_TIMEOUT_MS
    );
    expect(AUTHORITY_CALL_DEADLINE_MS).toBe(18_000);
  });

  it('follows the timeout constants instead of a hardcoded literal', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/worker-utils/sts-sender', () => ({ WORKER_ATTEMPT_TIMEOUT_MS: 111 }));
    vi.doMock('../../src/web-internal', () => ({ WEB_POST_DEFAULT_TIMEOUT_MS: 222 }));
    try {
      const ports = await import('../../src/sso-authority/ports');
      expect(ports.AUTHORITY_CALL_DEADLINE_MS).toBe(333);
    } finally {
      vi.doUnmock('@kilocode/worker-utils/sts-sender');
      vi.doUnmock('../../src/web-internal');
      vi.resetModules();
    }
  });
});

describe('memoizeSsoAuthority', () => {
  it('refuses a first read that failed, and does not cache the failure', async () => {
    const inner = vi.fn(async () => retry);
    const sso = memoizeSsoAuthority(inner);
    expect(await sso(request)).toEqual(retry);
    // A failure is never an absence: the caller refuses, and the next request asks again.
    expect(await sso(request)).toEqual(retry);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('retains no answer across requests, however soon or however slow the first read was', async () => {
    let calls = 0;
    const inner = vi.fn(async () => {
      calls += 1;
      if (calls === 1) vi.setSystemTime(Date.now() + 5_000);
      return ok;
    });
    const sso = memoizeSsoAuthority(inner);
    expect(await sso(request)).toEqual(ok);
    // The very next sequential request asks upstream again: no positive retention at all.
    expect(await sso(request)).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('sees an upstream policy change on the next sequential request', async () => {
    const updated: UtsSsoResolveResponse = { ...ok, enforcement: 'optional' };
    let current = ok;
    const inner = vi.fn(async () => current);
    const sso = memoizeSsoAuthority(inner);
    expect(await sso(request)).toEqual(ok);
    current = updated;
    expect(await sso(request)).toEqual(updated);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('never serves an expired answer on a failed read', async () => {
    let failing = false;
    const inner = vi.fn(async () => (failing ? retry : ok));
    // Every authorization decision sees the failed read itself.
    const sso = memoizeSsoAuthority(inner);
    expect(await sso(request)).toEqual(ok);
    failing = true;
    vi.setSystemTime(Date.now() + 61_000);
    expect(await sso(request)).toEqual(retry);
    expect(await sso(request)).toEqual(retry);
    expect(inner).toHaveBeenCalledTimes(3);
  });

  it('asks upstream on every sequential request, immediately and after a minute', async () => {
    const inner = vi.fn(async () => ok);
    const sso = memoizeSsoAuthority(inner);
    expect(await sso(request)).toEqual(ok);
    expect(await sso(request)).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 61_000);
    expect(await sso(request)).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(3);
  });

  it('never extends an expired absence when the next read fails', async () => {
    const notFound: UtsSsoResolveResponse = { outcome: 'not_found' };
    let failing = false;
    const inner = vi.fn(async () => (failing ? retry : notFound));
    const sso = memoizeSsoAuthority(inner);
    expect(await sso(request)).toEqual(notFound);
    failing = true;
    // Past the fifteen second absence TTL the read runs again; its failure is the answer. An
    // absence never keeps gating an organization past its TTL.
    vi.setSystemTime(Date.now() + 16_000);
    expect(await sso(request)).toEqual(retry);
    expect(await sso(request)).toEqual(retry);
    expect(inner).toHaveBeenCalledTimes(3);
  });

  it('retains none of many answers across requests', async () => {
    const inner = vi.fn(async () => ok);
    const sso = memoizeSsoAuthority(inner);
    for (let index = 0; index < 1025; index += 1)
      await sso({ kind: 'connection', workosConnectionId: `conn_${index}` });
    const reads = inner.mock.calls.length;
    // Neither the oldest nor the newest sequential key serves from retention.
    await sso({ kind: 'connection', workosConnectionId: 'conn_0' });
    await sso({ kind: 'connection', workosConnectionId: 'conn_1024' });
    expect(inner.mock.calls.length).toBe(reads + 2);
  });
  it('coalesces concurrent reads for the same key into one upstream call', async () => {
    const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const inner = vi.fn(() => deferred.promise);
    const sso = memoizeSsoAuthority(inner);
    const first = sso(request);
    const second = sso(request);
    expect(inner).toHaveBeenCalledTimes(1);
    deferred.resolve(ok);
    expect(await first).toEqual(ok);
    await vi.advanceTimersByTimeAsync(10);
    expect(await second).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('keeps coalesced waiters attached through a 12-second cold STS + Web delayed success', async () => {
    const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const inner = vi.fn(() => deferred.promise);
    const sso = memoizeSsoAuthority(inner);
    const first = sso(request);
    const second = sso(request);
    expect(inner).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(12_000);
    deferred.resolve(ok);
    expect(await first).toEqual(ok);
    await vi.advanceTimersByTimeAsync(300);
    expect(await second).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('bounds timer allocations while coalesced waiters wait on a slow cold read', async () => {
    const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const inner = vi.fn(() => deferred.promise);
    const sso = memoizeSsoAuthority(inner);
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const first = sso(request);
    const waiters = Array.from({ length: 5 }, () => sso(request));
    await vi.advanceTimersByTimeAsync(12_000);
    // Fixed 5 ms polling would allocate ~2,400 timers per waiter (~14,400 total); bounded
    // exponential backoff stays well under this bound.
    expect(timeoutSpy.mock.calls.length).toBeLessThan(600);
    timeoutSpy.mockRestore();
    deferred.resolve(ok);
    expect(await first).toEqual(ok);
    await vi.advanceTimersByTimeAsync(300);
    for (const waiter of waiters) expect(await waiter).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('lets exactly one waiter take over after the owner is cancelled', async () => {
    const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
    const inner = vi.fn(() => {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request);
    expect(intervalSpy).toHaveBeenCalledTimes(1);
    const heartbeat = intervalSpy.mock.results[0]!.value;
    const waiters = [sso(request), sso(request), sso(request)];
    expect(inner).toHaveBeenCalledTimes(1);
    // Simulate workerd cancelling the owner request: its heartbeat timer stops without running
    // the owner's `finally`, leaving the slot unsettled.
    clearInterval(heartbeat);
    intervalSpy.mockRestore();
    // Waiters detect abandonment after INFLIGHT_ABANDONED_MS instead of waiting the full 18 s TTL,
    // evict the dead slot, and issue exactly one replacement upstream read.
    await vi.advanceTimersByTimeAsync(1_500);
    expect(inner).toHaveBeenCalledTimes(2);
    pending[1]?.resolve(ok);
    pending[0]?.resolve(ok);
    expect(await owner).toEqual(ok);
    await vi.advanceTimersByTimeAsync(300);
    for (const waiter of waiters) expect(await waiter).toEqual(ok);
  });

  it('returns retry without calling upstream when the caller signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const inner = vi.fn(async () => ok);
    const sso = memoizeSsoAuthority(inner);
    expect(await sso(request, { signal: controller.signal, timeoutMs: 500 })).toEqual(retry);
    expect(inner).not.toHaveBeenCalled();
  });

  it('does not publish a shared slot for a timeout-bounded read', async () => {
    const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
    const inner = vi.fn((_request: UtsSsoResolveRequest, _options?: { timeoutMs?: number }) => {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const sso = memoizeSsoAuthority(inner);
    const bounded = sso(request, { timeoutMs: 500 });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(inner.mock.calls[0]?.[1]).toEqual({ timeoutMs: 500 });
    const owner = sso(request);
    const waiter = sso(request);
    expect(inner).toHaveBeenCalledTimes(2);
    expect(inner.mock.calls[1]).toEqual([request]);
    pending[1]?.resolve(ok);
    expect(await owner).toEqual(ok);
    await vi.advanceTimersByTimeAsync(10);
    expect(await waiter).toEqual(ok);
    pending[0]?.resolve(retry);
    expect(await bounded).toEqual(retry);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('aborts a polling caller without deleting or replacing the owner slot', async () => {
    const ownerDeferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const inner = vi.fn(() => ownerDeferred.promise);
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request);
    const controller = new AbortController();
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const cancelled = sso(request, { signal: controller.signal, timeoutMs: 500 });
    expect(inner).toHaveBeenCalledTimes(1);
    controller.abort();
    expect(await cancelled).toEqual(retry);
    expect(clearTimeoutSpy).toHaveBeenCalled();
    clearTimeoutSpy.mockRestore();
    const waiter = sso(request);
    expect(inner).toHaveBeenCalledTimes(1);
    ownerDeferred.resolve(ok);
    expect(await owner).toEqual(ok);
    await vi.advanceTimersByTimeAsync(300);
    expect(await waiter).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent timeout-bounded reads for the same key into one upstream call', async () => {
    const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const inner = vi.fn(
      (_request: UtsSsoResolveRequest, _options?: { signal?: AbortSignal; timeoutMs?: number }) =>
        deferred.promise
    );
    const sso = memoizeSsoAuthority(inner);
    const first = sso(request, { timeoutMs: 500 });
    const second = sso(request, { timeoutMs: 500 });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(inner.mock.calls[0]?.[1]).toEqual({ timeoutMs: 500 });
    deferred.resolve(ok);
    expect(await first).toEqual(ok);
    await vi.advanceTimersByTimeAsync(10);
    expect(await second).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('does not let a restricted owner block or cancel a full-budget caller', async () => {
    const fullDeferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const inner = vi.fn(
      (_request: UtsSsoResolveRequest, options?: { signal?: AbortSignal; timeoutMs?: number }) => {
        if (options?.signal !== undefined) {
          return new Promise<UtsSsoResolveResponse>((_resolve, reject) => {
            options.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
              once: true,
            });
          });
        }
        return fullDeferred.promise;
      }
    );
    const sso = memoizeSsoAuthority(inner);
    const controller = new AbortController();
    const restricted = sso(request, { signal: controller.signal, timeoutMs: 500 });
    const full = sso(request);
    expect(inner).toHaveBeenCalledTimes(2);
    expect(inner.mock.calls[1]).toEqual([request]);
    controller.abort();
    await expect(restricted).rejects.toBeDefined();
    fullDeferred.resolve(ok);
    expect(await full).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('rejects waiters with TimeoutError when a restricted owner times out without duplicate calls', async () => {
    const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
    const inner = vi.fn(
      (_request: UtsSsoResolveRequest, options?: { signal?: AbortSignal; timeoutMs?: number }) => {
        const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
        pending.push(deferred);
        options?.signal?.addEventListener('abort', () => deferred.reject(options.signal?.reason), {
          once: true,
        });
        return deferred.promise;
      }
    );
    const sso = memoizeSsoAuthority(inner);
    const controller = new AbortController();
    const owner = sso(request, { signal: controller.signal, timeoutMs: 500 });
    const waiter = sso(request, { timeoutMs: 500 });
    expect(inner).toHaveBeenCalledTimes(1);
    const waiterRejection = expect(waiter).rejects.toMatchObject({ name: 'TimeoutError' });
    const timeout = new Error('timed out');
    timeout.name = 'TimeoutError';
    controller.abort(timeout);
    await expect(owner).rejects.toBe(timeout);
    await vi.advanceTimersByTimeAsync(20);
    await waiterRejection;
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('rejects waiters with TimeoutError when a timeout-bounded owner fails with TimeoutError', async () => {
    const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
    const inner = vi.fn(() => {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request, { timeoutMs: 500 });
    const waiter = sso(request, { timeoutMs: 1_000 });
    expect(inner).toHaveBeenCalledTimes(1);
    const waiterRejection = expect(waiter).rejects.toMatchObject({ name: 'TimeoutError' });
    const timeout = new Error('timed out');
    timeout.name = 'TimeoutError';
    pending[0]?.reject(timeout);
    await expect(owner).rejects.toBe(timeout);
    await vi.advanceTimersByTimeAsync(20);
    await waiterRejection;
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('does not duplicate upstream reads when a timeout-bounded owner stalls past its budget', async () => {
    const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
    const inner = vi.fn(() => {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request, { timeoutMs: 500 });
    const waiter = sso(request, { timeoutMs: 2_000 });
    expect(inner).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(600);
    expect(await waiter).toEqual(retry);
    expect(inner).toHaveBeenCalledTimes(1);
    pending[0]?.resolve(ok);
    expect(await owner).toEqual(ok);
  });

  it('evicts an abandoned restricted slot once the owner heartbeat stops so later reads recover', async () => {
    const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
    const inner = vi.fn(() => {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const sso = memoizeSsoAuthority(inner);
    const stalled = sso(request, { timeoutMs: 500 });
    expect(inner).toHaveBeenCalledTimes(1);
    const earlyWaiter = sso(request, { timeoutMs: 400 });
    await vi.advanceTimersByTimeAsync(400);
    expect(await earlyWaiter).toEqual(retry);
    expect(inner).toHaveBeenCalledTimes(1);

    // Advance past the abandonment threshold (the last heartbeat was at 400ms), well before
    // the maximum in-flight TTL.
    await vi.advanceTimersByTimeAsync(1_001);
    const recovery = sso(request, { timeoutMs: 500 });
    expect(inner).toHaveBeenCalledTimes(2);
    pending[1]?.resolve(ok);
    expect(await recovery).toEqual(ok);
    pending[0]?.resolve(ok);
    expect(await stalled).toEqual(ok);
  });

  it('lets a restricted caller take over an abandoned short-budget owner slot', async () => {
    const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
    const inner = vi.fn(() => {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request, { timeoutMs: 500 });
    expect(intervalSpy).toHaveBeenCalledTimes(1);
    const heartbeat = intervalSpy.mock.results[0]!.value;
    // Simulate workerd cancelling the short-budget owner: its heartbeat timer stops without
    // running `finally`/`onAbort`, leaving the restricted slot unsettled past its own TTL.
    clearInterval(heartbeat);
    intervalSpy.mockRestore();
    await vi.advanceTimersByTimeAsync(1_000);
    const first = sso(request, { timeoutMs: 500 });
    const second = sso(request, { timeoutMs: 500 });
    expect(inner).toHaveBeenCalledTimes(2);
    pending[1]?.resolve(ok);
    expect(await first).toEqual(ok);
    await vi.advanceTimersByTimeAsync(10);
    expect(await second).toEqual(ok);
    pending[0]?.resolve(ok);
    expect(await owner).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('passes immediate restricted options through unchanged even when the clock ticks', async () => {
    const optionsSeen: Array<{ signal?: AbortSignal; timeoutMs?: number } | undefined> = [];
    const inner = vi.fn(
      async (
        _request: UtsSsoResolveRequest,
        options?: { signal?: AbortSignal; timeoutMs?: number }
      ) => {
        optionsSeen.push(options);
        return ok;
      }
    );
    const sso = memoizeSsoAuthority(inner);
    const options = { timeoutMs: 500 };
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValueOnce(1_000);
    nowSpy.mockReturnValue(1_001);
    try {
      expect(await sso(request, options)).toEqual(ok);
    } finally {
      nowSpy.mockRestore();
    }
    expect(optionsSeen).toHaveLength(1);
    expect(optionsSeen[0]).toBe(options);
  });

  it('lets one restricted waiter take over after a non-timeout abort and clamps its budget', async () => {
    const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
    const optionsSeen: Array<{ signal?: AbortSignal; timeoutMs?: number } | undefined> = [];
    const inner = vi.fn(
      (_request: UtsSsoResolveRequest, options?: { signal?: AbortSignal; timeoutMs?: number }) => {
        optionsSeen.push(options);
        const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
        pending.push(deferred);
        options?.signal?.addEventListener('abort', () => deferred.reject(options.signal?.reason), {
          once: true,
        });
        return deferred.promise;
      }
    );
    const sso = memoizeSsoAuthority(inner);
    const controller = new AbortController();
    const owner = sso(request, { signal: controller.signal, timeoutMs: 500 });
    const first = sso(request, { timeoutMs: 500 });
    const second = sso(request, { timeoutMs: 500 });
    expect(inner).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10);
    const reason = new Error('caller cancelled');
    controller.abort(reason);
    await expect(owner).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(10);
    expect(inner).toHaveBeenCalledTimes(2);
    expect(optionsSeen[1]?.timeoutMs).toBeGreaterThan(0);
    expect(optionsSeen[1]?.timeoutMs).toBeLessThanOrEqual(490);
    pending[1]?.resolve(ok);
    await vi.advanceTimersByTimeAsync(300);
    expect(await first).toEqual(ok);
    expect(await second).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('coalesces restricted replacements after a full-budget slot fails', async () => {
    const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
    const inner = vi.fn(() => {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request);
    const first = sso(request, { timeoutMs: 500 });
    const second = sso(request, { timeoutMs: 500 });
    expect(inner).toHaveBeenCalledTimes(1);
    const failure = new Error('upstream failed');
    pending[0]?.reject(failure);
    await expect(owner).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(20);
    expect(inner).toHaveBeenCalledTimes(2);
    pending[1]?.resolve(ok);
    await vi.advanceTimersByTimeAsync(300);
    expect(await first).toEqual(ok);
    expect(await second).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('does not let a slower older read overwrite a newer policy answer after takeover', async () => {
    const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
    const inner = vi.fn(() => {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const sso = memoizeSsoAuthority(inner);
    const older = sso(request);
    // Advance past the 18 s in-flight slot TTL so a second caller takes over with a fresh read.
    vi.setSystemTime(Date.now() + 18_500);
    const newer = sso(request);
    expect(inner).toHaveBeenCalledTimes(2);
    const updated: UtsSsoResolveResponse = { ...ok, enforcement: 'optional' };
    pending[1]?.resolve(updated);
    expect(await newer).toEqual(updated);
    pending[0]?.resolve(ok);
    expect(await older).toEqual(ok);
    // The stale answer finished last and retained nothing: the next request asks again and
    // sees the newer policy, never the stale answer.
    const again = sso(request);
    expect(inner).toHaveBeenCalledTimes(3);
    pending[2]?.resolve(updated);
    expect(await again).toEqual(updated);
  });
});

/**
 * The per-isolate organization memo the single-organization checks read (FIX-01): no answer
 * is retained across requests, no absence is cached, and a list request is passed through.
 */

const ACCOUNT = 'dev:uts-local';
const ORGS = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const orgRequest: UtsOrgsListRequest = { appUserId: ACCOUNT, appOrganizationId: ORGS };
const member: UtsOrgsListResponse = {
  outcome: 'ok',
  organizations: [{ id: ORGS, name: 'Acme', role: 'owner', ssoEnforcement: 'required' }],
};
const emptyList: UtsOrgsListResponse = { outcome: 'ok', organizations: [] };
const down: UtsOrgsListResponse = { outcome: 'retry' };

describe('memoizeOrgsDirectory', () => {
  it('retains no answer across requests, so a role change takes effect at once', async () => {
    const downgraded: UtsOrgsListResponse = {
      outcome: 'ok',
      organizations: [{ id: ORGS, name: 'Acme', role: 'member', ssoEnforcement: 'required' }],
    };
    let current = member;
    const inner = vi.fn(async () => current);
    const orgs = memoizeOrgsDirectory(inner);
    expect(await orgs(orgRequest)).toEqual(member);
    expect(await orgs(orgRequest)).toEqual(member);
    expect(inner).toHaveBeenCalledTimes(2);
    current = downgraded;
    expect(await orgs(orgRequest)).toEqual(downgraded);
    expect(inner).toHaveBeenCalledTimes(3);
  });

  it('serves no answer at all after a failed read, however recent the success', async () => {
    let failing = false;
    const inner = vi.fn(async () => (failing ? down : member));
    const orgs = memoizeOrgsDirectory(inner);
    expect(await orgs(orgRequest)).toEqual(member);
    failing = true;
    vi.setSystemTime(Date.now() + 31_000);
    // No stale grace: a membership is not served past its half minute, so the caller refuses.
    expect(await orgs(orgRequest)).toEqual(down);
    expect(await orgs(orgRequest)).toEqual(down);
    expect(inner).toHaveBeenCalledTimes(3);
  });

  it('never caches an absence, an empty list or a failure', async () => {
    for (const answer of [emptyList, down]) {
      const inner = vi.fn(async () => answer);
      const orgs = memoizeOrgsDirectory(inner);
      expect(await orgs(orgRequest)).toEqual(answer);
      expect(await orgs(orgRequest)).toEqual(answer);
      // A member added after an empty answer works at once, and an outage is re-asked at once.
      expect(inner).toHaveBeenCalledTimes(2);
    }
  });

  it('coalesces concurrent reads for the same key into one upstream call', async () => {
    const deferred = Promise.withResolvers<UtsOrgsListResponse>();
    const inner = vi.fn(() => deferred.promise);
    const orgs = memoizeOrgsDirectory(inner);
    const first = orgs(orgRequest);
    const second = orgs({ appUserId: ACCOUNT, appOrganizationId: ORGS.toUpperCase() });
    expect(inner).toHaveBeenCalledTimes(1);
    deferred.resolve(member);
    expect(await first).toEqual(member);
    await vi.advanceTimersByTimeAsync(10);
    expect(await second).toEqual(member);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('keeps coalesced waiters attached through a 12-second cold delayed success', async () => {
    const deferred = Promise.withResolvers<UtsOrgsListResponse>();
    const inner = vi.fn(() => deferred.promise);
    const orgs = memoizeOrgsDirectory(inner);
    const first = orgs(orgRequest);
    const second = orgs(orgRequest);
    expect(inner).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(12_000);
    deferred.resolve(member);
    expect(await first).toEqual(member);
    await vi.advanceTimersByTimeAsync(300);
    expect(await second).toEqual(member);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('returns retry to a coalesced waiter once the in-flight deadline expires', async () => {
    const deferred = Promise.withResolvers<UtsOrgsListResponse>();
    const inner = vi.fn(() => deferred.promise);
    const orgs = memoizeOrgsDirectory(inner);
    const first = orgs(orgRequest);
    const second = orgs(orgRequest);
    expect(inner).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(18_000);
    expect(await second).toEqual(down);
    deferred.resolve(member);
    expect(await first).toEqual(member);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('returns retry instead of overwriting a live replacement read during takeover contention', async () => {
    const pending: PromiseWithResolvers<UtsOrgsListResponse>[] = [];
    const inner = vi.fn(() => {
      const deferred = Promise.withResolvers<UtsOrgsListResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const orgs = memoizeOrgsDirectory(inner);
    const first = orgs(orgRequest);
    expect(inner).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    const second = orgs(orgRequest);
    await vi.advanceTimersByTimeAsync(1_002);
    const third = orgs(orgRequest);
    expect(inner).toHaveBeenCalledTimes(1);
    // At 18 s, the first slot's TTL expires: `second` takes over with one replacement read, and
    // `third` joins that replacement instead of issuing a third upstream read.
    await vi.advanceTimersByTimeAsync(12_005);
    expect(inner).toHaveBeenCalledTimes(2);
    // Once `third`'s own caller deadline expires while the replacement is still in flight,
    // `third` receives retry without overwriting `second`'s active slot.
    await vi.advanceTimersByTimeAsync(6_005);
    expect(await third).toEqual(down);
    expect(inner).toHaveBeenCalledTimes(2);
    pending[1]?.resolve(member);
    expect(await second).toEqual(member);
    pending[0]?.resolve(emptyList);
    expect(await first).toEqual(emptyList);
  });

  it('passes concurrent unscoped list requests through without coalescing', async () => {
    const deferreds = [
      Promise.withResolvers<UtsOrgsListResponse>(),
      Promise.withResolvers<UtsOrgsListResponse>(),
    ];
    let index = 0;
    const inner = vi.fn(() => deferreds[index++]!.promise);
    const orgs = memoizeOrgsDirectory(inner);
    const list: UtsOrgsListRequest = { appUserId: ACCOUNT };
    const first = orgs(list);
    const second = orgs(list);
    expect(inner).toHaveBeenCalledTimes(2);
    deferreds[0]?.resolve(member);
    deferreds[1]?.resolve(emptyList);
    expect(await first).toEqual(member);
    expect(await second).toEqual(emptyList);
  });

  it('passes a list request through, so the picker never offers a stale list', async () => {
    const inner = vi.fn(async () => member);
    const orgs = memoizeOrgsDirectory(inner);
    const list: UtsOrgsListRequest = { appUserId: ACCOUNT };
    expect(await orgs(list)).toEqual(member);
    expect(await orgs(list)).toEqual(member);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('retains none of many answers across requests', async () => {
    const inner = vi.fn(async () => member);
    const orgs = memoizeOrgsDirectory(inner);
    for (let index = 0; index < 1025; index += 1)
      await orgs({ appUserId: `account-${index}`, appOrganizationId: ORGS });
    const reads = inner.mock.calls.length;
    await orgs({ appUserId: 'account-0', appOrganizationId: ORGS });
    await orgs({ appUserId: 'account-1024', appOrganizationId: ORGS });
    expect(inner.mock.calls.length).toBe(reads + 2);
  });
  it('does not let a slower older read overwrite a role downgrade', async () => {
    const pending: PromiseWithResolvers<UtsOrgsListResponse>[] = [];
    const inner = vi.fn(() => {
      const deferred = Promise.withResolvers<UtsOrgsListResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const orgs = memoizeOrgsDirectory(inner);
    const older = orgs(orgRequest);
    // Advance past the 18 s in-flight slot TTL so a second caller takes over with a fresh read.
    vi.setSystemTime(Date.now() + 18_500);
    const newer = orgs(orgRequest);
    expect(inner).toHaveBeenCalledTimes(2);
    const downgraded: UtsOrgsListResponse = {
      outcome: 'ok',
      organizations: [{ id: ORGS, name: 'Acme', role: 'member', ssoEnforcement: 'required' }],
    };
    pending[1]?.resolve(downgraded);
    expect(await newer).toEqual(downgraded);
    pending[0]?.resolve(member);
    expect(await older).toEqual(member);
    // Nothing was retained: the next request asks again and sees the downgrade.
    const again = orgs(orgRequest);
    expect(inner).toHaveBeenCalledTimes(3);
    pending[2]?.resolve(downgraded);
    expect(await again).toEqual(downgraded);
  });

  it('does not resurrect a membership removed by a newer read', async () => {
    const pending: PromiseWithResolvers<UtsOrgsListResponse>[] = [];
    const inner = vi.fn(() => {
      const deferred = Promise.withResolvers<UtsOrgsListResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const orgs = memoizeOrgsDirectory(inner);
    const older = orgs(orgRequest);
    // Advance past the 18 s in-flight slot TTL so a second caller takes over with a fresh read.
    vi.setSystemTime(Date.now() + 18_500);
    const newer = orgs(orgRequest);
    expect(inner).toHaveBeenCalledTimes(2);
    pending[1]?.resolve(emptyList);
    expect(await newer).toEqual(emptyList);
    pending[0]?.resolve(member);
    expect(await older).toEqual(member);
    // The removal stands: the next request asks again instead of serving the stale member.
    const again = orgs(orgRequest);
    expect(inner).toHaveBeenCalledTimes(3);
    pending[2]?.resolve(emptyList);
    expect(await again).toEqual(emptyList);
  });
});
