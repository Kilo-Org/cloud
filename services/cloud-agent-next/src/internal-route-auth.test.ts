import {
  INTERNAL_AUTH_OBSERVATION_EVENT,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  resetInternalAuthObservation,
} from '@kilocode/worker-utils/internal-auth-observation';
import { Hono } from 'hono';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HonoContext } from './hono-context.js';
import {
  INTERNAL_ROUTES,
  internalResourceMetadata,
  requireInternalApi,
  type InternalRoute,
} from './internal-route-auth.js';
import {
  serviceToken,
  stubKeySet,
  testSigner,
  type TestSigner,
  type TokenOverrides,
} from './internal-service-auth.test-fixture.js';
import {
  INTERNAL_RESOURCE_METADATA_PATH,
  ORG_PENDING_INTERACTIONS_FORWARD,
} from './internal-service-auth.js';
import type { Env } from './types.js';

const SECRET = 'test-internal-secret';

let signer: TestSigner;
let otherSigner: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
  otherSigner = await testSigner();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetInternalAuthObservation();
});

const token = (overrides: TokenOverrides = {}, by?: TestSigner) =>
  serviceToken(by ?? signer, overrides);

/** A Worker with one guarded route per contract. */
const app = new Hono<HonoContext>();
app.all('/internal/:route', async c => {
  const refused = await requireInternalApi(c, c.req.param('route') as InternalRoute);
  return refused ?? c.text('admitted', 200);
});
app.get(INTERNAL_RESOURCE_METADATA_PATH, c => internalResourceMetadata(c.env) ?? c.notFound());

type TestEnv = {
  ENVIRONMENT?: string;
  INTERNAL_API_SECRET?: string;
  STS_ENVIRONMENT?: string;
  STS_ISSUER?: string;
  SECRETS_SOURCE?: Env['SECRETS_SOURCE'];
  STS?: Env['STS'];
};

async function call(
  route: InternalRoute,
  headers: Record<string, string>,
  env: TestEnv = {}
): Promise<Response> {
  return app.request(
    `https://cloud-agent-next.test/internal/${route}`,
    { method: 'POST', headers },
    { INTERNAL_API_SECRET: SECRET, ...env }
  );
}

function observed(): unknown[] {
  return vi
    .mocked(console.log)
    .mock.calls.map(([line]) => (typeof line === 'string' ? JSON.parse(line) : null))
    .filter(line => line?.event === INTERNAL_AUTH_OBSERVATION_EVENT)
    .map(({ route, auth, caller }) => ({ route, auth, caller }));
}

const STS = { ENVIRONMENT: 'production', STS_ENVIRONMENT: 'production' };
const DUAL = { STS_ENVIRONMENT: 'production' };

const OPERATOR_ROUTES: Readonly<Record<string, readonly string[]>> = {
  retainedDiskBackfillDryRun: ['ci-prod-operator-backfill-dry-run'],
  retainedDiskBackfillApply: ['ci-prod-operator-backfill-apply'],
};

describe('INTERNAL_ROUTES', () => {
  it('gives every route one scope of the cloud-agent-next audience and only its admitted workloads', () => {
    for (const [name, contract] of Object.entries(INTERNAL_ROUTES)) {
      expect(contract.scope.startsWith('cloud-agent-next:')).toBe(true);
      expect(contract.workloads).toEqual(OPERATOR_ROUTES[name] ?? ['web']);
    }
  });

  it('gives each HTTP route its own STS label', () => {
    const labels = Object.values(INTERNAL_ROUTES).map(route => route.label);
    expect(labels).toHaveLength(12);
    expect(new Set(labels).size).toBe(12);
  });
});

describe('requireInternalApi, unset mode', () => {
  it('answers 500 without the secret, as before', async () => {
    const response = await call(
      'streamsClose',
      { 'x-internal-api-key': SECRET },
      { INTERNAL_API_SECRET: '' }
    );
    expect(response.status).toBe(500);
  });
});

it('challenges a missing service bearer on the local broker profile', async () => {
  const response = await call(
    'streamsClose',
    { 'x-internal-api-key': SECRET },
    {
      ENVIRONMENT: 'development',
      SECRETS_SOURCE: 'sts',
      STS_ENVIRONMENT: 'development',
      STS_ISSUER: 'http://localhost:8825',
    }
  );
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toContain(
    'resource_metadata="http://localhost:8794/.well-known/oauth-protected-resource/internal"'
  );
});

describe('requireInternalApi in production', () => {
  const PRODUCTION = { ENVIRONMENT: 'production', STS_ENVIRONMENT: 'production' };

  it('requires a scoped service token in production', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    expect((await call('streamsClose', { 'x-internal-api-key': SECRET }, PRODUCTION)).status).toBe(
      401
    );
    const admitted = await call(
      'streamsClose',
      { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token() },
      PRODUCTION
    );
    expect(admitted.status).toBe(200);
  });

  it('refuses both credentials together', async () => {
    stubKeySet(signer);
    const response = await call(
      'streamsClose',
      { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token(), 'x-internal-api-key': SECRET },
      PRODUCTION
    );
    expect(response.status).toBe(400);
  });

  it('refuses the shared secret on the AWS setup route too', async () => {
    const response = await call('byocAwsSetup', { 'x-internal-api-key': SECRET }, PRODUCTION);
    expect(response.status).toBe(401);
    expect(await response.text()).not.toBe('admitted');
  });

  it('advertises the route scopes without any selector', async () => {
    const response = await app.request(INTERNAL_RESOURCE_METADATA_PATH, undefined, PRODUCTION);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      scopes_supported: expect.arrayContaining(
        Object.values(INTERNAL_ROUTES).map(route => route.scope)
      ),
    });
  });

  it('advertises the org pending-interactions forward scope when UTS_FEED is bound', async () => {
    const response = await app.request(INTERNAL_RESOURCE_METADATA_PATH, undefined, {
      ...PRODUCTION,
      UTS_FEED: {} as Env['UTS_FEED'],
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      scopes_supported: expect.arrayContaining([ORG_PENDING_INTERACTIONS_FORWARD.scope]),
    });
  });
});

