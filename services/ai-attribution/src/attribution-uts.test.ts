// The cases below go through the Worker's real routes: the app, its middleware order and its
// handlers, with only the Durable Object, the database and the logger replaced.
jest.mock('cloudflare:workers', () => ({ DurableObject: class {} }), { virtual: true });
jest.mock('./util/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const trackAttribution = jest.fn();
jest.mock('./dos/AttributionTracker.do', () => ({
  AttributionTrackerDO: class {},
  attributionTrackerKey: () => 'do-key',
  getAttributionTrackerDO: () => ({ trackAttribution }),
}));

const mockGetWorkerDb = jest.fn();
jest.mock('@kilocode/db/client', () => ({
  getWorkerDb: (...args: unknown[]) => mockGetWorkerDb(...args),
}));

import type { WorkerDb } from '@kilocode/db/client';
import type { SsoAuthorityRow } from '@kilocode/worker-utils/organization-sso';
import {
  STS_AI_ATTRIBUTION_ADMIN_READ,
  STS_AI_ATTRIBUTION_ADMIN_WRITE,
  STS_ISSUERS,
} from '@kilocode/sts-contracts';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { createUtsFixture, type UtsFixture } from '@kilocode/worker-uts-auth/testing';
import type { HonoContext } from './ai-attribution.worker';
import { adminReceiver, adminReceiverEnv } from './util/admin-credential';

const SUB = 'uts-fixture-user';
const ORGANIZATION_ID = '3f2f6f06-9d2e-4b41-9e0b-5cbb1c1e0001';
const OTHER_ORGANIZATION_ID = '3f2f6f06-9d2e-4b41-9e0b-5cbb1c1e0002';
const AUDIENCE = 'ai-attribution';
const READ_SCOPE = 'ai-attribution:identity.read';
const WRITE_SCOPE = 'ai-attribution:attributions.write';
const ORIGIN = 'https://ai-attribution.kiloapps.io';
const STS_ADMIN_SCOPES = [
  STS_AI_ATTRIBUTION_ADMIN_READ.scope,
  STS_AI_ATTRIBUTION_ADMIN_WRITE.scope,
];

type AccountRow = {
  blockedAt: string | null;
  blockedReason: string | null;
  apiTokenPepper: string | null;
};

type OrganizationState = {
  deletedAt: string | null;
  domains: string[];
  parentOrganizationId: string | null;
  parentId: string | null;
  parentDeletedAt: string | null;
  parentDomains: string[];
  parentParentOrganizationId: string | null;
  workosOrganizationId: string | null;
  parentWorkosOrganizationId: string | null;
  authorities: SsoAuthorityRow[];
};

function defaultOrganization(): OrganizationState {
  return {
    deletedAt: null,
    domains: [],
    parentOrganizationId: null,
    parentId: null,
    parentDeletedAt: null,
    parentDomains: [],
    parentParentOrganizationId: null,
    workosOrganizationId: null,
    parentWorkosOrganizationId: null,
    authorities: [],
  };
}

const dbState: {
  account: AccountRow[];
  membership: { role: string }[];
  organization: OrganizationState;
} = {
  account: [],
  membership: [],
  organization: defaultOrganization(),
};

/**
 * Stands in for the single read the account rule makes: the account row, its membership in the
 * claimed organization, and the live organization SSO rows.
 */
function database() {
  const select = () => {
    const result =
      dbState.account.length === 0
        ? []
        : [
            {
              ...dbState.account[0],
              organizationId: ORGANIZATION_ID,
              organizationDeletedAt: dbState.organization.deletedAt,
              organizationRole: dbState.membership[0]?.role ?? null,
              organizationDomains: dbState.organization.domains,
              parentOrganizationId: dbState.organization.parentOrganizationId,
              parentId: dbState.organization.parentId,
              parentDeletedAt: dbState.organization.parentDeletedAt,
              parentDomains: dbState.organization.parentDomains,
              parentParentOrganizationId: dbState.organization.parentParentOrganizationId,
              workosOrganizationId: dbState.organization.workosOrganizationId,
              parentWorkosOrganizationId: dbState.organization.parentWorkosOrganizationId,
              organizationAuthorities: dbState.organization.authorities,
            },
          ];
    const chain: Record<string, unknown> = {};
    chain.leftJoin = () => chain;
    chain.where = () => chain;
    chain.limit = async () => result;
    return { from: () => chain };
  };
  return { select } as unknown as Pick<WorkerDb, 'select'>;
}

function activeAccount(role: string | null): void {
  dbState.account = [{ blockedAt: null, blockedReason: null, apiTokenPepper: null }];
  dbState.membership = role === null ? [] : [{ role }];
}

function requireSsoForOrganization(workosOrganizationId: string | null = null): void {
  dbState.organization = {
    ...defaultOrganization(),
    domains: ['example.test'],
    workosOrganizationId,
    authorities: [
      {
        id: ORGANIZATION_ID,
        domain: 'example.test',
        matchedDomain: 'example.test',
        parentOrganizationId: null,
        workosOrganizationId,
      },
    ],
  };
}

let dev: UtsFixture;
let prod: UtsFixture;

beforeAll(async () => {
  // One fixture per UTS environment: the Worker's gate holds one verifier per environment for the
  // isolate, so a second key set under the same environment would be unknown to it.
  dev = await createUtsFixture('development');
  prod = await createUtsFixture('production');
});

type EnvOverrides = {
  environment?: 'production' | 'development';
  feed?: UtsFixture['feed'] | null;
  sts?: boolean;
};

function bindings(overrides: EnvOverrides = {}): HonoContext['Bindings'] {
  const environment = overrides.environment ?? 'development';
  const fixture = environment === 'production' ? prod : dev;
  const feed = overrides.feed === undefined ? fixture.feed : overrides.feed;
  return {
    ENVIRONMENT: environment,
    ...(feed === null ? {} : { UTS_FEED: feed }),
    NEXTAUTH_SECRET: { get: async () => 'legacy-signing-secret' },
    HYPERDRIVE: { connectionString: 'postgres://hyperdrive-connection' },
    ATTRIBUTION_TRACK_ORG_RATE_LIMITER: { limit: async () => ({ success: true }) },
    ATTRIBUTION_TRACK_USER_RATE_LIMITER: { limit: async () => ({ success: true }) },
    ...(overrides.sts === true
      ? {
          STS_ENVIRONMENT: 'production',
          STS_RESOURCE_ORIGIN: ORIGIN,
        }
      : {}),
  } as unknown as HonoContext['Bindings'];
}

function token(
  fixture: UtsFixture,
  claims: Partial<Parameters<UtsFixture['mint']>[0]> = {}
): Promise<string> {
  return fixture.mint({
    aud: AUDIENCE,
    scope: READ_SCOPE,
    sub: SUB,
    org: ORGANIZATION_ID,
    ...claims,
  });
}

const trackBody = {
  project_id: 'my-project',
  branch: 'main',
  file_path: 'src/index.ts',
  status: 'accepted' as const,
  task_id: null,
  lines_added: [{ line_number: 1, line_hash: 'a'.repeat(40) }],
  lines_removed: [],
};

async function worker() {
  // Imported after the jest.mock hoisting above so the mocks are in place.
  const { default: app } = await import('./ai-attribution.worker');
  return app;
}

async function call(
  bearer: string,
  path = '/attributions/whoami',
  env = bindings(),
  body: unknown = trackBody
) {
  const app = await worker();
  const init: RequestInit =
    path === '/attributions/track'
      ? {
          method: 'POST',
          headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      : { headers: { Authorization: `Bearer ${bearer}` } };
  return app.request(path, init, env);
}

/** The `resource_metadata` URL a challenge names, as the path this Worker serves it at. */
function advertisedMetadataPath(response: Response): string {
  const challenge = response.headers.get('www-authenticate') ?? '';
  const match = /resource_metadata="([^"]+)"/.exec(challenge);
  if (match?.[1] === undefined) throw new Error(`no resource_metadata in: ${challenge}`);
  return new URL(match[1]).pathname;
}

