import 'server-only';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import * as z from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  eq,
  and,
  desc,
  lt,
  or,
  ilike,
  sql,
  isNull,
  notInArray,
  inArray,
  type SQL,
} from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { isValidGitUrl, sanitizeGitUrl } from '@kilocode/worker-utils/git-url';
import { cliSessions, sharedCliSessions, type CliSession } from '@kilocode/db/schema';
import { CliSessionSharedState } from '@/types/cli-session-shared-state';
import {
  generateSignedUrls,
  deleteBlobs,
  getBlobContent,
  type FolderName,
} from '@/lib/r2/cli-sessions';
import {
  blobUrlColumns,
  copySessionBlobs,
  deleteShareBlobsWithRetry,
  discardReservedFork,
  presentSessionBlobTypes,
  publishSharedSessionCopy,
  reserveForkedSession,
  sessionBlobRefs,
  sharedSessionCopyColumns,
  sharedSessionCopyIds,
  sharedSessionCurrentCopyId,
  sharedSessionCurrentCopyIds,
  withOwnerCopyTurn,
  type CopiedSessionBlobUrls,
} from '@/lib/cli-sessions/session-copies';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  admitsSsoPolicy,
  browserSsoProof,
  interactiveSsoProof,
  NO_SSO_PROOF,
  resolveEffectiveOrganizationSsoPolicies,
  type EffectiveOrganizationSsoPolicy,
  type SsoProof,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  callerRoleFields,
  selectCallerRoleRows,
} from '@kilocode/web-shared/lib/organizations/effective-membership';
import {
  verifyOrgOwnsSessionV2ByCloudAgentId,
  verifyUserOwnsSessionV2ByCloudAgentId,
} from '@/lib/cloud-agent/session-ownership';
import { getCodeReviewById } from '@/lib/code-reviews/db/code-reviews';
import { KNOWN_PLATFORMS } from '@kilocode/app-shared/platforms';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';

const PAGE_SIZE = 10;

const commonSessionFields = {
  session_id: cliSessions.session_id,
  title: cliSessions.title,
  git_url: cliSessions.git_url,
  cloud_agent_session_id: cliSessions.cloud_agent_session_id,
  created_on_platform: cliSessions.created_on_platform,
  created_at: cliSessions.created_at,
  updated_at: cliSessions.updated_at,
  version: cliSessions.version,
  organization_id: cliSessions.organization_id,
  last_mode: cliSessions.last_mode,
  last_model: cliSessions.last_model,
  parent_session_id: cliSessions.parent_session_id,
} as const;

/** Session row the session procedures return. */
type SessionFields = Pick<CliSession, keyof typeof commonSessionFields>;

/**
 * Sanitize a string by removing null bytes (0x00) which PostgreSQL rejects
 * in UTF-8 text columns with error: "invalid byte sequence for encoding UTF8: 0x00"
 */
export function sanitizeForPostgres(str: string): string {
  return str.replaceAll('\x00', '');
}

const titleField = z.string().transform(sanitizeForPostgres);

// Re-export the shared git URL helpers for callers within apps/web that
// currently import them from this router module.
export { isValidGitUrl, sanitizeGitUrl };

const gitUrlField = z
  .string()
  .transform(url => (isValidGitUrl(url) ? sanitizeGitUrl(url) : undefined))
  .optional();

const createdOnPlatformField = z.string().min(1).max(100);

const lastModeField = z.string().min(1).max(200).nullable().optional();

const lastModelField = z.string().min(1).max(200).nullable().optional();

const organizationIdField = z.uuid().nullable().optional();

const sessionIdField = z.uuid();

const cloudAgentSessionIdField = z.string().min(1).max(255);

// Portable flag-free patterns shared verbatim by Zod and the generated MCP JSON Schema:
// valid Gregorian UTC ISO 8601 datetime excluding year 0000 (which PostgreSQL rejects on
// timestamptz cast), paired with the same RFC 9562 / nil / max UUID grammar as `z.uuid()`.
const NON_ZERO_YEAR_SOURCE = '(?:[1-9]\\d{3}|0[1-9]\\d{2}|00[1-9]\\d|000[1-9])';
const NON_ZERO_LEAP_YEAR_SOURCE =
  '(?:\\d\\d(?:[2468][048]|[13579][26]|0[48])|(?:[2468][048]|[13579][26]|0[48])00)';
const UTC_ISO_DATETIME_SOURCE = `(?:${NON_ZERO_LEAP_YEAR_SOURCE}-02-29|${NON_ZERO_YEAR_SOURCE}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|02-(?:0[1-9]|1\\d|2[0-8])))T(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d+)?Z`;
const UUID_SOURCE =
  '(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)';

