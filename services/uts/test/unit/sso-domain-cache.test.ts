import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  UTS_SSO_DOMAINS_PATH,
  UTS_SSO_RESOLVE_PATH,
  type UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import type { Env, UtsConfig } from '../../src/env';
import * as webInternal from '../../src/web-internal';
import { AUTHORITY_CALL_DEADLINE_MS } from '../../src/sso-authority/ports';
import {
  SSO_DOMAIN_SET_FRESH_MS,
  SSO_DOMAIN_SET_REFRESH_BACKOFF_MS,
  SSO_DOMAIN_SET_STALE_MS,
  resetSsoDomainSetCache,
  stsSsoAuthority,
} from '../../src/sso-authority/sts';

const config = {
  environment: 'development',
  webOrigin: 'https://web.example.test',
  stsIssuer: 'https://sts.example.test',
} as unknown as UtsConfig;

const brokerProof = { caller: 'uts', environment: 'development', key: 'test-key' } as const;
const binding = {} as unknown as Env['STS'];

function okResolve(domain: string): UtsSsoResolveResponse {
  return {
    outcome: 'ok',
    appOrganizationId: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    orgName: 'Example Corp',
    workosOrganizationId: 'org_01TEST',
    workosConnectionIds: ['conn_01TEST'],
    workosConnectionId: 'conn_01TEST',
    verifiedDomains: [domain],
    enforcement: 'required',
    organization_authority_version: 1,
  };
}

