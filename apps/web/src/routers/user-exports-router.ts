import 'server-only';

import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_UTS_SCOPES,
  isActiveUserDataExportStatus,
  USER_DATA_EXPORT_ACTIVE_STATUS_SQL,
  type UserDataExportStatus,
} from '@kilocode/uts-contracts';
import { captureException } from '@sentry/nextjs';
import { waitUntil } from '@vercel/functions';
import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';
import * as z from 'zod';
import {
  DOWNLOAD_CODE_PATTERN,
  USER_EXPORTS_STATUS_BATCH_LIMIT,
} from '@/app/(app)/data-exports/data-export-contract';
import { isDataExportDownloadCodeRateLimited } from '@/lib/auth/data-export-download-code-rate-limit';
import {
  consumeDataExportDownloadCode,
  createDataExportDownloadCode,
  deleteDataExportDownloadCode,
  DOWNLOAD_CODE_EXPIRY_MINUTES,
  releaseDataExportDownloadCode,
  reserveDataExportDownloadCode,
  type ReserveDownloadCodeResult,
} from '@/lib/auth/data-export-download-codes';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sendDataExportDownloadCodeEmail } from '@kilocode/web-shared/lib/email';
import { isCloudDataExportUIEnabled } from '@/lib/user-data-export-ui';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { organizationExportAccess } from '@kilocode/db/organization-export-access';
import {
  EXPORT_FILE_SCHEMA_VERSION,
  EXPORT_MESSAGE_OPERATION,
} from '@kilocode/db/user-data-export-file';
import {
  dispatchUserDataExport,
  requestUserDataExportDownload,
} from '@/lib/user-data-export-worker-client';
import {
  assertOrganizationSso,
  assertSignedOrganizationTarget,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  filterOrganizationIdsBySso,
  type OrganizationSsoProofContext,
} from '@/lib/organizations/organization-sso-admission';

const ExportIdSchema = z.object({ exportId: z.string().uuid() });
const OrganizationExportSchema = z.object({ organizationId: z.string().uuid() });
const DownloadInputSchema = z.object({
  exportId: z.string().uuid(),
  code: z.string().regex(DOWNLOAD_CODE_PATTERN),
  challengeId: z.string().uuid(),
});
const ListInputSchema = z.object({ cursor: z.string().uuid().optional() }).optional();
const StatusesInputSchema = z.object({
  ids: z.array(z.string().uuid()).max(USER_EXPORTS_STATUS_BATCH_LIMIT),
});
const PAGE_SIZE = 20;
const EXPORT_DATA_CUTOFF = '2026-08-02T08:40:00.000Z';

const activeStatusesSql = sql.raw(USER_DATA_EXPORT_ACTIVE_STATUS_SQL);

type UserExportRow = {
  id: string;
  subject_type: 'user' | 'organization';
  organization_id: string | null;
  organization_name: string | null;
  status: UserDataExportStatus;
  requested_at: string;
  started_at: string | null;
  completed_at: string | null;
  expires_at: string | null;
  size_bytes: number | string | null;
  row_count: number | string | null;
  failure_message: string | null;
  dispatch_generation: number;
};

type UserExportStatusRow = {
  id: string;
  subject_type: 'user' | 'organization';
  organization_id: string | null;
  status: UserDataExportStatus;
  started_at: string | null;
  completed_at: string | null;
  expires_at: string | null;
  size_bytes: number | string | null;
  row_count: number | string | null;
  failure_message: string | null;
};

