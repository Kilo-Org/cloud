import { and, asc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_briefing_preferences,
  agent_briefing_context_preferences,
  agent_briefing_snapshots,
} from '@kilocode/db/schema';
import { dispatchAgentBriefingPush } from '@kilocode/web-shared/lib/notifications-worker-client';
import { briefingHasActivity } from '@kilocode/app-shared/agent-briefing';
import {
  briefingContextsByUsers,
  briefingSourceIds,
  briefingSourcesRemainAccessible,
  emptySummary,
  sourceSessionsByUserIds,
} from './store';
import {
  briefingFactsSchema,
  briefingSnapshotKey,
  buildBriefingSnapshot,
  collectBriefingSnapshots,
} from './evidence';
import { nextBriefingTime, latestScheduledBriefingWindow } from './schedule';
import { reconcileBriefingCharges, runBriefingSummary } from './summary';

/** Lets an in-flight success write land before the sweep expires a running generation. */
const RUNNING_EXPIRY_GRACE_MS = 2 * 60_000;
export const BRIEFING_EXPIRED_SNAPSHOT_BATCH_SIZE = 100;
const BRIEFING_EXPIRED_SNAPSHOT_MAX_BATCHES = 100;
export const BRIEFING_NOTIFICATION_PUSH_CONCURRENCY = 8;

async function forEachWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item !== undefined) await worker(item);
    }
  });
  await Promise.all(workers);
}

async function pruneExpiredBriefingSnapshots(iso: string): Promise<void> {
  for (let batch = 0; batch < BRIEFING_EXPIRED_SNAPSHOT_MAX_BATCHES; batch += 1) {
    const result = await db.execute<{ id: string }>(sql`
      DELETE FROM ${agent_briefing_snapshots}
      WHERE id = ANY(ARRAY(
        SELECT id FROM ${agent_briefing_snapshots}
        WHERE expires_at <= ${iso}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${BRIEFING_EXPIRED_SNAPSHOT_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
      RETURNING id
    `);
    if ((result.rowCount ?? result.rows.length) < BRIEFING_EXPIRED_SNAPSHOT_BATCH_SIZE) return;
  }
}