beforeEach(() => {
  trackAttribution.mockReset().mockReturnValue({ ok: true });
  mockGetWorkerDb.mockReset().mockImplementation(() => database());
  dbState.organization = defaultOrganization();
  activeAccount('member');
});

describe('the user routes without a feed binding', () => {
  it('answers a UTS token with the missing-feed error', async () => {
    const response = await call(await token(dev), '/attributions/whoami', bindings({ feed: null }));

    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'server_misconfigured' });
    expect(trackAttribution).not.toHaveBeenCalled();
  });
});

describe('the track route with UTS on', () => {
  const utsEnv = () => bindings();

  it('refuses a read token with the write scope challenge', async () => {
    const response = await call(await token(dev), '/attributions/track', utsEnv());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'insufficient_scope',
      scope: WRITE_SCOPE,
    });
    expect(response.headers.get('www-authenticate')).toContain(`scope="${WRITE_SCOPE}"`);
    expect(trackAttribution).not.toHaveBeenCalled();
  });

  it('persists only the signed user and organization, never the request body', async () => {
    // The body names its own identity; the handler reads the verified caller instead.
    const response = await call(
      await token(dev, { scope: WRITE_SCOPE }),
      '/attributions/track',
      utsEnv(),
      { ...trackBody, user_id: 'forged-user', organization_id: OTHER_ORGANIZATION_ID }
    );

    expect(response.status).toBe(200);
    expect(trackAttribution).toHaveBeenCalledTimes(1);
    expect(trackAttribution).toHaveBeenCalledWith({
      ...trackBody,
      user_id: SUB,
      organization_id: ORGANIZATION_ID,
    });
  });

  it('refuses a write from a subject whose membership is gone', async () => {
    activeAccount(null);
    const response = await call(
      await token(dev, { scope: WRITE_SCOPE }),
      '/attributions/track',
      utsEnv()
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ success: false, error: 'Access denied' });
    expect(trackAttribution).not.toHaveBeenCalled();
  });

  it('refuses a write from a live role these routes do not serve', async () => {
    activeAccount('billing_manager');
    const response = await call(
      await token(dev, { scope: WRITE_SCOPE }),
      '/attributions/track',
      utsEnv()
    );

    expect(response.status).toBe(403);
    expect(trackAttribution).not.toHaveBeenCalled();
  });

  it('refuses an interactive organization token the live SSO policy does not admit', async () => {
    requireSsoForOrganization();
    const response = await call(
      await token(dev, { scope: WRITE_SCOPE }),
      '/attributions/track',
      utsEnv()
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ success: false, error: 'sso_required' });
    expect(trackAttribution).not.toHaveBeenCalled();
  });

  it('admits an interactive organization token that signed in through SSO', async () => {
    requireSsoForOrganization();
    const response = await call(
      await token(dev, { scope: WRITE_SCOPE, amr: ['sso'] }),
      '/attributions/track',
      utsEnv()
    );

    expect(response.status).toBe(200);
    expect(trackAttribution).toHaveBeenCalledTimes(1);
  });

  it('binds signed sso_org provenance from the UTS token to the SSO admittance', async () => {
    requireSsoForOrganization('org_target');
    const admittedResponse = await call(
      await token(dev, { scope: WRITE_SCOPE, amr: ['sso'], sso_org: 'org_target' }),
      '/attributions/track',
      utsEnv()
    );
    expect(admittedResponse.status).toBe(200);
    expect(trackAttribution).toHaveBeenCalledTimes(1);

    trackAttribution.mockClear();
    const refusedResponse = await call(
      await token(dev, { scope: WRITE_SCOPE, amr: ['sso'], sso_org: 'org_other' }),
      '/attributions/track',
      utsEnv()
    );
    expect(refusedResponse.status).toBe(403);
    await expect(refusedResponse.json()).resolves.toEqual({
      success: false,
      error: 'sso_required',
    });
    expect(trackAttribution).not.toHaveBeenCalled();
  });
});

