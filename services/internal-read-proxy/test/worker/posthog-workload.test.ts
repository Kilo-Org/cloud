import {
  INTERNAL_READ_PROXY_PATHS as PATHS,
  STS_INTERNAL_READ_PROXY_POSTHOG_READ,
  STS_SCOPE_WORKLOADS,
} from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  STS_BEARER,
  createFailingVerifier,
  createStsVerifier,
  createWorkloadProxy,
  queryWorkloadAuditEvents,
  queryWorkloadRateWindowRows,
} from './workload-harness';

const TOKEN_NAME = 'IRP_POSTHOG_READ_TOKEN';
const UPSTREAM_TOKEN = ['phx', 'synthetic-only'].join('_');
const POSTHOG_WORKLOADS = STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_POSTHOG_READ.scope];
const SECRETS = { [TOKEN_NAME]: UPSTREAM_TOKEN };

const DEPENDENTS_UPSTREAM = [{ id: 7, key: 'child-flag', active: true, name: 'free text' }];

describe('PostHog STS workload authentication', () => {
  it('admits kwf-scanner and kwf-fixer-launcher on a PostHog route and audits the matched workload', async () => {
    for (const workload of POSTHOG_WORKLOADS) {
      const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(DEPENDENTS_UPSTREAM));
      const jti = crypto.randomUUID();
      const verifier = createStsVerifier({ workload, jti });
      const proxy = await createWorkloadProxy({ fetch: fetchUpstream, verifier, secrets: SECRETS });
      const result = await proxy.post(PATHS.posthogFlagsDependents, { flagId: 42 });
      expect(result.status, workload).toBe(200);
      expect(result.body).toMatchObject({
        status: 'ok',
        dependents: [{ id: 7, key: 'child-flag', active: true }],
      });
      expect(verifier.verify).toHaveBeenCalledWith(
        `Bearer ${STS_BEARER}`,
        { issuer: 'sts', scope: 'internal-read-proxy:posthog.read' },
        expect.anything()
      );
      expect(fetchUpstream).toHaveBeenCalledTimes(1);
      expect(proxy.authDeps.checkWebEligibility).not.toHaveBeenCalled();
      const events = await queryWorkloadAuditEvents('posthog', jti);
      expect(events.map(event => event.type)).toEqual(
        expect.arrayContaining([
          'ai.kilo.internal_read_proxy.query.admitted',
          'ai.kilo.internal_read_proxy.query.executed',
        ])
      );
      for (const event of events) {
        expect(event.data.actor).toEqual({ kind: 'workload', id: workload });
        expect(event.data.attributes).toMatchObject({
          service: 'posthog',
          operation: 'flags.dependents',
          target: 'flag.42',
        });
      }
      // The rate window is keyed by the matched workload, not by a fixed route workload.
      expect((await queryWorkloadRateWindowRows('posthog', workload)).length).toBeGreaterThan(0);
    }
  });

  it('refuses every other workload on PostHog routes before calling upstream', async () => {
    for (const workload of ['web', 'kwf-fixer', 'kwf-publisher', 'kwf-janitor-sentry']) {
      const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(DEPENDENTS_UPSTREAM));
      const proxy = await createWorkloadProxy({
        fetch: fetchUpstream,
        verifier: createStsVerifier({ workload }),
        secrets: SECRETS,
      });
      const result = await proxy.post(PATHS.posthogFlagsGet, { flagId: 1 });
      expect(result.status, workload).toBe(401);
      expect(result.body, workload).toEqual({ status: 'unauthorized' });
      expect(fetchUpstream).not.toHaveBeenCalled();
    }
  });

  it('keeps kwf-fixer-launcher out of the scanner-only Axiom, DB, and Sentry routes', async () => {
    const cases: [string, unknown][] = [
      [
        PATHS.axiomApl,
        {
          apl: "['cloudflare-logpush'] | summarize count()",
          startTime: '2026-12-09T00:00:00Z',
          endTime: '2026-12-16T00:00:00Z',
        },
      ],
      [PATHS.dbExplain, { sql: 'SELECT id FROM kilocode_users WHERE id = $1', params: ['x'] }],
      [PATHS.sentryIssuesList, {}],
    ];
    for (const [path, body] of cases) {
      const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json([]));
      const proxy = await createWorkloadProxy({
        fetch: fetchUpstream,
        verifier: createStsVerifier({ workload: POSTHOG_WORKLOADS[1] }),
        secrets: SECRETS,
      });
      const result = await proxy.post(path, body);
      expect(result.status, path).toBe(401);
      expect(fetchUpstream, path).not.toHaveBeenCalled();
    }
  });

  it('refuses a missing bearer, a non-access-token credential, and a non-UUID jti', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(DEPENDENTS_UPSTREAM));
    const verifier = createStsVerifier({ workload: POSTHOG_WORKLOADS[0] });
    const missing = await (
      await createWorkloadProxy({ fetch: fetchUpstream, verifier, secrets: SECRETS })
    ).post(PATHS.posthogFlagsStatus, { flagId: 1 }, null);
    expect(missing.status).toBe(401);
    expect(verifier.verify).not.toHaveBeenCalled();
    for (const overrides of [
      { credential: 'pat' as const },
      { issuerKind: 'uts' as const },
      { jti: 'not-a-uuid' },
    ]) {
      const proxy = await createWorkloadProxy({
        fetch: fetchUpstream,
        verifier: createStsVerifier({ workload: POSTHOG_WORKLOADS[0], ...overrides }),
        secrets: SECRETS,
      });
      const result = await proxy.post(PATHS.posthogFlagsStatus, { flagId: 1 });
      expect(result.status, JSON.stringify(overrides)).toBe(401);
    }
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('maps verifier failures to 401/503 without calling upstream', async () => {
    for (const status of [401, 503] as const) {
      const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json(DEPENDENTS_UPSTREAM));
      const verifier = createFailingVerifier(status);
      const refused = await (
        await createWorkloadProxy({ fetch: fetchUpstream, verifier, secrets: SECRETS })
      ).post(PATHS.posthogFlagsList, {});
      expect(refused.status, `verifier status ${status}`).toBe(status);
      expect(fetchUpstream).not.toHaveBeenCalled();
    }
  });
});
