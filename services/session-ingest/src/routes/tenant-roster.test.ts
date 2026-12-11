import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../env';

const decide = vi.hoisted(() => vi.fn());
const readInteractiveOrganizationAccess = vi.hoisted(() => vi.fn());
const hasEffectiveOrganizationAccess = vi.hoisted(() => vi.fn());
const findKiloUserPepper = vi.hoisted(() => vi.fn());

vi.mock('../uts-user-gate', () => ({
  userGate: { decide },
  developmentUserGate: { decide },
  userBearerEnv: () => ({ environment: 'production', feed: undefined }),
}));
vi.mock('@kilocode/worker-utils', () => ({
  extractBearerToken: (header: string | null | undefined) =>
    header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null,
  hasEffectiveOrganizationAccess,
}));
vi.mock('@kilocode/worker-utils/organization-sso', () => ({
  readInteractiveOrganizationAccess,
}));
vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({ findKiloUserPepper }));
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn(() => ({})) }));
vi.mock('../services/live-roster', () => ({ liveRosterEnabled: () => true }));
vi.mock('../dos/TenantConnectionDO', () => ({
  ROSTER_GRANT_HEADER: 'X-Kilo-Roster-Grant',
  getTenantConnection: () => ({ fetch: async () => new Response('roster', { status: 200 }) }),
}));

import { tenantRosterApi } from './tenant-roster';

const ORGANIZATION = '11111111-1111-4111-8111-111111111111';

const app = new Hono<{ Bindings: Env }>().route('/', tenantRosterApi);
const env = {
  WORKER_ENV: 'production',
  HYPERDRIVE: { connectionString: 'postgres://test' },
} as unknown as Env;

function decision(ssoOrg?: string) {
  const now = Math.floor(Date.now() / 1000);
  return {
    kind: 'uts',
    caller: {
      userId: 'user_1',
      org: ORGANIZATION,
      clientId: 'kilo-cli',
      sessionId: 'sid-1',
    },
    claims: {
      org: ORGANIZATION,
      amr: ['sso'],
      iat: now,
      exp: now + 3600,
      ...(ssoOrg === undefined ? {} : { sso_org: ssoOrg }),
    },
  };
}

async function roster(ssoOrg?: string): Promise<Response> {
  decide.mockImplementation(async () => decision(ssoOrg));
  return app.request(
    '/api/user/cli/roster',
    {
      headers: {
        Authorization: 'Bearer token',
        Upgrade: 'websocket',
        'X-Kilo-Roster-Tenant': ORGANIZATION,
      },
    },
    env
  );
}

beforeEach(() => {
  decide.mockReset();
  hasEffectiveOrganizationAccess.mockReset().mockResolvedValue(true);
  findKiloUserPepper.mockReset().mockResolvedValue({ pepper: null, blocked: false });
  readInteractiveOrganizationAccess
    .mockReset()
    .mockImplementation(async (_db: unknown, params: { ssoOrganizationId?: string }) =>
      params.ssoOrganizationId === undefined || params.ssoOrganizationId === 'org_target'
        ? 'admitted'
        : 'sso_required'
    );
});

describe('tenant roster organization SSO policy', () => {
  it('refuses a mismatched sso_org, admits a matching sso_org, and keeps legacy undefined admitted', async () => {
    const mismatched = await roster('org_other');
    expect(mismatched.status).toBe(403);
    expect(await mismatched.json()).toEqual({ error: 'sso_required' });
    expect(readInteractiveOrganizationAccess).toHaveBeenLastCalledWith(expect.anything(), {
      kiloUserId: 'user_1',
      organizationId: ORGANIZATION,
      amr: ['sso'],
      tokenOrganizationId: ORGANIZATION,
      ssoOrganizationId: 'org_other',
    });

    const matching = await roster('org_target');
    expect(matching.status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenLastCalledWith(expect.anything(), {
      kiloUserId: 'user_1',
      organizationId: ORGANIZATION,
      amr: ['sso'],
      tokenOrganizationId: ORGANIZATION,
      ssoOrganizationId: 'org_target',
    });

    const legacy = await roster();
    expect(legacy.status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenLastCalledWith(expect.anything(), {
      kiloUserId: 'user_1',
      organizationId: ORGANIZATION,
      amr: ['sso'],
      tokenOrganizationId: ORGANIZATION,
    });
  });
});
