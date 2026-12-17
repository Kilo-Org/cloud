import { beforeEach, describe, expect, test } from '@jest/globals';
import {
  kilocode_users,
  organization_sso_domains,
  organizations,
  user_auth_provider,
} from '@kilocode/db/schema';
import type * as WebAuthorityHoldModule from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { WebAuthorityHoldUnavailable } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const DIRECTORY_ID = 'directory_anaconda';
const WORKOS_ORG_ID = 'org_anaconda';
const DOMAIN = 'anaconda.com';

type MockUserRow = {
  id: string;
  external_id: string | null;
  google_user_email: string;
  google_user_name: string | null;
  google_user_image_url: string | null;
  hosted_domain: string | null;
  web_session_pepper: string;
  display_name_edited_at: string | null;
  blocked_at: string | null;
  blocked_reason: string | null;
};

type MockProviderRow = {
  provider: string;
  provider_account_id: string;
  email: string;
  avatar_url: string;
  display_name: string | null;
  hosted_domain: string | null;
  uts_import_proof: unknown;
};

const state = {
  byExternalId: [] as {
    id: string;
    email: string;
    name: string | null;
    displayNameEditedAt: string | null;
  }[],
  existingUser: undefined as MockUserRow | undefined,
  lockedUser: undefined as MockUserRow | undefined,
  providers: [] as MockProviderRow[],
  externalProviderOwner: null as string | null,
  ownerRow: { id: ORG_ID, externalOrgId: WORKOS_ORG_ID },
  ssoDomains: [{ domain: DOMAIN }],
  dbUpdates: [] as { table: unknown; values: Record<string, unknown>; inTx: boolean }[],
  txUpdates: [] as { table: unknown; values: Record<string, unknown> }[],
  boundUpdateReturning: [{ id: 'user_1' }] as { id: string }[],
  events: [] as string[],
};

type MockSelectChain = {
  from: jest.Mock<MockSelectChain, [unknown]>;
  where: jest.Mock<MockSelectChain | Promise<MockProviderRow[]>, []>;
  orderBy: jest.Mock<Promise<{ domain: string }[]>, []>;
  limit: jest.Mock<Promise<unknown[]>, []>;
  for: jest.Mock<Promise<MockUserRow[]>, []>;
};

function makeSelectMock(inTx: boolean) {
  return jest.fn((selection?: Record<string, unknown>) => {
    let table: unknown;
    const selectsKiloUserId = selection !== undefined && 'kiloUserId' in selection;
    const chain: MockSelectChain = {
      from: jest.fn((t: unknown): MockSelectChain => {
        table = t;
        return chain;
      }),
      where: jest.fn((): MockSelectChain | Promise<MockProviderRow[]> => {
        if (inTx && table === user_auth_provider && !selectsKiloUserId) {
          return Promise.resolve(state.providers);
        }
        return chain;
      }),
      orderBy: jest.fn(() => {
        if (table === organization_sso_domains) {
          return Promise.resolve(state.ssoDomains);
        }
        return Promise.resolve([]);
      }),
      limit: jest.fn(() => {
        if (inTx && table === user_auth_provider && selectsKiloUserId) {
          return Promise.resolve(
            state.externalProviderOwner ? [{ kiloUserId: state.externalProviderOwner }] : []
          );
        }
        if (table === kilocode_users) {
          return Promise.resolve(state.byExternalId);
        }
        if (table === organizations) {
          state.events.push('select_owner');
          return Promise.resolve([state.ownerRow]);
        }
        return Promise.resolve([]);
      }),
      for: jest.fn(() => {
        if (inTx && table === kilocode_users) {
          state.events.push('lock_user_for_update');
          return Promise.resolve(state.lockedUser ? [state.lockedUser] : []);
        }
        return Promise.resolve([]);
      }),
    };
    return chain;
  });
}

function makeUpdateMock(inTx: boolean) {
  return jest.fn((table: unknown) => ({
    set: jest.fn((values: Record<string, unknown>) => ({
      where: jest.fn(() => {
        state.dbUpdates.push({ table, values, inTx });
        if (inTx) {
          state.txUpdates.push({ table, values });
          return Promise.resolve();
        }
        return {
          returning: jest.fn(() => Promise.resolve(state.boundUpdateReturning)),
        };
      }),
    })),
  }));
}

