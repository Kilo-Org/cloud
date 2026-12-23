import type { PlatformIntegration, User } from '@kilocode/db';
import type { StateAdapter } from 'chat';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  resolveEffectiveOrganizationSsoPolicy,
  resolveSsoAuthorityForDomain,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { EffectiveOrganizationSsoPolicy } from '@kilocode/app-shared/organizations/sso-policy';
import { isBotUserAccountAvailable } from '@/lib/bot/platform-helpers';
import { botIdentityRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { linearLinkPepperDigest, linkKiloUser } from '@/lib/bot-identity';
import { authorizeLinearBotLink } from './linear-authorization';

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));
jest.mock('@/lib/bot/platform-helpers', () => ({
  isBotUserAccountAvailable: jest.fn(() => true),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: jest.fn(),
  resolveSsoAuthorityForDomain: jest.fn(),
}));

const mockedFindUserById = jest.mocked(findUserById);
const mockedIsBotUserAccountAvailable = jest.mocked(isBotUserAccountAvailable);
const mockedResolveOrgPolicy = jest.mocked(resolveEffectiveOrganizationSsoPolicy);
const mockedResolveDomainAuthority = jest.mocked(resolveSsoAuthorityForDomain);

const ORG_ID = 'org-workspace';
const LINEAR_ORG_ID = 'linear-org-1';
const INTEGRATION_ID = 'linear-integration-1';
const USER_ID = 'kilo-user-1';
const GMAIL_DOMAIN = 'gmail.com';

const identity = { platform: 'linear' as const, teamId: LINEAR_ORG_ID, userId: 'linear-user-1' };
const key = botIdentityRedisKey('linear', LINEAR_ORG_ID, identity.userId);

const orgIntegration = {
  id: INTEGRATION_ID,
  platform: 'linear',
  platform_installation_id: LINEAR_ORG_ID,
  owned_by_organization_id: ORG_ID,
  owned_by_user_id: null,
} as PlatformIntegration;

const personalIntegration = {
  id: INTEGRATION_ID,
  platform: 'linear',
  platform_installation_id: LINEAR_ORG_ID,
  owned_by_organization_id: null,
  owned_by_user_id: USER_ID,
} as PlatformIntegration;

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: USER_ID,
    google_user_email: 'person@example.test',
    web_session_pepper: 'session-pepper',
    api_token_pepper: 'api-pepper',
    blocked_at: null,
    blocked_reason: null,
    personal_account_disabled: false,
    ...overrides,
  } as User;
}

function createState() {
  const store = new Map<string, unknown>();
  const state = {
    get: jest.fn(async (redisKey: string) => store.get(redisKey) ?? null),
    set: jest.fn(async (redisKey: string, value: unknown, _ttl?: number) => {
      store.set(redisKey, value);
    }),
    delete: jest.fn(async (redisKey: string) => {
      store.delete(redisKey);
    }),
  };
  return { store, state: state as unknown as StateAdapter };
}

