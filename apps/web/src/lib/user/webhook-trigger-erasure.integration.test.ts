import { randomUUID } from 'node:crypto';
import {
  cloud_agent_webhook_triggers,
  kilocode_users,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { purgeWebhookTriggersForErasure } from './webhook-trigger-erasure';

const mockDeleteWorkerTrigger = jest.fn(
  async (..._args: unknown[]): Promise<{ success: boolean; error?: string }> => ({
    success: true,
  })
);
const mockGetOrgWorkerTriggerExecutionUserIds = jest.fn(
  async (
    ..._args: unknown[]
  ): Promise<{
    supported: true;
    executionUserIds: Map<string, string | null>;
  }> => ({
    supported: true,
    executionUserIds: new Map(),
  })
);
const mockGetWorkerTrigger = jest.fn(async (..._args: unknown[]) => ({ found: false }) as const);
const mockUpdateWorkerTrigger = jest.fn(
  async (..._args: unknown[]): Promise<{ success: boolean; isNotFound?: boolean }> => ({
    success: true,
  })
);

jest.mock('@/lib/webhook-agent/webhook-agent-client', () => ({
  deleteWorkerTrigger: (...args: unknown[]) => mockDeleteWorkerTrigger(...args),
  getOrgWorkerTriggerExecutionUserIds: (...args: unknown[]) =>
    mockGetOrgWorkerTriggerExecutionUserIds(...args),
  getWorkerTrigger: (...args: unknown[]) => mockGetWorkerTrigger(...args),
  updateWorkerTrigger: (...args: unknown[]) => mockUpdateWorkerTrigger(...args),
}));

const createdOrganizationIds: string[] = [];
const createdUserIds: string[] = [];

beforeEach(() => {
  mockDeleteWorkerTrigger.mockClear();
  mockGetOrgWorkerTriggerExecutionUserIds.mockClear();
  mockGetWorkerTrigger.mockClear();
  mockUpdateWorkerTrigger.mockClear();
});

afterEach(async () => {
  const organizationIds = createdOrganizationIds.splice(0);
  const userIds = createdUserIds.splice(0);
  if (organizationIds.length > 0) {
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, organizationIds));
    for (const organizationId of organizationIds) {
      await db
        .delete(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.organization_id, organizationId));
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
  }
  if (userIds.length > 0) {
    for (const userId of userIds) {
      await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
    }
  }
});

describe('purgeWebhookTriggersForErasure organization creator detach', () => {
  it('detaches organization triggers created at or before the cutoff and ignores later ones', async () => {
    const user = await insertTestUser({
      google_user_email: `creator-${randomUUID()}@example.com`,
    });
    createdUserIds.push(user.id);
    const organization = await createTestOrganization(
      `Creator detach cutoff ${randomUUID()}`,
      user.id,
      0
    );
    createdOrganizationIds.push(organization.id);

    const createdBefore = '2025-01-01T12:00:00.000Z';
    const beforeTriggerId = `before-${randomUUID()}`;
    const atTriggerId = `at-${randomUUID()}`;
    const afterTriggerId = `after-${randomUUID()}`;

    await db.insert(cloud_agent_webhook_triggers).values([
      {
        trigger_id: beforeTriggerId,
        organization_id: organization.id,
        github_repo: 'owner/repo',
        created_at: '2025-01-01T11:59:59.000Z',
        execution_user_id: user.id,
      },
      {
        trigger_id: atTriggerId,
        organization_id: organization.id,
        github_repo: 'owner/repo',
        created_at: createdBefore,
        execution_user_id: user.id,
      },
      {
        trigger_id: afterTriggerId,
        organization_id: organization.id,
        github_repo: 'owner/repo',
        created_at: '2025-01-01T12:00:01.000Z',
        execution_user_id: user.id,
      },
    ]);

    mockGetOrgWorkerTriggerExecutionUserIds.mockResolvedValue({
      supported: true,
      executionUserIds: new Map<string, string | null>([
        [beforeTriggerId, user.id],
        [atTriggerId, user.id],
        [afterTriggerId, user.id],
      ]),
    });

    await purgeWebhookTriggersForErasure(
      {
        userId: user.id,
        personalTriggerIds: [],
        organizationTriggers: [],
        organizationCreatorDetach: {
          organizationIds: [organization.id],
          createdBefore,
        },
      },
      { deadlineMs: Date.now() + 5_000 }
    );

    expect(mockGetOrgWorkerTriggerExecutionUserIds).toHaveBeenCalledTimes(1);
    const [queriedOrganizationId, queriedTriggerIds] = mockGetOrgWorkerTriggerExecutionUserIds.mock
      .calls[0] as [string, string[]];
    expect(queriedOrganizationId).toBe(organization.id);
    expect([...queriedTriggerIds].sort()).toEqual([beforeTriggerId, atTriggerId].sort());

    expect(mockUpdateWorkerTrigger).toHaveBeenCalledTimes(2);
    for (const triggerId of [beforeTriggerId, atTriggerId]) {
      expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
        undefined,
        organization.id,
        triggerId,
        { clearExecutionUserId: user.id },
        expect.objectContaining({ budgetMs: expect.any(Number) })
      );
    }
    expect(mockUpdateWorkerTrigger).not.toHaveBeenCalledWith(
      undefined,
      organization.id,
      afterTriggerId,
      expect.anything(),
      expect.anything()
    );

    const remaining = await db
      .select({
        triggerId: cloud_agent_webhook_triggers.trigger_id,
        executionUserId: cloud_agent_webhook_triggers.execution_user_id,
      })
      .from(cloud_agent_webhook_triggers)
      .where(eq(cloud_agent_webhook_triggers.organization_id, organization.id));
    expect(Object.fromEntries(remaining.map(row => [row.triggerId, row.executionUserId]))).toEqual({
      [beforeTriggerId]: null,
      [atTriggerId]: null,
      [afterTriggerId]: user.id,
    });
  });
});
