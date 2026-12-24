import './benchmark-billing-test-env';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { after } from 'next/server';
import { UsageRecordRequestSchema } from '@kilocode/usage-contracts';
import { hasPaymentMethod } from '@kilocode/web-shared/lib/admin-utils-serverside';
import { scheduleOrganizationLowBalanceAlert } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { recordOrganizationConsumption } from '@kilocode/web-shared/lib/kilo-pass-org/consumption';
import { insertUsageRecord, saveUsageRelatedDataLocally } from './processUsage';

jest.mock('next/server', () => ({ after: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({
  startSpan: jest.fn(async (_options: unknown, callback: () => Promise<unknown>) => callback()),
  startInactiveSpan: jest.fn(() => ({})),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { execute: jest.fn(), transaction: jest.fn(), select: jest.fn() },
  pool: { totalCount: 0, idleCount: 0, waitingCount: 0, options: { max: 10 } },
  isUSRegion: jest.fn(() => false),
}));
jest.mock('@kilocode/web-shared/lib/admin-utils-serverside', () => ({
  hasPaymentMethod: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/posthog', () => {
  const capture = jest.fn();
  return {
    __esModule: true,
    default: () => ({ capture }),
    __capture: capture,
  };
});
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  mutateOrganizationUsage: jest.fn(),
  scheduleOrganizationLowBalanceAlert: jest.fn(async () => {}),
  scheduleOrganizationUsageAutoTopUp: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/kilo-pass-org/consumption', () => ({
  recordOrganizationConsumption: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/usage-record-client', () => ({
  recordUsageInPrimaryRegion: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/usage-publisher', () => ({
  enqueueUsage: jest.fn(),
  PUBLISHER_NOT_CONFIGURED_REASON: 'not_configured',
}));
jest.mock('@kilocode/web-shared/lib/bouncer/client', () => ({
  normalizeJa4: jest.fn(),
  reportUsageEvent: jest.fn(),
  usageEventWireBody: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/bouncer/dispatch-usage-event-outbox', () => ({
  deliverBouncerUsageEventNow: jest.fn(),
}));
jest.mock('@kilocode/db/bouncer-usage-event-outbox', () => ({
  enqueueBouncerUsageEvent: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/autoTopUp', () => ({
  maybePerformAutoTopUp: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus', () => ({
  maybeIssueKiloPassBonusFromUsageThreshold: jest.fn(async () => ({})),
}));
jest.mock('@kilocode/web-shared/lib/kilo-pass/issuance', () => ({
  appendKiloPassAuditLog: jest.fn(async () => {}),
}));

const { __capture: posthogCapture } = jest.requireMock<{
  __capture: jest.Mock<(payload: { event: string }) => void>;
}>('@kilocode/web-shared/lib/posthog');
const db = jest.requireMock<{
  db: {
    execute: jest.Mock;
    transaction: jest.Mock;
  };
}>('@kilocode/web-shared/lib/drizzle').db;
const mockedAfter = jest.mocked(after);
const mockedHasPaymentMethod = jest.mocked(hasPaymentMethod);
const mockedScheduleLowBalanceAlert = jest.mocked(scheduleOrganizationLowBalanceAlert);
const mockedRecordOrganizationConsumption = jest.mocked(recordOrganizationConsumption);

const id = '00000000-0000-4000-8000-000000000002';
const createdAt = '2026-08-05T10:11:12.945Z';
const organizationId = '00000000-0000-4000-8000-000000000001';
const parsed = UsageRecordRequestSchema.parse({
  core: {
    ...Object.fromEntries(
      Object.keys(UsageRecordRequestSchema.shape.core.shape).map(key => [key, null])
    ),
    id,
    kilo_user_id: 'oauth/synthetic',
    created_at: createdAt,
    cost: 600,
    input_tokens: 10,
    output_tokens: 20,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    has_error: false,
  },
  metadata: {
    ...Object.fromEntries(
      Object.keys(UsageRecordRequestSchema.shape.metadata.shape).map(key => [key, null])
    ),
    id,
    created_at: createdAt,
    is_user_byok: false,
    http_x_forwarded_for: 'synthetic-address',
  },
  prior_microdollar_usage: 0,
  posthog_distinct_id: 'synthetic-user@example.test',
  bouncer_usage_event: null,
});

function insertedRow({
  isFirstUsage,
  newMicrodollarsUsed = '600',
}: {
  isFirstUsage: boolean;
  newMicrodollarsUsed?: string | null;
}) {
  return {
    rows: [
      {
        usage_id: id,
        usage_created_at: createdAt,
        new_microdollars_used: newMicrodollarsUsed,
        kilo_pass_threshold: null,
        auto_top_up_user: null,
        is_first_usage: isFirstUsage,
      },
    ],
  };
}