async function seedLink(
  state: StateAdapter,
  options: {
    webSessionPepper?: string | null;
    apiTokenPepper?: string | null;
    ssoProof?: { kiloSourceOrganizationId?: string; workosOrganizationId?: string };
    kiloUserId?: string;
  } = {}
) {
  await linkKiloUser(state, identity, options.kiloUserId ?? USER_ID, {
    platformIntegrationId: INTEGRATION_ID,
    organizationId: LINEAR_ORG_ID,
    pepperDigest: linearLinkPepperDigest(
      options.webSessionPepper ?? 'session-pepper',
      options.apiTokenPepper ?? 'api-pepper'
    ),
    ssoProof: options.ssoProof ?? {},
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedFindUserById.mockResolvedValue(makeUser());
  mockedIsBotUserAccountAvailable.mockReturnValue(true);
  mockedResolveOrgPolicy.mockResolvedValue({
    status: 'not_required',
    organizationId: ORG_ID,
  });
  mockedResolveDomainAuthority.mockResolvedValue({
    status: 'not_required',
    domain: 'example.test',
  });
});

test('authorizes a bound Linear link for the live account and non-SSO organization', async () => {
  const { state } = createState();
  await seedLink(state);

  const result = await authorizeLinearBotLink({
    state,
    identity,
    platformIntegration: orgIntegration,
    expectedSubject: USER_ID,
  });

  expect(result.authorized).toBe(true);
  if (result.authorized) {
    expect(result.user.id).toBe(USER_ID);
    expect(result.link.kiloUserId).toBe(USER_ID);
  }
});

test('refuses and unlinks after sign-out-everywhere rotates the session pepper', async () => {
  const { store, state } = createState();
  await seedLink(state, { webSessionPepper: 'old-session-pepper' });

  const result = await authorizeLinearBotLink({
    state,
    identity,
    platformIntegration: orgIntegration,
    expectedSubject: USER_ID,
  });

  expect(result).toMatchObject({
    authorized: false,
    reason: 'pepper_mismatch',
    unlinked: true,
  });
  expect(store.has(key)).toBe(false);
});

test('refuses and unlinks after an API token pepper reset', async () => {
  const { store, state } = createState();
  await seedLink(state, { apiTokenPepper: 'old-api-pepper' });

  const result = await authorizeLinearBotLink({
    state,
    identity,
    platformIntegration: orgIntegration,
    expectedSubject: USER_ID,
  });

  expect(result).toMatchObject({ authorized: false, reason: 'pepper_mismatch', unlinked: true });
  expect(store.has(key)).toBe(false);
});

test('enforces live mandatory organization SSO against the recorded browser proof', async () => {
  const requiredPolicy: EffectiveOrganizationSsoPolicy = {
    status: 'required',
    organizationId: ORG_ID,
    source: 'self',
    sourceOrganizationId: ORG_ID,
    domains: ['example.test'],
  };
  mockedResolveOrgPolicy.mockResolvedValue(requiredPolicy);

  const withoutProof = createState();
  await seedLink(withoutProof.state);
  await expect(
    authorizeLinearBotLink({
      state: withoutProof.state,
      identity,
      platformIntegration: orgIntegration,
      expectedSubject: USER_ID,
    })
  ).resolves.toMatchObject({ authorized: false, reason: 'sso_required', unlinked: true });
  expect(withoutProof.store.has(key)).toBe(false);

  const withProof = createState();
  await seedLink(withProof.state, { ssoProof: { kiloSourceOrganizationId: ORG_ID } });
  await expect(
    authorizeLinearBotLink({
      state: withProof.state,
      identity,
      platformIntegration: orgIntegration,
      expectedSubject: USER_ID,
    })
  ).resolves.toMatchObject({ authorized: true });
});

test('enforces non-Gmail domain SSO for personal integrations and exempts Gmail', async () => {
  mockedResolveDomainAuthority.mockResolvedValue({
    status: 'required',
    domain: 'example.test',
    sourceOrganizationId: ORG_ID,
    workosOrganizationId: 'workos-org-1',
  });

  const withoutProof = createState();
  await seedLink(withoutProof.state);
  await expect(
    authorizeLinearBotLink({
      state: withoutProof.state,
      identity,
      platformIntegration: personalIntegration,
      expectedSubject: USER_ID,
    })
  ).resolves.toMatchObject({ authorized: false, reason: 'sso_required', unlinked: true });

  const withProof = createState();
  await seedLink(withProof.state, { ssoProof: { workosOrganizationId: 'workos-org-1' } });
  await expect(
    authorizeLinearBotLink({
      state: withProof.state,
      identity,
      platformIntegration: personalIntegration,
      expectedSubject: USER_ID,
    })
  ).resolves.toMatchObject({ authorized: true });

  mockedFindUserById.mockResolvedValue(makeUser({ google_user_email: `person@${GMAIL_DOMAIN}` }));
  mockedResolveDomainAuthority.mockClear();
  const gmailState = createState();
  await seedLink(gmailState.state);
  await expect(
    authorizeLinearBotLink({
      state: gmailState.state,
      identity,
      platformIntegration: personalIntegration,
      expectedSubject: USER_ID,
    })
  ).resolves.toMatchObject({ authorized: true });
  expect(mockedResolveDomainAuthority).not.toHaveBeenCalled();
});

test('fails closed without deleting the link when primary user lookup is unavailable', async () => {
  const { store, state } = createState();
  await seedLink(state);
  mockedFindUserById.mockRejectedValue(new Error('primary unavailable'));

  const result = await authorizeLinearBotLink({
    state,
    identity,
    platformIntegration: orgIntegration,
    expectedSubject: USER_ID,
  });

  expect(result).toMatchObject({ authorized: false, reason: 'unavailable', unlinked: false });
  expect(store.has(key)).toBe(true);
});

test('does not unlink when the stored link was repointed to a different subject', async () => {
  const seeded = createState();
  await seedLink(seeded.state, { webSessionPepper: 'old-session-pepper' });
  const original = seeded.store.get(key);
  const repointed = {
    ...(original as Record<string, unknown>),
    kiloUserId: 'other-kilo-user',
  };
  const get = jest.fn().mockResolvedValueOnce(original).mockResolvedValueOnce(repointed);
  const deleteKey = jest.fn(async () => {});
  const state = { get, set: jest.fn(), delete: deleteKey } as unknown as StateAdapter;

  const result = await authorizeLinearBotLink({
    state,
    identity,
    platformIntegration: orgIntegration,
    expectedSubject: USER_ID,
  });

  expect(result).toMatchObject({ authorized: false, reason: 'pepper_mismatch', unlinked: false });
  expect(deleteKey).not.toHaveBeenCalled();
  expect(seeded.store.has(key)).toBe(true);
});

test('refuses a link owned by another subject without unlinking it', async () => {
  const { store, state } = createState();
  await seedLink(state, { kiloUserId: 'other-kilo-user' });

  const result = await authorizeLinearBotLink({
    state,
    identity,
    platformIntegration: orgIntegration,
    expectedSubject: USER_ID,
  });

  expect(result).toMatchObject({
    authorized: false,
    reason: 'subject_mismatch',
    unlinked: false,
  });
  expect(store.has(key)).toBe(true);
});
