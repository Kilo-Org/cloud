import { captureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';
import { and, asc, desc, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import pLimit from 'p-limit';
import * as z from 'zod';
import {
  user_deletion_activity,
  user_deletion_audit_events,
  user_deletion_requests,
  user_deletion_steps,
  type UserDeletionActivity,
  type UserDeletionAuditEvent,
  type UserDeletionRequest,
  type UserDeletionStep,
} from '@kilocode/db/schema';
import {
  UserDeletionRequestStatus,
  UserDeletionStepKey,
  UserDeletionStepStatus,
} from '@kilocode/db/schema-types';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  addAdminAuditMetadata,
  inputFieldTarget,
  recordAdminAction,
  recordAdminActions,
  userActionTarget,
  type AdminActionContext,
  type AdminActionTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  catalogEntryFor,
  catalogForVersion,
  isCatalogEntryUnlocked,
} from '@/lib/user/deletion-queue/deletion-catalog';
import {
  USER_DELETION_BULK_RETRY_MAX,
  USER_DELETION_CATALOG_VERSION,
  USER_DELETION_HISTORICAL_MAX_BATCH_SIZE,
  USER_DELETION_HISTORICAL_MAX_USER_ID_LENGTH,
  USER_DELETION_STALE_REQUEST_MS,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import {
  cancelPendingDeletionRequest,
  enqueueUserDeletionTargets,
} from '@/lib/user/deletion-queue/deletion-enqueue';
import { hmacDeletionEmail } from '@/lib/user/deletion-queue/deletion-hmac';
import {
  enqueueHistoricalUserDeletion,
  previewHistoricalUserDeletions,
  type BackfillResult,
} from '@/lib/user/deletion-queue/deletion-legacy-backfill';
import { inspectDeletionTargets } from '@/lib/user/deletion-queue/deletion-preview';
import {
  bulkRetryAttentionTasks,
  markTaskManuallyVerified,
  retryAttentionTask,
  retryBlockedPreflight,
} from '@/lib/user/deletion-queue/deletion-outcomes';
import {
  deleteSubstackCredential,
  getSubstackCredentialMeta,
  replaceSubstackCredential,
  SubstackCredentialInputError,
  testStoredSubstackCredential,
  testSubstackCredentialMaterial,
} from '@/lib/user/deletion-queue/deletion-substack-credential';
import {
  ACTIVE_REQUEST_STATUSES,
  ATTENTION_TASK_STATUSES,
  DELETION_QUEUE_TAB_VALUES,
  isTerminalRequestStatus,
  SUCCESSFUL_TASK_STATUSES,
  type DeletionQueueTab,
} from '@/lib/user/deletion-queue/deletion-types';

const ACTIVE_STATUS_CONDITION = inArray(user_deletion_requests.status, ACTIVE_REQUEST_STATUSES);
const ATTENTION_TASK_STATUS_SQL = sql.join(
  ATTENTION_TASK_STATUSES.map(status => sql`${status}`),
  sql`, `
);

const ListTabSchema = z.enum(DELETION_QUEUE_TAB_VALUES);
const StepKeySchema = z.enum(UserDeletionStepKey);

const EntrySchema = z
  .object({
    email: z.string().max(320).optional(),
    pylonTicket: z.string().max(256).optional(),
  })
  .refine(entry => Boolean(entry.email?.trim() || entry.pylonTicket?.trim()));

const EntriesInputSchema = z.object({
  entries: z.array(EntrySchema).min(1).max(100),
});

const HistoricalUserIdSchema = z
  .string()
  .refine(
    userId =>
      [...userId].every(character => {
        const code = character.charCodeAt(0);
        return code > 0x1f && (code < 0x7f || code > 0x9f) && code !== 0x2028 && code !== 0x2029;
      }),
    { message: 'User IDs must not contain control characters or line breaks' }
  )
  .trim()
  .min(1)
  .max(USER_DELETION_HISTORICAL_MAX_USER_ID_LENGTH);

const HistoricalUsersInputSchema = z
  .object({
    userIds: z
      .array(HistoricalUserIdSchema)
      .min(1)
      .max(USER_DELETION_HISTORICAL_MAX_BATCH_SIZE)
      .transform(userIds => [...new Set(userIds)]),
  })
  .strict();

const ListInputSchema = z.object({
  tab: ListTabSchema,
  searchEmail: z.string().trim().min(1).max(320).optional(),
  limit: z.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(512).optional(),
});

const RequestIdSchema = z.object({ requestId: z.string().uuid() });

const RetryTaskInputSchema = z.object({
  requestId: z.string().uuid(),
  stepKey: StepKeySchema,
  reason: z.string().trim().min(1).max(500),
});

const BulkRetryTasksInputSchema = z.object({
  stepKey: StepKeySchema,
  errorCode: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(
      /^[a-z0-9_-]+$/,
      'Error code must contain only lowercase letters, digits, underscores, and hyphens'
    ),
  reason: z.string().trim().min(1).max(500),
  limit: z
    .number()
    .int()
    .min(1)
    .max(USER_DELETION_BULK_RETRY_MAX)
    .default(USER_DELETION_BULK_RETRY_MAX),
});

const RetryPreflightInputSchema = z.object({
  requestId: z.string().uuid(),
  reason: z.string().trim().min(1).max(500),
});

const VerifyTaskInputSchema = z.object({
  requestId: z.string().uuid(),
  stepKey: StepKeySchema,
  reason: z.string().trim().min(1).max(500),
  evidence: z.string().trim().min(1).max(2000),
});

const ReplaceCredentialInputSchema = z.object({
  material: z.string().min(1).max(16_000),
  totpSecret: z.string().max(512).optional(),
});

const COMPLETED_WINDOW_DAYS = 7;
const HISTORICAL_SUBMIT_CONCURRENCY = 5;

type ListTab = DeletionQueueTab;
type HistoricalUserResult = { userId: string } & (BackfillResult | { status: 'failed' });

async function processHistoricalUsers(params: {
  userIds: string[];
  adminUserId: string;
  execute: boolean;
}): Promise<HistoricalUserResult[]> {
  // Each user still gets its own isolated transaction; bounded concurrency
  // keeps submissions off the serial path while read-only previews continue
  // to use previewHistoricalUserDeletions.
  const limit = pLimit(HISTORICAL_SUBMIT_CONCURRENCY);
  return Promise.all(
    params.userIds.map(userId =>
      limit(async (): Promise<HistoricalUserResult> => {
        try {
          const result = await enqueueHistoricalUserDeletion({
            userId,
            adminUserId: params.adminUserId,
            execute: params.execute,
          });
          return { userId, ...result };
        } catch {
          return { userId, status: 'failed' };
        }
      })
    )
  );
}

function statusCounts(results: readonly { status: string }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { status } of results) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
}

/**
 * The subject user of each committed deletion request, for its audit row. The
 * requests are already queued, so a failed lookup is reported and the rows
 * fall back to the request ids rather than failing the call.
 */
async function deletionSubjectUserIds(requestIds: string[]): Promise<Map<string, string | null>> {
  if (requestIds.length === 0) return new Map();
  try {
    const subjects = await db
      .select({ id: user_deletion_requests.id, userId: user_deletion_requests.user_id })
      .from(user_deletion_requests)
      .where(inArray(user_deletion_requests.id, requestIds));
    return new Map(subjects.map(subject => [subject.id, subject.userId]));
  } catch (error) {
    captureException(error, { tags: { operation: 'admin_deletion_audit_subject_lookup' } });
    return new Map();
  }
}

/** One admin row per deletion request the call created, or one summary row when none. */
async function recordDeletionRequestsCreated(
  ctx: AdminActionContext,
  created: readonly { target: AdminActionTarget; requestId: string }[],
  results: readonly { status: string }[]
) {
  await recordAdminActions(
    ctx,
    created.length > 0
      ? created.map(({ target, requestId }) => ({
          action: 'user_deletion.request.create' as const,
          target,
          message: 'Queued user deletion',
          metadata: { requestId },
        }))
      : [
          {
            action: 'user_deletion.request.create' as const,
            target: null,
            message: 'Queued no user deletions',
            metadata: { statusCounts: statusCounts(results) },
          },
        ]
  );
}

function iso(value: string): string {
  return new Date(value).toISOString();
}

function nullableIso(value: string | null): string | null {
  return value === null ? null : iso(value);
}

function failClosed(code: TRPCError['code'], message: string): never {
  throw new TRPCError({ code, message });
}

function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}\t${id}`, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: string; id: string } | null {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const split = decoded.indexOf('\t');
    if (split <= 0) return null;
    const createdAt = decoded.slice(0, split);
    const id = decoded.slice(split + 1);
    if (!createdAt || !z.string().uuid().safeParse(id).success) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

function isStaleRequest(lastProgressAt: string, asOf: string): boolean {
  return (
    new Date(asOf).getTime() - new Date(lastProgressAt).getTime() >= USER_DELETION_STALE_REQUEST_MS
  );
}

function taskProgress(step: UserDeletionStep) {
  return {
    processedCount: step.progress_json.processed_count ?? 0,
    scannedCount: step.progress_json.scanned_count ?? 0,
    pageOffset: step.progress_json.page_offset ?? null,
    cleanPass: step.progress_json.clean_pass ?? false,
  };
}

function serializeTaskSummary(step: UserDeletionStep) {
  const progress = taskProgress(step);
  return {
    stepKey: step.step_key,
    status: step.status,
    lastErrorCode: step.last_error_code,
    windowAttemptCount: step.window_attempt_count,
    lifetimeAttemptCount: step.lifetime_attempt_count,
    availableAt: iso(step.available_at),
    processedCount: progress.processedCount,
    scannedCount: progress.scannedCount,
    pageOffset: progress.pageOffset,
    cleanPass: progress.cleanPass,
    rateLimitedSince: nullableIso(step.rate_limited_since),
  };
}

function serializeRequest(request: UserDeletionRequest, tasks: UserDeletionStep[], asOf: string) {
  const terminal = isTerminalRequestStatus(request.status);
  const catalog = catalogForVersion(request.catalog_version);
  const byKey = new Map(tasks.map(task => [task.step_key, task]));
  return {
    id: request.id,
    status: request.status,
    catalogVersion: request.catalog_version,
    email: terminal ? null : request.target_email,
    userId: terminal ? null : request.user_id,
    pylonTicket: terminal ? null : request.pylon_ticket_ref,
    requestedByKiloUserId: request.requested_by_kilo_user_id,
    cloudSubjectResolution: request.cloud_subject_resolution,
    preflightAttentionCode: request.preflight_attention_code,
    createdAt: iso(request.created_at),
    lastProgressAt: iso(request.last_progress_at),
    anonymizedAt: nullableIso(request.anonymized_at),
    completedAt: nullableIso(request.completed_at),
    cancelledAt: nullableIso(request.cancelled_at),
    stale: !terminal && isStaleRequest(request.last_progress_at, asOf),
    tasks: catalog.map(entry => {
      const step = byKey.get(entry.stepKey);
      if (!step) {
        return {
          stepKey: entry.stepKey,
          status: UserDeletionStepStatus.Pending,
          lastErrorCode: null,
          windowAttemptCount: 0,
          lifetimeAttemptCount: 0,
          availableAt: iso(request.created_at),
          processedCount: 0,
          scannedCount: 0,
          pageOffset: null,
          cleanPass: false,
          rateLimitedSince: null,
          allowsManualVerification: entry.allowsManualVerification,
        };
      }
      return {
        ...serializeTaskSummary(step),
        allowsManualVerification: entry.allowsManualVerification,
      };
    }),
  };
}

function serializeActivity(row: UserDeletionActivity) {
  return {
    id: row.id,
    stepKey: row.step_key,
    eventType: row.event_type,
    details: {
      durationMs: row.details_json.duration_ms ?? null,
      processedCount: row.details_json.processed_count ?? null,
      scannedCount: row.details_json.scanned_count ?? null,
      httpStatusClass: row.details_json.http_status_class ?? null,
      retryAt: row.details_json.retry_at ?? null,
      errorCode: row.details_json.error_code ?? null,
      resourceHmac: row.details_json.resource_hmac ?? null,
    },
    createdAt: iso(row.created_at),
  };
}

function serializeAudit(row: UserDeletionAuditEvent) {
  return {
    id: row.id,
    eventType: row.event_type,
    actorKiloUserId: row.actor_kilo_user_id,
    subjectKey: row.subject_key,
    details: row.details_json,
    createdAt: iso(row.created_at),
  };
}

function tabCondition(tab: ListTab) {
  if (tab === 'open') {
    return ACTIVE_STATUS_CONDITION;
  }
  if (tab === 'in_progress') {
    return sql`${user_deletion_requests.status} = ${UserDeletionRequestStatus.InProgress}`;
  }
  if (tab === 'completed') {
    return sql`${user_deletion_requests.status} = ${UserDeletionRequestStatus.Completed}`;
  }
  if (tab === 'cancelled') {
    return sql`${user_deletion_requests.status} = ${UserDeletionRequestStatus.Cancelled}`;
  }
  if (tab === 'needs_attention') {
    return sql`${ACTIVE_STATUS_CONDITION}
      AND (
        ${user_deletion_requests.preflight_attention_code} IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM user_deletion_steps s
          WHERE s.request_id = ${user_deletion_requests.id}
            AND s.step_key <> ${UserDeletionStepKey.CsaSupportDb}
            AND s.status IN (${ATTENTION_TASK_STATUS_SQL})
        )
      )`;
  }
  return sql`${ACTIVE_STATUS_CONDITION}
    AND EXISTS (
      SELECT 1 FROM user_deletion_steps s
      WHERE s.request_id = ${user_deletion_requests.id}
        AND s.step_key <> ${UserDeletionStepKey.CsaSupportDb}
        AND (
          s.rate_limited_since IS NOT NULL
          OR (s.status = ${UserDeletionStepStatus.RetryWait} AND s.last_error_code = 'rate_limited')
        )
    )`;
}

export const adminUserDeletionQueueRouter = createTRPCRouter({
  preview: adminProcedure
    .meta({
      adminAudit: {
        kind: 'exempt',
        reason: 'mutation-typed read: inspects deletion targets and writes nothing',
      },
    })
    .input(EntriesInputSchema)
    .mutation(({ ctx, input }) => {
      return inspectDeletionTargets(input.entries, {
        id: ctx.user.id,
        email: ctx.user.google_user_email,
      });
    }),

  submit: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['user_deletion.request.create'] } })
    .input(EntriesInputSchema)
    .mutation(async ({ ctx, input }) => {
      const results = await enqueueUserDeletionTargets({
        actor: { kiloUserId: ctx.user.id, email: ctx.user.google_user_email },
        targets: input.entries,
        catalogVersion: USER_DELETION_CATALOG_VERSION,
      });
      const createdIds = results.flatMap(result =>
        result.status === 'enqueued' ? [result.requestId] : []
      );
      const subjectUserIds = await deletionSubjectUserIds(createdIds);
      await recordDeletionRequestsCreated(
        ctx,
        createdIds.map(requestId => {
          const userId = subjectUserIds.get(requestId);
          return {
            target: userId ? userActionTarget(userId) : { type: 'other' as const, id: requestId },
            requestId,
          };
        }),
        results
      );
      return results;
    }),

  previewHistoricalUsers: adminProcedure
    .meta({
      adminAudit: {
        kind: 'exempt',
        reason: 'mutation-typed read: dry-run eligibility check that writes nothing',
      },
    })
    .input(HistoricalUsersInputSchema)
    .mutation(async ({ ctx, input }): Promise<HistoricalUserResult[]> => {
      try {
        const results = await previewHistoricalUserDeletions({
          userIds: input.userIds,
          adminUserId: ctx.user.id,
        });
        return results.map((result, index) => ({
          userId: input.userIds[index],
          ...result,
        }));
      } catch {
        return input.userIds.map(userId => ({ userId, status: 'failed' as const }));
      }
    }),

  submitHistoricalUsers: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['user_deletion.request.create'] } })
    .input(HistoricalUsersInputSchema)
    .mutation(async ({ ctx, input }) => {
      const results = await processHistoricalUsers({
        userIds: input.userIds,
        adminUserId: ctx.user.id,
        execute: true,
      });
      await recordDeletionRequestsCreated(
        ctx,
        results.flatMap(result =>
          result.status === 'enqueued'
            ? [{ target: userActionTarget(result.userId), requestId: result.requestId }]
            : []
        ),
        results
      );
      return results;
    }),

  list: adminProcedure.input(ListInputSchema).query(async ({ input }) => {
    const asOfResult = await readDb.execute<{ as_of: string }>(sql`SELECT now() AS as_of`);
    const asOf = iso(asOfResult.rows[0]?.as_of ?? new Date().toISOString());
    const conditions = [tabCondition(input.tab)];

    if (input.searchEmail) {
      conditions.push(
        eq(
          user_deletion_requests.target_email_hmac,
          await hmacDeletionEmail(input.searchEmail.trim().toLowerCase())
        )
      );
    }

    const parsedCursor = input.cursor ? decodeCursor(input.cursor) : null;
    if (parsedCursor) {
      conditions.push(
        sql`(${user_deletion_requests.created_at}, ${user_deletion_requests.id}) < (${parsedCursor.createdAt}::timestamptz, ${parsedCursor.id}::uuid)`
      );
    }

    const rows = await readDb
      .select()
      .from(user_deletion_requests)
      .where(and(...conditions))
      .orderBy(desc(user_deletion_requests.created_at), desc(user_deletion_requests.id))
      .limit(input.limit + 1);

    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    const nextCursor =
      rows.length > input.limit && last ? encodeCursor(last.created_at, last.id) : null;

    const requestIds = page.map(row => row.id);
    const steps =
      requestIds.length === 0
        ? []
        : await readDb
            .select()
            .from(user_deletion_steps)
            .where(inArray(user_deletion_steps.request_id, requestIds));

    const stepsByRequest = new Map<string, UserDeletionStep[]>();
    for (const step of steps) {
      const existing = stepsByRequest.get(step.request_id) ?? [];
      existing.push(step);
      stepsByRequest.set(step.request_id, existing);
    }

    return {
      asOf,
      nextCursor,
      rows: page.map(request =>
        serializeRequest(request, stepsByRequest.get(request.id) ?? [], asOf)
      ),
    };
  }),

  detail: adminProcedure.input(RequestIdSchema).query(async ({ input }) => {
    const asOfResult = await readDb.execute<{ as_of: string }>(sql`SELECT now() AS as_of`);
    const asOf = iso(asOfResult.rows[0]?.as_of ?? new Date().toISOString());
    const [request] = await readDb
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, input.requestId))
      .limit(1);
    if (!request) failClosed('NOT_FOUND', 'Deletion request not found');

    const [tasks, activity, audit] = await Promise.all([
      readDb
        .select()
        .from(user_deletion_steps)
        .where(eq(user_deletion_steps.request_id, input.requestId)),
      readDb
        .select()
        .from(user_deletion_activity)
        .where(eq(user_deletion_activity.request_id, input.requestId))
        .orderBy(desc(user_deletion_activity.created_at))
        .limit(100),
      readDb
        .select()
        .from(user_deletion_audit_events)
        .where(eq(user_deletion_audit_events.request_id, input.requestId))
        .orderBy(desc(user_deletion_audit_events.created_at))
        .limit(100),
    ]);

    const serialized = serializeRequest(request, tasks, asOf);
    const materializedStepKeys = new Set(tasks.map(row => row.step_key));
    const successfulStepKeys = new Set(
      tasks
        .filter(row => (SUCCESSFUL_TASK_STATUSES as readonly string[]).includes(row.status))
        .map(row => row.step_key)
    );
    return {
      asOf,
      request: serialized,
      tasks: serialized.tasks.map(task => {
        const step = tasks.find(row => row.step_key === task.stepKey);
        const entry = catalogEntryFor(request.catalog_version, task.stepKey);
        const evidence = step?.manual_evidence_json;
        return {
          ...task,
          phase: entry.phase,
          unlocked:
            step !== undefined &&
            isCatalogEntryUnlocked({
              entry,
              requestStatus: request.status,
              materializedStepKeys,
              successfulStepKeys,
            }),
          manualEvidence: evidence
            ? {
                reason: evidence.reason,
                evidence: evidence.evidence,
                actorKiloUserId: evidence.actor_kilo_user_id,
                recordedAt: evidence.recorded_at,
              }
            : null,
        };
      }),
      activity: activity.map(serializeActivity),
      audit: audit.map(serializeAudit),
    };
  }),

  summary: adminProcedure.query(async () => {
    const count = async (condition: ReturnType<typeof tabCondition>) => {
      const [row] = await readDb
        .select({ count: sql<number>`count(*)::int` })
        .from(user_deletion_requests)
        .where(condition);
      return Number(row?.count ?? 0) || 0;
    };

    const [queued, needsAttention, [completed]] = await Promise.all([
      count(tabCondition('open')),
      count(tabCondition('needs_attention')),
      readDb
        .select({ count: sql<number>`count(*)::int` })
        .from(user_deletion_requests)
        .where(
          and(
            eq(user_deletion_requests.status, UserDeletionRequestStatus.Completed),
            sql`${user_deletion_requests.completed_at} >= now() - interval '7 days'`
          )
        ),
    ]);

    return {
      queued,
      needsAttention,
      completedLast7Days: Number(completed?.count ?? 0) || 0,
      completedWindowDays: COMPLETED_WINDOW_DAYS,
    };
  }),

  attentionGroups: adminProcedure.query(async () => {
    const countExpr = sql<number>`count(*)::int`;
    const rows = await readDb
      .select({
        stepKey: user_deletion_steps.step_key,
        errorCode: user_deletion_steps.last_error_code,
        count: countExpr,
      })
      .from(user_deletion_steps)
      .innerJoin(
        user_deletion_requests,
        eq(user_deletion_requests.id, user_deletion_steps.request_id)
      )
      .where(
        and(
          ACTIVE_STATUS_CONDITION,
          ne(user_deletion_steps.step_key, UserDeletionStepKey.CsaSupportDb),
          inArray(user_deletion_steps.status, ATTENTION_TASK_STATUSES),
          isNotNull(user_deletion_steps.last_error_code)
        )
      )
      .groupBy(user_deletion_steps.step_key, user_deletion_steps.last_error_code)
      .orderBy(
        desc(countExpr),
        asc(user_deletion_steps.step_key),
        asc(user_deletion_steps.last_error_code)
      );

    return rows.flatMap(row =>
      row.errorCode
        ? [{ stepKey: row.stepKey, errorCode: row.errorCode, count: Number(row.count) || 0 }]
        : []
    );
  }),

  cancel: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'user_deletion.request.cancel',
        target: inputFieldTarget('other', 'requestId'),
      },
    })
    .input(RequestIdSchema)
    .mutation(async ({ ctx, input }) => {
      const result = await cancelPendingDeletionRequest({
        requestId: input.requestId,
        actorKiloUserId: ctx.user.id,
      });
      if (result.cancelled) return { cancelled: true as const };
      if (result.code === 'not_found') failClosed('NOT_FOUND', 'Deletion request not found');
      failClosed('PRECONDITION_FAILED', 'Only pending requests can be cancelled');
    }),

  retryTask: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'user_deletion.task.retry',
        target: inputFieldTarget('other', 'requestId'),
      },
    })
    .input(RetryTaskInputSchema)
    .mutation(async ({ ctx, input }) => {
      addAdminAuditMetadata({ stepKey: input.stepKey });
      try {
        const retried = await retryAttentionTask({
          requestId: input.requestId,
          stepKey: input.stepKey,
          actorKiloUserId: ctx.user.id,
          reason: input.reason,
        });
        if (!retried) {
          failClosed('PRECONDITION_FAILED', 'Task is not eligible for retry');
        }
        return { retried: true as const };
      } catch (error) {
        if (error instanceof Error && error.message === 'Retry reason is required') {
          failClosed('BAD_REQUEST', error.message);
        }
        throw error;
      }
    }),

  bulkRetryTasks: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'user_deletion.task.bulk_retry',
      },
    })
    .input(BulkRetryTasksInputSchema)
    .mutation(async ({ ctx, input }) => {
      addAdminAuditMetadata({
        stepKey: input.stepKey,
        taskErrorCode: input.errorCode,
      });
      try {
        const result = await bulkRetryAttentionTasks({
          stepKey: input.stepKey,
          errorCode: input.errorCode,
          actorKiloUserId: ctx.user.id,
          reason: input.reason,
          limit: input.limit,
        });
        addAdminAuditMetadata({
          retriedCount: result.retriedCount,
          remainingCount: result.remainingCount,
        });
        return result;
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message === 'Retry reason is required' ||
            error.message === 'Error code is required' ||
            error.message === 'Error code is invalid')
        ) {
          failClosed('BAD_REQUEST', error.message);
        }
        throw error;
      }
    }),

  retryPreflight: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'user_deletion.preflight.retry',
        target: inputFieldTarget('other', 'requestId'),
      },
    })
    .input(RetryPreflightInputSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        const retried = await retryBlockedPreflight({
          requestId: input.requestId,
          actorKiloUserId: ctx.user.id,
          reason: input.reason,
        });
        if (!retried) {
          failClosed('PRECONDITION_FAILED', 'Preflight is not eligible for retry');
        }
        return { retried: true as const };
      } catch (error) {
        if (error instanceof Error && error.message === 'Retry reason is required') {
          failClosed('BAD_REQUEST', error.message);
        }
        throw error;
      }
    }),

  verifyTask: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'user_deletion.task.verify',
        target: inputFieldTarget('other', 'requestId'),
      },
    })
    .input(VerifyTaskInputSchema)
    .mutation(async ({ ctx, input }) => {
      addAdminAuditMetadata({ stepKey: input.stepKey });
      try {
        const verified = await markTaskManuallyVerified({
          requestId: input.requestId,
          stepKey: input.stepKey,
          actorKiloUserId: ctx.user.id,
          reason: input.reason,
          evidence: input.evidence,
        });
        if (!verified) {
          failClosed('PRECONDITION_FAILED', 'Task is not eligible for manual verification');
        }
        return { verified: true as const };
      } catch (error) {
        if (error instanceof Error) {
          if (
            error.message === 'Manual verification requires reason and evidence' ||
            error.message === 'Manual verification evidence must not contain email addresses'
          ) {
            failClosed('BAD_REQUEST', error.message);
          }
        }
        throw error;
      }
    }),

  substackCredential: adminProcedure.query(async ({ ctx }) => {
    await recordAdminAction(ctx, {
      action: 'user_deletion.substack_credential.view',
      target: null,
      message: 'Viewed Substack credential metadata',
    });
    return getSubstackCredentialMeta();
  }),

  testSubstackCredential: adminProcedure
    .meta({
      adminAudit: { kind: 'handler', actions: ['user_deletion.substack_credential.test'] },
    })
    .input(
      z.object({
        material: z.string().min(1).max(16_000).optional(),
        totpSecret: z.string().max(512).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const source = input.material ? 'material' : 'stored';
      addAdminAuditMetadata({ source });
      const outcome = input.material
        ? await testSubstackCredentialMaterial(input.material, input.totpSecret)
        : { result: await testStoredSubstackCredential(), refreshedCookie: null };
      // The test resolves with an error result rather than throwing, e.g. when
      // a refreshed stored cookie could not be saved. Its stable code is the
      // row's errorCode; the credential and the cookie are never recorded.
      const { result } = outcome;
      await recordAdminAction(
        ctx,
        result.status === 'error'
          ? {
              action: 'user_deletion.substack_credential.test',
              outcome: 'failure',
              errorCode: result.errorCode,
              target: null,
              message: 'Substack credential test failed',
              metadata: { source },
            }
          : {
              action: 'user_deletion.substack_credential.test',
              target: null,
              message: 'Tested Substack credential',
              metadata: { source, status: result.status },
            }
      );
      return outcome;
    }),

  replaceSubstackCredential: adminProcedure
    .meta({
      adminAudit: { kind: 'declarative', action: 'user_deletion.substack_credential.replace' },
    })
    .input(ReplaceCredentialInputSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        await replaceSubstackCredential({
          material: input.material,
          totpSecret: input.totpSecret,
          actorKiloUserId: ctx.user.id,
        });
      } catch (error) {
        if (error instanceof SubstackCredentialInputError) {
          failClosed('BAD_REQUEST', error.message);
        }
        throw error;
      }
      return { stored: true as const };
    }),

  deleteSubstackCredential: adminProcedure
    .meta({
      adminAudit: { kind: 'declarative', action: 'user_deletion.substack_credential.delete' },
    })
    .mutation(async () => {
      return deleteSubstackCredential();
    }),
});
