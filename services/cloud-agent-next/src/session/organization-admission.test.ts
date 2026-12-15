import type { WorkerDb } from '@kilocode/db/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertOrganizationAutomationAdmitted,
  automationAdmissionOrigin,
  readOrganizationTrialBlocked,
} from './organization-admission.js';

const now = new Date('2026-12-10T00:00:00Z');
const HARD_EXPIRED_TRIAL_END = '2024-02-01T00:00:00.000Z';

type FakeRows = {
  organization?: unknown[];
  latestSeatPurchaseStatus?: string;
};

function fakeDb(rows: FakeRows): WorkerDb {
  const query = {
    from: () => query,
    leftJoin: () => query,
    where: () => query,
    limit: async () =>
      (rows.organization ?? []).map(billingEntitlement => ({
        billingEntitlement,
        latestSeatPurchaseStatus: rows.latestSeatPurchaseStatus ?? null,
      })),
  };
  return { select: () => query } as unknown as WorkerDb;
}

function organizationRow(overrides: Record<string, unknown> = {}) {
  return {
    created_at: '2024-01-01T00:00:00.000Z',
    free_trial_end_at: HARD_EXPIRED_TRIAL_END,
    require_seats: true,
    settings: {},
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('readOrganizationTrialBlocked', () => {
  it('reports a hard-expired trial with no replacing entitlement', async () => {
    await expect(
      readOrganizationTrialBlocked({
        db: fakeDb({ organization: [organizationRow()] }),
        organizationId: 'org-1',
        now,
      })
    ).resolves.toBe(true);
  });

  it('passes an active trial through unchanged', async () => {
    await expect(
      readOrganizationTrialBlocked({
        db: fakeDb({ organization: [organizationRow({ free_trial_end_at: null })] }),
        organizationId: 'org-1',
        now: new Date('2024-01-02T00:00:00Z'),
      })
    ).resolves.toBe(false);
  });

  it('passes a renewed organization with an active seat purchase', async () => {
    await expect(
      readOrganizationTrialBlocked({
        db: fakeDb({
          organization: [organizationRow()],
          latestSeatPurchaseStatus: 'active',
        }),
        organizationId: 'org-1',
        now,
      })
    ).resolves.toBe(false);
  });

  it('lets the existence and membership checks own a missing organization', async () => {
    await expect(
      readOrganizationTrialBlocked({
        db: fakeDb({}),
        organizationId: 'org-1',
        now,
      })
    ).resolves.toBeNull();
  });

  it('honours the disabled seat requirement bypass', async () => {
    await expect(
      readOrganizationTrialBlocked({
        db: fakeDb({ organization: [organizationRow({ require_seats: false })] }),
        organizationId: 'org-1',
        now,
      })
    ).resolves.toBe(false);
  });
});

describe('assertOrganizationAutomationAdmitted', () => {
  it('refuses an access-blocked organization with the shared sentence and no identifiers', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      assertOrganizationAutomationAdmitted({
        db: fakeDb({ organization: [organizationRow()] }),
        organizationId: 'org-secret-identifier',
        origin: 'code-review',
        procedure: 'prepareSession',
        now,
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization trial has expired.',
    });

    expect(log).toHaveBeenCalledTimes(1);
    const record = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(record).toEqual({
      message: 'Cloud Agent automation admission blocked',
      level: 'warn',
      time: now.toISOString(),
      logTag: 'cloud_agent_automation_admission_blocked',
      reason: 'organization_access_blocked',
      origin: 'code-review',
      procedure: 'prepareSession',
    });
    expect(JSON.stringify(record)).not.toContain('org-secret-identifier');
  });

  it('answers a failed entitlement lookup with a generic error and a stable event', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const failingDb = {
      select: () => ({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              limit: async () => {
                throw new Error('query failed for organization org-secret-identifier');
              },
            }),
          }),
        }),
      }),
    } as unknown as WorkerDb;

    await expect(
      assertOrganizationAutomationAdmitted({
        db: failingDb,
        organizationId: 'org-secret-identifier',
        origin: 'security-analysis',
        procedure: 'prepareSession',
        now,
      })
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Could not verify organization access.',
    });

    expect(log).toHaveBeenCalledTimes(1);
    const record = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(record).toEqual({
      message: 'Cloud Agent automation admission check failed',
      level: 'error',
      time: now.toISOString(),
      logTag: 'cloud_agent_automation_admission_check_failed',
      reason: 'organization_access_lookup_failed',
      origin: 'security-analysis',
      procedure: 'prepareSession',
    });
    expect(JSON.stringify(record)).not.toContain('org-secret-identifier');
  });

  it('admits the same organization after an active seat purchase is recorded', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const rows: FakeRows = { organization: [organizationRow()] };
    const input = {
      db: fakeDb(rows),
      organizationId: 'org-1',
      origin: 'webhook' as const,
      procedure: 'prepareSession',
      now,
    };

    await expect(assertOrganizationAutomationAdmitted(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization trial has expired.',
    });

    rows.latestSeatPurchaseStatus = 'active';

    await expect(assertOrganizationAutomationAdmitted(input)).resolves.toBeUndefined();
  });

  it('admits an active organization without a log line', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      assertOrganizationAutomationAdmitted({
        db: fakeDb({ organization: [organizationRow({ free_trial_end_at: null })] }),
        organizationId: 'org-1',
        origin: 'webhook',
        procedure: 'prepareSession',
        now: new Date('2024-01-02T00:00:00Z'),
      })
    ).resolves.toBeUndefined();

    expect(log).not.toHaveBeenCalled();
  });
});