describe('stsSsoAuthority domain-set cache', () => {
  const waitUntilPromises: Promise<unknown>[] = [];
  const context = {
    waitUntil(promise: Promise<unknown>) {
      waitUntilPromises.push(promise);
    },
  };

  beforeEach(() => {
    resetSsoDomainSetCache();
    waitUntilPromises.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('skips /sso/resolve for non-SSO domains once the domain set is cached, and resolves SSO domains live', async () => {
    const postSpy = vi
      .spyOn(webInternal, 'postWeb')
      .mockImplementation(async (_b, _c, _ctx, call) => {
        if (call.path === UTS_SSO_DOMAINS_PATH) {
          return {
            status: 'sent',
            response: Response.json({ outcome: 'ok', domains: ['corp.example'] }),
          };
        }
        if (call.path === UTS_SSO_RESOLVE_PATH) {
          return {
            status: 'sent',
            response: Response.json(okResolve('corp.example')),
          };
        }
        throw new Error(`unexpected path: ${call.path}`);
      });

    const sso = stsSsoAuthority(binding, config, context, brokerProof);

    // Cold call for gmail.com with allowCachedDomainMiss: fetches /sso/domains once, skips /sso/resolve.
    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'not_found' });
    expect(postSpy).toHaveBeenCalledTimes(1);

    // Warm call for another non-SSO domain: 0 network calls.
    expect(
      await sso({ kind: 'domain', domain: 'outlook.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'not_found' });
    expect(postSpy).toHaveBeenCalledTimes(1);

    // Interactive sign-in (without allowCachedDomainMiss) bypasses the negative cache and calls live /sso/resolve.
    expect(await sso({ kind: 'domain', domain: 'gmail.com' })).toMatchObject({ outcome: 'ok' });
    expect(postSpy).toHaveBeenCalledTimes(2);

    // Matching SSO domain with allowCachedDomainMiss: calls live /sso/resolve.
    const corp = await sso(
      { kind: 'domain', domain: 'corp.example' },
      { allowCachedDomainMiss: true }
    );
    expect(corp.outcome).toBe('ok');
    expect(postSpy).toHaveBeenCalledTimes(3);
  });

  it('serves stale-while-revalidate for non-SSO domains during a brief Web outage, and fails closed past stale window', async () => {
    let domainsStatus = 200;
    const postSpy = vi
      .spyOn(webInternal, 'postWeb')
      .mockImplementation(async (_b, _c, _ctx, call) => {
        if (call.path === UTS_SSO_DOMAINS_PATH) {
          if (domainsStatus !== 200) {
            return { status: 'sent', response: new Response('down', { status: domainsStatus }) };
          }
          return {
            status: 'sent',
            response: Response.json({ outcome: 'ok', domains: ['corp.example'] }),
          };
        }
        if (call.path === UTS_SSO_RESOLVE_PATH) {
          return { status: 'sent', response: new Response('down', { status: 503 }) };
        }
        throw new Error(`unexpected path: ${call.path}`);
      });

    const sso = stsSsoAuthority(binding, config, context, brokerProof);
    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'not_found' });

    // Web goes down; advance past fresh TTL (60s) but inside stale window (5m).
    // Multiple concurrent/burst stale lookups trigger only one background refresh within the backoff window.
    domainsStatus = 503;
    vi.advanceTimersByTime(SSO_DOMAIN_SET_FRESH_MS + 1_000);
    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'not_found' });
    expect(
      await sso({ kind: 'domain', domain: 'outlook.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'not_found' });
    await Promise.allSettled(waitUntilPromises);
    expect(postSpy.mock.calls.filter(c => c[3].path === UTS_SSO_DOMAINS_PATH)).toHaveLength(2);

    // Advance past stale window (5m): cold fetch fails -> falls through to /sso/resolve -> retry (fail closed).
    vi.advanceTimersByTime(SSO_DOMAIN_SET_STALE_MS + 1_000);
    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'retry' });
    expect(postSpy.mock.calls.some(c => c[3].path === UTS_SSO_RESOLVE_PATH)).toBe(true);
  });

  it('backs off failed bootstrap domain-set fetches and retries after the backoff elapses', async () => {
    let domainsStatus = 503;
    const postSpy = vi
      .spyOn(webInternal, 'postWeb')
      .mockImplementation(async (_b, _c, _ctx, call) => {
        if (call.path === UTS_SSO_DOMAINS_PATH) {
          if (domainsStatus !== 200) {
            return { status: 'sent', response: new Response('down', { status: domainsStatus }) };
          }
          return {
            status: 'sent',
            response: Response.json({ outcome: 'ok', domains: ['corp.example'] }),
          };
        }
        if (call.path === UTS_SSO_RESOLVE_PATH) {
          return { status: 'sent', response: new Response('down', { status: 503 }) };
        }
        throw new Error(`unexpected path: ${call.path}`);
      });

    const domainsCalls = () =>
      postSpy.mock.calls.filter(c => c[3].path === UTS_SSO_DOMAINS_PATH).length;
    const resolveCalls = () =>
      postSpy.mock.calls.filter(c => c[3].path === UTS_SSO_RESOLVE_PATH).length;
    const sso = stsSsoAuthority(binding, config, context, brokerProof);

    // First failed bootstrap fetch falls through to live resolve and fails closed.
    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'retry' });
    expect(domainsCalls()).toBe(1);
    expect(resolveCalls()).toBe(1);

    // Within backoff, no second bootstrap fetch; still falls through to resolve.
    vi.advanceTimersByTime(SSO_DOMAIN_SET_REFRESH_BACKOFF_MS - 1);
    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'retry' });
    expect(domainsCalls()).toBe(1);
    expect(resolveCalls()).toBe(2);

    // After backoff elapses, the next lookup retries and repopulates the cache.
    vi.advanceTimersByTime(1);
    domainsStatus = 200;
    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'not_found' });
    expect(domainsCalls()).toBe(2);
    expect(resolveCalls()).toBe(2);
  });

  it('backs off failed expired domain-set fetches and retries after the backoff elapses', async () => {
    let domainsStatus = 200;
    const postSpy = vi
      .spyOn(webInternal, 'postWeb')
      .mockImplementation(async (_b, _c, _ctx, call) => {
        if (call.path === UTS_SSO_DOMAINS_PATH) {
          if (domainsStatus !== 200) {
            return { status: 'sent', response: new Response('down', { status: domainsStatus }) };
          }
          return {
            status: 'sent',
            response: Response.json({ outcome: 'ok', domains: ['corp.example'] }),
          };
        }
        if (call.path === UTS_SSO_RESOLVE_PATH) {
          return { status: 'sent', response: new Response('down', { status: 503 }) };
        }
        throw new Error(`unexpected path: ${call.path}`);
      });

    const domainsCalls = () =>
      postSpy.mock.calls.filter(c => c[3].path === UTS_SSO_DOMAINS_PATH).length;
    const resolveCalls = () =>
      postSpy.mock.calls.filter(c => c[3].path === UTS_SSO_RESOLVE_PATH).length;
    const sso = stsSsoAuthority(binding, config, context, brokerProof);

    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'not_found' });
    expect(domainsCalls()).toBe(1);

    // Expire the cache, then fail the refresh.
    domainsStatus = 503;
    vi.advanceTimersByTime(SSO_DOMAIN_SET_STALE_MS + 1_000);
    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'retry' });
    expect(domainsCalls()).toBe(2);
    expect(resolveCalls()).toBe(1);

    // Within backoff, no second expired-cache fetch; still falls through to resolve.
    vi.advanceTimersByTime(SSO_DOMAIN_SET_REFRESH_BACKOFF_MS - 1);
    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'retry' });
    expect(domainsCalls()).toBe(2);
    expect(resolveCalls()).toBe(2);

    // After backoff elapses, the next lookup retries and repopulates the cache.
    vi.advanceTimersByTime(1);
    domainsStatus = 200;
    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'not_found' });
    expect(domainsCalls()).toBe(3);
    expect(resolveCalls()).toBe(2);
  });

  it('keeps a cold domain-set fetch alive past observe probe deadlines and fails closed without resolving', async () => {
    const slowDomains = Promise.withResolvers<webInternal.WebPost>();
    const postSpy = vi
      .spyOn(webInternal, 'postWeb')
      .mockImplementation(async (_b, _c, _ctx, call) => {
        if (call.path === UTS_SSO_DOMAINS_PATH) return await slowDomains.promise;
        if (call.path === UTS_SSO_RESOLVE_PATH) {
          return { status: 'sent', response: new Response('down', { status: 503 }) };
        }
        throw new Error(`unexpected path: ${call.path}`);
      });

    const domainsCalls = () => postSpy.mock.calls.filter(c => c[3].path === UTS_SSO_DOMAINS_PATH);
    const resolveCalls = () => postSpy.mock.calls.filter(c => c[3].path === UTS_SSO_RESOLVE_PATH);
    const sso = stsSsoAuthority(binding, config, context, brokerProof);
    const controller = new AbortController();

    const pending = sso(
      { kind: 'domain', domain: 'gmail.com' },
      { allowCachedDomainMiss: true, signal: controller.signal, timeoutMs: 500 }
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toEqual({ outcome: 'retry' });
    expect(domainsCalls()).toHaveLength(1);
    expect(resolveCalls()).toHaveLength(0);
    expect(domainsCalls()[0][3].signal).toBeUndefined();
    expect(domainsCalls()[0][3].timeoutMs).toBeUndefined();
    expect(waitUntilPromises).toHaveLength(1);

    slowDomains.resolve({
      status: 'sent',
      response: Response.json({ outcome: 'ok', domains: ['corp.example'] }),
    });
    await Promise.allSettled(waitUntilPromises);

    // The deadline-expired probe did not corrupt the cache: non-SSO misses stay cached.
    expect(
      await sso({ kind: 'domain', domain: 'outlook.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'not_found' });
    expect(domainsCalls()).toHaveLength(1);
    expect(resolveCalls()).toHaveLength(0);

    // SSO-listed domains still resolve live and fail closed when /sso/resolve is unavailable.
    expect(
      await sso({ kind: 'domain', domain: 'corp.example' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'retry' });
    expect(domainsCalls()).toHaveLength(1);
    expect(resolveCalls()).toHaveLength(1);
  });

  it('keeps an expired domain-set refresh alive with timeoutMs only and resolves newly added SSO domains live', async () => {
    let slowDomains: Promise<webInternal.WebPost> | null = null;
    const postSpy = vi
      .spyOn(webInternal, 'postWeb')
      .mockImplementation(async (_b, _c, _ctx, call) => {
        if (call.path === UTS_SSO_DOMAINS_PATH) {
          if (slowDomains !== null) return await slowDomains;
          return {
            status: 'sent',
            response: Response.json({ outcome: 'ok', domains: ['corp.example'] }),
          };
        }
        if (call.path === UTS_SSO_RESOLVE_PATH) {
          return { status: 'sent', response: new Response('down', { status: 503 }) };
        }
        throw new Error(`unexpected path: ${call.path}`);
      });

    const domainsCalls = () => postSpy.mock.calls.filter(c => c[3].path === UTS_SSO_DOMAINS_PATH);
    const resolveCalls = () => postSpy.mock.calls.filter(c => c[3].path === UTS_SSO_RESOLVE_PATH);
    const sso = stsSsoAuthority(binding, config, context, brokerProof);

    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'not_found' });
    expect(domainsCalls()).toHaveLength(1);

    vi.advanceTimersByTime(SSO_DOMAIN_SET_STALE_MS + 1_000);
    const deferred = Promise.withResolvers<webInternal.WebPost>();
    slowDomains = deferred.promise;
    const pending = sso(
      { kind: 'domain', domain: 'gmail.com' },
      { allowCachedDomainMiss: true, timeoutMs: 500 }
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toEqual({ outcome: 'retry' });
    expect(domainsCalls()).toHaveLength(2);
    expect(resolveCalls()).toHaveLength(0);
    expect(domainsCalls()[1][3].signal).toBeUndefined();
    expect(domainsCalls()[1][3].timeoutMs).toBeUndefined();
    expect(waitUntilPromises).toHaveLength(1);

    deferred.resolve({
      status: 'sent',
      response: Response.json({ outcome: 'ok', domains: ['newcorp.example'] }),
    });
    await Promise.allSettled(waitUntilPromises);

    expect(
      await sso({ kind: 'domain', domain: 'newcorp.example' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'retry' });
    expect(domainsCalls()).toHaveLength(2);
    expect(resolveCalls()).toHaveLength(1);

    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'not_found' });
    expect(domainsCalls()).toHaveLength(2);
    expect(resolveCalls()).toHaveLength(1);
  });

  it('records refresh backoff only after a slow failure completes and deduplicates concurrent in-flight attempts', async () => {
    const slowDomains = Promise.withResolvers<webInternal.WebPost>();
    let domainsCallsCount = 0;
    const postSpy = vi
      .spyOn(webInternal, 'postWeb')
      .mockImplementation(async (_b, _c, _ctx, call) => {
        if (call.path === UTS_SSO_DOMAINS_PATH) {
          domainsCallsCount += 1;
          if (domainsCallsCount === 1) return await slowDomains.promise;
          return {
            status: 'sent',
            response: Response.json({ outcome: 'ok', domains: ['corp.example'] }),
          };
        }
        if (call.path === UTS_SSO_RESOLVE_PATH) {
          return { status: 'sent', response: new Response('down', { status: 503 }) };
        }
        throw new Error(`unexpected path: ${call.path}`);
      });

    const domainsCalls = () =>
      postSpy.mock.calls.filter(c => c[3].path === UTS_SSO_DOMAINS_PATH).length;
    const resolveCalls = () =>
      postSpy.mock.calls.filter(c => c[3].path === UTS_SSO_RESOLVE_PATH).length;
    const sso = stsSsoAuthority(binding, config, context, brokerProof);

    const first = sso(
      { kind: 'domain', domain: 'gmail.com' },
      { allowCachedDomainMiss: true, timeoutMs: 500 }
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(await first).toEqual({ outcome: 'retry' });
    expect(domainsCalls()).toBe(1);
    expect(resolveCalls()).toBe(0);
    expect(waitUntilPromises).toHaveLength(1);

    // A concurrent lookup while the isolated fetch is in flight does not start another refresh.
    expect(
      await sso(
        { kind: 'domain', domain: 'gmail.com' },
        { allowCachedDomainMiss: true, timeoutMs: 500 }
      )
    ).toEqual({ outcome: 'retry' });
    expect(domainsCalls()).toBe(1);
    expect(resolveCalls()).toBe(1);

    // The refresh fails at t=3000; backoff starts at completion, not at start.
    await vi.advanceTimersByTimeAsync(2_500);
    slowDomains.resolve({ status: 'sent', response: new Response('down', { status: 503 }) });
    await Promise.allSettled(waitUntilPromises);

    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'retry' });
    expect(domainsCalls()).toBe(1);
    expect(resolveCalls()).toBe(2);

    await vi.advanceTimersByTimeAsync(SSO_DOMAIN_SET_REFRESH_BACKOFF_MS - 1);
    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'retry' });
    expect(domainsCalls()).toBe(1);
    expect(resolveCalls()).toBe(3);

    await vi.advanceTimersByTimeAsync(1);
    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'not_found' });
    expect(domainsCalls()).toBe(2);
    expect(resolveCalls()).toBe(3);
  });

  it('keeps deduplicating an in-flight fetch past the failure backoff until the authority deadline', async () => {
    const slowDomains = Promise.withResolvers<webInternal.WebPost>();
    const postSpy = vi
      .spyOn(webInternal, 'postWeb')
      .mockImplementation(async (_b, _c, _ctx, call) => {
        if (call.path === UTS_SSO_DOMAINS_PATH) return await slowDomains.promise;
        if (call.path === UTS_SSO_RESOLVE_PATH) {
          return { status: 'sent', response: new Response('down', { status: 503 }) };
        }
        throw new Error(`unexpected path: ${call.path}`);
      });

    const domainsCalls = () =>
      postSpy.mock.calls.filter(c => c[3].path === UTS_SSO_DOMAINS_PATH).length;
    const resolveCalls = () =>
      postSpy.mock.calls.filter(c => c[3].path === UTS_SSO_RESOLVE_PATH).length;
    const sso = stsSsoAuthority(binding, config, context, brokerProof);

    const first = sso(
      { kind: 'domain', domain: 'gmail.com' },
      { allowCachedDomainMiss: true, timeoutMs: 500 }
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(await first).toEqual({ outcome: 'retry' });
    expect(domainsCalls()).toBe(1);
    expect(resolveCalls()).toBe(0);
    expect(waitUntilPromises).toHaveLength(1);

    // Still in flight past the 10s failure backoff but inside the authority call deadline.
    await vi.advanceTimersByTimeAsync(AUTHORITY_CALL_DEADLINE_MS - 1_000);
    expect(
      await sso(
        { kind: 'domain', domain: 'gmail.com' },
        { allowCachedDomainMiss: true, timeoutMs: 500 }
      )
    ).toEqual({ outcome: 'retry' });
    expect(domainsCalls()).toBe(1);
    expect(resolveCalls()).toBe(1);

    slowDomains.resolve({
      status: 'sent',
      response: Response.json({ outcome: 'ok', domains: ['corp.example'] }),
    });
    await Promise.allSettled(waitUntilPromises);

    expect(
      await sso({ kind: 'domain', domain: 'gmail.com' }, { allowCachedDomainMiss: true })
    ).toEqual({ outcome: 'not_found' });
    expect(domainsCalls()).toBe(1);
    expect(resolveCalls()).toBe(1);
  });
});
