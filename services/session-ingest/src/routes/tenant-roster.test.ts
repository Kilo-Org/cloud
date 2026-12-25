import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../env';

const decide = vi.hoisted(() => vi.fn());
const readInteractiveOrganizationAccess = vi.hoisted(() => vi.fn());
const hasEffectiveOrganizationAccess = vi.hoisted(() => vi.fn());
const findKiloUserPepper = vi.hoisted(() => vi.fn());
const tenantConnectionFetch = vi.hoisted(() => vi.fn());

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
  getTenantConnection: () => ({ fetch: tenantConnectionFetch }),
}));

import { tenantRosterApi } from './tenant-roster';
import { rosterGrantSchema } from '../types/tenant-roster';

const ORGANIZATION = '11111111-1111-4111-8111-111111111111';
const SESSION = crypto.randomUUID();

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
      sessionId: SESSION,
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

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  decide.mockReset();
  tenantConnectionFetch.mockReset().mockResolvedValue(new Response('roster', { status: 200 }));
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

  it('logs bounded failure fields on organization and account 503 responses without PII', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    readInteractiveOrganizationAccess.mockRejectedValue(
      Object.assign(new Error('select * from org where user_id = user_1 token=secret'), {
        code: '57014',
      })
    );
    const orgUnavailable = await roster();
    expect(orgUnavailable.status).toBe(503);
    expect(orgUnavailable.headers.get('retry-after')).toBe('5');
    expect(await orgUnavailable.json()).toEqual({ error: 'Roster unavailable' });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith({
      event: 'db_operation_failed',
      operation: 'organization_access_read',
      errorClass: 'Error',
      sqlState: '57014',
      reason: 'statement_timeout',
    });
    const raw = JSON.stringify(errorSpy.mock.calls[0]?.[0]);
    expect(raw).not.toContain('user_1');
    expect(raw).not.toContain('secret');
    expect(raw).not.toContain('select');

    errorSpy.mockClear();
    readInteractiveOrganizationAccess.mockResolvedValue('admitted');
    findKiloUserPepper.mockRejectedValue(
      Object.assign(new Error('connection refused for user_1'), { code: '08006' })
    );
    const accountUnavailable = await roster();
    expect(accountUnavailable.status).toBe(503);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith({
      event: 'db_operation_failed',
      attempt: 2,
      operation: 'kilo_user_pepper_read',
      errorClass: 'Error',
      sqlState: '08006',
      reason: 'connection_lost',
    });
  });

  it('refuses a blocked account before the organization lookup result', async () => {
    findKiloUserPepper.mockResolvedValue({ pepper: null, blocked: true });
    readInteractiveOrganizationAccess.mockRejectedValue(new Error('sso unavailable'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refused = await roster();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: 'Unauthorized' });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('emits a roster grant that satisfies the shared strict schema', async () => {
    const response = await roster();
    expect(response.status).toBe(200);
    expect(tenantConnectionFetch).toHaveBeenCalledOnce();
    const [, init] = tenantConnectionFetch.mock.calls[0] as [string, RequestInit];
    const header = (init.headers as Record<string, string>)['X-Kilo-Roster-Grant'];
    expect(header).toBeDefined();
    expect(rosterGrantSchema.parse(JSON.parse(header ?? ''))).toMatchObject({
      sub: 'user_1',
      sid: SESSION,
      organizationId: ORGANIZATION,
    });
  });

  it('refuses malformed grants before opening the DO connection', async () => {
    const base = decision();
    const malformed = [
      { ...base, caller: { ...base.caller, sessionId: 'sid-1' } },
      { ...base, claims: { ...base.claims, exp: 0 } },
    ];
    for (const candidate of malformed) {
      decide.mockResolvedValue(candidate);
      const response = await app.request(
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
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'Unauthorized' });
      expect(tenantConnectionFetch).not.toHaveBeenCalled();
    }
  });
});
