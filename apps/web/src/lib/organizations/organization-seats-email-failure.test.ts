import { describe, test, expect, jest } from '@jest/globals';
import type * as SeatsModule from './organization-seats';
import type * as EmailModule from '@kilocode/web-shared/lib/email';
import type * as OrganizationsModule from '@kilocode/web-shared/lib/organizations/organizations';
import type * as FindUserModule from '@kilocode/web-shared/lib/user/find-user-by-id';
import type * as SentryModule from '@sentry/nextjs';
import type { SubscriptionMetadata } from './organization-seats';

const mockAfterCallbacks: Array<() => unknown> = [];
const mockPostHogCapture = jest.fn();

jest.mock('next/server', () => ({
  after: (callback: () => unknown) => {
    mockAfterCallbacks.push(callback);
  },
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  IS_IN_AUTOMATED_TEST: false,
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  errorExceptInTest: jest.fn(),
  logExceptInTest: jest.fn(),
  sentryLogger: jest.fn(() => jest.fn()),
}));
jest.mock('@kilocode/web-shared/lib/posthog', () => ({
  __esModule: true,
  default: jest.fn(() => ({ capture: mockPostHogCapture })),
}));
jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendOrgCancelledEmail: jest.fn(),
  sendOrgRenewedEmail: jest.fn(),
  sendOrgSubscriptionEmail: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  addUserToOrganization: jest.fn(),
  getOrganizationById: jest.fn(),
  getOrganizationMembers: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));
jest.mock('@kilocode/worker-utils/account-access', () => ({
  isOrganizationMember: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  getStripeClient: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-groups', () => ({
  bumpOrganizationGroupPolicyRevision: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-entitlement-cache', () => ({
  invalidateOrganizationEntitlementCache: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-seat-purchases', () => ({
  syncOrganizationSeatCount: jest.fn(),
}));
jest.mock('@/lib/kilo-pass-org/seat-subscription', () => ({
  invalidateActiveKiloPassSeatSubscriptionCache: jest.fn(),
}));

const { captureException } = jest.requireMock<typeof SentryModule>('@sentry/nextjs');
const { sendOrgCancelledEmail, sendOrgRenewedEmail, sendOrgSubscriptionEmail } = jest.requireMock<
  typeof EmailModule
>('@kilocode/web-shared/lib/email');
const { getOrganizationMembers } = jest.requireMock<typeof OrganizationsModule>(
  '@kilocode/web-shared/lib/organizations/organizations'
);
const { findUserById } = jest.requireMock<typeof FindUserModule>(
  '@kilocode/web-shared/lib/user/find-user-by-id'
);
const {
  handleSubscriptionUpdatedNonEssential,
  handleSubscriptionEndedNonEssential,
  handleSubscriptionCreatedNonEssential,
} = jest.requireActual<typeof SeatsModule>('./organization-seats');

const capture = jest.mocked(captureException);
const sendCancelled = jest.mocked(sendOrgCancelledEmail);
const sendRenewed = jest.mocked(sendOrgRenewedEmail);
const sendSubscription = jest.mocked(sendOrgSubscriptionEmail);
const findMembers = jest.mocked(getOrganizationMembers);
const findUser = jest.mocked(findUserById);

const organizationId = 'org-synthetic-canary';
const createdCanary = 'created-recipient-canary@example.invalid';
const renewedCanary = 'renewed-recipient-canary@example.invalid';
const cancelledCanary = 'cancelled-recipient-canary@example.invalid';

const meta: SubscriptionMetadata = {
  type: 'organization_seats',
  kiloUserId: 'user-synthetic-canary',
  organizationId,
  seats: 3,
};

async function runDeferredWork() {
  const callbacks = mockAfterCallbacks.splice(0);
  await Promise.all(callbacks.map(callback => callback()));
}

function capturedPayloads(): string {
  return JSON.stringify(capture.mock.calls);
}

function postHogPayloads(): string {
  return JSON.stringify(mockPostHogCapture.mock.calls);
}

