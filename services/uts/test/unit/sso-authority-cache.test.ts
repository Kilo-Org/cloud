import type { UtsSsoResolveRequest, UtsSsoResolveResponse } from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoizeSsoAuthority, resetSsoAuthorityCache } from '../../src/sso-authority/cache';

/**
 * The per-isolate SSO authority memo: one answer per organization per minute, an absence per
 * fifteen seconds, and the last definite answer for five minutes after a failed read. Beyond that
 * a gated action must refuse, never fail open.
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
});
afterEach(() => vi.useRealTimers());

describe('memoizeSsoAuthority', () => {
  it('refuses a first read that failed, and does not cache the failure', async () => {
    const inner = vi.fn(async () => retry);
    const sso = memoizeSsoAuthority(inner);
    expect(await sso(request)).toEqual(retry);
    // A failure is never an absence: the caller refuses, and the next request asks again.
    expect(await sso(request)).toEqual(retry);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('serves a stale answer for 300 seconds after a failed read, then refuses', async () => {
    let failing = false;
    const inner = vi.fn(async () => (failing ? retry : ok));
    const sso = memoizeSsoAuthority(inner);
    expect(await sso(request)).toEqual(ok);
    failing = true;
    // Past the 60 second positive TTL, so the read runs again and fails.
    vi.setSystemTime(Date.now() + 61_000);
    expect(await sso(request)).toEqual(ok);
    // Still inside the five minute grace: the last definite answer serves.
    vi.setSystemTime(Date.now() + 200_000);
    expect(await sso(request)).toEqual(ok);
    // Beyond the grace the failed read is the answer: every gated caller refuses.
    vi.setSystemTime(Date.now() + 300_000);
    expect(await sso(request)).toEqual(retry);
  });

  it('serves one answer per key per minute without a second call', async () => {
    const inner = vi.fn(async () => ok);
    const sso = memoizeSsoAuthority(inner);
    expect(await sso(request)).toEqual(ok);
    expect(await sso(request)).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 61_000);
    expect(await sso(request)).toEqual(ok);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('never extends an expired absence when the next read fails', async () => {
    const notFound: UtsSsoResolveResponse = { outcome: 'not_found' };
    let failing = false;
    const inner = vi.fn(async () => (failing ? retry : notFound));
    const sso = memoizeSsoAuthority(inner);
    expect(await sso(request)).toEqual(notFound);
    failing = true;
    // Past the fifteen second absence TTL the read runs again; its failure is the answer. The
    // stale-absence grace a success gets must never keep gating an organization as absent.
    vi.setSystemTime(Date.now() + 16_000);
    expect(await sso(request)).toEqual(retry);
    expect(await sso(request)).toEqual(retry);
    expect(inner).toHaveBeenCalledTimes(3);
  });

  it('keeps at most 1024 answers, evicting the oldest', async () => {
    const inner = vi.fn(async () => ok);
    const sso = memoizeSsoAuthority(inner);
    for (let index = 0; index < 1025; index += 1)
      await sso({ kind: 'connection', workosConnectionId: `conn_${index}` });
    const reads = inner.mock.calls.length;
    // The first answer was evicted, so it is read again; the newest still serves.
    await sso({ kind: 'connection', workosConnectionId: 'conn_0' });
    expect(inner.mock.calls.length).toBe(reads + 1);
    await sso({ kind: 'connection', workosConnectionId: 'conn_1024' });
    expect(inner.mock.calls.length).toBe(reads + 1);
  });
});
