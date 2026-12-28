import { NextRequest, NextResponse } from 'next/server';
import { send as sendEmail } from '@kilocode/web-shared/lib/email';
import { maybePerformAutoTopUp } from '@kilocode/web-shared/lib/autoTopUp';
import { enqueueAffiliateEventForUser } from '@/lib/impact/affiliate-events';
import { enforceKiloClawCommitRetirementGuard } from '@/lib/kiloclaw/commit-retirement';

jest.mock('@kilocode/web-shared/lib/email', () => ({
  send: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/autoTopUp', () => ({
  maybePerformAutoTopUp: jest.fn(),
}));

jest.mock('@/lib/kiloclaw/stripe-handlers', () => ({
  ensureAutoIntroSchedule: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/kiloclaw/stripe-price-ids.server', () => ({
  isIntroPriceId: jest.fn().mockReturnValue(true),
}));

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const client = {
    subscriptions: {
      retrieve: jest.fn(),
    },
  };
  return { getStripeClient: async () => client };
});

jest.mock('@/lib/impact/affiliate-events', () => ({
  enqueueAffiliateEventForUser: jest.fn(),
}));

jest.mock('@/lib/kiloclaw/credit-billing', () => ({
  projectPendingKiloPassBonusMicrodollars: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus', () => ({
  maybeIssueKiloPassBonusFromUsageThreshold: jest.fn(),
}));

jest.mock('@/lib/kiloclaw/commit-retirement', () => ({
  enforceKiloClawCommitRetirementGuard: jest.fn(),
}));

const mockAuthorize = jest.fn();
// The route's admission is STS-only; `internal-api-auth.sts.test.ts` proves its token checks
// against a real verifier. These tests cover the route's own work after admission.
jest.mock('@/lib/internal-api-auth', () => ({
  authorizeInternalStsOnlyRequest: (...args: unknown[]) => mockAuthorize(...args),
}));

import { POST } from './route';

const mockSendEmail = jest.mocked(sendEmail);
const mockMaybePerformAutoTopUp = jest.mocked(maybePerformAutoTopUp);
const mockEnqueueAffiliateEventForUser = jest.mocked(enqueueAffiliateEventForUser);
const mockEnforceKiloClawCommitRetirementGuard = jest.mocked(enforceKiloClawCommitRetirementGuard);

type ConsoleSpy = jest.SpiedFunction<typeof console.log> | jest.SpiedFunction<typeof console.error>;