const LEGACY_LIST_CURSOR_PATTERN = new RegExp(`^${UTC_ISO_DATETIME_SOURCE}$`);
const COMPOSITE_LIST_CURSOR_PATTERN = new RegExp(`^${UTC_ISO_DATETIME_SOURCE}\\|${UUID_SOURCE}$`);

type ParsedListCursor =
  | { kind: 'timestamp'; timestamp: string }
  | { kind: 'composite'; timestamp: string; sessionId: string };

function parseListCursor(cursor: string): ParsedListCursor | null {
  if (LEGACY_LIST_CURSOR_PATTERN.test(cursor)) {
    return { kind: 'timestamp', timestamp: cursor };
  }
  if (!COMPOSITE_LIST_CURSOR_PATTERN.test(cursor)) {
    return null;
  }
  const separator = cursor.indexOf('|');
  return {
    kind: 'composite',
    timestamp: cursor.slice(0, separator),
    sessionId: cursor.slice(separator + 1),
  };
}

/**
 * Normalize a PostgreSQL timestamptz string to UTC ISO 8601 without losing
 * sub-millisecond microseconds (`Date#toISOString` truncates to milliseconds).
 */
export function formatPgTimestampToUtcIso(pgTimestamp: string): string {
  const match =
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)$/.exec(
      pgTimestamp.trim()
    );
  if (!match) {
    return new Date(pgTimestamp).toISOString();
  }
  const [, datePart, timePart, fractionalPart, rawOffset] = match;
  let offset = rawOffset;
  if (/^[+-]\d{2}$/.test(offset)) {
    offset = `${offset}:00`;
  } else if (/^[+-]\d{4}$/.test(offset)) {
    offset = `${offset.slice(0, 3)}:${offset.slice(3)}`;
  }
  const wholeSecondUtc = new Date(`${datePart}T${timePart}${offset}`).toISOString().slice(0, 19);
  const trimmedFraction = fractionalPart ? fractionalPart.slice(0, 6).replace(/0+$/, '') : '';
  return trimmedFraction ? `${wholeSecondUtc}.${trimmedFraction}Z` : `${wholeSecondUtc}Z`;
}

function encodeListCursor(pgTimestamp: string, sessionId: string): string {
  return `${formatPgTimestampToUtcIso(pgTimestamp)}|${sessionId}`;
}

const ListSessionsCursorSchema = z.union([
  z.string().regex(LEGACY_LIST_CURSOR_PATTERN, 'Invalid pagination cursor'),
  z.string().regex(COMPOSITE_LIST_CURSOR_PATTERN, 'Invalid pagination cursor'),
]);

const ListSessionsInputSchema = z.object({
  cursor: ListSessionsCursorSchema.optional(),
  limit: z.number().min(1).max(50).optional().default(PAGE_SIZE),
  createdOnPlatform: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
  orderBy: z.enum(['created_at', 'updated_at']).optional().default('updated_at'),
  organizationId: z.uuid().nullable().optional(),
});

const SearchInputSchema = z.object({
  search_string: z.string().min(1),
  limit: z.number().min(1).max(50).optional().default(PAGE_SIZE),
  offset: z.number().min(0).optional().default(0),
  createdOnPlatform: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
  organizationId: z.uuid().nullable().optional(),
});

const CreateSessionInputSchema = z.object({
  title: titleField.optional().default(''),
  git_url: gitUrlField,
  created_on_platform: createdOnPlatformField,
  version: z.number().int().min(0).optional().default(0),
  last_mode: lastModeField,
  last_model: lastModelField,
  organization_id: organizationIdField,
  parent_session_id: z.uuid().nullable().optional(),
  cloud_agent_session_id: cloudAgentSessionIdField.optional(),
});

const GetSessionInputSchema = z.object({
  session_id: sessionIdField,
  include_blob_urls: z.boolean().optional().default(false),
});

const UpdateSessionInputSchema = z
  .object({
    session_id: sessionIdField,
    title: titleField.optional(),
    git_url: gitUrlField,
    version: z.number().int().min(0).optional(),
    last_mode: lastModeField,
    last_model: lastModelField,
    organization_id: organizationIdField,
  })
  .refine(
    data => {
      const updatableFields = [
        'title',
        'git_url',
        'version',
        'last_mode',
        'last_model',
        'organization_id',
      ] as const;

      return updatableFields.some(field => data[field] !== undefined);
    },
    {
      message: 'At least one updatable field must be provided',
    }
  );

const DeleteSessionInputSchema = z.object({
  session_id: sessionIdField,
});

const ShareSessionInputSchema = z.object({
  session_id: sessionIdField,
  shared_state: z.enum(CliSessionSharedState),
});

