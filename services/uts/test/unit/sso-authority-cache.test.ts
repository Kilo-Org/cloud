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
 * The per-isolate SSO authority memo: one answer per organization per minute, an absence per
 * fifteen seconds, and a failed read is the answer unless a hint opted into a stale grace. A
 * gated action must refuse, never fail open.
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

describe('memoizeSsoAuthority', () => {
  it('refuses a first read that failed, and does not cache the failure', async () => {
    const inner = vi.fn(async () => retry);
    const sso = memoizeSsoAuthority(inner);
    expect(await sso(request)).toEqual(retry);
    // A failure is never an absence: the caller refuses, and the next request asks again.
    expect(await sso(request)).toEqual(retry);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('serves a stale answer inside the grace a hint opts into, then refuses', async () => {
    let failing = false;
    const inner = vi.fn(async () => (failing ? retry : ok));
    const sso = memoizeSsoAuthority(inner, { staleGraceMs: 300_000 });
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

  it('never serves an expired answer on a failed read without a stale grace', async () => {
    let failing = false;
    const inner = vi.fn(async () => (failing ? retry : ok));
    // The default is strict: every authorization decision sees the failed read itself.
    const sso = memoizeSsoAuthority(inner);
    expect(await sso(request)).toEqual(ok);
    failing = true;
    vi.setSystemTime(Date.now() + 61_000);
    expect(await sso(request)).toEqual(retry);
    expect(await sso(request)).toEqual(retry);
    expect(inner).toHaveBeenCalledTimes(3);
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

/**
 * The per-isolate organization memo the single-organization checks read: one answer per account
 * and organization for thirty seconds, no stale answer at all, no absence cached, one call at a
 * time per key, and a list request passed through.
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
  it('serves one answer per account and organization for thirty seconds', async () => {
    const inner = vi.fn(async () => member);
    const orgs = memoizeOrgsDirectory(inner);
    expect(await orgs(orgRequest)).toEqual(member);
    expect(await orgs(orgRequest)).toEqual(member);
    expect(inner).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 29_000);
    expect(await orgs(orgRequest)).toEqual(member);
    expect(inner).toHaveBeenCalledTimes(1);
    // A role change or a removal must take effect within the half minute.
    vi.setSystemTime(Date.now() + 2_000);
    expect(await orgs(orgRequest)).toEqual(member);
    expect(inner).toHaveBeenCalledTimes(2);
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

  it('runs one call at a time for one key', async () => {
    const inner = vi.fn(async () => member);
    const orgs = memoizeOrgsDirectory(inner);
    const [a, b] = await Promise.all([orgs(orgRequest), orgs(orgRequest)]);
    expect([a, b]).toEqual([member, member]);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('passes a list request through, so the picker never offers a stale list', async () => {
    const inner = vi.fn(async () => member);
    const orgs = memoizeOrgsDirectory(inner);
    const list: UtsOrgsListRequest = { appUserId: ACCOUNT };
    expect(await orgs(list)).toEqual(member);
    expect(await orgs(list)).toEqual(member);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('keeps at most 1024 answers, evicting the oldest', async () => {
    const inner = vi.fn(async () => member);
    const orgs = memoizeOrgsDirectory(inner);
    for (let index = 0; index < 1025; index += 1)
      await orgs({ appUserId: `account-${index}`, appOrganizationId: ORGS });
    const reads = inner.mock.calls.length;
    await orgs({ appUserId: 'account-0', appOrganizationId: ORGS });
    expect(inner.mock.calls.length).toBe(reads + 1);
    await orgs({ appUserId: 'account-1024', appOrganizationId: ORGS });
    expect(inner.mock.calls.length).toBe(reads + 1);
  });
});