function createRequest(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest('http://localhost:3000/api/internal/kiloclaw/billing-side-effects', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

function findJsonLog(spy: ConsoleSpy, message: string): Record<string, unknown> | undefined {
  return spy.mock.calls
    .map(call => call[0])
    .filter((value): value is string => typeof value === 'string')
    .map(value => JSON.parse(value) as Record<string, unknown>)
    .find(record => record.message === message);
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('POST /api/internal/kiloclaw/billing-side-effects', () => {
  let consoleLogSpy: jest.SpiedFunction<typeof console.log>;
  let consoleErrorSpy: jest.SpiedFunction<typeof console.error>;

  beforeEach(() => {
    jest.clearAllMocks();
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    mockAuthorize.mockResolvedValue({
      credential: 'sts',
      scope: 'web:kiloclaw.billing-side-effects.write',
    });
    mockSendEmail.mockResolvedValue({ sent: true });
    mockMaybePerformAutoTopUp.mockResolvedValue(undefined);
    mockEnforceKiloClawCommitRetirementGuard.mockResolvedValue({ guarded: true });
  });

  it('returns the STS admission refusal before reading the body', async () => {
    mockAuthorize.mockResolvedValueOnce(
      NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    );

    const response = await POST(createRequest({ action: 'send_email' }));

    expect(response.status).toBe(401);
    expect(mockAuthorize).toHaveBeenCalledWith(
      expect.any(NextRequest),
      'kiloclaw_billing_side_effects',
      'kiloclaw_billing_side_effects'
    );
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('logs started and completed side effects with billing correlation and no email recipient', async () => {
    const response = await POST(
      createRequest(
        {
          action: 'send_email',
          input: {
            to: 'user@example.com',
            templateName: 'clawCreditRenewalFailed',
            templateVars: {
              claw_url: 'https://app.kilo.ai/claw',
            },
            userId: 'user-123',
            instanceId: 'instance-456',
          },
        },
        {
          'x-kiloclaw-billing-run-id': '11111111-1111-4111-8111-111111111111',
          'x-kiloclaw-billing-sweep': 'credit_renewal',
          'x-kiloclaw-billing-call-id': '22222222-2222-4222-8222-222222222222',
          'x-kiloclaw-billing-attempt': '2',
        }
      )
    );

    expect(response.status).toBe(200);
    expect(findJsonLog(consoleLogSpy, 'Starting billing side effect request')).toEqual(
      expect.objectContaining({
        billingFlow: 'kiloclaw_lifecycle',
        billingComponent: 'side_effects',
        billingRunId: '11111111-1111-4111-8111-111111111111',
        billingSweep: 'credit_renewal',
        billingCallId: '22222222-2222-4222-8222-222222222222',
        billingAttempt: 2,
        event: 'downstream_action',
        outcome: 'started',
        action: 'send_email',
        userId: 'user-123',
        instanceId: 'instance-456',
        templateName: 'clawCreditRenewalFailed',
      })
    );
    expect(findJsonLog(consoleLogSpy, 'Completed billing side effect request')).toEqual(
      expect.objectContaining({
        billingFlow: 'kiloclaw_lifecycle',
        billingComponent: 'side_effects',
        billingRunId: '11111111-1111-4111-8111-111111111111',
        event: 'downstream_action',
        outcome: 'completed',
        action: 'send_email',
        userId: 'user-123',
        instanceId: 'instance-456',
        templateName: 'clawCreditRenewalFailed',
        statusCode: 200,
      })
    );
    expect(JSON.stringify(consoleLogSpy.mock.calls)).not.toContain('user@example.com');
  });

  it('accepts organization trial suspension emails with billing-authority context', async () => {
    const response = await POST(
      createRequest({
        action: 'send_email',
        input: {
          to: 'owner@example.com',
          templateName: 'clawOrganizationTrialSuspendedBillingAuthority',
          templateVars: {
            organization_name: 'Acme Corp',
            instance_label: 'Research Claw',
            destruction_date: 'May 25, 2026',
            organization_billing_url: 'https://app.kilo.ai/organizations/org-123/payment-details',
          },
          userId: 'owner-123',
          instanceId: 'instance-456',
          organizationId: 'org-123',
        },
      })
    );

    expect(response.status).toBe(200);
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        templateName: 'clawOrganizationTrialSuspendedBillingAuthority',
        userId: 'owner-123',
        instanceId: 'instance-456',
        organizationId: 'org-123',
      })
    );
    expect(findJsonLog(consoleLogSpy, 'Starting billing side effect request')).toEqual(
      expect.objectContaining({
        userId: 'owner-123',
        instanceId: 'instance-456',
        organizationId: 'org-123',
        templateName: 'clawOrganizationTrialSuspendedBillingAuthority',
      })
    );
    expect(JSON.stringify(consoleLogSpy.mock.calls)).not.toContain('owner@example.com');
  });

  it('rejects organization lifecycle email CTAs that point at personal KiloClaw', async () => {
    const response = await POST(
      createRequest({
        action: 'send_email',
        input: {
          to: 'member@example.com',
          templateName: 'clawOrganizationTrialSuspendedUser',
          templateVars: {
            organization_name: 'Acme Corp',
            instance_label: 'Research Claw',
            destruction_date: 'May 25, 2026',
            organization_claw_url: 'https://app.kilo.ai/claw',
          },
          userId: 'member-123',
          instanceId: 'instance-456',
          organizationId: 'org-123',
        },
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid body' });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('rejects organization lifecycle emails without dedupe-compatible identifiers', async () => {
    const response = await POST(
      createRequest({
        action: 'send_email',
        input: {
          to: 'owner@example.com',
          templateName: 'clawOrganizationInstanceDestroyedBillingAuthority',
          templateVars: {
            organization_name: 'Acme Corp',
            instance_label: 'Research Claw',
            organization_billing_url: 'https://app.kilo.ai/organizations/org-123/payment-details',
          },
          organizationId: 'org-123',
        },
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid body' });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('logs failed side effects with safe identifiers', async () => {
    mockMaybePerformAutoTopUp.mockRejectedValueOnce(new Error('auto top-up unavailable'));

    await expect(
      POST(
        createRequest(
          {
            action: 'trigger_user_auto_top_up',
            input: {
              user: {
                id: 'user-123',
                total_microdollars_acquired: 100,
                microdollars_used: 50,
                next_credit_expiration_at: null,
                updated_at: '2026-04-07T00:00:00.000Z',
                auto_top_up_enabled: true,
              },
            },
          },
          {
            'x-kiloclaw-billing-run-id': '11111111-1111-4111-8111-111111111111',
            'x-kiloclaw-billing-sweep': 'credit_renewal',
            'x-kiloclaw-billing-call-id': '33333333-3333-4333-8333-333333333333',
            'x-kiloclaw-billing-attempt': '1',
          }
        )
      )
    ).rejects.toThrow('auto top-up unavailable');

    expect(findJsonLog(consoleErrorSpy, 'Billing side effect request failed')).toEqual(
      expect.objectContaining({
        billingFlow: 'kiloclaw_lifecycle',
        billingComponent: 'side_effects',
        billingRunId: '11111111-1111-4111-8111-111111111111',
        billingSweep: 'credit_renewal',
        billingCallId: '33333333-3333-4333-8333-333333333333',
        billingAttempt: 1,
        event: 'downstream_action',
        outcome: 'failed',
        action: 'trigger_user_auto_top_up',
        userId: 'user-123',
        statusCode: 500,
        error: 'auto top-up unavailable',
      })
    );
  });

  it('runs authenticated Commit retirement guard side effects', async () => {
    const response = await POST(
      createRequest({
        action: 'commit_retirement_guard',
        input: {
          subscriptionId: '11111111-1111-4111-8111-111111111111',
          expectedFinalBoundary: '2026-07-06T00:00:00.000Z',
        },
      })
    );

    expect(response.status).toBe(200);
    expect(mockEnforceKiloClawCommitRetirementGuard).toHaveBeenCalledWith({
      subscriptionId: '11111111-1111-4111-8111-111111111111',
      expectedFinalBoundary: '2026-07-06T00:00:00.000Z',
    });
    await expect(response.json()).resolves.toEqual({ guarded: true });
  });

  it('rejects malformed Commit retirement guard boundaries', async () => {
    const response = await POST(
      createRequest({
        action: 'commit_retirement_guard',
        input: {
          subscriptionId: '11111111-1111-4111-8111-111111111111',
          expectedFinalBoundary: '2026-07-06 00:00:00+00',
        },
      })
    );

    expect(response.status).toBe(400);
    expect(mockEnforceKiloClawCommitRetirementGuard).not.toHaveBeenCalled();
  });

  it('rejects Postgres timestamp text in affiliate event dates', async () => {
    const response = await POST(
      createRequest({
        action: 'enqueue_affiliate_event',
        input: {
          userId: 'user-123',
          provider: 'impact',
          eventType: 'sale',
          dedupeKey: 'affiliate:impact:sale:period-123',
          eventDateIso: '2026-04-29 01:16:12.945+00',
          orderId: 'period-123',
          amount: 9,
          currencyCode: 'usd',
          itemCategory: 'kiloclaw-standard',
          itemName: 'KiloClaw Standard Plan',
          itemSku: 'price_standard',
        },
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid body' });
    expect(mockEnqueueAffiliateEventForUser).not.toHaveBeenCalled();
  });

  it('rejects Postgres timestamp text in auto top-up user update timestamps', async () => {
    const response = await POST(
      createRequest({
        action: 'trigger_user_auto_top_up',
        input: {
          user: {
            id: 'user-123',
            total_microdollars_acquired: 100,
            microdollars_used: 50,
            next_credit_expiration_at: null,
            updated_at: '2026-04-29 01:16:12.945+00',
            auto_top_up_enabled: true,
          },
        },
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid body' });
    expect(mockMaybePerformAutoTopUp).not.toHaveBeenCalled();
  });

  it('rejects Postgres timestamp text in auto top-up credit expiration timestamps', async () => {
    const response = await POST(
      createRequest({
        action: 'trigger_user_auto_top_up',
        input: {
          user: {
            id: 'user-123',
            total_microdollars_acquired: 100,
            microdollars_used: 50,
            next_credit_expiration_at: '2026-04-29 01:16:12.945+00',
            updated_at: '2026-04-07T00:00:00.000Z',
            auto_top_up_enabled: true,
          },
        },
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid body' });
    expect(mockMaybePerformAutoTopUp).not.toHaveBeenCalled();
  });

  it('forwards sale affiliate enqueue requests with monetized fields', async () => {
    const response = await POST(
      createRequest({
        action: 'enqueue_affiliate_event',
        input: {
          userId: 'user-123',
          provider: 'impact',
          eventType: 'sale',
          dedupeKey: 'affiliate:impact:sale:period-123',
          eventDateIso: '2026-04-09T10:00:00.000Z',
          orderId: 'period-123',
          amount: 9,
          currencyCode: 'usd',
          itemCategory: 'kiloclaw-standard',
          itemName: 'KiloClaw Standard Plan',
          itemSku: 'price_standard',
        },
      })
    );

    expect(response.status).toBe(200);
    expect(mockEnqueueAffiliateEventForUser).toHaveBeenCalledWith({
      userId: 'user-123',
      provider: 'impact',
      eventType: 'sale',
      dedupeKey: 'affiliate:impact:sale:period-123',
      eventDate: new Date('2026-04-09T10:00:00.000Z'),
      orderId: 'period-123',
      amount: 9,
      currencyCode: 'usd',
      itemCategory: 'kiloclaw-standard',
      itemName: 'KiloClaw Standard Plan',
      itemSku: 'price_standard',
      promoCode: undefined,
    });
  });
});