describe('automationAdmissionOrigin', () => {
  it('maps service workloads and bot grants to a closed origin', () => {
    expect(automationAdmissionOrigin({ internalServiceWorkload: 'kilo-code-review-worker' })).toBe(
      'code-review'
    );
    expect(automationAdmissionOrigin({ internalServiceWorkload: 'kilo-code-review-eval' })).toBe(
      'code-review-replay'
    );
    expect(automationAdmissionOrigin({ internalServiceWorkload: 'security-auto-analysis' })).toBe(
      'security-analysis'
    );
    expect(
      automationAdmissionOrigin({ internalServiceWorkload: 'cloudflare-webhook-agent-ingest' })
    ).toBe('webhook');
    expect(automationAdmissionOrigin({ internalServiceWorkload: 'other-service' })).toBeNull();
    expect(automationAdmissionOrigin({ internalServiceWorkload: 'web' })).toBeNull();
    // A web caller that names an automation label is treated as automation; a
    // blocked organization must be refused on every path that names it.
    expect(
      automationAdmissionOrigin({
        internalServiceWorkload: 'web',
        createdOnPlatform: 'code-review',
      })
    ).toBe('code-review');
    expect(automationAdmissionOrigin({ botGrantPlatform: 'webhook' })).toBe('webhook');
    expect(automationAdmissionOrigin({ botGrantPlatform: 'code-review' })).toBe('code-review');
    expect(automationAdmissionOrigin({ botGrantPlatform: 'security-agent' })).toBe(
      'security-analysis'
    );
    expect(automationAdmissionOrigin({ botGrantPlatform: 'github' })).toBe('automation');
    expect(
      automationAdmissionOrigin({ internalServiceWorkload: 'web', botGrantPlatform: 'github' })
    ).toBe('automation');
    expect(automationAdmissionOrigin({})).toBeNull();
  });

  it('uses the creation label only for a legacy caller with no workload', () => {
    expect(automationAdmissionOrigin({ createdOnPlatform: 'code-review' })).toBe('code-review');
    expect(automationAdmissionOrigin({ createdOnPlatform: 'code-review-replay' })).toBe(
      'code-review-replay'
    );
    expect(automationAdmissionOrigin({ createdOnPlatform: 'security-agent' })).toBe(
      'security-analysis'
    );
    expect(automationAdmissionOrigin({ createdOnPlatform: 'webhook' })).toBe('webhook');
    expect(automationAdmissionOrigin({ createdOnPlatform: 'scheduled' })).toBe('webhook');
    expect(automationAdmissionOrigin({ createdOnPlatform: 'cloud-agent-web' })).toBeNull();
    // A known automation workload wins over the label.
    expect(
      automationAdmissionOrigin({
        internalServiceWorkload: 'kilo-code-review-worker',
        createdOnPlatform: 'cloud-agent-web',
      })
    ).toBe('code-review');
  });
});