export async function sweepAgentBriefings(now = new Date()) {
  const iso = now.toISOString();
  const expiredDeadline = new Date(now.getTime() - RUNNING_EXPIRY_GRACE_MS).toISOString();
  const due = await db
    .select({ userId: agent_briefing_preferences.kilo_user_id })
    .from(agent_briefing_preferences)
    .where(lte(agent_briefing_preferences.next_run_at, iso))
    .orderBy(asc(agent_briefing_preferences.next_run_at))
    .limit(100);
  let captured = 0;
  if (due.length > 0) {
    captured = await db.transaction(async tx => {
      const dueIds = due.map(candidate => candidate.userId);
      const preferences = await tx
        .select()
        .from(agent_briefing_preferences)
        .where(
          and(
            inArray(agent_briefing_preferences.kilo_user_id, dueIds),
            lte(agent_briefing_preferences.next_run_at, iso)
          )
        )
        .orderBy(
          asc(agent_briefing_preferences.next_run_at),
          asc(agent_briefing_preferences.kilo_user_id)
        )
        .for('update', { skipLocked: true });
      if (!preferences.length) return 0;
      const userIds = preferences.map(preference => preference.kilo_user_id);
      const enabled = await tx
        .select()
        .from(agent_briefing_context_preferences)
        .where(
          and(
            inArray(agent_briefing_context_preferences.kilo_user_id, userIds),
            eq(agent_briefing_context_preferences.enabled, true)
          )
        )
        .for('share');
      const contextsByUser = await briefingContextsByUsers(
        userIds,
        tx as unknown as Parameters<typeof briefingContextsByUsers>[1]
      );
      const scheduled = new Map(
        preferences.map(preference => {
          const window = latestScheduledBriefingWindow(preference, now);
          const captureThrough = new Date(
            Math.min(now.getTime(), Date.parse(window.morningEndAt))
          ).toISOString();
          return [
            preference.kilo_user_id,
            {
              preference,
              window,
              captureThrough,
              expired: Date.parse(window.morningEndAt) <= now.getTime(),
            },
          ] as const;
        })
      );
      const candidates = enabled.flatMap(setting => {
        const schedule = scheduled.get(setting.kilo_user_id);
        if (!schedule) return [];
        const contexts = contextsByUser.get(setting.kilo_user_id) ?? [];
        if (
          !contexts.some(
            context =>
              context.id === setting.context_key &&
              context.organizationId === setting.organization_id
          )
        )
          return [];
        return [{ setting, ...schedule }];
      });
      const evidence = await collectBriefingSnapshots(
        candidates.map(candidate => ({
          userId: candidate.preference.kilo_user_id,
          organizationId: candidate.setting.organization_id,
          nightStartAt: candidate.window.nightStartAt,
          cutoffAt: candidate.captureThrough,
        })),
        tx as unknown as Parameters<typeof collectBriefingSnapshots>[1]
      );
      const values = candidates.map(candidate => {
        const { preference, window, expired, setting } = candidate;
        const facts =
          evidence.get(briefingSnapshotKey(preference.kilo_user_id, setting.organization_id)) ??
          buildBriefingSnapshot([]);
        const active = briefingHasActivity(facts.scorecard);
        const pending = active && !expired;
        return {
          kilo_user_id: preference.kilo_user_id,
          context_key: setting.context_key,
          organization_id: setting.organization_id,
          timezone: preference.timezone,
          language: preference.language,
          local_date: window.localDate,
          night_start_at: window.nightStartAt,
          cutoff_at: window.cutoffAt,
          morning_end_at: window.morningEndAt,
          captured_at: iso,
          published_at: iso,
          facts,
          expires_at: new Date(now.getTime() + 30 * 86400_000).toISOString(),
          job_due_at: pending ? iso : null,
          summary: {
            ...emptySummary,
            status: pending ? 'pending' : 'unavailable',
            model: setting.model,
            ...(expired && active ? { error: 'not_admitted', finishedAt: iso } : {}),
            authorization: {
              model: setting.model,
              maxSpendMicrodollars: setting.max_spend_microdollars,
              maxDurationSeconds: setting.max_duration_seconds,
            },
          },
        } satisfies typeof agent_briefing_snapshots.$inferInsert;
      });
      let count = 0;
      if (values.length > 0) {
        const inserted = await tx
          .insert(agent_briefing_snapshots)
          .values(values)
          .onConflictDoNothing()
          .returning({ id: agent_briefing_snapshots.id });
        count = inserted.length;
      }
      const nextRuns = preferences.map(preference => ({
        userId: preference.kilo_user_id,
        nextRunAt: nextBriefingTime(
          preference.morning_start,
          preference.timezone,
          now
        ).toISOString(),
      }));
      await tx
        .update(agent_briefing_preferences)
        .set({
          next_run_at: sql`CASE ${agent_briefing_preferences.kilo_user_id} ${sql.join(
            nextRuns.map(
              nextRun => sql`WHEN ${nextRun.userId} THEN ${nextRun.nextRunAt}::timestamptz`
            ),
            sql` `
          )} ELSE ${agent_briefing_preferences.next_run_at} END`,
        })
        .where(inArray(agent_briefing_preferences.kilo_user_id, userIds));
      return count;
    });
  }
  await db
    .update(agent_briefing_snapshots)
    .set({
      job_due_at: null,
      generation_finished_at: iso,
      summary: sql`${agent_briefing_snapshots.summary} || ${JSON.stringify({ status: 'failed', text: null, finishedAt: iso, error: 'time_limit' })}::jsonb`,
    })
    .where(
      and(
        inArray(
          agent_briefing_snapshots.id,
          db
            .select({ id: agent_briefing_snapshots.id })
            .from(agent_briefing_snapshots)
            .where(
              and(
                lte(agent_briefing_snapshots.job_due_at, iso),
                sql`${agent_briefing_snapshots.summary}->>'status' = 'running'`,
                lte(agent_briefing_snapshots.generation_deadline_at, expiredDeadline)
              )
            )
            .orderBy(asc(agent_briefing_snapshots.job_due_at))
            .limit(100)
        ),
        sql`${agent_briefing_snapshots.summary}->>'status' = 'running'`,
        lte(agent_briefing_snapshots.generation_deadline_at, expiredDeadline)
      )
    );
  await db
    .update(agent_briefing_snapshots)
    .set({
      job_due_at: null,
      summary: sql`${agent_briefing_snapshots.summary} || ${JSON.stringify({ status: 'unavailable', finishedAt: iso, error: 'not_admitted' })}::jsonb`,
    })
    .where(
      and(
        inArray(
          agent_briefing_snapshots.id,
          db
            .select({ id: agent_briefing_snapshots.id })
            .from(agent_briefing_snapshots)
            .where(
              and(
                lte(agent_briefing_snapshots.job_due_at, iso),
                isNull(agent_briefing_snapshots.generation_id),
                sql`${agent_briefing_snapshots.summary}->>'status' = 'pending'`,
                lte(agent_briefing_snapshots.morning_end_at, iso)
              )
            )
            .orderBy(asc(agent_briefing_snapshots.job_due_at))
            .limit(100)
        ),
        isNull(agent_briefing_snapshots.generation_id),
        sql`${agent_briefing_snapshots.summary}->>'status' = 'pending'`,
        lte(agent_briefing_snapshots.morning_end_at, iso)
      )
    );
  const charges = await db
    .select({ id: agent_briefing_snapshots.id })
    .from(agent_briefing_snapshots)
    .where(lte(agent_briefing_snapshots.next_charge_check_at, iso))
    .orderBy(asc(agent_briefing_snapshots.next_charge_check_at))
    .limit(100);
  await reconcileBriefingCharges(
    charges.map(row => row.id),
    iso
  );
  const notifications = await db
    .select()
    .from(agent_briefing_snapshots)
    .where(
      and(
        isNull(agent_briefing_snapshots.notification_sent_at),
        sql`${agent_briefing_snapshots.summary}->>'notificationSuppressed' IS DISTINCT FROM 'true'`,
        lte(agent_briefing_snapshots.cutoff_at, iso),
        sql`${agent_briefing_snapshots.morning_end_at} > ${iso}::timestamptz`,
        sql`(${agent_briefing_snapshots.facts}->'scorecard'->>'sessions')::int > 0`,
        sql`EXISTS (SELECT 1 FROM ${agent_briefing_preferences} WHERE ${agent_briefing_preferences.kilo_user_id} = ${agent_briefing_snapshots.kilo_user_id} AND ${agent_briefing_preferences.notifications_enabled})`
      )
    )
    .orderBy(asc(agent_briefing_snapshots.cutoff_at))
    .limit(100);
  if (notifications.length > 0) {
    const suppressed = new Set<string>();
    const contextsByUser = await briefingContextsByUsers(
      notifications.map(row => row.kilo_user_id)
    );
    const contextAccessible = notifications.flatMap(row => {
      const contexts = contextsByUser.get(row.kilo_user_id) ?? [];
      const context = contexts.find(value => value.organizationId === row.organization_id);
      if (!context || context.id !== row.context_key) {
        suppressed.add(row.id);
        return [];
      }
      const facts = briefingFactsSchema.safeParse(row.facts);
      if (!facts.success) {
        console.error('Agent briefing notification dispatch failed', { reportId: row.id });
        return [];
      }
      return [{ row, ids: briefingSourceIds(facts.data) }];
    });
    const sessionsByUser = await sourceSessionsByUserIds(
      contextAccessible.map(item => item.row.kilo_user_id),
      contextAccessible.flatMap(item => item.ids)
    );
    const dispatchable = contextAccessible.filter(item => {
      const sessions = sessionsByUser.get(item.row.kilo_user_id);
      if (!briefingSourcesRemainAccessible(item.row, item.ids, sessions)) {
        suppressed.add(item.row.id);
        return false;
      }
      return true;
    });
    const accepted: string[] = [];
    await forEachWithConcurrency(
      dispatchable,
      BRIEFING_NOTIFICATION_PUSH_CONCURRENCY,
      async ({ row }) => {
        try {
          const delivered = await dispatchAgentBriefingPush({
            userId: row.kilo_user_id,
            localDate: row.local_date,
            expiresAt: new Date(row.morning_end_at).toISOString(),
          });
          if (delivered) accepted.push(row.id);
        } catch (error) {
          if (error instanceof TRPCError && ['FORBIDDEN', 'NOT_FOUND'].includes(error.code)) {
            suppressed.add(row.id);
            return;
          }
          console.error('Agent briefing notification dispatch failed', { reportId: row.id });
        }
      }
    );
    if (suppressed.size > 0) {
      await db
        .update(agent_briefing_snapshots)
        .set({
          summary: sql`${agent_briefing_snapshots.summary} || '{"notificationSuppressed":true}'::jsonb`,
        })
        .where(inArray(agent_briefing_snapshots.id, [...suppressed]));
    }
    if (accepted.length > 0) {
      await db
        .update(agent_briefing_snapshots)
        .set({ notification_sent_at: iso })
        .where(
          and(
            inArray(agent_briefing_snapshots.id, accepted),
            isNull(agent_briefing_snapshots.notification_sent_at)
          )
        );
    }
  }
  await pruneExpiredBriefingSnapshots(iso);
  return { scheduledUsers: due.length, capturedReports: captured };
}

export async function generatePendingAgentBriefings() {
  const reports = await db
    .select({ id: agent_briefing_snapshots.id })
    .from(agent_briefing_snapshots)
    .where(
      and(
        lte(agent_briefing_snapshots.job_due_at, new Date().toISOString()),
        isNull(agent_briefing_snapshots.generation_id),
        sql`${agent_briefing_snapshots.summary}->>'status' = 'pending'`
      )
    )
    .orderBy(asc(agent_briefing_snapshots.job_due_at))
    // Platform-wide, at most two generations run at once and each is capped at a
    // 600-second duration; this selection feeds that chosen policy's pool.
    .limit(2);
  const results = await Promise.allSettled(reports.map(report => runBriefingSummary(report.id)));
  const rejected = results.filter(result => result.status === 'rejected').length;
  if (rejected) console.error('Agent briefing summary jobs rejected', { rejected });
  return { attempted: reports.length, fulfilled: results.length - rejected, rejected };
}