function toIso(value: string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function toNumber(value: number | string | null): number | null {
  return value === null ? null : Number(value);
}

function requiredIso(value: string): string {
  return new Date(value).toISOString();
}

function serialize(row: UserExportRow) {
  return {
    id: row.id,
    subjectType: row.subject_type,
    organizationId: row.organization_id,
    // Named so the list can distinguish two organizations' exports without the client
    // resolving ids. Nullable because a personal export has no organization.
    organizationName: row.organization_name,
    status: row.status,
    requestedAt: requiredIso(row.requested_at),
    startedAt: toIso(row.started_at),
    completedAt: toIso(row.completed_at),
    expiresAt: toIso(row.expires_at),
    sizeBytes: toNumber(row.size_bytes),
    rowCount: toNumber(row.row_count),
    failureMessage: row.failure_message,
  };
}

const EXPORT_COLUMNS = sql`exports.id, exports.subject_type, exports.organization_id, orgs.name AS organization_name,
  exports.status, exports.requested_at, exports.started_at, exports.completed_at, exports.expires_at,
  exports.size_bytes, exports.row_count, exports.last_error_redacted AS failure_message,
  exports.dispatch_generation`;

const STATUS_COLUMNS = sql`exports.id, exports.subject_type, exports.organization_id, exports.status,
  exports.started_at, exports.completed_at, exports.expires_at, exports.size_bytes,
  exports.row_count, exports.last_error_redacted AS failure_message`;

function serializeStatus(row: UserExportStatusRow) {
  return {
    id: row.id,
    status: row.status,
    startedAt: toIso(row.started_at),
    completedAt: toIso(row.completed_at),
    expiresAt: toIso(row.expires_at),
    sizeBytes: toNumber(row.size_bytes),
    rowCount: toNumber(row.row_count),
    failureMessage: row.failure_message,
  };
}

/**
 * Organizations the caller may export.
 *
 * Candidate organizations are discovered from the caller's own membership rows — direct
 * memberships and children of those organizations — but whether the caller may export
 * each candidate is decided solely by `organizationExportAccess`, the same predicate
 * used by request, download, and the export Worker. Keeping one authority prevents the
 * list from offering an organization the request path rejects, or hiding one it admits.
 *
 * Resolved from live membership on every call rather than from anything stored on the
 * export row: a person who has lost the role must stop seeing the organization's
 * exports immediately, including ones they requested themselves while they still held it.
 */
async function exportableOrganizations(
  ctx: Pick<
    TRPCContext,
    | 'user'
    | 'signedOrganizationId'
    | 'utsSignedOrganizationId'
    | 'utsPersonalScopeOnly'
    | 'userBearerFamily'
    | 'utsInteractiveSso'
    | 'browserSso'
  >
): Promise<{ id: string; name: string }[]> {
  // A personal MCP grant consented to no organization at all, so it has no exportable
  // organization even if membership rows exist.
  if (ctx.utsPersonalScopeOnly === true) return [];

  // Driven from the caller's own memberships, which are indexed on kilo_user_id, rather
  // than from `organizations` with correlated subqueries per row. This runs on every
  // list() call including each pagination page, so its cost has to scale with how many
  // organizations the caller belongs to, not with how many exist.
  //
  // UNION rather than a single join with an OR: an OR across two different join columns
  // cannot use an index for both sides, so the planner falls back to scanning. Split,
  // each branch is a plain indexed lookup, and UNION already removes the duplicates a
  // DISTINCT would have had to sort for.
  const { rows } = await db.execute<{ id: string; name: string }>(sql`
    WITH candidates AS (
      SELECT memberships.organization_id AS id
      FROM organization_memberships memberships
      WHERE memberships.kilo_user_id = ${ctx.user.id}
      UNION
      -- A role held in a parent organization reaches its children.
      SELECT children.id AS id
      FROM organization_memberships memberships
      JOIN organizations children ON children.parent_organization_id = memberships.organization_id
      WHERE memberships.kilo_user_id = ${ctx.user.id}
    )
    SELECT orgs.id, orgs.name
    FROM candidates
    JOIN organizations orgs ON orgs.id = candidates.id
    WHERE ${organizationExportAccess({
      kiloUserId: ctx.user.id,
      organizationId: sql`orgs.id`,
    })}
    ORDER BY orgs.name, orgs.id
  `);

  // A credential signed for one organization may only see that organization.
  const signedOrganizationId = ctx.signedOrganizationId ?? ctx.utsSignedOrganizationId;
  const scopedRows =
    signedOrganizationId === undefined
      ? rows
      : rows.filter(row => row.id.toLowerCase() === signedOrganizationId.toLowerCase());

  return filterOrganizationsBySsoPolicy(ctx, scopedRows);
}

async function filterOrganizationsBySsoPolicy<T extends { id: string }>(
  ctx: OrganizationSsoProofContext,
  organizations: T[]
): Promise<T[]> {
  if (organizations.length === 0) return organizations;

  // Mirrors assertOrganizationSso / assertOrganizationsSso: an interactive UTS bearer
  // proves SSO through its own provenance; a browser session through its browser
  // provenance; credentials with neither carry no SSO proof and are not filtered here.
  const hasSsoProof =
    (ctx.userBearerFamily === 'uts' && ctx.utsInteractiveSso !== undefined) ||
    ctx.browserSso !== undefined;
  if (!hasSsoProof) return organizations;

  const admitted = new Set(
    await filterOrganizationIdsBySso(
      ctx,
      organizations.map(organization => organization.id)
    )
  );
  return organizations.filter(organization => admitted.has(organization.id));
}

/**
 * The organization is real, not soft-deleted, and the caller genuinely holds an export
 * role on it.
 *
 * The shared predicate, not `ensureOrganizationAccess`, which every other organization
 * router uses. That helper grants `owner` to any `is_admin` caller, so it would authorise
 * a Kilo staff member on staff status rather than on membership, and nobody — staff
 * included — may export another person's or another organization's data.
 *
 * Shared with the Worker, which re-checks independently, because the two must reach the
 * same verdict. They once did not, and an export generated, showed as ready, and then
 * failed its download every time.
 */
async function requireExportableOrganization(
  ctx: TRPCContext,
  organizationId: string
): Promise<void> {
  assertSignedOrganizationTarget(ctx, organizationId);
  const { rows } = await db.execute<{ allowed: number }>(sql`
    SELECT 1 AS allowed
    WHERE ${organizationExportAccess({
      kiloUserId: ctx.user.id,
      organizationId: sql`${organizationId}::uuid`,
    })}
  `);
  if (!rows[0]) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'You do not have permission to export this organization',
    });
  }
  // After membership, so an outsider never learns whether the organization enforces SSO.
  await assertOrganizationSso(ctx, organizationId);
}

