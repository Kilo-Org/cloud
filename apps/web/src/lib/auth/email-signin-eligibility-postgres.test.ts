import {
  blacklisted_domains_settings,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import { BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY } from '@kilocode/web-shared/lib/redis-keys';
import { findUserByNormalizedEmail, getWorkOSOrganization } from '@/lib/user';
import { checkDomainSignInEligibility } from './email-signin-eligibility';

jest.mock('@vercel/firewall', () => ({ checkRateLimit: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { get: jest.fn(), set: jest.fn() };
  return { redisClient, getRedisClient: async () => redisClient };
});
const { redisClient } = jest.requireMock<{ redisClient: RedisClient }>(
  '@kilocode/web-shared/lib/redis'
);
jest.mock('@kilocode/web-shared/lib/blacklist-domains-config', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/blacklist-domains-config'),
  isEmailBlacklisted: jest.fn(),
}));
jest.mock('@/lib/user', () => ({
  findUserByNormalizedEmail: jest.fn(),
  getWorkOSOrganization: jest.fn(),
}));
const mockFindUser = jest.mocked(findUserByNormalizedEmail);

describe('checkDomainSignInEligibility with Postgres signup TLD settings', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.clearAllMocks();
    jest.mocked(isEmailBlacklisted).mockResolvedValue(false);
    mockFindUser.mockResolvedValue(undefined);
    jest.mocked(redisClient.get).mockImplementation(async <T>(key: string) =>
      key === BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY
        ? (JSON.stringify({
            blocked_signup_tlds: ['shop', 'top'],
            updated_at: null,
            updated_by: null,
            updated_by_email: null,
          }) as T)
        : null
    );
  });

  async function insertSettings(blocked_signup_tlds: string[]): Promise<void> {
    await db.insert(blacklisted_domains_settings).values({
      blocked_signup_tlds,
      updated_at: '2026-01-01T00:00:00.000Z',
    });
  }

  it('uses Postgres rather than conflicting Redis settings for new users', async () => {
    await insertSettings(['asia']);

    await expect(checkDomainSignInEligibility('new@example.asia')).resolves.toEqual({
      ok: false,
      status: 403,
      errorCode: 'BLOCKED',
    });
    await expect(checkDomainSignInEligibility('new@example.shop')).resolves.toEqual({
      ok: true,
      existingUser: false,
    });
    expect(redisClient.get).not.toHaveBeenCalled();
  });

  it('allows an existing user on a Postgres-blocked TLD', async () => {
    await insertSettings(['asia']);
    const email = 'user@example.asia';

    await expect(checkDomainSignInEligibility(email)).resolves.toEqual({
      ok: false,
      status: 403,
      errorCode: 'BLOCKED',
    });
    mockFindUser.mockResolvedValue({
      id: 'existing-user',
      google_user_email: email,
    } as Awaited<ReturnType<typeof findUserByNormalizedEmail>>);
    await expect(checkDomainSignInEligibility(email)).resolves.toEqual({
      ok: true,
      existingUser: true,
    });
    expect(redisClient.get).not.toHaveBeenCalled();
  });

  it('refuses magic-link sign-in for every domain an SSO organization claims', async () => {
    const [organization] = await db
      .insert(organizations)
      .values({ name: 'Multi-domain SSO Organization' })
      .returning({ id: organizations.id });
    await db.insert(organization_sso_domains).values([
      { organization_id: organization.id, domain: 'primary-sso.example' },
      { organization_id: organization.id, domain: 'second-sso.example' },
    ]);
    jest.mocked(getWorkOSOrganization).mockResolvedValue({
      id: 'workos_multi_domain',
    } as Awaited<ReturnType<typeof getWorkOSOrganization>>);

    for (const domain of ['primary-sso.example', 'second-sso.example']) {
      await expect(checkDomainSignInEligibility(`user@${domain}`)).resolves.toEqual({
        ok: false,
        status: 403,
        errorCode: 'SSO_ERROR',
        ssoOrganizationId: 'workos_multi_domain',
      });
    }
  });

  it("checks an existing user's stored domain against SSO", async () => {
    const [organization] = await db
      .insert(organizations)
      .values({ name: 'Existing User SSO Organization' })
      .returning({ id: organizations.id });
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: 'existing-sso.example',
    });
    jest.mocked(getWorkOSOrganization).mockResolvedValue({
      id: 'workos_existing_user',
    } as Awaited<ReturnType<typeof getWorkOSOrganization>>);
    mockFindUser.mockResolvedValue({
      id: 'existing-user',
      google_user_email: 'person@existing-sso.example',
    } as Awaited<ReturnType<typeof findUserByNormalizedEmail>>);

    await expect(checkDomainSignInEligibility('alias@personal.example')).resolves.toEqual({
      ok: false,
      status: 403,
      errorCode: 'SSO_ERROR',
      ssoOrganizationId: 'workos_existing_user',
    });
    expect(getWorkOSOrganization).toHaveBeenCalledWith('existing-sso.example');
  });

  it('honors an explicit empty Postgres list for new users', async () => {
    await insertSettings([]);

    await expect(checkDomainSignInEligibility('new@example.shop')).resolves.toEqual({
      ok: true,
      existingUser: false,
    });
    await expect(checkDomainSignInEligibility('new@example.top')).resolves.toEqual({
      ok: true,
      existingUser: false,
    });
    expect(redisClient.get).not.toHaveBeenCalled();
  });
});
