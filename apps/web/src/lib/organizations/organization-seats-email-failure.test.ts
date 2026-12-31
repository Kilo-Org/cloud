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

function serializeForInspection(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value instanceof Error) {
    if (seen.has(value)) {
      return '[circular]';
    }
    seen.add(value);
    const record: Record<string, unknown> = {
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
    const error = value as Error & { code?: unknown; cause?: unknown };
    if (error.code !== undefined) {
      record.code = error.code;
    }
    if ('cause' in error) {
      record.cause = serializeForInspection(error.cause, seen);
    }
    for (const [key, entry] of Object.entries(value)) {
      record[key] = serializeForInspection(entry, seen);
    }
    return record;
  }
  if (Array.isArray(value)) {
    return value.map(entry => serializeForInspection(entry, seen));
  }
  if (value !== null && typeof value === 'object') {
    const record: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      record[key] = serializeForInspection(entry, seen);
    }
    return record;
  }
  return value;
}

function capturedPayloads(): string {
  return JSON.stringify(serializeForInspection(capture.mock.calls));
}

function makeProviderError(recipient: string, label: string) {
  const secondary = `secondary-${label}-canary@example.invalid`;
  const encoded = encodeURIComponent(recipient);
  const uppercase = recipient.toUpperCase();
  const rootCause = new Error(`provider root cause for ${uppercase} and ${secondary}`);
  rootCause.stack = `Error: provider root cause ${uppercase}\n    at sendMail (/srv/mail.js:10:5)`;
  const cause = new Error(`transport failure quoting ${encoded}`, { cause: rootCause });
  const error = new Error(`synthetic ${label} delivery failure for ${recipient} and ${encoded}`, {
    cause,
  });
  error.name = 'SyntheticProviderError';
  error.stack = `SyntheticProviderError: rejected ${uppercase}\n    at sendMail (/srv/mail.js:42:7)`;
  Object.assign(error, {
    code: `synthetic_code_ ${uppercase}`,
    details: { recipients: [recipient, secondary] },
    response: { body: `smtp 550 mailbox ${secondary} unavailable` },
  });
  return {
    error,
    canaries: [recipient, uppercase, encoded, secondary],
  };
}

function expectSanitizedProviderError(label: string) {
  expect(capture).toHaveBeenCalledTimes(1);
  const payload = capturedPayloads();
  const canaries = [
    createdCanary,
    renewedCanary,
    cancelledCanary,
    createdCanary.toUpperCase(),
    renewedCanary.toUpperCase(),
    cancelledCanary.toUpperCase(),
    encodeURIComponent(createdCanary),
    encodeURIComponent(renewedCanary),
    encodeURIComponent(cancelledCanary),
    `secondary-${label}-canary@example.invalid`,
  ];
  for (const canary of canaries) {
    expect(payload).not.toContain(canary);
  }
  const serialized = serializeForInspection(capture.mock.calls[0][0]) as Record<string, unknown>;
  expect(serialized.name).toBe('SyntheticProviderError');
  expect(serialized.message).toContain(`synthetic ${label} delivery failure`);
  expect(serialized.code).toMatch(/^synthetic_code_/);
  expect(serialized.stack).toContain('/srv/mail.js:42:7');
  expect(serialized.details).toBeUndefined();
  expect(serialized.response).toBeUndefined();
  const cause = serialized.cause as Record<string, unknown>;
  expect(cause.message).toContain('transport failure');
  const rootCause = cause.cause as Record<string, unknown>;
  expect(rootCause.message).toContain('provider root cause');
  expect(rootCause.stack).toContain('/srv/mail.js:10:5');
}

function postHogPayloads(): string {
  return JSON.stringify(mockPostHogCapture.mock.calls);
}

describe('organization billing email failures', () => {
  test('renewed email failure reports to Sentry without the recipient email', async () => {
    capture.mockClear();
    mockPostHogCapture.mockClear();
    sendRenewed.mockReset();
    sendRenewed.mockRejectedValue(makeProviderError(renewedCanary, 'renewed').error);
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
    expectSanitizedProviderError('renewed');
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
    sendCancelled.mockRejectedValue(makeProviderError(cancelledCanary, 'cancelled').error);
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
    expectSanitizedProviderError('cancelled');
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
    sendSubscription.mockRejectedValue(makeProviderError(createdCanary, 'created').error);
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
    expectSanitizedProviderError('created');
    expect(capture.mock.calls[0][0] instanceof Error).toBe(true);
    expect(capturedPayloads()).not.toContain(createdCanary);
    expect(mockPostHogCapture).toHaveBeenCalledWith({
      event: 'organization_created',
      distinctId: meta.kiloUserId,
      properties: { organizationId, seatCount: 3 },
    });
    expect(postHogPayloads()).not.toContain(createdCanary);
  });
});