const ForkSessionInputSchema = z.object({
  share_or_session_id: z.uuid(),
  created_on_platform: createdOnPlatformField,
});

async function getSessionWithExistsCheck(
  sessionId: string,
  userId: string,
  includeBlobUrls?: boolean
) {
  const [session] = await db
    .select()
    .from(cliSessions)
    .where(and(eq(cliSessions.session_id, sessionId), eq(cliSessions.kilo_user_id, userId)))
    .limit(1);

  if (!session) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Session not found',
    });
  }

  if (includeBlobUrls) {
    const blobTypesToFetch = presentSessionBlobTypes(session);

    if (blobTypesToFetch.length > 0) {
      const blobUrls = await generateSignedUrls(sessionId, 'sessions', blobTypesToFetch);

      return {
        ...session,
        ...blobUrls,
      };
    }
  }

  return session;
}

interface ForkableSession {
  source_id: string;
  source_folder: FolderName;
  title: string | null;
  session_id: string | null;
  version: number;
  organization_id: string | null;
}

async function getForkableSession(
  input: z.infer<typeof ForkSessionInputSchema>,
  userId: string
): Promise<ForkableSession> {
  const [sharedSession] = await db
    .select({
      ...sharedSessionCopyColumns,
      session_id: sharedCliSessions.session_id,
      shared_state: sharedCliSessions.shared_state,
      title: cliSessions.title,
      version: cliSessions.version,
    })
    .from(sharedCliSessions)
    .leftJoin(cliSessions, eq(sharedCliSessions.session_id, cliSessions.session_id))
    .where(eq(sharedCliSessions.share_id, input.share_or_session_id))
    .limit(1);

  if (sharedSession) {
    if (sharedSession.shared_state !== CliSessionSharedState.Public.toString()) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Shared session is not public',
      });
    }

    return {
      session_id: sharedSession.session_id,
      title: sharedSession.title,
      version: sharedSession.version ?? 0,
      organization_id: null,
      // fields used for copying blobs
      source_id: sharedSessionCurrentCopyId(sharedSession),
      source_folder: 'shared-sessions' as const,
    };
  }

  const session = await getSessionWithExistsCheck(input.share_or_session_id, userId, false);

  return {
    session_id: session.session_id,
    title: session.title,
    version: session.version,
    organization_id: session.organization_id,
    // fields used for copying blobs
    source_id: input.share_or_session_id,
    source_folder: 'sessions' as const,
  };
}

/**
 * Insert a fork row under the account's fork allowance, copy the source folder
 * into it, then attach the blob urls. A fork that cannot be copied is removed
 * again, so every forked session resolves to stored blobs. The copy is taken
 * before the row write; a copy taken from a shared link is verified against the
 * link's current copy folder before its urls are attached, because a link may
 * publish a new folder while the copy runs.
 */
async function createForkedSessionCopy(params: {
  kiloUserId: string;
  sourceId: string;
  sourceFolder: FolderName;
  sourceShareId?: string;
  values: Omit<typeof cliSessions.$inferInsert, 'session_id'>;
}) {
  const sessionId = await reserveForkedSession(params.kiloUserId, params.values);

  try {
    return await withOwnerCopyTurn(params.kiloUserId, async () => {
      for (let attempt = 1; attempt <= FORK_COPY_ATTEMPTS; attempt += 1) {
        const sourceId = params.sourceShareId
          ? await sharedSessionPublishedCopyId(params.sourceShareId)
          : params.sourceId;

        let blobUrls: CopiedSessionBlobUrls | null = null;
        try {
          blobUrls = await copySessionBlobs(sourceId, params.sourceFolder, sessionId, 'sessions');
        } catch (error) {
          // A link that publishes a new folder deletes the old one, which can
          // interrupt a copy already reading it. Take the link's folder again.
          const retryable =
            params.sourceShareId !== undefined &&
            attempt < FORK_COPY_ATTEMPTS &&
            !(error instanceof TRPCError);
          if (!retryable) throw error;
        }

        if (blobUrls) {
          const attached = await attachForkedSessionCopy(
            sessionId,
            blobUrls,
            params.sourceShareId,
            sourceId
          );
          if (attached) return attached;
        }

        await deleteBlobs(sessionId, sessionBlobRefs('sessions'));
      }

      throw new TRPCError({
        code: 'CONFLICT',
        message: 'The shared session changed while it was being copied. Try forking it again.',
      });
    });
  } catch (error) {
    await discardReservedFork(sessionId);
    throw error;
  }
}

/** Copy folders per attempt when a shared link publishes a new folder mid-copy. */
const FORK_COPY_ATTEMPTS = 2;