describe('organization billing email failures', () => {
  test('renewed email failure reports to Sentry without the recipient email', async () => {
    capture.mockClear();
    mockPostHogCapture.mockClear();
    sendRenewed.mockReset();
    sendRenewed.mockRejectedValue(new Error('synthetic renewed delivery failure'));
    findUser.mockReset();
    findUser.mockResolvedValue({
      id: 'user-synthetic-canary',
      google_user_email: renewedCanary,
    } as Awaited<ReturnType<typeof findUserById>>);
    findMembers.mockResolvedValue([
      {
        id: 'member-1',
        name: 'Synthetic Owner',
        organizationId,
        kiloUserId: 'user-synthetic-canary',
        role: 'owner',
        status: 'active',
        email: renewedCanary,
        inviteDate: null,
        dailyUsageLimitUsd: null,
        currentDailyUsageUsd: null,
      } as Awaited<ReturnType<typeof getOrganizationMembers>>[number],
    ]);

    handleSubscriptionUpdatedNonEssential(meta, 3);
    await runDeferredWork();

    expect(sendRenewed).toHaveBeenCalledWith(renewedCanary, {
      seatCount: 3,
      organizationId,
    });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0][1]).toEqual({
      tags: { source: 'subscription_renewed_email' },
      extra: { organizationId },
    });
    expect(capturedPayloads()).not.toContain(renewedCanary);
    expect(mockPostHogCapture).toHaveBeenCalledWith({
      event: 'organization_subscription_renewed',
      distinctId: meta.kiloUserId,
      properties: { organizationId, seatCount: 3 },
    });
    expect(postHogPayloads()).not.toContain(renewedCanary);
    expect(findUser).not.toHaveBeenCalled();
  });

  test('cancelled email failure reports to Sentry without the recipient email', async () => {
    capture.mockClear();
    mockPostHogCapture.mockClear();
    sendCancelled.mockReset();
    sendCancelled.mockRejectedValue(new Error('synthetic cancelled delivery failure'));
    findUser.mockReset();
    findUser.mockResolvedValue({
      id: 'user-synthetic-canary',
      google_user_email: cancelledCanary,
    } as Awaited<ReturnType<typeof findUserById>>);
    findMembers.mockResolvedValue([
      {
        id: 'member-2',
        name: 'Synthetic Billing Manager',
        organizationId,
        kiloUserId: 'user-synthetic-canary',
        role: 'billing_manager',
        status: 'active',
        email: cancelledCanary,
        inviteDate: null,
        dailyUsageLimitUsd: null,
        currentDailyUsageUsd: null,
      } as Awaited<ReturnType<typeof getOrganizationMembers>>[number],
    ]);

    handleSubscriptionEndedNonEssential(meta);
    await runDeferredWork();

    expect(sendCancelled).toHaveBeenCalledWith(cancelledCanary, { organizationId });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0][1]).toEqual({
      tags: { source: 'subscription_cancelled_email' },
      extra: { organizationId },
    });
    expect(capturedPayloads()).not.toContain(cancelledCanary);
    expect(mockPostHogCapture).toHaveBeenCalledWith({
      event: 'organization_subscription_cancelled',
      distinctId: meta.kiloUserId,
      properties: { organizationId },
    });
    expect(postHogPayloads()).not.toContain(cancelledCanary);
    expect(findUser).not.toHaveBeenCalled();
  });

  test('created email failure reports to Sentry without the recipient email', async () => {
    capture.mockClear();
    mockPostHogCapture.mockClear();
    sendSubscription.mockReset();
    sendSubscription.mockRejectedValue(new Error('synthetic created delivery failure'));
    findUser.mockReset();
    findUser.mockResolvedValue({
      id: 'user-synthetic-canary',
      google_user_email: createdCanary,
    } as Awaited<ReturnType<typeof findUserById>>);

    handleSubscriptionCreatedNonEssential(meta);
    await runDeferredWork();

    expect(sendSubscription).toHaveBeenCalledWith(createdCanary, {
      seatCount: 3,
      organizationId,
    });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0][1]).toEqual({
      tags: { source: 'subscription_created_email' },
      extra: { organizationId },
    });
    expect(capturedPayloads()).not.toContain(createdCanary);
    expect(mockPostHogCapture).toHaveBeenCalledWith({
      event: 'organization_created',
      distinctId: meta.kiloUserId,
      properties: { organizationId, seatCount: 3 },
    });
    expect(postHogPayloads()).not.toContain(createdCanary);
  });
});