/**
 * Exports belong to a person, so a first-party signed-in session is required: a
 * web session, or the mobile app's own device session, which is the same person
 * on the phone rather than a credential handed to something else. A bare bearer
 * token (a cloud-agent API token, say) is refused, so no automated credential
 * can enumerate or start an export on someone's behalf. The artifact itself
 * still needs the emailed step-up code, which no session can substitute for.
 */
function requireSignedInSession(
  ctx: Pick<TRPCContext, 'authViaToken' | 'deviceSessionId'> & {
    userBearerFamily?: 'uts';
    utsGrant?: { sid: string };
    utsVerifiedScope?: string;
    utsPersonalScopeOnly?: true;
  }
): void {
  if (ctx.utsVerifiedScope === KILO_API_MCP_CALL_SCOPE || ctx.utsPersonalScopeOnly === true) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'A signed-in session is required for data exports',
    });
  }
  if (
    ctx.authViaToken &&
    !ctx.deviceSessionId &&
    (ctx.userBearerFamily !== 'uts' || !ctx.utsGrant)
  ) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'A signed-in session is required for data exports',
    });
  }
}

/**
 * Creates an export for one subject, or returns the in-flight one.
 *
 * Personal and organization requests share this so the deduplication, throttle and
 * outbox dispatch cannot drift apart between them. Only the scope differs: a personal
 * export is unique per requester, an organization's is unique per organization, so two
 * admins pressing the button do not each generate a copy of the same data.
 *
 * `kilo_user_id` is the requester in both cases. For an organization export it records
 * who asked, not whose data it holds.
 */