/** Current copy folder of a shared link, refusing a link that no longer exists. */
async function sharedSessionPublishedCopyId(shareId: string): Promise<string> {
  const [share] = await db
    .select(sharedSessionCopyColumns)
    .from(sharedCliSessions)
    .where(eq(sharedCliSessions.share_id, shareId))
    .limit(1);

  if (!share) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Shared session not found' });
  }

  return sharedSessionCurrentCopyIds(share)[0];
}

/**
 * Attach a completed fork copy in a short transaction. A fork of a shared link
 * only attaches while the link still points at the folder that was copied; a
 * link publishes its new folder before it deletes the old one, so a folder that
 * is still current when the copy has finished was copied whole. Returns null
 * when the link moved on and the copy has to be taken again.
 */
async function attachForkedSessionCopy(
  sessionId: string,
  blobUrls: CopiedSessionBlobUrls,
  sourceShareId: string | undefined,
  sourceCopyId: string
): Promise<SessionFields | null> {
  return db.transaction(async tx => {
    if (sourceShareId) {
      const [share] = await tx
        .select(sharedSessionCopyColumns)
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.share_id, sourceShareId))
        .for('share');

      if (!share) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Shared session not found' });
      }

      if (!sharedSessionCurrentCopyIds(share).includes(sourceCopyId)) {
        return null;
      }
    }

    const [newSession] = await tx
      .update(cliSessions)
      .set(blobUrlColumns(blobUrls))
      .where(eq(cliSessions.session_id, sessionId))
      .returning(commonSessionFields);

    if (!newSession) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Session not found',
      });
    }

    return newSession;
  });
}

/**
 * Build SQL where conditions for platform and organization scoping.
 * Used by both list and search procedures to ensure consistent filtering.
 */
function buildScopeConditions(opts: {
  userId: string;
  createdOnPlatform?: string | string[];
  organizationId?: string | null;
  accessibleOrganizationIds?: readonly string[];
}): SQL[] {
  const conditions: SQL[] = [];

  if (opts.createdOnPlatform) {
    const platforms = Array.isArray(opts.createdOnPlatform)
      ? opts.createdOnPlatform
      : [opts.createdOnPlatform];

    if (platforms.length === 1 && platforms[0] === 'other') {
      // "Other" means everything NOT in the known platforms list
      conditions.push(notInArray(cliSessions.created_on_platform, [...KNOWN_PLATFORMS]));
    } else if (platforms.length === 1) {
      conditions.push(eq(cliSessions.created_on_platform, platforms[0]));
    } else {
      conditions.push(inArray(cliSessions.created_on_platform, platforms));
    }
  }

  if (opts.organizationId !== undefined) {
    if (opts.organizationId === null) {
      conditions.push(isNull(cliSessions.organization_id));
    } else {
      conditions.push(eq(cliSessions.organization_id, opts.organizationId));
    }
  } else {
    // Unfiltered lists span personal rows and only the live organizations whose
    // SSO policy admits this credential's provenance. Callers resolve that set
    // from live direct/inherited memberships before building the scope.
    const organizationIds = opts.accessibleOrganizationIds ?? [];
    if (organizationIds.length === 0) {
      conditions.push(isNull(cliSessions.organization_id));
    } else {
      const organizationScope = or(
        isNull(cliSessions.organization_id),
        inArray(cliSessions.organization_id, [...organizationIds])
      );
      if (organizationScope) {
        conditions.push(organizationScope);
      }
    }
  }

  return conditions;
}

type CliSessionTenantContext = Parameters<typeof ensureOrganizationAccess>[0];

type CliSessionScopeContext = CliSessionTenantContext & {
  signedOrganizationId?: string;
  utsPersonalScopeOnly?: true;
  utsInteractiveSso?: { amr: readonly string[] | undefined; ssoOrganizationId?: string };
  browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string };
  userBearerFamily?: string;
};

function ssoProofFromContext(ctx: CliSessionScopeContext): SsoProof {
  if (ctx.userBearerFamily === 'uts' && ctx.utsInteractiveSso !== undefined) {
    return interactiveSsoProof({
      amr: ctx.utsInteractiveSso.amr,
      tokenOrganizationId: ctx.signedOrganizationId,
      workosOrganizationId: ctx.utsInteractiveSso.ssoOrganizationId,
    });
  }
  if (ctx.browserSso !== undefined) {
    return browserSsoProof({
      kiloSourceOrganizationId: ctx.browserSso.ssoOrganizationId,
      workosOrganizationId: ctx.browserSso.workosOrganizationId,
    });
  }
  return NO_SSO_PROOF;
}