const mockTx = {
  select: makeSelectMock(true),
  update: makeUpdateMock(true),
};

const mockDb = {
  select: makeSelectMock(false),
  update: makeUpdateMock(false),
};

const mockCreateOrUpdateUser = jest.fn();
const mockFindUserByNormalizedEmail = jest.fn();
const mockSettleWorkosMethod = jest.fn();
const mockReleaseWorkosSettlement = jest.fn();
const mockAnnounceWorkosSettlement = jest.fn();
const mockRequiresWebAuthorityHold = jest.fn();
const mockWithWebAuthorityWriter = jest.fn();
const mockResolveEffectiveOrganizationSsoPolicy = jest.fn();
const mockResolveSsoAuthorityForDomain = jest.fn();
const mockLockSsoDomainAuthorities = jest.fn();
const mockAuthPassesDeletionFence = jest.fn();
const mockPrecomputeDeletionEmailHmac = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: (...args: unknown[]) => mockDb.select(...(args as [Record<string, unknown>?])),
    update: (...args: unknown[]) => mockDb.update(...(args as [unknown])),
  },
}));

jest.mock('@/lib/user', () => ({
  createOrUpdateUser: (...args: unknown[]) => mockCreateOrUpdateUser(...args),
  findUserByNormalizedEmail: (...args: unknown[]) => mockFindUserByNormalizedEmail(...args),
  settleWorkosMethod: (...args: unknown[]) => mockSettleWorkosMethod(...args),
  releaseWorkosSettlement: (...args: unknown[]) => mockReleaseWorkosSettlement(...args),
  announceWorkosSettlement: (...args: unknown[]) => mockAnnounceWorkosSettlement(...args),
}));

jest.mock('@/lib/user/deletion-queue/deletion-identity-fence', () => ({
  authPassesDeletionFence: (...args: unknown[]) => mockAuthPassesDeletionFence(...args),
  precomputeDeletionEmailHmac: (...args: unknown[]) => mockPrecomputeDeletionEmailHmac(...args),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-hold', () => {
  const actual = jest.requireActual<typeof WebAuthorityHoldModule>(
    '@kilocode/web-shared/lib/uts-bff/web-authority-hold'
  );
  return {
    ...actual,
    requiresWebAuthorityHold: (...args: unknown[]) => mockRequiresWebAuthorityHold(...args),
  };
});

jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-outbox', () => ({
  advanceOrganizationAuthorityVersion: jest.fn(),
  enqueueUserAuthority: jest.fn(),
  withWebAuthorityWriter: (work: (tx: unknown) => Promise<unknown>) =>
    mockWithWebAuthorityWriter(work),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: (...args: unknown[]) =>
    mockResolveEffectiveOrganizationSsoPolicy(...args),
  resolveSsoAuthorityForDomain: (...args: unknown[]) => mockResolveSsoAuthorityForDomain(...args),
}));

jest.mock('@kilocode/web-shared/lib/organizations/sso-domain-authority-lock', () => ({
  lockOrganizationHierarchyMutations: jest.fn(),
  lockSsoDomainAuthorities: (...args: unknown[]) => mockLockSsoDomainAuthorities(...args),
}));

jest.mock('@/lib/scim/directory-verified-domains', () => ({
  dnsVerifiedDomains: jest.fn(() => []),
  listVerifiedDomains: jest.fn(async () => []),
  VerifiedDomainLookupError: class extends Error {},
  VerifiedDomainOwnerMissingError: class extends Error {},
}));

import { DirectorySyncConflictError, upsertDirectoryUser } from './directory-sync';

function makeUser(overrides: Partial<MockUserRow> = {}): MockUserRow {
  return {
    id: 'user_1',
    external_id: null,
    google_user_email: 'alice@anaconda.com',
    google_user_name: 'Alice SSO',
    google_user_image_url: 'https://img.example.com/alice.png',
    hosted_domain: DOMAIN,
    web_session_pepper: 'pepper-original',
    display_name_edited_at: null,
    blocked_at: null,
    blocked_reason: null,
    ...overrides,
  };
}