async function createExportRequest(
  subject: { kiloUserId: string; organizationId: string | null },
  browserSession?: TRPCContext
): Promise<UserExportRow> {
  const isOrg = subject.organizationId !== null;
  // Serialises concurrent requests for the same subject. Keyed on the organization for
  // an org export so two different admins contend on the same lock.
  const lockKey = subject.organizationId ?? subject.kiloUserId;
  const scopeFilter = isOrg
    ? sql`exports.subject_type = 'organization' AND exports.organization_id = ${subject.organizationId}::uuid`
    : sql`exports.subject_type = 'user' AND exports.kilo_user_id = ${subject.kiloUserId}`;

  const { rows } = await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const existing = await tx.execute<UserExportRow>(sql`
      SELECT ${EXPORT_COLUMNS}
      FROM user_data_exports exports
      LEFT JOIN organizations orgs ON orgs.id = exports.organization_id
      WHERE ${scopeFilter}
        AND (
          -- Only short-circuit on an in-progress export (return it instead of starting a
          -- duplicate generation). A completed/ready export must not block requesting a
          -- fresh one; that is governed solely by the re-request throttle.
          exports.status IN (${activeStatusesSql})
          OR (
            exports.status <> 'failed'
            AND exports.requested_at > now() - interval '24 hours'
          )
        )
      ORDER BY (exports.status IN (${activeStatusesSql})) DESC, exports.created_at DESC, exports.id DESC
      LIMIT 1
    `);
    const matched = existing.rows[0];
    if (matched) {
      if (isActiveUserDataExportStatus(matched.status)) return existing;
      throw new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: isOrg
          ? 'This organization can have one data export every 24 hours'
          : 'You can request one data export every 24 hours',
      });
    }

    return tx.execute<UserExportRow>(sql`
      WITH created AS (
        INSERT INTO user_data_exports (kilo_user_id, subject_type, organization_id, schema_version, snapshot_at)
        VALUES (
          ${subject.kiloUserId},
          ${isOrg ? 'organization' : 'user'},
          ${subject.organizationId}::uuid,
          -- Set explicitly rather than left to the column default, so the row records the
          -- format of the file the Worker will actually write. The default stays at 1, so
          -- raising the format never needs a migration.
          ${EXPORT_FILE_SCHEMA_VERSION},
          ${EXPORT_DATA_CUTOFF}::timestamptz
        )
        RETURNING id, subject_type, organization_id, status, requested_at, started_at, completed_at,
          expires_at, size_bytes, row_count, last_error_redacted AS failure_message, dispatch_generation
      ), outbox AS (
        INSERT INTO user_data_export_outbox (export_id, generation, operation, available_at)
        SELECT id, dispatch_generation, ${sql.raw(`'${EXPORT_MESSAGE_OPERATION}'`)}, now() FROM created
        ON CONFLICT (export_id, generation, operation) DO NOTHING
      )
      SELECT created.*, orgs.name AS organization_name
      FROM created
      LEFT JOIN organizations orgs ON orgs.id = created.organization_id
    `);
  });

  const row = rows[0];
  if (!row)
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Export request failed' });

  // The outbox remains authoritative if the Worker is unavailable after commit. Dispatch is
  // best-effort: register it with waitUntil so the serverless runtime keeps the request alive
  // for it without making the mutation wait on worker credentials or network latency.
  if (row.status === 'queued')
    waitUntil(
      dispatchUserDataExport({
        exportId: row.id,
        generation: row.dispatch_generation,
        kiloUserId: subject.kiloUserId,
        // Only a personal export dispatched from a UTS browser session names that session, so
        // the Worker can authenticate the owner from it. An organization export, and every
        // other cohort, keeps the service assertion the retry paths use.
        ...(browserSession?.scopedUtsBrowserSession === true ? { browserSession } : {}),
      }).catch(() => undefined)
    );
  return row;
}

/**
 * Ownership and freshness gate shared by both download steps. A miss is reported
 * as NOT_FOUND so another user's export is indistinguishable from a missing one.
 *
 * Ownership of a personal export is part of the lookup rather than a follow-up check,
 * so there is no window between deciding the row is the caller's and acting on it.
 *
 * An organization's export is admitted by that lookup and authorised on live role
 * below. It belongs to the organization rather than to whoever pressed the button, so
 * any current owner or admin may download it — and an admin whose role was revoked
 * while it generated may not. Placing this on the shared gate covers both the code
 * request and the redemption, so neither step can be reached on stale authority.
 */
