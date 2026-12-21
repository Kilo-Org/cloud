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
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const flushMicrotasks = async () => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
};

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
    let settled = false;
    void second.then(() => {
      settled = true;
    });
    deferred.resolve(ok);
    expect(await first).toEqual(ok);
    await flushMicrotasks();
    expect(settled).toBe(true);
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
    let settled = false;
    void second.then(() => {
      settled = true;
    });
    deferred.resolve(ok);
    expect(await first).toEqual(ok);
    await flushMicrotasks();
    expect(settled).toBe(true);
    expect(await second).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('wakes a coalesced waiter immediately when the owner settles, without advancing timers', async () => {
    const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const inner = vi.fn(() => deferred.promise);
    const sso = memoizeSsoAuthority(inner);
    const first = sso(request);
    const second = sso(request);
    let settled = false;
    void second.then(() => {
      settled = true;
    });
    deferred.resolve(ok);
    expect(await first).toEqual(ok);
    await flushMicrotasks();
    expect(settled).toBe(true);
    expect(await second).toEqual(ok);
    expect(vi.getTimerCount()).toBe(0);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('keeps timer allocations bounded while a waiter waits on a slow healthy owner', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      const inner = vi.fn(() => deferred.promise);
      const sso = memoizeSsoAuthority(inner);
      const first = sso(request);
      const second = sso(request);
      await vi.advanceTimersByTimeAsync(12_000);
      // Event-driven waiting with one liveness timer per stale window, not a 5 ms poll (~2,400).
      expect(setTimeoutSpy.mock.calls.length).toBeLessThan(100);
      expect(inner).toHaveBeenCalledTimes(1);
      let settled = false;
      void second.then(() => {
        settled = true;
      });
      deferred.resolve(ok);
      expect(await first).toEqual(ok);
      await flushMicrotasks();
      expect(settled).toBe(true);
      expect(await second).toEqual(ok);
      expect(vi.getTimerCount()).toBe(0);
      expect(inner).toHaveBeenCalledTimes(1);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it('polls plain data instead of settling a cross-request promise in a Worker runtime', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const inner = vi.fn(() => deferred.promise);
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request);
    const waiter = sso(request);
    let settled = false;
    void waiter.then(() => {
      settled = true;
    });
    deferred.resolve(ok);
    expect(await owner).toEqual(ok);
    await flushMicrotasks();
    // The waiter only observes the answer from its own timer in its own request context.
    expect(settled).toBe(false);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(250);
    expect(settled).toBe(true);
    expect(await waiter).toEqual(ok);
    expect(vi.getTimerCount()).toBe(0);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('polls plain data in a Worker isolate without the navigator global', async () => {
    vi.stubGlobal('navigator', undefined);
    vi.stubGlobal('WebSocketPair', class {});
    const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const inner = vi.fn(() => deferred.promise);
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request);
    const waiter = sso(request);
    let settled = false;
    void waiter.then(() => {
      settled = true;
    });
    deferred.resolve(ok);
    expect(await owner).toEqual(ok);
    await flushMicrotasks();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    expect(settled).toBe(true);
    expect(await waiter).toEqual(ok);
    expect(vi.getTimerCount()).toBe(0);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('uses callbacks when the WebSocketPair global is present but undefined', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Node.js/24' });
    vi.stubGlobal('WebSocketPair', undefined);
    const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const inner = vi.fn(() => deferred.promise);
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request);
    const waiter = sso(request);
    let settled = false;
    void waiter.then(() => {
      settled = true;
    });
    deferred.resolve(ok);
    expect(await owner).toEqual(ok);
    await flushMicrotasks();
    expect(settled).toBe(true);
    expect(await waiter).toEqual(ok);
    expect(vi.getTimerCount()).toBe(0);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('polls plain data when navigator is null or its user agent is unreadable', async () => {
    vi.stubGlobal('WebSocketPair', undefined);
    vi.stubGlobal('navigator', null);
    const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const inner = vi.fn(() => deferred.promise);
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request);
    const waiter = sso(request);
    let settled = false;
    void waiter.then(() => {
      settled = true;
    });
    deferred.resolve(ok);
    expect(await owner).toEqual(ok);
    await flushMicrotasks();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    expect(settled).toBe(true);
    expect(await waiter).toEqual(ok);
    expect(vi.getTimerCount()).toBe(0);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('polls plain data when the navigator user agent getter throws', async () => {
    vi.stubGlobal('WebSocketPair', undefined);
    vi.stubGlobal('navigator', {
      get userAgent(): string {
        throw new Error('unreadable');
      },
    });
    const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const inner = vi.fn(() => deferred.promise);
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request);
    const waiter = sso(request);
    let settled = false;
    void waiter.then(() => {
      settled = true;
    });
    deferred.resolve(ok);
    expect(await owner).toEqual(ok);
    await flushMicrotasks();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    expect(settled).toBe(true);
    expect(await waiter).toEqual(ok);
    expect(vi.getTimerCount()).toBe(0);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('polls plain data when the Workers runtime is detected by its WebSocketPair global', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Node.js/24' });
    vi.stubGlobal('WebSocketPair', class {});
    const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const inner = vi.fn(() => deferred.promise);
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request);
    const waiter = sso(request);
    let settled = false;
    void waiter.then(() => {
      settled = true;
    });
    deferred.resolve(ok);
    expect(await owner).toEqual(ok);
    await flushMicrotasks();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    expect(settled).toBe(true);
    expect(await waiter).toEqual(ok);
    expect(vi.getTimerCount()).toBe(0);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('bounds a Worker waiter’s timer allocations while the owner keeps heartbeating', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      const inner = vi.fn(() => deferred.promise);
      const sso = memoizeSsoAuthority(inner);
      const first = sso(request);
      const second = sso(request);
      await vi.advanceTimersByTimeAsync(12_000);
      // Backoff polling, not a 5 ms poll (~2,400 timers), and no cross-request heartbeat signal.
      expect(setTimeoutSpy.mock.calls.length).toBeLessThan(100);
      expect(inner).toHaveBeenCalledTimes(1);
      deferred.resolve(ok);
      expect(await first).toEqual(ok);
      await vi.advanceTimersByTimeAsync(250);
      expect(await second).toEqual(ok);
      expect(vi.getTimerCount()).toBe(0);
      expect(inner).toHaveBeenCalledTimes(1);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it('lets a Worker waiter take over once a cancelled owner stops heartbeating', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    const setIntervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((() => 0) as unknown as typeof setInterval);
    try {
      const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
      const inner = vi.fn(() => {
        const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
        pending.push(deferred);
        return deferred.promise;
      });
      const sso = memoizeSsoAuthority(inner);
      const owner = sso(request);
      const waiter = sso(request);
      // The lazy heartbeat made one stamp at 250 ms, then the mocked interval never ticks again.
      await vi.advanceTimersByTimeAsync(1_300);
      expect(inner).toHaveBeenCalledTimes(2);
      pending[1]?.resolve(ok);
      expect(await waiter).toEqual(ok);
      expect(vi.getTimerCount()).toBe(0);
      pending[0]?.resolve(retry);
      expect(await owner).toEqual(retry);
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it('makes a Worker waiter notice a reset on its next poll', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
    const inner = vi.fn(() => {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request);
    const waiter = sso(request);
    resetSsoAuthorityCache();
    await flushMicrotasks();
    expect(inner).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(inner).toHaveBeenCalledTimes(2);
    pending[1]?.resolve(ok);
    expect(await waiter).toEqual(ok);
    pending[0]?.resolve(retry);
    expect(await owner).toEqual(retry);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('wakes waiters on rejection and lets exactly one of them take over', async () => {
    const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
    const inner = vi.fn(() => {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request);
    const firstWaiter = sso(request);
    const secondWaiter = sso(request);
    expect(inner).toHaveBeenCalledTimes(1);
    let firstSettled = false;
    let secondSettled = false;
    void firstWaiter.then(() => {
      firstSettled = true;
    });
    void secondWaiter.then(() => {
      secondSettled = true;
    });
    pending[0]?.reject(new Error('upstream down'));
    await expect(owner).rejects.toThrow('upstream down');
    await flushMicrotasks();
    expect(inner).toHaveBeenCalledTimes(2);
    expect(firstSettled).toBe(false);
    expect(secondSettled).toBe(false);
    pending[1]?.resolve(ok);
    await flushMicrotasks();
    expect(firstSettled).toBe(true);
    expect(secondSettled).toBe(true);
    expect(await firstWaiter).toEqual(ok);
    expect(await secondWaiter).toEqual(ok);
    expect(vi.getTimerCount()).toBe(0);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('wakes waiters on reset so they start a fresh read immediately', async () => {
    const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
    const inner = vi.fn(() => {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request);
    const waiter = sso(request);
    resetSsoAuthorityCache();
    await flushMicrotasks();
    expect(inner).toHaveBeenCalledTimes(2);
    pending[1]?.resolve(ok);
    expect(await waiter).toEqual(ok);
    pending[0]?.resolve(retry);
    expect(await owner).toEqual(retry);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not serve a pre-reset owner response to a waiter woken by reset', async () => {
    const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
    const inner = vi.fn(() => {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      pending.push(deferred);
      return deferred.promise;
    });
    const sso = memoizeSsoAuthority(inner);
    const owner = sso(request);
    const waiter = sso(request);
    // The old owner settles before the reset-woken waiter resumes: the waiter must still take
    // the fresh read instead of receiving the stale pre-reset response.
    pending[0]?.resolve(retry);
    resetSsoAuthorityCache();
    await flushMicrotasks();
    expect(inner).toHaveBeenCalledTimes(2);
    pending[1]?.resolve(ok);
    expect(await waiter).toEqual(ok);
    expect(await owner).toEqual(retry);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start a heartbeat timer for an uncontended read', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    try {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      const inner = vi.fn(() => deferred.promise);
      const sso = memoizeSsoAuthority(inner);
      const owner = sso(request);
      expect(inner).toHaveBeenCalledTimes(1);
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      deferred.resolve(ok);
      expect(await owner).toEqual(ok);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it('wakes a waiter immediately when its in-flight slot is evicted at the size cap', async () => {
    const firstDeferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const replacementDeferred = Promise.withResolvers<UtsSsoResolveResponse>();
    const blocked = Promise.withResolvers<UtsSsoResolveResponse>();
    let targetCalls = 0;
    const inner = vi.fn((candidate: UtsSsoResolveRequest) => {
      if (candidate.kind === 'connection' && candidate.workosConnectionId === 'conn_0') {
        targetCalls += 1;
        return targetCalls === 1 ? firstDeferred.promise : replacementDeferred.promise;
      }
      return blocked.promise;
    });
    const sso = memoizeSsoAuthority(inner);
    const target: UtsSsoResolveRequest = { kind: 'connection', workosConnectionId: 'conn_0' };
    const owner = sso(target);
    const waiter = sso(target);
    await flushMicrotasks();
    expect(targetCalls).toBe(1);
    for (let index = 1; index <= 2048; index += 1) {
      void sso({ kind: 'connection', workosConnectionId: `conn_${index}` });
    }
    await flushMicrotasks();
    expect(targetCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(250);
    expect(vi.getTimerCount()).toBe(0);
    replacementDeferred.resolve(ok);
    expect(await waiter).toEqual(ok);
    firstDeferred.resolve(retry);
    expect(await owner).toEqual(retry);
    expect(vi.getTimerCount()).toBe(0);
    resetSsoAuthorityCache();
  });

  it('lets a waiter take over when the owner stops heartbeating', async () => {
    const setIntervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((() => 0) as unknown as typeof setInterval);
    try {
      const pending: PromiseWithResolvers<UtsSsoResolveResponse>[] = [];
      const inner = vi.fn(() => {
        const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
        pending.push(deferred);
        return deferred.promise;
      });
      const sso = memoizeSsoAuthority(inner);
      const owner = sso(request);
      const waiter = sso(request);
      // The owner's heartbeat never fires, as when its request was cancelled mid-flight.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(inner).toHaveBeenCalledTimes(2);
      pending[1]?.resolve(ok);
      expect(await waiter).toEqual(ok);
      expect(vi.getTimerCount()).toBe(0);
      pending[0]?.resolve(retry);
      expect(await owner).toEqual(retry);
    } finally {
      setIntervalSpy.mockRestore();
    }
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
    let settled = false;
    void second.then(() => {
      settled = true;
    });
    deferred.resolve(member);
    expect(await first).toEqual(member);
    await flushMicrotasks();
    expect(settled).toBe(true);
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
    let settled = false;
    void second.then(() => {
      settled = true;
    });
    deferred.resolve(member);
    expect(await first).toEqual(member);
    await flushMicrotasks();
    expect(settled).toBe(true);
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