function makeWorkosProvider(overrides: Partial<MockProviderRow> = {}): MockProviderRow {
  return {
    provider: 'workos',
    provider_account_id: 'prof_123',
    email: 'alice@anaconda.com',
    avatar_url: 'https://img.example.com/alice.png',
    display_name: 'Alice',
    hosted_domain: DOMAIN,
    uts_import_proof: null,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  state.byExternalId = [];
  state.existingUser = undefined;
  state.lockedUser = undefined;
  state.providers = [];
  state.externalProviderOwner = null;
  state.ownerRow = { id: ORG_ID, externalOrgId: WORKOS_ORG_ID };
  state.ssoDomains = [{ domain: DOMAIN }];
  state.dbUpdates = [];
  state.txUpdates = [];
  state.boundUpdateReturning = [{ id: 'user_1' }];
  state.events = [];

  mockFindUserByNormalizedEmail.mockImplementation(async () => {
    state.events.push('find_user_by_normalized_email');
    return state.existingUser;
  });
  mockRequiresWebAuthorityHold.mockResolvedValue(false);
  mockWithWebAuthorityWriter.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) =>
    work(mockTx)
  );
  mockLockSsoDomainAuthorities.mockImplementation(async () => {
    state.events.push('lock_sso_domain_authorities');
  });
  mockResolveEffectiveOrganizationSsoPolicy.mockResolvedValue({
    status: 'required',
    domains: [DOMAIN],
    sourceOrganizationId: ORG_ID,
    workosOrganizationId: WORKOS_ORG_ID,
  });
  mockResolveSsoAuthorityForDomain.mockResolvedValue({
    status: 'required',
    domain: DOMAIN,
    sourceOrganizationId: ORG_ID,
    workosOrganizationId: WORKOS_ORG_ID,
  });
  mockPrecomputeDeletionEmailHmac.mockResolvedValue('hmac-alice');
  mockAuthPassesDeletionFence.mockResolvedValue(true);
});

