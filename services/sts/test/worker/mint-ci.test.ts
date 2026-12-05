import {
  STS_COMMUNITY_CONTRIBUTIONS_DASHBOARD_OPENCODE_SYNC,
  STS_ENVIRONMENTS,
  STS_SECURE_PROXY_FORWARD,
  STS_SECURITY_SYNC_DISMISS_FINDING,
  STS_SECURITY_SYNC_MANUAL_SYNC,
  STS_USAGE_PUBLISH,
  STS_USAGE_RECORD,
  STS_O11Y_ALERTING_READ,
  STS_O11Y_ALERTING_WRITE,
  STS_O11Y_API_METRICS_WRITE,
  STS_WEB_MCP_CATALOG_TOKEN_MINT,
  STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH,
  STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE,
} from '@kilocode/sts-contracts';
import { decodeJwt } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { TOKEN_SIGNER_RETRY_AFTER_SECONDS } from '../../src/constants';
import type { TokenSignerDO } from '../../src/dos/TokenSignerDO';
import { defaultMintAuthority } from '../../src/tokens/mint';
import { env } from './test-env';
import { audiences, entries, flushedDenials, mint, mintAsShipped, scopes } from './mint-support';

describe('phase 4 service scopes and CI scopes under the shipped policies', () => {
  // A mint holds one token per audience, so each scope is asked for in a request of its own.
  const SERVICE_SCOPES = [
    STS_SECURE_PROXY_FORWARD,
    STS_USAGE_PUBLISH,
    STS_USAGE_RECORD,
    STS_O11Y_API_METRICS_WRITE,
    STS_O11Y_ALERTING_READ,
    STS_O11Y_ALERTING_WRITE,
    STS_SECURITY_SYNC_MANUAL_SYNC,
    STS_SECURITY_SYNC_DISMISS_FINDING,
    STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH,
    STS_WEB_MCP_CATALOG_TOKEN_MINT,
    STS_COMMUNITY_CONTRIBUTIONS_DASHBOARD_OPENCODE_SYNC,
  ];
  const CATALOG_MINT_SENDERS = [
    'ci-cloud-catalog-merge',
    'ci-kilo-app-changelog-history',
    'ci-kilo-app-release-notes',
  ];
  /**
   * The dual-accept grants, each the caller its receiver admits: usage-ingest's queue consumer
   * records usage at the web app; the AI gateway publishes LLM and Enkrypt usage and the web app
   * Exa usage to usage-ingest; both write O11y API metrics and only the web app reads and changes
   * O11y alerting; only the AI gateway forwards to the Secure Proxy. Every environment.
   */
  const GRANTED: Readonly<Record<string, readonly { audience: string; scope: string }[]>> = {
    'usage-ingest': [STS_USAGE_RECORD],
    'ai-gateway': [STS_USAGE_PUBLISH, STS_O11Y_API_METRICS_WRITE, STS_SECURE_PROXY_FORWARD],
    web: [
      STS_USAGE_PUBLISH,
      STS_O11Y_API_METRICS_WRITE,
      STS_O11Y_ALERTING_READ,
      STS_O11Y_ALERTING_WRITE,
    ],
  };
  /**
   * Production-only phase 4 scope grants for the Web and Security Sync callers.
   */
  const PRODUCTION_GRANTED: Readonly<
    Record<string, readonly { audience: string; scope: string }[]>
  > = {
    web: [STS_SECURITY_SYNC_MANUAL_SYNC, STS_SECURITY_SYNC_DISMISS_FINDING],
    'cloudflare-security-sync': [STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH],
  };
  const shipped = STS_ENVIRONMENTS.flatMap(environment =>
    defaultMintAuthority.policies
      .forEnvironment(environment)
      .map(policy => ({ environment, workload: policy.workload, policy }))
  );

  it('covers the web, usage-ingest, ai-gateway and o11y policies in every environment', () => {
    for (const environment of STS_ENVIRONMENTS) {
      const workloads = shipped
        .filter(entry => entry.environment === environment)
        .map(entry => entry.workload);
      expect(workloads).toEqual(
        expect.arrayContaining(['web', 'usage-ingest', 'ai-gateway', 'o11y'])
      );
    }
  });

  it.each(CATALOG_MINT_SENDERS)(
    'admits %s to mint the catalog scope only in production',
    async workload => {
      const entry = STS_WEB_MCP_CATALOG_TOKEN_MINT;
      // Production reaches the signer; the local signer only serves staging.
      expect(await mintAsShipped('production', workload, entry)).toEqual({
        status: 'unavailable',
        retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
      });
      expect(await flushedDenials()).toEqual([]);
      expect(await mintAsShipped('staging', workload, entry)).toEqual({
        status: 'ok',
        tokens: [{ status: 'denied', ...entry, reason: 'unknown_workload' }],
      });
    }
  );

  it('issues each dual-accept scope to exactly its caller in staging', async () => {
    for (const [workload, granted] of Object.entries(GRANTED)) {
      for (const entry of granted) {
        const result = await mintAsShipped('staging', workload, entry);
        if (result.status !== 'ok' || result.tokens[0]?.status !== 'issued') {
          throw new Error(
            `expected ${workload} to get ${entry.scope}, got ${JSON.stringify(result)}`
          );
        }
        expect(decodeJwt(result.tokens[0].token)).toMatchObject({
          sub: `service:${workload}`,
          env: 'staging',
          aud: entry.audience,
          scope: entry.scope,
        });
      }
    }
  });

  it.each(['staging', 'production'] as const)(
    'hands each dual-accept scope of exactly its caller to the %s token signer',
    async environment => {
      // The test Worker's signer objects run as staging and refuse a request for another
      // environment, so this records what the policy decision hands the signer instead of signing.
      const signed: Array<Parameters<TokenSignerDO['mint']>[0]> = [];
      const namespace = env.STS_TOKEN_SIGNER_DO;
      const spy = vi.spyOn(namespace, 'getByName').mockImplementation(
        name =>
          ({
            id: namespace.idFromName(name),
            mint: async (request: Parameters<TokenSignerDO['mint']>[0]) => {
              signed.push(request);
              return { status: 'unavailable' };
            },
          }) as unknown as DurableObjectStub<TokenSignerDO>
      );
      try {
        for (const [workload, granted] of Object.entries(GRANTED)) {
          for (const entry of granted) {
            signed.length = 0;
            await mintAsShipped(environment, workload, entry);
            expect(signed).toEqual([
              expect.objectContaining({
                environment,
                workload,
                request: { tokens: [{ audience: entry.audience, scope: entry.scope }] },
              }),
            ]);
          }
        }
      } finally {
        spy.mockRestore();
      }
    }
  );

  it.each(shipped)(
    'refuses $workload in $environment every phase 4 service or CI scope it is not granted, never as unknown_scope',
    async ({ environment, workload, policy }) => {
      const granted = [
        ...(GRANTED[workload] ?? []),
        ...(environment === 'production' ? (PRODUCTION_GRANTED[workload] ?? []) : []),
      ];
      if (environment === 'production' && CATALOG_MINT_SENDERS.includes(workload)) {
        granted.push(STS_WEB_MCP_CATALOG_TOKEN_MINT);
      }
      for (const entry of SERVICE_SCOPES.filter(scope => !granted.includes(scope))) {
        // A policy holding the audience for another scope is refused the scope; otherwise the audience.
        const reason = policy.audiences.includes(entry.audience)
          ? 'scope_not_allowed'
          : 'audience_not_allowed';
        expect(await mintAsShipped(environment, workload, entry)).toEqual({
          status: 'ok',
          tokens: [{ status: 'denied', ...entry, reason }],
        });
      }
    }
  );

  it.each(STS_ENVIRONMENTS)(
    'refuses each dual-accept scope to the other receivers and callers in %s',
    async environment => {
      const refusals = [
        { workload: 'usage-ingest', entry: STS_USAGE_PUBLISH, reason: 'audience_not_allowed' },
        {
          workload: 'usage-ingest',
          entry: STS_O11Y_API_METRICS_WRITE,
          reason: 'audience_not_allowed',
        },
        { workload: 'web', entry: STS_USAGE_RECORD, reason: 'audience_not_allowed' },
        { workload: 'web', entry: STS_SECURE_PROXY_FORWARD, reason: 'audience_not_allowed' },
        { workload: 'ai-gateway', entry: STS_O11Y_ALERTING_READ, reason: 'scope_not_allowed' },
        { workload: 'ai-gateway', entry: STS_O11Y_ALERTING_WRITE, reason: 'scope_not_allowed' },
        {
          workload: 'ai-gateway',
          entry: STS_USAGE_RECORD,
          // The gateway holds audience web in staging, but not the queue scope.
          reason: 'scope_not_allowed',
        },
        { workload: 'o11y', entry: STS_O11Y_API_METRICS_WRITE, reason: 'audience_not_allowed' },
        {
          workload: 'usage-ingest',
          entry: STS_WEB_SECURITY_NOTIFICATIONS_DISPATCH,
          reason: 'scope_not_allowed',
        },
      ];
      for (const { workload, entry, reason } of refusals) {
        expect(await mintAsShipped(environment, workload, entry)).toEqual({
          status: 'ok',
          tokens: [{ status: 'denied', ...entry, reason }],
        });
      }
    }
  );

  it.each(STS_ENVIRONMENTS)(
    'limits Security Sync to the Web notification dispatch grant in %s',
    async environment => {
      const refusals = [
        [STS_SECURITY_SYNC_MANUAL_SYNC, 'audience_not_allowed'],
        [STS_SECURITY_SYNC_DISMISS_FINDING, 'audience_not_allowed'],
        [STS_WEB_SECURITY_NOTIFICATIONS_LIFECYCLE, 'scope_not_allowed'],
      ] as const;
      for (const [entry, productionReason] of refusals) {
        const reason = environment === 'production' ? productionReason : 'unknown_workload';
        expect(await mintAsShipped(environment, 'cloudflare-security-sync', entry)).toEqual({
          status: 'ok',
          tokens: [{ status: 'denied', ...entry, reason }],
        });
      }
    }
  );
});