describe('requireInternalApi, STS', () => {
  it('admits a web token with the route scope and observes the exact route label', async () => {
    vi.spyOn(console, 'log');
    stubKeySet(signer);
    const response = await call(
      'byocSnapshotBuildStart',
      {
        [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({
          scope: INTERNAL_ROUTES.byocSnapshotBuildStart.scope,
        }),
      },
      STS
    );
    expect(response.status).toBe(200);
    expect(observed()).toEqual([
      { route: 'byoc_snapshot_build_start', auth: 'sts', caller: 'web' },
    ]);
  });

  it('labels the two enrollment routes apart though they share one scope', async () => {
    vi.spyOn(console, 'log');
    stubKeySet(signer);
    const credential = await token({ scope: 'cloud-agent-next:byoc-enrollment.read' });
    for (const route of ['byocEnrollmentOrganizationRead', 'byocEnrollmentUserRead'] as const) {
      const response = await call(
        route,
        { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: credential },
        STS
      );
      expect(response.status).toBe(200);
    }
    expect(observed()).toEqual([
      { route: 'byoc_enrollment_organization_read', auth: 'sts', caller: 'web' },
      { route: 'byoc_enrollment_user_read', auth: 'sts', caller: 'web' },
    ]);
  });

  it('refuses the legacy shared secret on operator backfill routes even outside sts-only mode', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    for (const route of ['retainedDiskBackfillDryRun', 'retainedDiskBackfillApply'] as const) {
      const response = await call(route, { 'x-internal-api-key': SECRET }, DUAL);
      expect(response.status).toBe(401);
    }
  });

  it('admits each operator backfill route only its workload token and scope', async () => {
    vi.spyOn(console, 'log');
    stubKeySet(signer);
    for (const [route, contract] of Object.entries(INTERNAL_ROUTES).filter(
      ([name]) => OPERATOR_ROUTES[name] !== undefined
    )) {
      const workload = OPERATOR_ROUTES[route]![0]!;
      const credential = await token({ workload, scope: contract.scope });
      const response = await call(
        route as InternalRoute,
        { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: credential },
        STS
      );
      expect(response.status).toBe(200);
      for (const other of ['retainedDiskBackfillDryRun', 'retainedDiskBackfillApply'] as const) {
        if (other === route) continue;
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const refused = await call(
          other,
          { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: credential },
          STS
        );
        expect(refused.status).toBe(403);
      }
    }
  });

  it('refuses another route scope, another audience or a non-web workload with 403', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    for (const overrides of [
      { scope: INTERNAL_ROUTES.widgetApprovalKeyRead.scope },
      { aud: 'o11y', scope: 'o11y:alerting.read' },
      { workload: 'kilo-code-review-worker' },
    ]) {
      const response = await call(
        'streamsClose',
        { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token(overrides) },
        STS
      );
      expect(response.status).toBe(403);
    }
  });

  it('refuses forged, expired, wrong-environment and wrong-issuer tokens with 401', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    for (const credential of [
      await token({}, otherSigner),
      await token({ expired: true }),
      await token({ env: 'development' }),
      await token({ iss: 'https://sts.example.test' }),
    ]) {
      const response = await call(
        'streamsClose',
        { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: credential },
        STS
      );
      expect(response.status).toBe(401);
    }
  });

  it('never falls back to the secret after an STS refusal in legacy-and-sts', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    const response = await call(
      'streamsClose',
      { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token({}, otherSigner) },
      DUAL
    );
    expect(response.status).toBe(401);
  });

  it('refuses both credentials together with 400 before any verification', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetch = stubKeySet(signer);
    const response = await call(
      'streamsClose',
      { 'x-internal-api-key': SECRET, [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token() },
      DUAL
    );
    expect(response.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('runs the legacy check without a service token in legacy-and-sts', async () => {
    const fetch = stubKeySet(signer);
    expect((await call('streamsClose', { 'x-internal-api-key': SECRET }, DUAL)).status).toBe(200);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never accepts the secret in sts-only, even without the secret configured', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    const response = await call(
      'streamsClose',
      { 'x-internal-api-key': SECRET },
      { ...STS, INTERNAL_API_SECRET: undefined }
    );
    expect(response.status).toBe(401);
  });

  it('ignores an STS token sent in Authorization', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    const response = await call('streamsClose', { authorization: await token() }, STS);
    expect(response.status).toBe(401);
  });

  it('logs refusals with the fixed route label and never the credential', async () => {
    stubKeySet(signer);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const credential = await token({
      workload: 'ai-gateway',
      scope: INTERNAL_ROUTES.widgetApprovalKeyRead.scope,
    });
    await call(
      'widgetApprovalKeyRead',
      { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: credential },
      STS
    );
    const lines = warn.mock.calls.map(([line]) => String(line));
    expect(lines.map(line => JSON.parse(line))).toContainEqual({
      event: 'cloud_agent_next_internal_sts_refused',
      route: 'widget_approval_key_read',
      status: 403,
      reason: 'workload_not_allowed',
    });
    expect(lines.join('\n')).not.toContain(credential.slice(7));
  });
});