describe('upsertDirectoryUser', () => {
  test('binds an interactive verified WorkOS SSO user in place without rotating sessions or wiping hosted_domain', async () => {
    const user = makeUser({
      google_user_name: 'Custom Edited Name',
      display_name_edited_at: '2026-03-01T00:00:00.000Z',
    });
    state.existingUser = user;
    state.lockedUser = user;
    state.providers = [makeWorkosProvider()];

    const result = await upsertDirectoryUser('directory_user_1', {
      directoryId: DIRECTORY_ID,
      email: 'alice@anaconda.com',
      firstName: 'Directory',
      lastName: 'Name',
    });

    expect(result).toEqual({ id: 'user_1', created: false });
    expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    expect(mockSettleWorkosMethod).not.toHaveBeenCalled();
    expect(mockReleaseWorkosSettlement).not.toHaveBeenCalled();
    expect(mockAnnounceWorkosSettlement).not.toHaveBeenCalled();
    expect(mockLockSsoDomainAuthorities).toHaveBeenCalledWith(mockTx, [DOMAIN]);
    expect(state.events).toEqual([
      'select_owner',
      'find_user_by_normalized_email',
      'lock_sso_domain_authorities',
      'lock_user_for_update',
    ]);
    expect(state.txUpdates).toEqual([
      {
        table: kilocode_users,
        values: { external_id: 'directory_user_1' },
      },
    ]);
  });

  test('backfills an email-fallback display name when binding an unedited interactive WorkOS SSO user', async () => {
    const user = makeUser({
      google_user_name: 'alice@anaconda.com',
      display_name_edited_at: null,
    });
    state.existingUser = user;
    state.lockedUser = user;
    state.providers = [makeWorkosProvider()];

    const result = await upsertDirectoryUser('directory_user_1', {
      directoryId: DIRECTORY_ID,
      email: 'alice@anaconda.com',
      firstName: 'Alice',
      lastName: 'Smith',
    });

    expect(result).toEqual({ id: 'user_1', created: false });
    expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    expect(state.txUpdates).toEqual([
      {
        table: kilocode_users,
        values: { external_id: 'directory_user_1', google_user_name: 'Alice Smith' },
      },
    ]);
  });

  test('settles mixed interactive WorkOS + non-WorkOS accounts while preserving prof_123, hosted_domain, and SCIM display-name backfill', async () => {
    const user = makeUser({
      google_user_name: 'alice@anaconda.com',
      display_name_edited_at: null,
    });
    state.existingUser = user;
    state.lockedUser = user;
    state.providers = [
      makeWorkosProvider({ display_name: 'Alice Smith' }),
      {
        provider: 'github',
        provider_account_id: 'gh_456',
        email: 'alice@anaconda.com',
        avatar_url: '',
        display_name: null,
        hosted_domain: '@@github@@',
        uts_import_proof: null,
      },
    ];
    const settled = {
      user: { ...user, web_session_pepper: 'pepper-rotated' },
      linkedAt: new Date().toISOString(),
      replacedProviders: ['github'],
      revokedDeviceSessionIds: [],
    };
    mockSettleWorkosMethod.mockResolvedValue(settled);

    const result = await upsertDirectoryUser('directory_user_1', {
      directoryId: DIRECTORY_ID,
      email: 'alice@anaconda.com',
      firstName: 'Alice',
      lastName: 'Smith',
    });

    expect(result).toEqual({ id: 'user_1', created: false });
    expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    expect(mockSettleWorkosMethod).toHaveBeenCalledWith(
      mockTx,
      user,
      expect.objectContaining({
        provider: 'workos',
        provider_account_id: 'prof_123',
        hosted_domain: DOMAIN,
        google_user_email: 'alice@anaconda.com',
        google_user_name: 'alice@anaconda.com',
      }),
      expect.objectContaining({ retireRemovedMethods: true })
    );
    expect(state.txUpdates).toEqual([
      {
        table: kilocode_users,
        values: { external_id: 'directory_user_1', google_user_name: 'Alice Smith' },
      },
    ]);
    expect(mockReleaseWorkosSettlement).toHaveBeenCalledWith({
      ...settled,
      user: { ...settled.user, google_user_name: 'Alice Smith' },
    });
    expect(mockAnnounceWorkosSettlement).toHaveBeenCalledTimes(1);
  });

  test('settles an existing non-WorkOS (Google/GitHub) user atomically under FOR UPDATE without falling through to createOrUpdateUser', async () => {
    const user = makeUser({
      google_user_name: 'alice@anaconda.com',
      display_name_edited_at: null,
      hosted_domain: null,
    });
    state.existingUser = user;
    state.lockedUser = user;
    state.providers = [
      {
        provider: 'google',
        provider_account_id: 'google_123',
        email: 'alice@anaconda.com',
        avatar_url: '',
        display_name: null,
        hosted_domain: null,
        uts_import_proof: null,
      },
    ];
    const settled = {
      user: { ...user, web_session_pepper: 'pepper-rotated' },
      linkedAt: new Date().toISOString(),
      replacedProviders: ['google'],
      revokedDeviceSessionIds: ['dev_1'],
    };
    mockSettleWorkosMethod.mockResolvedValue(settled);

    const result = await upsertDirectoryUser('directory_user_1', {
      directoryId: DIRECTORY_ID,
      email: 'alice@anaconda.com',
      firstName: 'Alice',
      lastName: 'Smith',
    });

    expect(result).toEqual({ id: 'user_1', created: false });
    expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    expect(mockLockSsoDomainAuthorities).toHaveBeenCalledWith(mockTx, [DOMAIN]);
    expect(state.events).toEqual([
      'select_owner',
      'find_user_by_normalized_email',
      'lock_sso_domain_authorities',
      'lock_user_for_update',
    ]);
    expect(mockSettleWorkosMethod).toHaveBeenCalledWith(
      mockTx,
      user,
      {
        google_user_email: 'alice@anaconda.com',
        google_user_name: 'alice@anaconda.com',
        google_user_image_url: '',
        hosted_domain: null,
        provider: 'workos',
        provider_account_id: 'directory_user_1',
      },
      { retireRemovedMethods: true }
    );
    expect(state.txUpdates).toEqual([
      {
        table: kilocode_users,
        values: { external_id: 'directory_user_1', google_user_name: 'Alice Smith' },
      },
    ]);
    expect(mockReleaseWorkosSettlement).toHaveBeenCalledWith({
      ...settled,
      user: { ...settled.user, google_user_name: 'Alice Smith' },
    });
    expect(mockAnnounceWorkosSettlement).toHaveBeenCalledWith(
      {
        google_user_email: 'alice@anaconda.com',
        display_name: null,
      },
      {
        ...settled,
        user: { ...settled.user, google_user_name: 'Alice Smith' },
      }
    );
  });

  test('respects display_name_edited_at during atomic non-WorkOS takeover', async () => {
    const user = makeUser({
      google_user_name: 'alice@anaconda.com',
      display_name_edited_at: '2026-03-01T00:00:00.000Z',
      hosted_domain: null,
    });
    state.existingUser = user;
    state.lockedUser = user;
    state.providers = [
      {
        provider: 'google',
        provider_account_id: 'google_123',
        email: 'alice@anaconda.com',
        avatar_url: '',
        display_name: null,
        hosted_domain: null,
        uts_import_proof: null,
      },
    ];
    const settled = {
      user: { ...user, web_session_pepper: 'pepper-rotated' },
      linkedAt: new Date().toISOString(),
      replacedProviders: ['google'],
      revokedDeviceSessionIds: [],
    };
    mockSettleWorkosMethod.mockResolvedValue(settled);

    const result = await upsertDirectoryUser('directory_user_1', {
      directoryId: DIRECTORY_ID,
      email: 'alice@anaconda.com',
      firstName: 'Alice',
      lastName: 'Smith',
    });

    expect(result).toEqual({ id: 'user_1', created: false });
    expect(state.txUpdates).toEqual([
      {
        table: kilocode_users,
        values: { external_id: 'directory_user_1' },
      },
    ]);
  });

  test('refuses atomic takeover when (workos, externalId) is already owned by another Kilo account', async () => {
    const user = makeUser({ hosted_domain: null });
    state.existingUser = user;
    state.lockedUser = user;
    state.providers = [
      {
        provider: 'google',
        provider_account_id: 'google_123',
        email: 'alice@anaconda.com',
        avatar_url: '',
        display_name: null,
        hosted_domain: null,
        uts_import_proof: null,
      },
    ];
    state.externalProviderOwner = 'user_other';

    await expect(
      upsertDirectoryUser('directory_user_1', {
        directoryId: DIRECTORY_ID,
        email: 'alice@anaconda.com',
        firstName: 'Alice',
        lastName: 'Smith',
      })
    ).rejects.toMatchObject({
      code: 'account_bound_to_other_directory_user',
    });
    expect(mockSettleWorkosMethod).not.toHaveBeenCalled();
    expect(state.txUpdates).toEqual([]);
  });

  test('creates a brand-new SCIM user with hosted_domain: null and newAccountOnly: true after domain check', async () => {
    state.existingUser = undefined;
    mockCreateOrUpdateUser.mockResolvedValue({
      success: true,
      isNew: true,
      user: makeUser({ id: 'user_new', hosted_domain: null }),
    });
    state.boundUpdateReturning = [{ id: 'user_new' }];

    const result = await upsertDirectoryUser('directory_user_new', {
      directoryId: DIRECTORY_ID,
      email: 'newperson@anaconda.com',
      firstName: 'New',
      lastName: 'Person',
    });

    expect(result).toEqual({ id: 'user_new', created: true });
    expect(mockWithWebAuthorityWriter).not.toHaveBeenCalled();
    expect(state.events).toEqual(['select_owner', 'find_user_by_normalized_email']);
    expect(mockCreateOrUpdateUser).toHaveBeenCalledWith(
      expect.objectContaining({
        google_user_email: 'newperson@anaconda.com',
        hosted_domain: null,
        provider: 'workos',
        provider_account_id: 'directory_user_new',
      }),
      undefined,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipSignupAdmission: true, newAccountOnly: true }
    );
  });

  test('routes raced-in EMAIL-ALREADY-USED accounts through bindExistingDirectoryUser', async () => {
    const racedUser = makeUser({ id: 'user_raced' });
    state.lockedUser = racedUser;
    state.providers = [makeWorkosProvider()];
    mockFindUserByNormalizedEmail.mockResolvedValueOnce(undefined).mockResolvedValueOnce(racedUser);
    mockCreateOrUpdateUser.mockResolvedValue({
      success: false,
      error: 'EMAIL-ALREADY-USED',
    });

    const result = await upsertDirectoryUser('directory_user_1', {
      directoryId: DIRECTORY_ID,
      email: 'alice@anaconda.com',
      firstName: 'Alice',
      lastName: 'Smith',
    });

    expect(result).toEqual({ id: 'user_raced', created: false });
    expect(mockCreateOrUpdateUser).toHaveBeenCalledTimes(1);
    expect(mockSettleWorkosMethod).not.toHaveBeenCalled();
    expect(state.txUpdates).toEqual([
      {
        table: kilocode_users,
        values: { external_id: 'directory_user_1' },
      },
    ]);
  });

  test('throws account_bound_to_other_directory_user when bound before or under lock', async () => {
    state.existingUser = makeUser({ external_id: 'directory_user_other' });

    await expect(
      upsertDirectoryUser('directory_user_1', {
        directoryId: DIRECTORY_ID,
        email: 'alice@anaconda.com',
        firstName: 'Alice',
        lastName: 'Smith',
      })
    ).rejects.toMatchObject({
      code: 'account_bound_to_other_directory_user',
    });

    // Also verify TOCTOU race caught under FOR UPDATE lock.
    state.existingUser = makeUser({ external_id: null });
    state.lockedUser = makeUser({ external_id: 'directory_user_winner' });

    await expect(
      upsertDirectoryUser('directory_user_1', {
        directoryId: DIRECTORY_ID,
        email: 'alice@anaconda.com',
        firstName: 'Alice',
        lastName: 'Smith',
      })
    ).rejects.toMatchObject({
      code: 'account_bound_to_other_directory_user',
    });
  });

  test('refuses blocked or deletion-fenced interactive WorkOS SSO accounts', async () => {
    const blocked = makeUser({ blocked_at: '2026-03-01T00:00:00.000Z' });
    state.existingUser = blocked;
    state.lockedUser = blocked;
    state.providers = [makeWorkosProvider()];

    await expect(
      upsertDirectoryUser('directory_user_1', {
        directoryId: DIRECTORY_ID,
        email: 'alice@anaconda.com',
        firstName: 'Alice',
        lastName: 'Smith',
      })
    ).rejects.toBeInstanceOf(DirectorySyncConflictError);

    const fenced = makeUser();
    state.existingUser = fenced;
    state.lockedUser = fenced;
    mockAuthPassesDeletionFence.mockResolvedValue(false);

    await expect(
      upsertDirectoryUser('directory_user_1', {
        directoryId: DIRECTORY_ID,
        email: 'alice@anaconda.com',
        firstName: 'Alice',
        lastName: 'Smith',
      })
    ).rejects.toMatchObject({ code: 'user_provisioning_failed' });
  });

  test('preserves requiresWebAuthorityHold gate before writing and rechecks it inside the FOR UPDATE transaction', async () => {
    const user = makeUser();
    state.existingUser = user;
    state.lockedUser = user;
    state.providers = [makeWorkosProvider()];
    mockRequiresWebAuthorityHold.mockResolvedValue(true);

    await expect(
      upsertDirectoryUser('directory_user_1', {
        directoryId: DIRECTORY_ID,
        email: 'alice@anaconda.com',
        firstName: 'Alice',
        lastName: 'Smith',
      })
    ).rejects.toBeInstanceOf(WebAuthorityHoldUnavailable);
    expect(mockWithWebAuthorityWriter).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();

    // Hold engaged concurrently between pre-check and FOR UPDATE lock.
    mockRequiresWebAuthorityHold.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await expect(
      upsertDirectoryUser('directory_user_1', {
        directoryId: DIRECTORY_ID,
        email: 'alice@anaconda.com',
        firstName: 'Alice',
        lastName: 'Smith',
      })
    ).rejects.toBeInstanceOf(WebAuthorityHoldUnavailable);
    expect(mockRequiresWebAuthorityHold).toHaveBeenLastCalledWith(user.id, mockTx);
    expect(mockSettleWorkosMethod).not.toHaveBeenCalled();
    expect(state.txUpdates).toEqual([]);
  });
});
