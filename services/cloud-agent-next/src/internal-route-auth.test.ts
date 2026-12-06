import { STS_ISSUERS } from '@kilocode/sts-contracts';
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
  INTERNAL_ROUTES_CREDENTIAL_ACCEPT?: string;
  INTERNAL_CREDENTIAL_ACCEPT?: string;
  UTS_ORG_PENDING_INTERACTIONS_READ_ACCEPT?: string;
  STS_ENVIRONMENT?: string;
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

const STS = { INTERNAL_ROUTES_CREDENTIAL_ACCEPT: 'sts-only', STS_ENVIRONMENT: 'production' };
const DUAL = { INTERNAL_ROUTES_CREDENTIAL_ACCEPT: 'legacy-and-sts', STS_ENVIRONMENT: 'production' };

describe('INTERNAL_ROUTES', () => {
  it('gives every route one scope of the cloud-agent-next audience and admits only web', () => {
    for (const contract of Object.values(INTERNAL_ROUTES)) {
      expect(contract.scope.startsWith('cloud-agent-next:')).toBe(true);
      expect(contract.workloads).toEqual(['web']);
    }
  });

  it('gives each HTTP route its own STS label', () => {
    const labels = Object.values(INTERNAL_ROUTES).map(route => route.label);
    expect(labels).toHaveLength(10);
    expect(new Set(labels).size).toBe(10);
  });
});

describe('requireInternalApi, unset mode', () => {
  it('keeps the legacy check exactly and never reads the service header or fetches keys', async () => {
    vi.spyOn(console, 'log');
    const fetch = stubKeySet(signer);
    const ok = await call('streamsClose', { 'x-internal-api-key': SECRET, 'x-kilo-caller': 'web' });
    expect(ok.status).toBe(200);
    expect(observed()).toEqual([{ route: 'streams', auth: 'legacy_shared_secret', caller: 'web' }]);

    const withToken = await call('streamsClose', {
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token(),
    });
    expect(withToken.status).toBe(401);
    expect(await withToken.text()).toBe('Invalid or missing internal API key');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('ignores INTERNAL_CREDENTIAL_ACCEPT, which belongs to the tRPC guard', async () => {
    const fetch = stubKeySet(signer);
    const response = await call(
      'streamsClose',
      { 'x-internal-api-key': SECRET },
      { INTERNAL_CREDENTIAL_ACCEPT: 'sts-only', STS_ENVIRONMENT: 'production' }
    );
    expect(response.status).toBe(200);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('answers 500 without the secret, as before', async () => {
    const response = await call(
      'streamsClose',
      { 'x-internal-api-key': SECRET },
      { INTERNAL_API_SECRET: '' }
    );
    expect(response.status).toBe(500);
  });
});

describe('requireInternalApi in production', () => {
  const PRODUCTION = { ENVIRONMENT: 'production', STS_ENVIRONMENT: 'production' };

  it.each([undefined, 'legacy-only', 'legacy-and-sts'])(
    'requires STS with selector %s',
    async selector => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      stubKeySet(signer);
      const env = { ...PRODUCTION, INTERNAL_ROUTES_CREDENTIAL_ACCEPT: selector };
      expect((await call('streamsClose', { 'x-internal-api-key': SECRET }, env)).status).toBe(401);
      const admitted = await call(
        'streamsClose',
        { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token() },
        env
      );
      expect(admitted.status).toBe(200);
    }
  );

  it('keeps an explicit disable and refuses an unknown selector', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stubKeySet(signer);
    const disabled = { ...PRODUCTION, INTERNAL_ROUTES_CREDENTIAL_ACCEPT: 'disabled' };
    expect((await call('streamsClose', { 'x-internal-api-key': SECRET }, disabled)).status).toBe(
      401
    );
    expect(
      (
        await call(
          'streamsClose',
          { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token() },
          disabled
        )
      ).status
    ).toBe(401);

    const bogus = { ...PRODUCTION, INTERNAL_ROUTES_CREDENTIAL_ACCEPT: 'bogus' };
    expect((await call('streamsClose', { 'x-internal-api-key': SECRET }, bogus)).status).toBe(500);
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

  it('advertises the org pending-interactions forward scope when its read mode is enabled', async () => {
    const response = await app.request(INTERNAL_RESOURCE_METADATA_PATH, undefined, {
      ...PRODUCTION,
      UTS_ORG_PENDING_INTERACTIONS_READ_ACCEPT: 'true',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      scopes_supported: expect.arrayContaining([ORG_PENDING_INTERACTIONS_FORWARD.scope]),
    });
  });
});

it('keeps an unset selector legacy-only outside production despite the production STS issuer', async () => {
  const env = { ENVIRONMENT: 'development', STS_ENVIRONMENT: 'production' };
  const fetch = stubKeySet(signer);
  expect((await call('streamsClose', { 'x-internal-api-key': SECRET }, env)).status).toBe(200);
  expect((await app.request(INTERNAL_RESOURCE_METADATA_PATH, undefined, env)).status).toBe(404);
  expect(fetch).not.toHaveBeenCalled();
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
      await token({ env: 'staging' }),
      await token({ iss: STS_ISSUERS.staging }),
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

  it('answers 500 for an invalid mode, a missing environment or an environment without an origin', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const credential = { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await token() };
    for (const env of [
      { INTERNAL_ROUTES_CREDENTIAL_ACCEPT: 'sts' },
      { INTERNAL_ROUTES_CREDENTIAL_ACCEPT: 'sts-only' },
      { ...STS, STS_ENVIRONMENT: 'staging' },
    ]) {
      expect((await call('streamsClose', credential, env)).status).toBe(500);
    }
  });

  it('refuses every request when disabled', async () => {
    const response = await call(
      'streamsClose',
      { 'x-internal-api-key': SECRET },
      { INTERNAL_ROUTES_CREDENTIAL_ACCEPT: 'disabled' }
    );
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