beforeEach(() => {
  db.execute.mockReset().mockResolvedValue(insertedRow({ isFirstUsage: false }));
  db.transaction.mockReset();
  mockedAfter.mockReset();
  mockedHasPaymentMethod.mockReset().mockResolvedValue(true);
  posthogCapture.mockReset();
  mockedScheduleLowBalanceAlert.mockReset();
  mockedRecordOrganizationConsumption.mockReset();
  for (const level of ['log', 'info', 'warn', 'error'] as const)
    jest.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('usage commit callback and deferred first-usage analytics', () => {
  it('invokes onCommit after the transaction commits and before post-commit work', async () => {
    const events: string[] = [];
    db.execute.mockResolvedValue(insertedRow({ isFirstUsage: false }));
    db.transaction.mockImplementation(async callback => {
      const result = await callback({ execute: db.execute });
      events.push('transaction-committed');
      return result;
    });
    mockedRecordOrganizationConsumption.mockResolvedValue({
      organizationUsage: { id: organizationId },
    } as never);
    mockedScheduleLowBalanceAlert.mockImplementation(() => {
      events.push('post-commit');
    });

    const result = await saveUsageRelatedDataLocally(
      { ...parsed.core, organization_id: organizationId },
      parsed.metadata,
      0,
      parsed.posthog_distinct_id,
      null,
      { entrypoint: 'writer_endpoint', writer_caller: 'queue' },
      { onCommit: () => events.push('commit') }
    );

    expect(result).toMatchObject({ usageId: id, wasRedelivery: false });
    expect(events).toEqual(['transaction-committed', 'commit', 'post-commit']);
  });

  it('isolates an onCommit error from the committed billing result', async () => {
    const result = await insertUsageRecord(parsed.core, parsed.metadata, null, 0, {
      onCommit: () => {
        throw new Error('synthetic commit callback failure');
      },
    });

    expect(result).toMatchObject({ usageId: id, wasRedelivery: false });
  });

  it('defers first-usage payment lookup and PostHog capture to after()', async () => {
    db.execute.mockResolvedValue(insertedRow({ isFirstUsage: true }));
    let deferred: (() => Promise<void>) | undefined;
    mockedAfter.mockImplementation(task => {
      if (typeof task !== 'function') throw new Error('expected a deferred callback');
      deferred = async () => {
        await task();
      };
    });

    const result = await saveUsageRelatedDataLocally(
      parsed.core,
      parsed.metadata,
      0,
      parsed.posthog_distinct_id
    );

    expect(result).toMatchObject({
      usageId: id,
      wasRedelivery: false,
      isFirstUsage: true,
    });
    expect(mockedAfter).toHaveBeenCalledTimes(1);
    expect(mockedHasPaymentMethod).not.toHaveBeenCalled();
    expect(posthogCapture).not.toHaveBeenCalled();

    expect(deferred).toEqual(expect.any(Function));
    await deferred?.();

    expect(mockedHasPaymentMethod).toHaveBeenCalledTimes(1);
    expect(posthogCapture.mock.calls.map(([payload]) => payload.event)).toEqual([
      'first_usage',
      'first_microdollar_usage',
    ]);
  });

  it('runs analytics inline when after() throws outside a request scope', async () => {
    db.execute.mockResolvedValue(insertedRow({ isFirstUsage: true }));
    mockedAfter.mockImplementation(() => {
      throw new Error('synthetic outside request scope');
    });

    const result = await saveUsageRelatedDataLocally(
      parsed.core,
      parsed.metadata,
      0,
      parsed.posthog_distinct_id
    );

    expect(result).toMatchObject({ usageId: id, isFirstUsage: true });
    expect(mockedHasPaymentMethod).toHaveBeenCalledTimes(1);
    expect(posthogCapture.mock.calls.map(([payload]) => payload.event)).toEqual([
      'first_usage',
      'first_microdollar_usage',
    ]);
  });

  it('does not schedule after() for writes that are neither first-usage events', async () => {
    db.execute.mockResolvedValue(insertedRow({ isFirstUsage: false, newMicrodollarsUsed: '5000' }));

    const result = await saveUsageRelatedDataLocally(
      parsed.core,
      parsed.metadata,
      5000,
      parsed.posthog_distinct_id
    );

    expect(result).toMatchObject({ usageId: id, wasRedelivery: false });
    expect(mockedAfter).not.toHaveBeenCalled();
    expect(mockedHasPaymentMethod).not.toHaveBeenCalled();
    expect(posthogCapture).not.toHaveBeenCalled();
  });
});
