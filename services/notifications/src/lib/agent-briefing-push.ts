import { briefingFactsHaveActivity } from '@kilocode/app-shared/agent-briefing';
import { ORGANIZATION_SESSION_ACCESS_ROLES } from '@kilocode/app-shared/organizations';
import type { WorkerDb } from '@kilocode/db/client';
import {
  agent_briefing_preferences,
  agent_briefing_context_preferences,
  agent_briefing_snapshots,
  organization_memberships,
} from '@kilocode/db/schema';
import {
  agentBriefingDispatchWindowSchema,
  type DispatchPushInput,
  type DispatchPushOutcome,
} from '@kilocode/notifications';
import { and, eq, gt, inArray, isNotNull, isNull, lte } from 'drizzle-orm';

import { DISPATCH_ERROR_MESSAGES } from './dispatch-error';

export async function agentBriefingDispatchGate(
  db: WorkerDb,
  input: DispatchPushInput,
  now: () => number = Date.now
): Promise<DispatchPushOutcome | null> {
  if (input.push.data.type !== 'agent_briefing') return null;
  const window = agentBriefingDispatchWindowSchema.safeParse(input.agentBriefing);
  if (!window.success || Date.parse(window.data.expiresAt) <= now()) {
    return { kind: 'suppressed_expired' };
  }

  try {
    const currentTime = new Date(now()).toISOString();
    const rows = await db
      .select({
        enabled: agent_briefing_preferences.notifications_enabled,
        snapshotId: agent_briefing_snapshots.id,
        facts: agent_briefing_snapshots.facts,
        morningEndAt: agent_briefing_snapshots.morning_end_at,
        organizationId: agent_briefing_snapshots.organization_id,
        contextKey: agent_briefing_context_preferences.context_key,
        membershipUserId: organization_memberships.kilo_user_id,
      })
      .from(agent_briefing_preferences)
      .leftJoin(
        agent_briefing_snapshots,
        and(
          eq(agent_briefing_snapshots.kilo_user_id, agent_briefing_preferences.kilo_user_id),
          eq(agent_briefing_snapshots.local_date, window.data.localDate),
          isNotNull(agent_briefing_snapshots.published_at),
          isNull(agent_briefing_snapshots.dismissed_at),
          lte(agent_briefing_snapshots.cutoff_at, currentTime),
          gt(agent_briefing_snapshots.morning_end_at, currentTime)
        )
      )
      .leftJoin(
        agent_briefing_context_preferences,
        and(
          eq(
            agent_briefing_context_preferences.kilo_user_id,
            agent_briefing_snapshots.kilo_user_id
          ),
          eq(agent_briefing_context_preferences.context_key, agent_briefing_snapshots.context_key),
          eq(agent_briefing_context_preferences.enabled, true)
        )
      )
      .leftJoin(
        organization_memberships,
        and(
          eq(organization_memberships.organization_id, agent_briefing_snapshots.organization_id),
          eq(organization_memberships.kilo_user_id, input.userId),
          inArray(organization_memberships.role, [...ORGANIZATION_SESSION_ACCESS_ROLES])
        )
      )
      .where(eq(agent_briefing_preferences.kilo_user_id, input.userId));

    if (rows.length === 0 || rows[0]?.enabled !== true) {
      return { kind: 'suppressed_preference' };
    }
    if (Date.parse(window.data.expiresAt) <= now()) return { kind: 'suppressed_expired' };
    if (
      !rows.some(
        row =>
          row.snapshotId !== null &&
          row.contextKey !== null &&
          (row.organizationId === null || row.membershipUserId !== null) &&
          row.morningEndAt !== null &&
          row.facts !== null &&
          Date.parse(row.morningEndAt) > now() &&
          briefingFactsHaveActivity(row.facts)
      )
    ) {
      return { kind: 'suppressed_access' };
    }
    return null;
  } catch {
    return { kind: 'failed', error: DISPATCH_ERROR_MESSAGES.briefingEligibilityReadFailed };
  }
}