/**
 * Live organizations an unfiltered query may read beyond personal rows: the
 * caller's direct and inherited memberships whose effective SSO policy admits
 * the credential's verified provenance. Fails closed when policy lookup fails.
 */
async function resolveAccessibleOrganizationIds(ctx: CliSessionScopeContext): Promise<string[]> {
  const rows = await selectCallerRoleRows(ctx.user.id, () => sql`true`, callerRoleFields);
  const candidateIds = [...new Set(rows.map(row => row.organizationId.toLowerCase()))];
  if (candidateIds.length === 0) {
    return [];
  }

  let policies: Map<string, EffectiveOrganizationSsoPolicy>;
  try {
    policies = await resolveEffectiveOrganizationSsoPolicies(candidateIds);
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    });
  }

  const proof = ssoProofFromContext(ctx);
  return candidateIds.filter(organizationId => {
    const policy = policies.get(organizationId);
    return policy !== undefined && admitsSsoPolicy(policy, proof);
  });
}

async function assertCloudAgentSessionOwnership(
  ctx: CliSessionTenantContext,
  organizationId: string | null,
  cloudAgentSessionId: string
): Promise<void> {
  const owned = organizationId
    ? await verifyOrgOwnsSessionV2ByCloudAgentId(
        db,
        organizationId,
        ctx.user.id,
        cloudAgentSessionId
      )
    : await verifyUserOwnsSessionV2ByCloudAgentId(db, ctx.user.id, cloudAgentSessionId);
  if (!owned) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Cloud agent session is not owned by this tenant',
    });
  }
}

/**
 * The stored row's tenant decides: a signed or personal-only delegated
 * credential acts only in its own tenant, and an organization row also needs
 * live membership. Ownership (`kilo_user_id`) alone never admits.
 */
async function assertCliSessionTenant(
  ctx: CliSessionTenantContext,
  session: { organization_id: string | null }
): Promise<void> {
  assertSignedOrganizationScope(ctx, session.organization_id ?? undefined);
  if (session.organization_id) {
    await ensureOrganizationAccess(ctx, session.organization_id);
  }
}

/**
 * The organization filter a list may use: a personal-only delegated grant
 * reads personal rows only, a signed organization credential reads its own
 * organization, and any named organization needs live access.
 */
async function resolveCliSessionListScope(
  ctx: CliSessionScopeContext,
  organizationId: string | null | undefined
): Promise<string | null | undefined> {
  if (ctx.utsPersonalScopeOnly === true) {
    assertSignedOrganizationScope(ctx, organizationId ?? undefined);
    return null;
  }
  if (organizationId) {
    await ensureOrganizationAccess(ctx, organizationId);
    return organizationId;
  }
  if (organizationId === null) {
    assertSignedOrganizationScope(ctx, undefined);
    return null;
  }
  if (ctx.signedOrganizationId !== undefined) {
    await ensureOrganizationAccess(ctx, ctx.signedOrganizationId);
  }
  return ctx.signedOrganizationId;
}

