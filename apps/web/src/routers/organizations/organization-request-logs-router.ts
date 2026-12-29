import { ENKRYPT_GUARDRAIL_DIRECTIONS } from '@kilocode/usage-contracts';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import {
  enkrypt_usage_decision,
  enkrypt_usage_detector,
  enkrypt_usage_guardrail,
  enkrypt_usage_v2,
  kilocode_users,
  microdollar_usage,
  organizations,
  usage_model,
  usage_session,
} from '@kilocode/db/schema';
import type { EnkryptDetectorId, EnkryptGuardrailDecision } from '@kilocode/db/schema-types';
import { readDb, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationBillingProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import { and, asc, desc, eq, gt, lte, sql, type SQL } from 'drizzle-orm';
import * as z from 'zod';
import {
  ENKRYPT_USAGE_OUTCOMES,
  ENKRYPT_USAGE_WINDOW_HOURS,
  REQUEST_LOGS_LIMIT,
  RequestLogListFiltersSchema,
  RequestLogStartTimeSchema,
  type EnkryptUsageOutcome,
} from '@/lib/request-logs/filters';
import { formatRequestLogProvider } from '@/lib/request-logs/provider-label';
import {
  getRequestLogDetails,
  listRequestLogs,
  loadPrivateProviderNames,
  readRequestLogMetadata,
  toIsoTimestamp,
} from '@/lib/request-logs/request-log-queries';
import { timedUsageQuery } from '@/lib/usage-query';

const RequestLogsListInputSchema = OrganizationIdInputSchema.extend(
  RequestLogListFiltersSchema.shape
);

const EnkryptUsageListInputSchema = OrganizationIdInputSchema.extend({
  startTime: RequestLogStartTimeSchema.optional(),
  userId: z.string().min(1).max(256).optional(),
  outcome: z.enum(ENKRYPT_USAGE_OUTCOMES).optional(),
  guardrail: z.enum(ENKRYPT_GUARDRAIL_DIRECTIONS).optional(),
});

/** Sorted by detector so the order is stable. An empty array when none fired. */
const firedDetectors = sql<EnkryptDetectorId[]>`array(
  select ${enkrypt_usage_detector.detector} from ${enkrypt_usage_detector}
  where ${enkrypt_usage_detector.detector_id} = any(${enkrypt_usage_v2.fired_detector_ids})
  order by ${enkrypt_usage_detector.detector}
)`;

/** `fired_detector_ids` is null when none fired. */
const hasFiredDetectors = sql`coalesce(cardinality(${enkrypt_usage_v2.fired_detector_ids}), 0) > 0`;

function withinEnkryptUsageWindow(startTime: string | undefined) {
  const windowEnd = startTime === undefined ? sql`NOW()` : sql`${startTime}::timestamptz`;
  return and(
    lte(enkrypt_usage_v2.created_at, windowEnd),
    gt(
      enkrypt_usage_v2.created_at,
      sql`${windowEnd} - make_interval(hours => ${ENKRYPT_USAGE_WINDOW_HOURS})`
    )
  );
}

/** Calls of the organization, resolved to its numeric id once, so the ledger index serves it. */
function enkryptUsageOfOrganization(organizationId: string): SQL {
  return eq(
    enkrypt_usage_v2.organization_numeric_id,
    sql`(select ${organizations.organization_numeric_id} from ${organizations} where ${organizations.id} = ${organizationId})`
  );
}

function enkryptUsageOfUser(kiloUserId: string): SQL {
  return eq(
    enkrypt_usage_v2.user_numeric_id,
    sql`(select ${kilocode_users.user_numeric_id} from ${kilocode_users} where ${kilocode_users.id} = ${kiloUserId})`
  );
}

function enkryptOutcomeFilter(outcome: EnkryptUsageOutcome | undefined): SQL | undefined {
  switch (outcome) {
    case undefined:
      return undefined;
    case 'allowed':
      return and(eq(enkrypt_usage_decision.decision, 'allowed'), sql`not ${hasFiredDetectors}`);
    case 'flagged':
      return and(eq(enkrypt_usage_decision.decision, 'allowed'), hasFiredDetectors);
    case 'blocked':
    case 'error':
      return eq(enkrypt_usage_decision.decision, outcome);
  }
}

function enkryptOutcome(
  decision: EnkryptGuardrailDecision,
  detectors: EnkryptDetectorId[]
): EnkryptUsageOutcome {
  return decision === 'allowed' && detectors.length > 0 ? 'flagged' : decision;
}

/**
 * Guardrail calls with their user. Joining `microdollar_usage` for the model made cold replica
 * reads slow enough to hit the statement timeout, so each call carries its requested model and the
 * request sheet loads the rest.
 */
function selectEnkryptCalls(tx: DrizzleConnection, where: SQL | undefined) {
  return (
    tx
      .select({
        id: enkrypt_usage_v2.id,
        created_at: enkrypt_usage_v2.created_at,
        kilo_user_id: kilocode_users.id,
        user_name: kilocode_users.google_user_name,
        user_email: kilocode_users.google_user_email,
        session_id: usage_session.session_id,
        request_id: enkrypt_usage_v2.microdollar_usage_id,
        requested_model: usage_model.usage_model,
        decision: enkrypt_usage_decision.decision,
        fired_detectors: firedDetectors,
        guardrail: enkrypt_usage_guardrail.guardrail,
        charged_microdollars: enkrypt_usage_v2.charged_microdollars,
        latency_ms: enkrypt_usage_v2.latency_ms,
      })
      .from(enkrypt_usage_v2)
      .innerJoin(
        enkrypt_usage_decision,
        eq(enkrypt_usage_decision.decision_id, enkrypt_usage_v2.decision_id)
      )
      .innerJoin(
        enkrypt_usage_guardrail,
        eq(enkrypt_usage_guardrail.guardrail_id, enkrypt_usage_v2.guardrail_id)
      )
      // Users are only ever soft-deleted, so every ledger row has its user.
      .innerJoin(
        kilocode_users,
        eq(kilocode_users.user_numeric_id, enkrypt_usage_v2.user_numeric_id)
      )
      .leftJoin(
        usage_session,
        eq(usage_session.session_numeric_id, enkrypt_usage_v2.session_numeric_id)
      )
      .leftJoin(usage_model, eq(usage_model.usage_model_id, enkrypt_usage_v2.requested_model_id))
      .where(where)
  );
}

type EnkryptCallRow = Awaited<ReturnType<typeof selectEnkryptCalls>>[number];

function toEnkryptCall(row: EnkryptCallRow) {
  return {
    id: row.id,
    created_at: toIsoTimestamp(row.created_at),
    user: { id: row.kilo_user_id, name: row.user_name, email: row.user_email },
    session_id: row.session_id,
    request_id: row.request_id,
    requested_model: row.requested_model,
    outcome: enkryptOutcome(row.decision, row.fired_detectors),
    fired_detectors: row.fired_detectors,
    guardrail: row.guardrail,
    charged_microdollars: row.charged_microdollars,
    latency_ms: row.latency_ms,
  };
}

export const organizationRequestLogsRouter = createTRPCRouter({
  isAvailable: organizationBillingProcedure.query(() => ({ available: true })),

  list: organizationBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsAuditRead })
    .input(RequestLogsListInputSchema)
    .query(({ input: { organizationId, ...filters } }) =>
      listRequestLogs(
        { kind: 'organization', organizationId },
        filters,
        'organizations.requestLogs.list'
      )
    ),

  listEnkryptUsage: organizationBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsAuditRead })
    .input(EnkryptUsageListInputSchema)
    .query(async ({ input }) => {
      const rows = await timedUsageQuery(
        {
          db: readDb,
          route: 'organizations.requestLogs.listEnkryptUsage',
          queryLabel: 'org_latest_enkrypt_usage',
          scope: 'org',
          period: `${ENKRYPT_USAGE_WINDOW_HOURS}h`,
        },
        tx =>
          selectEnkryptCalls(
            tx,
            and(
              enkryptUsageOfOrganization(input.organizationId),
              withinEnkryptUsageWindow(input.startTime),
              input.userId === undefined ? undefined : enkryptUsageOfUser(input.userId),
              enkryptOutcomeFilter(input.outcome),
              input.guardrail === undefined
                ? undefined
                : eq(enkrypt_usage_guardrail.guardrail, input.guardrail)
            )
          )
            .orderBy(desc(enkrypt_usage_v2.created_at))
            .limit(REQUEST_LOGS_LIMIT)
      );
      return rows.map(toEnkryptCall);
    }),

  /** The request behind Enkrypt calls, which may have no inference usage when the guardrail blocked it. */
  getEnkryptRequestDetails: organizationBillingProcedure
    .input(OrganizationIdInputSchema.extend({ requestId: z.uuid() }))
    .query(async ({ input }) => {
      const calls = await selectEnkryptCalls(
        readDb,
        and(
          enkryptUsageOfOrganization(input.organizationId),
          eq(enkrypt_usage_v2.microdollar_usage_id, input.requestId)
        )
      ).orderBy(asc(enkrypt_usage_v2.created_at));
      if (calls.length === 0) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Request not found.' });
      }

      // Only a request with Enkrypt calls can return details, so its inference
      // row and archived metadata are read in parallel after that check.
      const [[request], metadata] = await Promise.all([
        readDb
          .select({
            model: microdollar_usage.model,
            requested_model: microdollar_usage.requested_model,
            inference_provider: microdollar_usage.inference_provider,
            cost: microdollar_usage.cost,
          })
          .from(microdollar_usage)
          .where(
            and(
              eq(microdollar_usage.id, input.requestId),
              eq(microdollar_usage.organization_id, input.organizationId)
            )
          )
          .limit(1),
        readRequestLogMetadata(input.requestId),
      ]);

      return {
        calls: calls.map(toEnkryptCall),
        inference: request
          ? {
              model: request.model,
              requested_model: request.requested_model,
              provider: formatRequestLogProvider(
                request.inference_provider,
                await loadPrivateProviderNames(
                  { kind: 'organization', organizationId: input.organizationId },
                  [request.inference_provider]
                )
              ),
              cost_microdollars: request.cost,
            }
          : null,
        metadata,
      };
    }),

  getDetails: organizationBillingProcedure
    .input(OrganizationIdInputSchema.extend({ usageId: z.uuid() }))
    .query(async ({ input }) => {
      const details = await getRequestLogDetails(
        { kind: 'organization', organizationId: input.organizationId },
        input.usageId
      );
      if (!details) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Request not found.' });
      }
      return details;
    }),
});
