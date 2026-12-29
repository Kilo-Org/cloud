import { beforeEach, describe, expect, it } from '@jest/globals';
import { isValidElement } from 'react';
import UserDetailPage from './page';
import { requireAdminPage, AdminStepUpGate } from '@/lib/admin/require-admin-page';
import { Card } from '@/components/ui/card';
import { db } from '@kilocode/web-shared/lib/drizzle';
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
  kilocode_users: { id: 'kilocode_users.id' },
  user_admin_notes: { kilo_user_id: 'user_admin_notes.kilo_user_id', created_at: 'created_at' },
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
  inArray: jest.fn((...args: unknown[]) => args),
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

function chainWithTerminal(terminal: () => Promise<unknown>) {
  const builder: Record<string, unknown> = {};
  builder.from = () => builder;
  builder.innerJoin = () => builder;
  builder.where = () => builder;
  builder.orderBy = terminal;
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
  jest.mocked(requireAdminPage).mockResolvedValue({
    user: { id: 'admin-1' } as never,
    stepUp: null,
  });
  jest.mocked(findUserById).mockResolvedValue(user as never);
  mockDb.query.user_admin_notes.findMany.mockResolvedValue([]);
  mockDb.query.kilocode_users.findMany.mockResolvedValue([]);
  mockDb.query.auto_top_up_configs.findFirst.mockResolvedValue(null);
  mockDb.select.mockImplementation(() => chainWithTerminal(() => Promise.resolve([])));
  mockDb.selectDistinct.mockImplementation(() =>
    chainWithTerminal(() => Promise.resolve([{ provider: 'google', email: 'alice@example.com' }]))
  );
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

  it('starts independent branches concurrently before a slow branch resolves', async () => {
    const orgDeferred = createDeferred<unknown[]>();
    mockDb.select.mockImplementation(() => chainWithTerminal(() => orgDeferred.promise));

    const pagePromise = UserDetailPage({ params: Promise.resolve({ id: 'user-1' }) });
    await flushMicrotasks();

    expect(getPaymentStatusByUserIds).toHaveBeenCalledWith(['user-1']);
    expect(getBalanceForUser).toHaveBeenCalledWith(user as never);
    expect(hasReceivedAnyFreeWelcomeCredits).toHaveBeenCalledWith('user-1');
    expect(isUserBlacklistedByDomain).toHaveBeenCalledWith({
      google_user_email: 'alice@example.com',
    });
    expect(resolveSsoAuthorityForDomain).toHaveBeenCalledWith('example.com');
    expect(utsRecoveryState).toHaveBeenCalledWith('user-1');
    expect(getCrossAccountEmailConflicts).toHaveBeenCalledWith(['alice@example.com'], 'user-1');

    const organizationRows = [{ membership: { id: 'm-1' }, organization: { id: 'o-1' } }];
    orgDeferred.resolve(organizationRows);

    const element = await pagePromise;
    expect(isValidElement(element)).toBe(true);
    expect(element.props.organization_memberships).toBe(organizationRows);
  });

  it('preserves dependent chain ordering for admin notes and auth conflicts', async () => {
    const notesDeferred = createDeferred<unknown[]>();
    const authDeferred = createDeferred<unknown[]>();
    mockDb.query.user_admin_notes.findMany.mockImplementation(() => notesDeferred.promise);
    mockDb.selectDistinct.mockImplementation(() => chainWithTerminal(() => authDeferred.promise));
    mockDb.query.kilocode_users.findMany.mockResolvedValue([
      { id: 'admin-1', google_user_name: 'Admin', google_user_email: 'admin@example.com' },
    ]);
    jest
      .mocked(getCrossAccountEmailConflicts)
      .mockResolvedValue(new Map([['alice@example.com', 'conflict']]) as never);

    const pagePromise = UserDetailPage({ params: Promise.resolve({ id: 'user-1' }) });
    await flushMicrotasks();

    expect(mockDb.query.kilocode_users.findMany).not.toHaveBeenCalled();
    expect(getCrossAccountEmailConflicts).not.toHaveBeenCalled();

    notesDeferred.resolve([
      { id: 'note-1', admin_kilo_user_id: 'admin-1', created_at: new Date(0) },
    ]);
    await flushMicrotasks();

    expect(mockDb.query.kilocode_users.findMany).toHaveBeenCalledTimes(1);
    expect(getCrossAccountEmailConflicts).not.toHaveBeenCalled();

    authDeferred.resolve([{ provider: 'google', email: 'alice@example.com' }]);
    await flushMicrotasks();

    expect(getCrossAccountEmailConflicts).toHaveBeenCalledWith(['alice@example.com'], 'user-1');

    const element = await pagePromise;
    expect(element.props.admin_notes[0].admin_kilo_user).toEqual({
      id: 'admin-1',
      google_user_name: 'Admin',
      google_user_email: 'admin@example.com',
    });
    expect(element.props.login_methods[0].email_relation).toBe('conflict');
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

  it('returns not-found without running downstream queries when user is missing', async () => {
    jest.mocked(findUserById).mockResolvedValue(null as never);

    const element = await UserDetailPage({ params: Promise.resolve({ id: 'missing' }) });

    expect(isValidElement(element)).toBe(true);
    expect(element.type).toBe(Card);
    expect(mockDb.query.user_admin_notes.findMany).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    expect(getBalanceForUser).not.toHaveBeenCalled();
  });

  it('assembles user detail props and skips SSO lookup when email has no domain', async () => {
    jest.mocked(getLowerDomainFromEmail).mockReturnValue(null);
    mockDb.selectDistinct.mockImplementation(() => chainWithTerminal(() => Promise.resolve([])));
    jest.mocked(inferRowlessAuthProviders).mockReturnValue(['google']);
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
        {
          provider: 'google',
          email: 'alice@example.com',
          source: 'inferred',
          email_relation: 'primary',
        },
      ],
    });
  });
});
