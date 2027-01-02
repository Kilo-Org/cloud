import { beforeEach, describe, expect, it } from '@jest/globals';
import { isValidElement } from 'react';
import UserDetailPage from './page';
import { requireAdminPage, AdminStepUpGate } from '@/lib/admin/require-admin-page';
import { Card } from '@/components/ui/card';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  organization_memberships,
  user_admin_notes,
  user_auth_provider,
} from '@kilocode/db/schema';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { getCrossAccountEmailConflicts, inferRowlessAuthProviders } from '@/lib/user';
import { utsRecoveryState } from '@/lib/user/uts-recovery-state';
import { getBalanceForUser } from '@kilocode/web-shared/lib/user/balance';
import { hasReceivedAnyFreeWelcomeCredits } from '@kilocode/web-shared/lib/welcomeCredits';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getLowerDomainFromEmail, normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import {
  getPaymentStatusByUserIds,
  describePaymentMethods,
} from '@kilocode/web-shared/lib/admin-utils-serverside';
import { toClientUser } from '@/lib/user/client-user';
import { getPromoCreditCategories } from '@kilocode/web-shared/lib/promoCreditCategories';
import { toGuiCreditCategory } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';

jest.mock('@/components/ui/card', () => ({
  Card: () => null,
  CardContent: () => null,
  CardDescription: () => null,
  CardHeader: () => null,
  CardTitle: () => null,
}));
jest.mock('@/app/admin/components/UserAdmin/UserAdminDashboard', () => ({
  UserAdminDashboard: () => null,
}));
jest.mock('@/lib/admin/require-admin-page', () => ({
  requireAdminPage: jest.fn(),
  AdminStepUpGate: () => null,
}));
jest.mock('@/lib/user/client-user', () => ({
  toClientUser: jest.fn(),
}));
jest.mock('@/lib/user', () => ({
  getCrossAccountEmailConflicts: jest.fn(),
  inferRowlessAuthProviders: jest.fn(),
}));
jest.mock('@/lib/user/uts-recovery-state', () => ({
  utsRecoveryState: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    query: {
      user_admin_notes: { findMany: jest.fn() },
      kilocode_users: { findMany: jest.fn() },
      auto_top_up_configs: { findFirst: jest.fn() },
    },
    select: jest.fn(),
    selectDistinct: jest.fn(),
  },
}));
jest.mock('@kilocode/db/schema', () => ({
  kilocode_users: {
    id: 'kilocode_users.id',
    google_user_name: 'kilocode_users.google_user_name',
    google_user_email: 'kilocode_users.google_user_email',
  },
  user_admin_notes: {
    kilo_user_id: 'user_admin_notes.kilo_user_id',
    admin_kilo_user_id: 'user_admin_notes.admin_kilo_user_id',
    created_at: 'user_admin_notes.created_at',
  },
  organization_memberships: {
    kilo_user_id: 'organization_memberships.kilo_user_id',
    organization_id: 'organization_memberships.organization_id',
    joined_at: 'organization_memberships.joined_at',
  },
  organizations: { id: 'organizations.id' },
  auto_top_up_configs: { owned_by_user_id: 'auto_top_up_configs.owned_by_user_id' },
  user_auth_provider: {
    provider: 'user_auth_provider.provider',
    email: 'user_auth_provider.email',
    kilo_user_id: 'user_auth_provider.kilo_user_id',
  },
}));
jest.mock('drizzle-orm', () => ({
  eq: jest.fn((...args: unknown[]) => args),
  desc: jest.fn((value: unknown) => value),
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isUserBlacklistedByDomain: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/admin-utils-serverside', () => ({
  getPaymentStatusByUserIds: jest.fn(),
  describePaymentMethods: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/balance', () => ({
  getBalanceForUser: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/welcomeCredits', () => ({
  hasReceivedAnyFreeWelcomeCredits: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveSsoAuthorityForDomain: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/email-address', () => ({
  getLowerDomainFromEmail: jest.fn(),
  normalizeEmail: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/promoCreditCategories', () => ({
  getPromoCreditCategories: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/PromoCreditCategoryConfig', () => ({
  toGuiCreditCategory: jest.fn(),
}));

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let notesQuery: () => Promise<unknown[]>;
let organizationQuery: () => Promise<unknown[]>;
let authProvidersQuery: () => Promise<unknown[]>;
const leftJoinSpy = jest.fn();