async function requireDownloadableExport(
  ctx: TRPCContext,
  exportId: string
): Promise<'user' | 'organization'> {
  const notFound = new TRPCError({ code: 'NOT_FOUND', message: 'Export not found' });
  const { rows } = await db.execute<{
    subject_type: 'user' | 'organization';
    organization_id: string | null;
  }>(sql`
    SELECT subject_type, organization_id FROM user_data_exports
    WHERE id = ${exportId}
      AND status = 'ready' AND expires_at > now()
      AND (subject_type = 'organization' OR kilo_user_id = ${ctx.user.id})
    LIMIT 1
  `);
  const record = rows[0];
  if (!record) throw notFound;
  if (record.subject_type === 'user') return 'user';
  if (!record.organization_id) throw notFound;
  // The authorization denial is collapsed to the same NOT_FOUND as a miss, deliberately.
  // `requireExportableOrganization` distinguishes "no such organization" from "you lack
  // the role" and "your sign-in is not admitted here", which is right where the caller
  // named the organization themselves. Here they named an export id, and letting either
  // denial through would confirm that id exists. That is the enumeration this function's
  // uniform NOT_FOUND exists to prevent.
  //
  // Only those denials collapse. A connection drop or statement timeout inside the check
  // is not a verdict about this caller, and reporting it as NOT_FOUND would tell someone
  // their export had vanished while the failure never reached Sentry. An outage would
  // read as missing data.
  try {
    await requireExportableOrganization(ctx, record.organization_id);
  } catch (error) {
    if (
      error instanceof TRPCError &&
      (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')
    ) {
      throw notFound;
    }
    throw error;
  }
  return 'organization';
}

/**
 * The download code is emailed to the account address, so an account without one
 * cannot complete the step-up.
 */
function requireDownloadCodeRecipient(email: string | null): string {
  if (!email) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Your account has no email address to send a download code to',
    });
  }
  return email;
}

/**
 * Email a freshly minted code, dropping the code row unless it was delivered.
 *
 * The mail path reports a refused address as `{ sent: false }` but throws on an
 * API or network failure, and both mean the same thing here: nothing reached the
 * inbox. A code left behind can only ever fail verification, and its `created_at`
 * still trips the resend cooldown, so the immediate retry would claim a code was
 * just sent when none was.
 */
async function emailDownloadCodeOrDrop(
  email: string,
  created: { code: string; challengeId: string }
): Promise<void> {
  let delivered = false;
  try {
    const sent = await sendDataExportDownloadCodeEmail(email, {
      code: created.code,
      expiresInMinutes: DOWNLOAD_CODE_EXPIRY_MINUTES,
    });
    delivered = sent.sent;
  } catch (error) {
    captureException(error);
  }
  if (delivered) return;

  try {
    await deleteDataExportDownloadCode(created.challengeId);
  } catch (error) {
    // Losing the cleanup only costs the user the cooldown, so report it and
    // still tell the caller the truth about the email.
    captureException(error);
  }
  throw new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'The download code could not be emailed. Try again shortly.',
  });
}

function downloadCodeError(result: Exclude<ReserveDownloadCodeResult, 'ok'>): TRPCError {
  switch (result) {
    case 'too_many_attempts':
      return new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many incorrect codes. Request a new code to try again.',
      });
    case 'in_progress':
      return new TRPCError({
        code: 'CONFLICT',
        message: 'This code is already being used. Try again in a moment.',
      });
    case 'invalid':
      return new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'That code is incorrect or has expired.',
      });
  }
}