describe('the protected-resource metadata document', () => {
  const fetchMetadata = async (env: HonoContext['Bindings'], path: string) => {
    const app = await worker();
    return app.request(path, {}, env);
  };

  it('keeps the STS document byte-identical while UTS is off', async () => {
    const env = bindings({ environment: 'production', sts: true, feed: null });
    const response = await fetchMetadata(env, adminReceiver.metadataPath);
    const sts = adminReceiver.protectedResourceMetadata(adminReceiverEnv(env));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(await sts?.text());
  });

  it('serves the UTS document alone while STS is off', async () => {
    const response = await fetchMetadata(
      bindings({ environment: 'production' }),
      adminReceiver.metadataPath
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      resource: ORIGIN,
      authorization_servers: [UTS_ENDPOINTS.production.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: [READ_SCOPE, WRITE_SCOPE],
    });
  });

  it('serves one document naming both families on the shared resource', async () => {
    const env = bindings({ environment: 'production', sts: true });
    const response = await fetchMetadata(env, adminReceiver.metadataPath);
    const body = (await response.json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    expect(body.resource).toBe(ORIGIN);
    expect(body.authorization_servers).toEqual([
      STS_ISSUERS.production,
      UTS_ENDPOINTS.production.issuer,
    ]);
    expect(body.scopes_supported).toEqual(
      expect.arrayContaining([READ_SCOPE, WRITE_SCOPE, ...STS_ADMIN_SCOPES])
    );
  });

  it('answers the path with the Worker 404 when neither family is configured', async () => {
    const response = await fetchMetadata(bindings({ feed: null }), adminReceiver.metadataPath);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ success: false, error: 'Not found' });
  });

  it('serves a document that describes UTS at the URL its own challenge advertises', async () => {
    for (const config of [
      { label: 'UTS only', env: bindings({ environment: 'production' }) },
      {
        label: 'both families',
        env: bindings({ environment: 'production', sts: true }),
      },
    ]) {
      // A token minted for the sibling scope is refused with a challenge naming the document.
      const refused = await call(
        await token(prod, { scope: WRITE_SCOPE }),
        '/attributions/whoami',
        config.env
      );
      expect(refused.status).toBe(403);

      const followed = await fetchMetadata(config.env, advertisedMetadataPath(refused));
      expect(followed.status).toBe(200);
      const body = (await followed.json()) as { authorization_servers: string[] };
      expect(body.authorization_servers).toContain(UTS_ENDPOINTS.production.issuer);
    }
  });

  it('serves the STS document at the URL an STS challenge advertises', async () => {
    const env = bindings({ environment: 'production', sts: true });
    const app = await worker();
    const refused = await app.request(
      '/admin/attribution-events?organization_id=org&project_id=project&file_path=file.ts',
      { headers: { Authorization: 'Bearer not-a-service-token' } },
      env
    );

    expect(refused.status).toBe(401);
    const followed = await fetchMetadata(env, advertisedMetadataPath(refused));
    expect(followed.status).toBe(200);
    await expect(followed.json()).resolves.toEqual({
      resource: ORIGIN,
      authorization_servers: [STS_ISSUERS.production, UTS_ENDPOINTS.production.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: [
        ...STS_ADMIN_SCOPES,
        'ai-attribution:identity.read',
        'ai-attribution:attributions.write',
      ],
    });
  });
});