/** The tenant predicate a session write binds to the tenant it authorized. */
function sessionTenantCondition(organizationId: string | null): SQL {
  return organizationId === null
    ? isNull(cliSessions.organization_id)
    : eq(cliSessions.organization_id, organizationId);
}
export const cliSessionsRouter = createTRPCRouter({
  list: baseProcedure.input(ListSessionsInputSchema).query(async ({ ctx, input }) => {
    const { cursor, limit, createdOnPlatform, orderBy } = input;
    const organizationId = await resolveCliSessionListScope(ctx, input.organizationId);
    const accessibleOrganizationIds =
      organizationId === undefined ? await resolveAccessibleOrganizationIds(ctx) : undefined;

    const whereConditions: SQL[] = [
      eq(cliSessions.kilo_user_id, ctx.user.id),
      ...buildScopeConditions({
        userId: ctx.user.id,
        createdOnPlatform,
        organizationId,
        ...(accessibleOrganizationIds !== undefined && { accessibleOrganizationIds }),
      }),
    ];

    const orderColumn = orderBy === 'updated_at' ? cliSessions.updated_at : cliSessions.created_at;

    if (cursor) {
      const parsedCursor = parseListCursor(cursor);
      if (!parsedCursor) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid pagination cursor' });
      }
      if (parsedCursor.kind === 'composite') {
        whereConditions.push(
          sql`(${orderColumn}, ${cliSessions.session_id}) < (${parsedCursor.timestamp}::timestamptz, ${parsedCursor.sessionId}::uuid)`
        );
      } else {
        whereConditions.push(lt(orderColumn, parsedCursor.timestamp));
      }
    }

    const results = await db
      .select(commonSessionFields)
      .from(cliSessions)
      .where(and(...whereConditions))
      .orderBy(desc(orderColumn), desc(cliSessions.session_id))
      .limit(limit + 1);

    const hasMore = results.length > limit;
    const resultSessions = hasMore ? results.slice(0, limit) : results;
    const lastSession = resultSessions.at(-1);

    const nextCursor =
      hasMore && lastSession
        ? encodeListCursor(
            orderBy === 'updated_at' ? lastSession.updated_at : lastSession.created_at,
            lastSession.session_id
          )
        : null;

    return {
      cliSessions: resultSessions,
      nextCursor,
    };
  }),

  search: baseProcedure.input(SearchInputSchema).query(async ({ ctx, input }) => {
    const { search_string, limit, offset, createdOnPlatform } = input;
    const organizationId = await resolveCliSessionListScope(ctx, input.organizationId);
    const accessibleOrganizationIds =
      organizationId === undefined ? await resolveAccessibleOrganizationIds(ctx) : undefined;

    const whereCondition = and(
      eq(cliSessions.kilo_user_id, ctx.user.id),
      or(
        ilike(cliSessions.title, `%${search_string}%`),
        sql`${cliSessions.session_id}::text ILIKE ${`%${search_string}%`}`
      ),
      ...buildScopeConditions({
        userId: ctx.user.id,
        createdOnPlatform,
        organizationId,
        ...(accessibleOrganizationIds !== undefined && { accessibleOrganizationIds }),
      })
    );

    const [[countResult], results] = await Promise.all([
      db
        .select({ count: sql<string>`count(*)` })
        .from(cliSessions)
        .where(whereCondition),
      db
        .select(commonSessionFields)
        .from(cliSessions)
        .where(whereCondition)
        .orderBy(desc(cliSessions.created_at))
        .limit(limit)
        .offset(offset),
    ]);

    const total = countResult?.count ? Number(countResult.count) : 0;

    return {
      results,
      total,
      limit,
      offset,
    };
  }),

  // DO NOT UPDATE THIS METHOD
  // TO BE REMOVED: 2026-01-01
  create: baseProcedure.input(CreateSessionInputSchema).mutation(async ({ ctx, input }) => {
    assertSignedOrganizationScope(ctx, input.organization_id ?? undefined);
    if (input.organization_id) {
      await ensureOrganizationAccess(ctx, input.organization_id);
    }

    if (input.parent_session_id) {
      const parentSession = await getSessionWithExistsCheck(input.parent_session_id, ctx.user.id);
      assertSignedOrganizationScope(ctx, parentSession.organization_id ?? undefined);

      if (parentSession.organization_id) {
        await ensureOrganizationAccess(ctx, parentSession.organization_id);
      }
    }

    if (input.cloud_agent_session_id) {
      await assertCloudAgentSessionOwnership(
        ctx,
        input.organization_id ?? null,
        input.cloud_agent_session_id
      );
    }

    const newSessionId = crypto.randomUUID();

    const [newSession] = await db
      .insert(cliSessions)
      .values({
        session_id: newSessionId,
        kilo_user_id: ctx.user.id,
        ...input,
      })
      .returning(commonSessionFields);

    return newSession;
  }),

  createV2: baseProcedure.input(CreateSessionInputSchema).mutation(async ({ ctx, input }) => {
    assertSignedOrganizationScope(ctx, input.organization_id ?? undefined);
    if (input.organization_id) {
      await ensureOrganizationAccess(ctx, input.organization_id);
    }

    if (input.parent_session_id) {
      const parentSession = await getSessionWithExistsCheck(input.parent_session_id, ctx.user.id);
      assertSignedOrganizationScope(ctx, parentSession.organization_id ?? undefined);

      if (parentSession.organization_id) {
        await ensureOrganizationAccess(ctx, parentSession.organization_id);
      }
    }

    if (input.cloud_agent_session_id) {
      await assertCloudAgentSessionOwnership(
        ctx,
        input.organization_id ?? null,
        input.cloud_agent_session_id
      );
    }

    const newSessionId = crypto.randomUUID();

    const [newSession] = await db
      .insert(cliSessions)
      .values({
        session_id: newSessionId,
        kilo_user_id: ctx.user.id,
        ...input,
      })
      .returning(commonSessionFields);

    return newSession;
  }),

  get: baseProcedure.input(GetSessionInputSchema).query(async ({ ctx, input }) => {
    const { session_id, include_blob_urls } = input;

    const session = await getSessionWithExistsCheck(session_id, ctx.user.id, include_blob_urls);
    await assertCliSessionTenant(ctx, session);
    return session;
  }),

  update: baseProcedure.input(UpdateSessionInputSchema).mutation(async ({ ctx, input }) => {
    const { session_id, ...fields } = input;

    const existingSession = await getSessionWithExistsCheck(session_id, ctx.user.id);
    await assertCliSessionTenant(ctx, existingSession);
    const organizationChanged =
      input.organization_id !== undefined &&
      input.organization_id !== existingSession.organization_id;
    if (input.organization_id !== undefined) {
      assertSignedOrganizationScope(ctx, input.organization_id ?? undefined);
      if (input.organization_id) {
        await ensureOrganizationAccess(ctx, input.organization_id);
      }
      if (organizationChanged && existingSession.cloud_agent_session_id) {
        await assertCloudAgentSessionOwnership(
          ctx,
          input.organization_id ?? null,
          existingSession.cloud_agent_session_id
        );
      }
    }
    const observedCloudAgentSessionId = existingSession.cloud_agent_session_id;
    const [updatedSession] = await db
      .update(cliSessions)
      .set({ ...fields })
      .where(
        and(
          eq(cliSessions.session_id, session_id),
          eq(cliSessions.kilo_user_id, ctx.user.id),
          sessionTenantCondition(existingSession.organization_id),
          ...(organizationChanged
            ? [
                observedCloudAgentSessionId === null
                  ? isNull(cliSessions.cloud_agent_session_id)
                  : eq(cliSessions.cloud_agent_session_id, observedCloudAgentSessionId),
              ]
            : [])
        )
      )
      .returning(commonSessionFields);

    if (!updatedSession) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Session not found',
      });
    }

    return updatedSession;
  }),

  delete: baseProcedure.input(DeleteSessionInputSchema).mutation(async ({ ctx, input }) => {
    const { session_id } = input;

    const existing = await getSessionWithExistsCheck(session_id, ctx.user.id);
    await assertCliSessionTenant(ctx, existing);

    const shareCopyIds = await db.transaction(async tx => {
      const [locked] = await tx
        .select({ session_id: cliSessions.session_id })
        .from(cliSessions)
        .where(
          and(
            eq(cliSessions.session_id, session_id),
            eq(cliSessions.kilo_user_id, ctx.user.id),
            sessionTenantCondition(existing.organization_id)
          )
        )
        .for('update');
      if (!locked) return null;
      const shares = await tx
        .delete(sharedCliSessions)
        .where(eq(sharedCliSessions.session_id, session_id))
        .returning(sharedSessionCopyColumns);
      await tx
        .delete(cliSessions)
        .where(
          and(
            eq(cliSessions.session_id, session_id),
            eq(cliSessions.kilo_user_id, ctx.user.id),
            sessionTenantCondition(existing.organization_id)
          )
        );
      return [...new Set(shares.flatMap(share => sharedSessionCopyIds(share)))];
    });

    if (shareCopyIds === null) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Session not found',
      });
    }

    await deleteShareBlobsWithRetry(shareCopyIds).catch(() => {
      errorExceptInTest('Failed to clean up deleted session share copies', { shareCopyIds });
    });
    await deleteBlobs(session_id, sessionBlobRefs('sessions'));

    return { success: true, session_id };
  }),

  share: baseProcedure.input(ShareSessionInputSchema).mutation(async ({ ctx, input }) => {
    const { session_id, shared_state } = input;

    const existing = await getSessionWithExistsCheck(session_id, ctx.user.id);
    await assertCliSessionTenant(ctx, existing);

    return publishSharedSessionCopy({
      kiloUserId: ctx.user.id,
      sessionId: session_id,
      sharedState: shared_state,
      expectedOrganizationId: existing.organization_id,
    });
  }),

  fork: baseProcedure.input(ForkSessionInputSchema).mutation(async ({ ctx, input }) => {
    const forkableSession = await getForkableSession(input, ctx.user.id);
    await assertCliSessionTenant(ctx, forkableSession);

    const title = forkableSession.title
      ? `Forked from "${forkableSession.title}"`
      : `Forked session`;

    return createForkedSessionCopy({
      kiloUserId: ctx.user.id,
      sourceId: forkableSession.source_id,
      sourceFolder: forkableSession.source_folder,
      sourceShareId:
        forkableSession.source_folder === 'shared-sessions' ? input.share_or_session_id : undefined,
      values: {
        kilo_user_id: ctx.user.id,
        title,
        forked_from: forkableSession.session_id,
        created_on_platform: input.created_on_platform,
        version: forkableSession.version,
        organization_id: forkableSession.organization_id,
      },
    });
  }),

  linkCloudAgent: baseProcedure
    .input(
      z.object({
        kilo_session_id: sessionIdField,
        cloud_agent_session_id: cloudAgentSessionIdField,
      })
    )
    .mutation(async ({ input, ctx }) => {
      const [existing] = await db
        .select({ organization_id: cliSessions.organization_id })
        .from(cliSessions)
        .where(
          and(
            eq(cliSessions.session_id, input.kilo_session_id),
            eq(cliSessions.kilo_user_id, ctx.user.id)
          )
        )
        .limit(1);
      if (!existing) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Kilo session not found',
        });
      }
      await assertCliSessionTenant(ctx, existing);
      await assertCloudAgentSessionOwnership(
        ctx,
        existing.organization_id,
        input.cloud_agent_session_id
      );
      const result = await db
        .update(cliSessions)
        .set({
          cloud_agent_session_id: input.cloud_agent_session_id,
        })
        .where(
          and(
            eq(cliSessions.session_id, input.kilo_session_id),
            eq(cliSessions.kilo_user_id, ctx.user.id),
            sessionTenantCondition(existing.organization_id)
          )
        )
        .returning();

      if (result.length === 0) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Kilo session not found',
        });
      }

      return { success: true };
    }),

  getByCloudAgentSessionId: baseProcedure
    .input(
      z.object({
        cloud_agent_session_id: cloudAgentSessionIdField,
      })
    )
    .query(async ({ input, ctx }) => {
      const [session] = await db
        .select(commonSessionFields)
        .from(cliSessions)
        .where(
          and(
            eq(cliSessions.cloud_agent_session_id, input.cloud_agent_session_id),
            eq(cliSessions.kilo_user_id, ctx.user.id)
          )
        );

      if (!session) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No kilo session found for this cloud-agent session',
        });
      }

      await assertCliSessionTenant(ctx, session);
      return session;
    }),

  getSessionMessages: baseProcedure
    .input(z.object({ session_id: sessionIdField }))
    .query(async ({ ctx, input }) => {
      const session = await getSessionWithExistsCheck(input.session_id, ctx.user.id);
      await assertCliSessionTenant(ctx, session);

      if (!session.ui_messages_blob_url) {
        return { messages: [] };
      }

      const messages = await getBlobContent(session.ui_messages_blob_url);

      return { messages: messages ?? [] };
    }),

  getSessionGitState: baseProcedure
    .input(z.object({ session_id: sessionIdField }))
    .query(async ({ ctx, input }) => {
      const session = await getSessionWithExistsCheck(input.session_id, ctx.user.id);
      await assertCliSessionTenant(ctx, session);

      if (!session.git_state_blob_url) {
        return null;
      }

      const gitState = await getBlobContent(session.git_state_blob_url);

      return gitState;
    }),

  getSessionApiConversationHistory: baseProcedure
    .input(z.object({ session_id: sessionIdField }))
    .query(async ({ ctx, input }) => {
      const session = await getSessionWithExistsCheck(input.session_id, ctx.user.id);
      await assertCliSessionTenant(ctx, session);

      if (!session.api_conversation_history_blob_url) {
        return { history: [] };
      }

      const history = await getBlobContent(session.api_conversation_history_blob_url);

      return { history: history ?? [] };
    }),

  /**
   * Fork a CLI session from a code review.
   * This allows any org member to fork the session associated with an org code review,
   * or the owner to fork their personal code review session.
   */
  forkForReview: baseProcedure
    .input(
      z.object({
        review_id: z.uuid(),
        created_on_platform: createdOnPlatformField,
      })
    )
    .mutation(async ({ ctx, input }) => {
      const review = await getCodeReviewById(input.review_id);
      if (!review) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Code review not found',
        });
      }

      if (!review.cli_session_id) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Code review has no linked session',
        });
      }

      assertSignedOrganizationScope(ctx, review.owned_by_organization_id ?? undefined);
      if (review.owned_by_organization_id) {
        await ensureOrganizationAccess(ctx, review.owned_by_organization_id);
      } else if (review.owned_by_user_id) {
        if (review.owned_by_user_id !== ctx.user.id) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'You do not have access to this code review',
          });
        }
      } else {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Invalid review ownership data',
        });
      }

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, review.cli_session_id))
        .limit(1);

      if (!session) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Session not found',
        });
      }

      const title = session.title ? `Fix: ${session.title}` : 'Fix: Code Review';

      return createForkedSessionCopy({
        kiloUserId: ctx.user.id,
        sourceId: review.cli_session_id,
        sourceFolder: 'sessions',
        values: {
          kilo_user_id: ctx.user.id,
          title,
          git_url: `https://github.com/${review.repo_full_name}`,
          forked_from: session.session_id,
          created_on_platform: input.created_on_platform,
          version: session.version,
          organization_id: review.owned_by_organization_id,
          last_mode: session.last_mode,
          last_model: session.last_model,
        },
      });
    }),
});