export const userExportsRouter = createTRPCRouter({
  uiAccess: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityWrite })
    .query(async ({ ctx }) => {
      requireSignedInSession(ctx);
      return {
        enabled: await isCloudDataExportUIEnabled(ctx.user.id),
        email: ctx.user.google_user_email,
      };
    }),

  request: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityWrite })
    .mutation(async ({ ctx }) => {
      requireSignedInSession(ctx);
      const row = await createExportRequest({ kiloUserId: ctx.user.id, organizationId: null }, ctx);
      return serialize(row);
    }),

  requestOrganization: baseProcedure
    .input(OrganizationExportSchema)
    .mutation(async ({ ctx, input }) => {
      requireSignedInSession(ctx);
      // Throws UNAUTHORIZED for members and billing managers, NOT_FOUND for an
      // organization that has been soft-deleted. Re-checked at download, because a role
      // can be revoked, or the organization deleted, while an export is generating.
      await requireExportableOrganization(ctx, input.organizationId);
      const row = await createExportRequest({
        kiloUserId: ctx.user.id,
        organizationId: input.organizationId,
      });
      return serialize(row);
    }),

  /** Organizations the caller may export, for rendering the organization buttons. */
  exportableOrganizations: baseProcedure.query(async ({ ctx }) => {
    requireSignedInSession(ctx);
    return { organizations: await exportableOrganizations(ctx) };
  }),

  list: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityWrite })
    .input(ListInputSchema)
    .query(async ({ ctx, input }) => {
      requireSignedInSession(ctx);
      // Only exports belonging to organizations the caller may currently export are
      // visible. The caller's own previously requested organization exports are not
      // automatically visible: if the organization is SSO-enforced, out of the
      // credential's signed scope, or the role was revoked, its metadata must not be
      // exposed. Personal exports are visible only to personal (unscoped) credentials.
      const organizationIds = (await exportableOrganizations(ctx)).map(
        organization => organization.id
      );
      const organizationFilter =
        organizationIds.length > 0
          ? sql`(exports.subject_type = 'organization' AND exports.organization_id = ANY(${sql`ARRAY[${sql.join(
              organizationIds.map(id => sql`${id}::uuid`),
              sql`, `
            )}]`}))`
          : null;
      const signedOrganizationId = ctx.signedOrganizationId ?? ctx.utsSignedOrganizationId;
      const personalFilter =
        signedOrganizationId === undefined
          ? sql`(exports.subject_type = 'user' AND exports.kilo_user_id = ${ctx.user.id})`
          : null;
      const visibleFilter =
        personalFilter && organizationFilter
          ? sql`(${personalFilter} OR ${organizationFilter})`
          : (personalFilter ?? organizationFilter ?? sql`FALSE`);
      // The cursor is resolved under the same visibility predicate as the page itself.
      // Without it, any export id in the table resolves to a position, which pages the
      // caller's own rows relative to a row they cannot see — an ordering and existence
      // oracle over other people's exports. Unresolvable cursors yield NULL and match
      // nothing, so an id outside the caller's visibility returns an empty page rather
      // than the first one. The inner alias shadows the outer query's, so `visibleFilter`
      // applies to the row being resolved.
      const cursorFilter = input?.cursor
        ? sql`AND (exports.created_at, exports.id) < (
          SELECT exports.created_at, exports.id
          FROM user_data_exports exports
          WHERE exports.id = ${input.cursor} AND ${visibleFilter}
        )`
        : sql``;
      const { rows } = await db.execute<UserExportRow>(sql`
      SELECT ${EXPORT_COLUMNS}
      FROM user_data_exports exports
      LEFT JOIN organizations orgs ON orgs.id = exports.organization_id
      WHERE ${visibleFilter}
        ${cursorFilter}
      ORDER BY exports.created_at DESC, exports.id DESC
      LIMIT ${PAGE_SIZE + 1}
    `);
      const page = rows.slice(0, PAGE_SIZE);
      return {
        exports: page.map(serialize),
        nextCursor: rows.length > PAGE_SIZE ? (page.at(-1)?.id ?? null) : null,
      };
    }),

  /**
   * Live status for a bounded batch of visible exports. This replaces refetching
   * every loaded history page: personal rows are scoped by owner in SQL with no
   * organization or SSO lookups, while organization rows check live export access
   * in SQL and only run the SSO policy filter on the distinct organizations
   * returned. Missing or unauthorized ids are omitted rather than reported, so the
   * response is not an existence oracle.
   */
  statuses: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityWrite, mcpExcluded: true })
    .input(StatusesInputSchema)
    .query(async ({ ctx, input }) => {
      requireSignedInSession(ctx);
      // PostgreSQL stores and returns canonical lowercase uuid text, so normalize
      // validated inputs before deduplicating and looking them up.
      const ids = [...new Set(input.ids.map(id => id.toLowerCase()))];
      if (ids.length === 0) return { exports: [] };
      const idArray = sql`ARRAY[${sql.join(
        ids.map(id => sql`${id}::uuid`),
        sql`, `
      )}]`;
      const signedOrganizationId = ctx.signedOrganizationId ?? ctx.utsSignedOrganizationId;
      const personalFilter =
        signedOrganizationId === undefined
          ? sql`(exports.subject_type = 'user' AND exports.kilo_user_id = ${ctx.user.id})`
          : sql`FALSE`;
      const signedOrganizationFilter =
        signedOrganizationId === undefined
          ? sql``
          : sql`AND lower(exports.organization_id::text) = lower(${signedOrganizationId})`;
      const organizationFilter = sql`(
        exports.subject_type = 'organization'
        AND exports.organization_id IS NOT NULL
        ${signedOrganizationFilter}
        AND ${organizationExportAccess({
          kiloUserId: ctx.user.id,
          organizationId: sql`exports.organization_id`,
        })}
      )`;
      const { rows } = await db.execute<UserExportStatusRow>(sql`
        SELECT ${STATUS_COLUMNS}
        FROM user_data_exports exports
        WHERE exports.id = ANY(${idArray})
          AND (${personalFilter} OR ${organizationFilter})
      `);

      const organizationIds = [
        ...new Set(
          rows.flatMap(row =>
            row.subject_type === 'organization' && row.organization_id ? [row.organization_id] : []
          )
        ),
      ];
      let admittedOrganizationIds: Set<string> | null = null;
      if (organizationIds.length > 0) {
        const admitted = await filterOrganizationsBySsoPolicy(
          ctx,
          organizationIds.map(id => ({ id }))
        );
        admittedOrganizationIds = new Set(admitted.map(organization => organization.id));
      }

      const visibleById = new Map(
        rows
          .filter(
            row =>
              row.subject_type === 'user' ||
              (row.organization_id !== null &&
                admittedOrganizationIds?.has(row.organization_id) === true)
          )
          .map(row => [row.id, row])
      );
      return {
        exports: ids.flatMap(id => {
          const row = visibleById.get(id);
          return row ? [serializeStatus(row)] : [];
        }),
      };
    }),

  /**
   * Step 1 of the download: email a single-use code to the account address. A
   * held web session alone cannot reach the artifact without also reaching the
   * inbox.
   */
  requestDownloadCode: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityWrite })
    .input(ExportIdSchema)
    .mutation(async ({ ctx, input }) => {
      requireSignedInSession(ctx);
      await requireDownloadableExport(ctx, input.exportId);
      const email = requireDownloadCodeRecipient(ctx.user.google_user_email);

      // Bounds total issuance for the account: the cooldown below only spaces
      // consecutive codes, and each new code carries a fresh attempt budget.
      if (await isDataExportDownloadCodeRateLimited(ctx.user.id)) {
        throw new TRPCError({
          code: 'TOO_MANY_REQUESTS',
          message: 'Too many download codes requested. Try again later.',
        });
      }

      const created = await createDataExportDownloadCode(email, input.exportId);
      if (created.status === 'cooldown') {
        throw new TRPCError({
          code: 'TOO_MANY_REQUESTS',
          message: 'A code was just sent. Check your email, or wait a minute to request another.',
        });
      }

      await emailDownloadCodeOrDrop(email, created);

      return {
        challengeId: created.challengeId,
        expiresInMinutes: DOWNLOAD_CODE_EXPIRY_MINUTES,
        expiresAt: created.expiresAt,
      };
    }),

  /** Step 2 of the download: redeem the emailed code for one signed URL. */
  createDownload: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityWrite })
    .input(DownloadInputSchema)
    .mutation(async ({ ctx, input }) => {
      requireSignedInSession(ctx);
      const subject = await requireDownloadableExport(ctx, input.exportId);
      const email = requireDownloadCodeRecipient(ctx.user.google_user_email);

      const reservation = await reserveDataExportDownloadCode(
        email,
        input.exportId,
        input.code,
        input.challengeId
      );
      if (reservation !== 'ok') throw downloadCodeError(reservation);

      const result = await requestUserDataExportDownload({
        exportId: input.exportId,
        kiloUserId: ctx.user.id,
        ...(subject === 'user' && ctx.scopedUtsBrowserSession === true
          ? { browserSession: ctx }
          : {}),
      });
      if (result.kind === 'unavailable') {
        // Signing failed, so no capability was handed out and the code stays usable.
        await releaseDataExportDownloadCode(input.challengeId);
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Downloads are not available yet',
        });
      }

      // The signed URL is a bearer capability from here on, so the code must not
      // survive to mint a second one.
      await consumeDataExportDownloadCode(input.challengeId);
      return { downloadUrl: result.downloadUrl, expiresAt: result.expiresAt };
    }),
});

export const __test__ = {
  requireSignedInSession,
  serialize,
  downloadCodeError,
  exportableOrganizations,
};
