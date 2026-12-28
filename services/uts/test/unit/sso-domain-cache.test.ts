import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  UTS_SSO_DOMAINS_PATH,
  UTS_SSO_RESOLVE_PATH,
  type UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import type { Env, UtsConfig } from '../../src/env';
import {
  SSO_DOMAIN_SET_FRESH_MS,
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

function mockStsBinding(): Env['STS'] {
  return {
    mintTokens: vi.fn().mockResolvedValue({
      ok: true,
      tokens: [
        {
          audience: 'web',
          scope: 'web:uts-sso.resolve',
          token: 'sts-test-token',
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        },
      ],
    }),
  } as unknown as Env['STS'];
}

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
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith(UTS_SSO_DOMAINS_PATH)) {
        return Response.json({ outcome: 'ok', domains: ['corp.example'] });
      }
      if (url.endsWith(UTS_SSO_RESOLVE_PATH)) {
        return Response.json(okResolve('corp.example'));
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const sso = stsSsoAuthority(mockStsBinding(), config, context, brokerProof);

    // Cold call for gmail.com: fetches /sso/domains once, skips /sso/resolve.
    expect(await sso({ kind: 'domain', domain: 'gmail.com' })).toEqual({ outcome: 'not_found' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Warm call for another non-SSO domain: 0 network calls.
    expect(await sso({ kind: 'domain', domain: 'outlook.com' })).toEqual({ outcome: 'not_found' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Matching SSO domain: calls live /sso/resolve.
    const corp = await sso({ kind: 'domain', domain: 'corp.example' });
    expect(corp.outcome).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('serves stale-while-revalidate for non-SSO domains during a brief Web outage, and fails closed past stale window', async () => {
    let domainsStatus = 200;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith(UTS_SSO_DOMAINS_PATH)) {
        if (domainsStatus !== 200) return new Response('down', { status: domainsStatus });
        return Response.json({ outcome: 'ok', domains: ['corp.example'] });
      }
      if (url.endsWith(UTS_SSO_RESOLVE_PATH)) {
        return new Response('down', { status: 503 });
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const sso = stsSsoAuthority(mockStsBinding(), config, context, brokerProof);
    expect(await sso({ kind: 'domain', domain: 'gmail.com' })).toEqual({ outcome: 'not_found' });

    // Web goes down; advance past fresh TTL (60s) but inside stale window (5m).
    domainsStatus = 503;
    vi.advanceTimersByTime(SSO_DOMAIN_SET_FRESH_MS + 1_000);
    expect(await sso({ kind: 'domain', domain: 'gmail.com' })).toEqual({ outcome: 'not_found' });
    await Promise.allSettled(waitUntilPromises);

    // Advance past stale window (5m): cold fetch fails -> falls through to /sso/resolve -> retry (fail closed).
    vi.advanceTimersByTime(SSO_DOMAIN_SET_STALE_MS + 1_000);
    expect(await sso({ kind: 'domain', domain: 'gmail.com' })).toEqual({ outcome: 'retry' });
    expect(fetchMock.mock.calls.some(c => String(c[0]).endsWith(UTS_SSO_RESOLVE_PATH))).toBe(true);
  });
});