function createSelectBuilder() {
  let table: unknown;
  const builder: Record<string, unknown> = {};
  builder.from = (target: unknown) => {
    table = target;
    return builder;
  };
  builder.innerJoin = () => builder;
  builder.leftJoin = (...args: unknown[]) => {
    leftJoinSpy(...args);
    return builder;
  };
  builder.where = () => builder;
  builder.orderBy = () => {
    if (table === user_admin_notes) return notesQuery();
    if (table === organization_memberships) return organizationQuery();
    if (table === user_auth_provider) return authProvidersQuery();
    return Promise.resolve([]);
  };
  return builder;
}

async function flushMicrotasks() {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

const mockDb = db as unknown as {
  query: {
    user_admin_notes: { findMany: jest.Mock };
    kilocode_users: { findMany: jest.Mock };
    auto_top_up_configs: { findFirst: jest.Mock };
  };
  select: jest.Mock;
  selectDistinct: jest.Mock;
};

const user = { id: 'user-1', google_user_email: 'alice@example.com' };

function configureDefaultMocks() {
  notesQuery = () => Promise.resolve([]);
  organizationQuery = () => Promise.resolve([]);
  authProvidersQuery = () => Promise.resolve([{ provider: 'google', email: 'alice@example.com' }]);
  leftJoinSpy.mockClear();

  jest.mocked(requireAdminPage).mockResolvedValue({
    user: { id: 'admin-1' } as never,
    stepUp: null,
  });
  jest.mocked(findUserById).mockResolvedValue(user as never);
  mockDb.query.user_admin_notes.findMany.mockResolvedValue([]);
  mockDb.query.kilocode_users.findMany.mockResolvedValue([]);
  mockDb.query.auto_top_up_configs.findFirst.mockResolvedValue(null);
  mockDb.select.mockImplementation(() => createSelectBuilder());
  mockDb.selectDistinct.mockImplementation(() => createSelectBuilder());
  jest.mocked(getPaymentStatusByUserIds).mockResolvedValue({
    'user-1': [{ id: 'pm-1' }],
  } as never);
  jest.mocked(describePaymentMethods).mockReturnValue({} as never);
  jest.mocked(getBalanceForUser).mockResolvedValue({ balance: 10 } as never);
  jest.mocked(hasReceivedAnyFreeWelcomeCredits).mockResolvedValue(false);
  jest.mocked(getCrossAccountEmailConflicts).mockResolvedValue(new Map());
  jest.mocked(inferRowlessAuthProviders).mockReturnValue([]);
  jest.mocked(resolveSsoAuthorityForDomain).mockResolvedValue({
    status: 'not_required',
  } as never);
  jest.mocked(getLowerDomainFromEmail).mockReturnValue('example.com');
  jest.mocked(normalizeEmail).mockImplementation((email: string) => email.toLowerCase());
  jest.mocked(isUserBlacklistedByDomain).mockResolvedValue(false);
  jest.mocked(utsRecoveryState).mockResolvedValue(null as never);
  jest.mocked(toClientUser).mockReturnValue({ id: 'user-1' } as never);
  jest.mocked(getPromoCreditCategories).mockResolvedValue([]);
  jest.mocked(toGuiCreditCategory).mockImplementation(category => category as never);
}

describe('UserDetailPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    configureDefaultMocks();
  });

  it('starts identifier-only loaders before findUserById resolves and joins note authors in one query', async () => {
    const userDeferred = createDeferred<typeof user | null>();
    jest.mocked(findUserById).mockReturnValue(userDeferred.promise as never);
    const notesDeferred = createDeferred<unknown[]>();
    notesQuery = () => notesDeferred.promise;
    const authDeferred = createDeferred<unknown[]>();
    authProvidersQuery = () => authDeferred.promise;

    const pagePromise = UserDetailPage({ params: Promise.resolve({ id: 'user-1' }) });
    await flushMicrotasks();

    expect(findUserById).toHaveBeenCalledWith('user-1');
    expect(mockDb.select).toHaveBeenCalled();
    expect(mockDb.selectDistinct).toHaveBeenCalled();
    expect(leftJoinSpy).toHaveBeenCalledTimes(1);
    expect(leftJoinSpy).toHaveBeenCalledWith(
      kilocode_users,
      expect.arrayContaining([user_admin_notes.admin_kilo_user_id, kilocode_users.id])
    );
    expect(getPaymentStatusByUserIds).toHaveBeenCalledWith(['user-1']);
    expect(hasReceivedAnyFreeWelcomeCredits).toHaveBeenCalledWith('user-1');
    expect(mockDb.query.auto_top_up_configs.findFirst).toHaveBeenCalledTimes(1);
    expect(utsRecoveryState).toHaveBeenCalledWith('user-1');

    expect(mockDb.query.user_admin_notes.findMany).not.toHaveBeenCalled();
    expect(mockDb.query.kilocode_users.findMany).not.toHaveBeenCalled();
    expect(getBalanceForUser).not.toHaveBeenCalled();
    expect(resolveSsoAuthorityForDomain).not.toHaveBeenCalled();
    expect(isUserBlacklistedByDomain).not.toHaveBeenCalled();
    expect(inferRowlessAuthProviders).not.toHaveBeenCalled();
    expect(getCrossAccountEmailConflicts).not.toHaveBeenCalled();

    userDeferred.resolve(user);
    await flushMicrotasks();

    expect(getBalanceForUser).toHaveBeenCalledWith(user as never);
    expect(resolveSsoAuthorityForDomain).toHaveBeenCalledWith('example.com');
    expect(isUserBlacklistedByDomain).toHaveBeenCalledWith({
      google_user_email: 'alice@example.com',
    });
    expect(getCrossAccountEmailConflicts).not.toHaveBeenCalled();

    const notesRows = [
      {
        note: { id: 'note-1', created_at: new Date(1) },
        admin_kilo_user: {
          id: 'admin-1',
          google_user_name: 'Admin',
          google_user_email: 'admin@example.com',
        },
      },
      {
        note: { id: 'note-2', created_at: new Date(0) },
        admin_kilo_user: null,
      },
      {
        note: { id: 'note-3', created_at: new Date(-1) },
        admin_kilo_user: { id: null, google_user_name: null, google_user_email: null },
      },
    ];
    notesDeferred.resolve(notesRows);
    authDeferred.resolve([{ provider: 'google', email: 'alice@example.com' }]);

    const element = await pagePromise;
    expect(isValidElement(element)).toBe(true);
    expect(mockDb.query.user_admin_notes.findMany).not.toHaveBeenCalled();
    expect(mockDb.query.kilocode_users.findMany).not.toHaveBeenCalled();
    expect(leftJoinSpy).toHaveBeenCalledTimes(1);
    expect(getCrossAccountEmailConflicts).toHaveBeenCalledWith(['alice@example.com'], 'user-1');
    expect(element.props.admin_notes).toEqual([
      {
        ...notesRows[0].note,
        admin_kilo_user: notesRows[0].admin_kilo_user,
      },
      { ...notesRows[1].note, admin_kilo_user: null },
      { ...notesRows[2].note, admin_kilo_user: null },
    ]);
  });

  it('starts user-row-dependent loaders as soon as the user resolves without waiting on unrelated loaders', async () => {
    const notesDeferred = createDeferred<unknown[]>();
    const organizationDeferred = createDeferred<unknown[]>();
    notesQuery = () => notesDeferred.promise;
    organizationQuery = () => organizationDeferred.promise;

    const pagePromise = UserDetailPage({ params: Promise.resolve({ id: 'user-1' }) });
    await flushMicrotasks();

    expect(getBalanceForUser).toHaveBeenCalledWith(user as never);
    expect(resolveSsoAuthorityForDomain).toHaveBeenCalledWith('example.com');
    expect(isUserBlacklistedByDomain).toHaveBeenCalledWith({
      google_user_email: 'alice@example.com',
    });

    notesDeferred.resolve([]);
    organizationDeferred.resolve([]);
    await pagePromise;
  });

  it('chains conflict lookup off linked auth rows without waiting for the user lookup', async () => {
    const userDeferred = createDeferred<typeof user | null>();
    jest.mocked(findUserById).mockReturnValue(userDeferred.promise as never);

    const pagePromise = UserDetailPage({ params: Promise.resolve({ id: 'user-1' }) });
    await flushMicrotasks();

    expect(getCrossAccountEmailConflicts).toHaveBeenCalledWith(['alice@example.com'], 'user-1');
    expect(inferRowlessAuthProviders).not.toHaveBeenCalled();

    userDeferred.resolve(user);
    await pagePromise;
  });

  it('infers rowless auth providers and checks conflicts only after the user resolves', async () => {
    const userDeferred = createDeferred<typeof user | null>();
    jest.mocked(findUserById).mockReturnValue(userDeferred.promise as never);
    authProvidersQuery = () => Promise.resolve([]);
    jest.mocked(inferRowlessAuthProviders).mockReturnValue(['google']);

    const pagePromise = UserDetailPage({ params: Promise.resolve({ id: 'user-1' }) });
    await flushMicrotasks();

    expect(inferRowlessAuthProviders).not.toHaveBeenCalled();
    expect(getCrossAccountEmailConflicts).not.toHaveBeenCalled();

    userDeferred.resolve(user);
    await flushMicrotasks();

    expect(inferRowlessAuthProviders).toHaveBeenCalledWith(user as never);
    expect(getCrossAccountEmailConflicts).toHaveBeenCalledWith(['alice@example.com'], 'user-1');

    const element = await pagePromise;
    expect(element.props.login_methods).toEqual([
      {
        provider: 'google',
        email: 'alice@example.com',
        source: 'inferred',
        email_relation: 'primary',
      },
    ]);
  });

  it('short-circuits before user queries when admin auth requires step-up', async () => {
    jest.mocked(requireAdminPage).mockResolvedValue({
      user: null,
      stepUp: { code: 'STEP_UP_REQUIRED' } as never,
    });

    const element = await UserDetailPage({ params: Promise.resolve({ id: 'user-1' }) });

    expect(isValidElement(element)).toBe(true);
    expect(element.type).toBe(AdminStepUpGate);
    expect(findUserById).not.toHaveBeenCalled();
    expect(getBalanceForUser).not.toHaveBeenCalled();
    expect(getPromoCreditCategories).not.toHaveBeenCalled();
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it('starts promo credit category loading concurrently with user detail loading', async () => {
    const userDeferred = createDeferred<unknown>();
    const promoDeferred = createDeferred<{ key: string }[]>();
    jest.mocked(findUserById).mockImplementation(() => userDeferred.promise as never);
    jest.mocked(getPromoCreditCategories).mockImplementation(() => promoDeferred.promise as never);

    const pagePromise = UserDetailPage({ params: Promise.resolve({ id: 'user-1' }) });
    await flushMicrotasks();

    expect(getPromoCreditCategories).toHaveBeenCalledTimes(1);
    expect(findUserById).toHaveBeenCalledWith('user-1');

    const mapped = { key: 'promo', label: 'Promo' };
    jest.mocked(toGuiCreditCategory).mockReturnValue(mapped as never);
    promoDeferred.resolve([{ key: 'promo' }]);
    userDeferred.resolve(user);

    const element = await pagePromise;
    expect(element.props.promoCreditCategories).toEqual([mapped]);
  });

  it('returns not-found without waiting for pending promo credit categories', async () => {
    const promoDeferred = createDeferred<{ key: string }[]>();
    jest.mocked(findUserById).mockResolvedValue(null as never);
    jest.mocked(getPromoCreditCategories).mockImplementation(() => promoDeferred.promise as never);

    const element = await UserDetailPage({ params: Promise.resolve({ id: 'missing' }) });

    expect(isValidElement(element)).toBe(true);
    expect(element.type).toBe(Card);
    promoDeferred.reject(new Error('late promo failure'));
    await flushMicrotasks();
  });

  it('propagates getUserData errors without unhandled promo rejections', async () => {
    jest.mocked(getBalanceForUser).mockRejectedValue(new Error('user data failed'));
    jest.mocked(getPromoCreditCategories).mockRejectedValue(new Error('promo failed'));

    await expect(UserDetailPage({ params: Promise.resolve({ id: 'user-1' }) })).rejects.toThrow(
      'user data failed'
    );
    await flushMicrotasks();
  });

  it('propagates promo credit category errors for existing users', async () => {
    const promoError = new Error('promo unavailable');
    jest.mocked(getPromoCreditCategories).mockRejectedValue(promoError);

    await expect(UserDetailPage({ params: Promise.resolve({ id: 'user-1' }) })).rejects.toBe(
      promoError
    );
  });

  it('awaits in-flight wave-1 loaders and skips user-dependent queries when user is missing', async () => {
    const notesDeferred = createDeferred<unknown[]>();
    notesQuery = () => notesDeferred.promise;
    jest.mocked(findUserById).mockResolvedValue(null as never);

    let settled = false;
    const pagePromise = UserDetailPage({ params: Promise.resolve({ id: 'missing' }) });
    void pagePromise.then(() => {
      settled = true;
    });
    await flushMicrotasks();

    expect(mockDb.select).toHaveBeenCalled();
    expect(getPaymentStatusByUserIds).toHaveBeenCalledWith(['missing']);
    expect(hasReceivedAnyFreeWelcomeCredits).toHaveBeenCalledWith('missing');
    expect(utsRecoveryState).toHaveBeenCalledWith('missing');
    expect(mockDb.query.user_admin_notes.findMany).not.toHaveBeenCalled();
    expect(mockDb.query.kilocode_users.findMany).not.toHaveBeenCalled();
    expect(getBalanceForUser).not.toHaveBeenCalled();
    expect(resolveSsoAuthorityForDomain).not.toHaveBeenCalled();
    expect(isUserBlacklistedByDomain).not.toHaveBeenCalled();
    expect(inferRowlessAuthProviders).not.toHaveBeenCalled();
    expect(settled).toBe(false);

    notesDeferred.resolve([]);
    const element = await pagePromise;
    expect(isValidElement(element)).toBe(true);
    expect(element.type).toBe(Card);
    expect(settled).toBe(true);
  });

  it('overrides stale top-level credit fields with the reconciled balance snapshot', async () => {
    jest.mocked(toClientUser).mockReturnValue({
      id: 'user-1',
      microdollars_used: 1,
      total_microdollars_acquired: 2,
      next_credit_expiration_at: '1999-01-01T00:00:00.000Z',
    } as never);
    jest.mocked(getBalanceForUser).mockResolvedValue({
      balance: 42,
      microdollars_used: 333,
      total_microdollars_acquired: 444,
      next_credit_expiration_at: '2030-01-01T00:00:00.000Z',
    });

    const element = await UserDetailPage({ params: Promise.resolve({ id: 'user-1' }) });

    expect(element.props).toMatchObject({
      creditInfo: {
        balance: 42,
        microdollars_used: 333,
        total_microdollars_acquired: 444,
        next_credit_expiration_at: '2030-01-01T00:00:00.000Z',
      },
      microdollars_used: 333,
      total_microdollars_acquired: 444,
      next_credit_expiration_at: '2030-01-01T00:00:00.000Z',
    });
  });

  it('preserves conflict, primary, and different email relation precedence and props', async () => {
    authProvidersQuery = () =>
      Promise.resolve([
        { provider: 'github', email: 'conflict@example.com' },
        { provider: 'google', email: 'alice@example.com' },
        { provider: 'gitlab', email: 'other@example.com' },
      ]);
    jest
      .mocked(getCrossAccountEmailConflicts)
      .mockResolvedValue(new Map([['conflict@example.com', true]]) as never);
    jest.mocked(getLowerDomainFromEmail).mockReturnValue(null);
    jest.mocked(isUserBlacklistedByDomain).mockResolvedValue(true);
    jest.mocked(hasReceivedAnyFreeWelcomeCredits).mockResolvedValue(true);

    const element = await UserDetailPage({ params: Promise.resolve({ id: 'user-1' }) });

    expect(resolveSsoAuthorityForDomain).not.toHaveBeenCalled();
    expect(describePaymentMethods).toHaveBeenCalled();
    expect(element.props).toMatchObject({
      id: 'user-1',
      creditInfo: { balance: 10 },
      autoTopUpConfig: null,
      is_blacklisted_by_domain: true,
      is_sso_protected_domain: false,
      uts_recovery_state: null,
      login_methods: [
        { provider: 'github', email: 'conflict@example.com', email_relation: 'conflict' },
        { provider: 'google', email: 'alice@example.com', email_relation: 'primary' },
        { provider: 'gitlab', email: 'other@example.com', email_relation: 'different' },
      ],
    });
  });
});
