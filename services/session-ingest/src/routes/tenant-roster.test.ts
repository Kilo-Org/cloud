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
vi.mock('../services/live-roster', () => ({}));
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

function decision(ssoOrg?: string, claimOverrides: Record<string, unknown> = {}) {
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
      ...claimOverrides,
    },
  };
}

async function roster(
  ssoOrg?: string,
  claimOverrides: Record<string, unknown> = {}
): Promise<Response> {
  decide.mockImplementation(async () => decision(ssoOrg, claimOverrides));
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

  it('checks effective membership for a non-interactive organization grant', async () => {
    hasEffectiveOrganizationAccess.mockResolvedValue(false);
    const refused = await roster(undefined, { req: 'request_1' });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: 'Unauthorized' });
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: 'user_1',
      organizationId: ORGANIZATION,
    });
    expect(readInteractiveOrganizationAccess).not.toHaveBeenCalled();

    hasEffectiveOrganizationAccess.mockResolvedValue(true);
    const admitted = await roster(undefined, { req: 'request_1' });
    expect(admitted.status).toBe(200);
  });

  it('refuses an expired token with 401 and a lookup failure with a retryable 503', async () => {
    const expired = await roster(undefined, { exp: Math.floor(Date.now() / 1000) - 1 });
    expect(expired.status).toBe(401);
    expect(await expired.json()).toEqual({ error: 'Unauthorized' });
    expect(findKiloUserPepper).not.toHaveBeenCalled();

    findKiloUserPepper.mockRejectedValue(new Error('connection refused'));
    const unavailable = await roster();
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('retry-after')).toBe('5');
    expect(await unavailable.json()).toEqual({ error: 'Roster unavailable' });
  });

  it('refuses a blocked account before the organization lookup result', async () => {
    findKiloUserPepper.mockResolvedValue({ pepper: null, blocked: true });
    readInteractiveOrganizationAccess.mockRejectedValue(new Error('sso unavailable'));
    const refused = await roster();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: 'Unauthorized' });
  });
});
