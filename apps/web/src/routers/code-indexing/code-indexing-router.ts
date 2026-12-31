import {
  baseProcedure,
  createTRPCRouter,
  requireStaffAuthority,
  type StaffAuthorityContext,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';

import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { code_indexing_search, code_indexing_manifest, kilocode_users } from '@kilocode/db/schema';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
import { captureException } from '@sentry/nextjs';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq, getTableName, sql } from 'drizzle-orm';
import {
  assertSignedOrganizationScope,
  resolveOrganizationAccessAndFetchOrg,
  StaffRequestRefusal,
  type OrganizationAccessContext,
} from '@kilocode/web-shared/routers/organizations/utils';
import { loadEffectiveMembershipRowsWithOrganization } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import {
  adminAuditErrorCode,
  organizationActionTarget,
  recordAdminAction,
  userActionTarget,
  type AdminActionTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  ORGANIZATION_MANAGE_ROLES,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';

import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { codeIndexingAdminRouter } from './code-indexing-admin-router';
import { getIndexStorage } from '@/lib/code-indexing/storage';
import {
  CodebaseIndexingManifestResponseSchema,
  CodebaseIndexingSearchResponseSchema,
  CodeIndexingOrganizationIdSchema,
  isOrganizationCodeIndexingEnabled,
  type SearchResult,
} from '@/lib/code-indexing/types';
import { getUserUUID, requireStaffAuthorityForRequest } from '@kilocode/web-shared/lib/user/server';

import {
  chunkCountToSizeKbSql,
  isManuallyEnabledForUser,
  isStaffAuthorityRefusal,
  personalIndexingNeedsStaffAuthority,
} from '@/lib/code-indexing/util';
import {
  CODE_INDEXING_GONE_MESSAGE,
  isCodeIndexingEnabled,
} from '@/lib/code-indexing/availability.server';
import { codeIndexingSsoContext } from '@/lib/code-indexing/uts';
import { runAfterResponse } from '@/lib/after-response';
import {
  trackCodeIndexingSearch,
  trackCodeIndexingDelete,
  trackCodeIndexingManifest,
  trackCodeIndexingStats,
  trackCodeIndexingProjectFiles,
  trackCodeIndexingDeleteBeforeDate,
} from '@/lib/code-indexing/posthog-tracking';

const errorLogger = sentryLogger('code-indexing', 'error');

let storage: ReturnType<typeof getIndexStorage> | undefined;

function getStorage() {
  return (storage ??= getIndexStorage());
}

function codeIndexingNotAvailable() {
  return new TRPCError({
    code: 'NOT_FOUND',
    message: CODE_INDEXING_GONE_MESSAGE,
  });
}

const codeIndexingProcedure = baseProcedure.use(async ({ next }) => {
  if (!isCodeIndexingEnabled()) {
    throw codeIndexingNotAvailable();
  }

  return next();
});

const CodebaseIndexingSearchRequestSchema = z.object({
  organizationId: CodeIndexingOrganizationIdSchema,
  query: z.string().min(1),
  path: z.string().optional(),
  projectId: z.string(),
  preferBranch: z.string().optional(),
  fallbackBranch: z.string().default('main'),
  excludeFiles: z.array(z.string()).default([]),
});

const CodebaseIndexingStatsSchema = z.object({
  organizationId: CodeIndexingOrganizationIdSchema,
  overrideUser: z.string().optional(),
});

/** Largest per-file delete an organization member may request on one branch. */
const MAX_MEMBER_DELETE_FILE_PATHS = 20;
/** Hard cap on the delete filter list sent to Milvus and PostgreSQL. */
const MAX_DELETE_FILE_PATHS = 1000;

export const CodebaseIndexingDeleteRequestSchema = z.object({
  organizationId: CodeIndexingOrganizationIdSchema,
  projectId: z.string(),
  gitBranch: z.string().optional(),
  filePaths: z.array(z.string().min(1)).max(MAX_DELETE_FILE_PATHS).optional(),
});

const CodebaseIndexingDeleteBeforeDateRequestSchema = z.object({
  organizationId: CodeIndexingOrganizationIdSchema,
  beforeDate: z.date(),
});

const CodebaseIndexingManifestRequestSchema = z.object({
  organizationId: CodeIndexingOrganizationIdSchema,
  projectId: z.string(),
  gitBranch: z.string(),
});

const CodebaseIndexingProjectFilesRequestSchema = z.object({
  organizationId: CodeIndexingOrganizationIdSchema,
  projectId: z.string(),
  gitBranch: z.string().optional(),
  fileSearch: z.string().optional(),
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(50).default(20),
  overrideUser: z.string().optional(),
});

const CodebaseIndexingProjectFilesResponseSchema = z.object({
  files: z.array(
    z.object({
      file_path: z.string(),
      chunk_count: z.number(),
      size_kb: z.number(),
      branches: z.array(z.string()),
      total_lines: z.number(),
      total_ai_lines: z.number(),
      percentage_of_ai_lines: z.number(),
    })
  ),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
  totalPages: z.number(),
  totalLines: z.number(),
  totalAILines: z.number(),
  percentageOfAILines: z.number(),
});

type Input = { organizationId?: string | null | undefined };

/**
 * A tRPC context, or the context a code-indexing REST route builds with
 * `organizationRestAccessContext` from its own `getUserFromAuth` result, its
 * headers and its exact method. A REST staff branch then admits through
 * `requireStaffAuthorityForRequest`, and a refusal carries the adapter's
 * response ({@link StaffRequestRefusal}).
 */
export type CodeIndexContext = OrganizationAccessContext & StaffAuthorityContext;

export type CodeIndexAccess = {
  /** `platform_read` for a query, `platform_write` for a change to the index. */
  actionClass: 'platform_read' | 'platform_write';
  roles?: readonly OrganizationRole[];
};

/**
 * The staff admission for a personal index the configured list does not
 * enable. A REST caller admits through its own authentication result; a
 * `not_staff` refusal there means the primary row is no longer an admin, so
 * the caller gets the ordinary refusal.
 */
async function admitStaffPersonalIndex(
  ctx: CodeIndexContext,
  actionClass: CodeIndexAccess['actionClass']
): Promise<string> {
  const target = { kind: 'user', id: ctx.user.id } as const;
  if (!ctx.restAuth) {
    const admission = await requireStaffAuthority(ctx, { actionClass, target });
    return getUserUUID(admission.user);
  }
  const admitted = await requireStaffAuthorityForRequest(ctx.restAuth, {
    actionClass,
    target,
    requestHeaders: ctx.headersList,
    requestMethod: ctx.auditMethod,
  });
  if (!admitted.authFailedResponse) return getUserUUID(admitted.user);
  if (admitted.authorizationRefused && !admitted.adminNetworkDenial) {
    throw accountNotEnabledError();
  }
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'Admin access required',
    cause: new StaffRequestRefusal(
      admitted.authFailedResponse,
      admitted.stepUp,
      admitted.adminNetworkDenial
    ),
  });
}

/**
 * Cause of the documented refusal for an account or organization the code
 * index is not enabled for, so a REST adapter can answer it with 403 instead of
 * treating it as an unexpected failure.
 */
export class CodeIndexingNotEnabled extends Error {
  constructor() {
    super('Code indexing is not enabled');
    this.name = 'CodeIndexingNotEnabled';
  }
}

/** Whether an error is the documented code-index entitlement refusal. */
export function isCodeIndexingEntitlementDenial(error: unknown): error is TRPCError {
  return error instanceof TRPCError && error.cause instanceof CodeIndexingNotEnabled;
}

function accountNotEnabledError(): TRPCError {
  return new TRPCError({
    code: 'FORBIDDEN',
    message: 'Code indexing is not enabled for this account',
    cause: new CodeIndexingNotEnabled(),
  });
}

type CodeIndexAccessResolution = {
  organizationId: string;
  /**
   * The staff bypass that admitted the call: an organization target for a
   * staff or support admission over a real organization, or the caller's user
   * target for the personal-index staff path. Null for a member and for a
   * personal index enabled by configuration.
   */
  staffTarget: AdminActionTarget | null;
};

function requestedCodeIndexOrganizationId(ctx: CodeIndexContext, input: Input) {
  // A verified UTS bearer already bound the request's organization at the gate, in canonical
  // spelling. The index namespace is a case-sensitive string key, so every index operation uses
  // that spelling; a personal UTS token and every legacy credential keep the request's own value.
  return ctx.userBearerFamily === 'uts'
    ? (ctx.organizationId ?? input.organizationId)
    : input.organizationId;
}

async function resolveCodeIndexOrganization(
  ctx: CodeIndexContext,
  input: Input,
  access: CodeIndexAccess
): Promise<CodeIndexAccessResolution> {
  if (!isCodeIndexingEnabled()) {
    throw codeIndexingNotAvailable();
  }

  const organizationId = requestedCodeIndexOrganizationId(ctx, input) || undefined;
  assertSignedOrganizationScope(ctx, organizationId);
  if (organizationId) {
    // Membership and live SSO policy resolve against the canonical UUID, while the index
    // namespace keeps the credential's own spelling.
    const resolvedOrganizationId = organizationId.toLowerCase();
    const resolved = await resolveOrganizationAccessAndFetchOrg(
      codeIndexingSsoContext(ctx),
      resolvedOrganizationId,
      {
        roles: access.roles,
        auditReason: 'organization_fetch',
        membershipRows: await loadEffectiveMembershipRowsWithOrganization(
          ctx.user.id,
          resolvedOrganizationId
        ),
      }
    );
    if (!isOrganizationCodeIndexingEnabled(resolved.organization.settings)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Code indexing is not enabled for this organization',
        cause: new CodeIndexingNotEnabled(),
      });
    }
    return {
      organizationId,
      staffTarget:
        resolved.access.kind === 'member' ? null : organizationActionTarget(resolvedOrganizationId),
    };
  }

  if (isManuallyEnabledForUser(ctx.user.id)) {
    return { organizationId: getUserUUID(ctx.user), staffTarget: null };
  }

  if (personalIndexingNeedsStaffAuthority(ctx, input.organizationId)) {
    return {
      organizationId: await admitStaffPersonalIndex(ctx, access.actionClass),
      staffTarget: userActionTarget(ctx.user.id),
    };
  }

  throw accountNotEnabledError();
}

export async function getCodeIndexOrganizationId(
  ctx: CodeIndexContext,
  input: Input,
  access: CodeIndexAccess
): Promise<string> {
  return (await resolveCodeIndexOrganization(ctx, input, access)).organizationId;
}

async function recordCodeIndexStaffAction(
  ctx: CodeIndexContext,
  target: AdminActionTarget | null,
  action: 'code_index.delete' | 'code_index.delete_before_date',
  message: string,
  metadata: Record<string, unknown>,
  failureCode?: string
): Promise<void> {
  if (target === null) return;
  await recordAdminAction(
    ctx,
    failureCode === undefined
      ? { action, target, message, metadata }
      : { action, target, message, metadata, outcome: 'failure', errorCode: failureCode }
  );
}

/**
 * Deletes indexed files of one project, for `codeIndexing.delete` and for
 * `POST /api/code-indexing/delete` with that route's own REST context. An
 * ordinary failure answers `{ success: false }`; bulk organization role denials
 * and staff refusals reach the transport as typed errors.
 */
export async function deleteCodeIndexFiles(
  ctx: CodeIndexContext,
  input: z.infer<typeof CodebaseIndexingDeleteRequestSchema>
): Promise<{ success: boolean; deletedFiles: number }> {
  // Resolved once: a second resolution would ask a REST staff caller for a
  // second proof and record a second elevation.
  let resolution: CodeIndexAccessResolution | undefined;
  const bulkOrganizationDelete =
    !!requestedCodeIndexOrganizationId(ctx, input) &&
    (!input.gitBranch?.trim() ||
      !input.filePaths?.length ||
      input.filePaths.length > MAX_MEMBER_DELETE_FILE_PATHS);
  const auditMetadata = {
    projectId: input.projectId,
    gitBranch: input.gitBranch,
  };
  try {
    resolution = await resolveCodeIndexOrganization(ctx, input, {
      actionClass: 'platform_write',
      roles: bulkOrganizationDelete ? ORGANIZATION_MANAGE_ROLES : undefined,
    });
    const organizationId = resolution.organizationId;

    // Recorded before the delete: a failed audit write aborts with nothing
    // deleted, so no bulk delete can complete unaudited.
    if (bulkOrganizationDelete) {
      await createAuditLog({
        organization_id: organizationId,
        action: 'organization.code_index.delete',
        actor_id: ctx.user.id,
        actor_email: ctx.user.google_user_email,
        actor_name: ctx.user.google_user_name,
        details: {
          id: 'codeIndex.deleteRequested',
          projectId: input.projectId,
          ...(input.gitBranch ? { gitBranch: input.gitBranch } : {}),
        },
        message: `Requested deletion of indexed files from project ${input.projectId}${
          input.gitBranch ? ` on branch ${input.gitBranch}` : ''
        }`,
      });
    }

    const deletedFiles = await getStorage().delete({
      organizationId,
      projectId: input.projectId,
      gitBranch: input.gitBranch,
      filePaths: input.filePaths,
    });

    trackCodeIndexingDelete({
      organizationId,
      userId: ctx.user.id,
      projectId: input.projectId,
      hasGitBranch: Boolean(input.gitBranch),
      filePathsCount: input.filePaths?.length,
      deletedFiles,
      success: true,
    });

    await recordCodeIndexStaffAction(
      ctx,
      resolution.staffTarget,
      'code_index.delete',
      'Deleted code index files',
      auditMetadata
    );

    return { success: true, deletedFiles };
  } catch (e) {
    if (isStaffAuthorityRefusal(e)) throw e;
    if (
      e instanceof TRPCError &&
      (e.code === 'SERVICE_UNAVAILABLE' ||
        (e.code === 'FORBIDDEN' && e.message === 'This organization requires SSO sign-in'))
    ) {
      throw e;
    }
    if (
      e instanceof TRPCError &&
      e.code === 'FORBIDDEN' &&
      e.message === 'Organization does not match the credential'
    ) {
      throw e;
    }
    if (
      bulkOrganizationDelete &&
      !resolution &&
      e instanceof TRPCError &&
      e.code === 'UNAUTHORIZED'
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: e.message, cause: e });
    }
    if (e instanceof Error) {
      errorLogger(e.message);
    } else {
      errorLogger('error deleting files');
    }

    await recordCodeIndexStaffAction(
      ctx,
      resolution?.staffTarget ?? null,
      'code_index.delete',
      'Failed to delete code index files',
      auditMetadata,
      adminAuditErrorCode(e)
    );

    if (resolution?.organizationId !== undefined) {
      trackCodeIndexingDelete({
        organizationId: resolution.organizationId,
        userId: ctx.user.id,
        projectId: input.projectId,
        hasGitBranch: Boolean(input.gitBranch),
        filePathsCount: input.filePaths?.length,
        deletedFiles: 0,
        success: false,
      });
    }

    return { success: false, deletedFiles: 0 };
  }
}

/** Resolves the index a stats query reads. */
async function resolveOrganizationIdWithOverride(
  ctx: TRPCContext,
  input: { organizationId?: string | null | undefined; overrideUser?: string }
): Promise<string> {
  if (input.overrideUser) {
    if (!ctx.user.is_admin) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only admins can use overrideUser parameter',
      });
    }
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'overrideUser is disabled while support access is enforced',
    });
  }

  return await getCodeIndexOrganizationId(ctx, input, { actionClass: 'platform_read' });
}

function reportCodeIndexingSearchAuditFailure(error: unknown): void {
  const errorName =
    error instanceof Error && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(error.name)
      ? error.name
      : 'UnknownError';
  const errorCode =
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[0-9A-Za-z_]{1,16}$/.test(error.code)
      ? error.code
      : undefined;
  try {
    captureException(new Error('Code indexing search audit write failed'), {
      tags: {
        operation: 'code_indexing_search_audit',
        error_name: errorName,
        ...(errorCode ? { error_code: errorCode } : {}),
      },
    });
  } catch {
    // Reporting is best-effort; a completed search is never failed by it.
  }
}

// A blocked or slow audit table holds a pooled connection for at most this
// long per search, never until the platform's request deadline.
const SEARCH_AUDIT_STATEMENT_TIMEOUT_MS = 3_000;

/**
 * Persists one search audit row after the response is sent. Locks the user row
 * `FOR SHARE` in the insert's transaction so a concurrent account erasure's
 * `FOR UPDATE` lock serializes with it; a missing or gone/deleting account is
 * skipped so a deferred write never restores erased user data.
 */
async function persistCodeIndexingSearchAudit(input: {
  organizationId: string;
  kiloUserId: string;
  query: string;
  projectId: string;
  path: string | undefined;
  preferBranch: string | undefined;
  fallbackBranch: string;
  excludeFiles: string[];
  results: SearchResult[];
}): Promise<void> {
  await db.transaction(async tx => {
    // PostgreSQL rejects a parameterized SET; the value is a constant.
    await tx.execute(
      sql.raw(`SET LOCAL statement_timeout = '${SEARCH_AUDIT_STATEMENT_TIMEOUT_MS}'`)
    );
    const [subject] = await tx
      .select({ blockedReason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, input.kiloUserId))
      .for('share')
      .limit(1);
    if (!subject || isGoneOrDeletingBlockedReason(subject.blockedReason)) return;

    await tx.insert(code_indexing_search).values({
      organization_id: input.organizationId,
      kilo_user_id: input.kiloUserId,
      query: input.query,
      project_id: input.projectId,
      metadata: {
        results: input.results,
        path: input.path,
        preferBranch: input.preferBranch,
        fallbackBranch: input.fallbackBranch,
        excludeFiles: input.excludeFiles,
      },
    });
  });
}

export const codeIndexingRouter = createTRPCRouter({
  search: codeIndexingProcedure
    .input(CodebaseIndexingSearchRequestSchema)
    .output(CodebaseIndexingSearchResponseSchema)
    .query(async ({ ctx, input }) => {
      const organizationId = await getCodeIndexOrganizationId(ctx, input, {
        actionClass: 'platform_read',
      });

      const finalResults = await getStorage().search({
        query: input.query,
        organizationId: organizationId,
        projectId: input.projectId,
        path: input.path,
        preferBranch: input.preferBranch,
        fallbackBranch: input.fallbackBranch,
        excludeFiles: input.excludeFiles,
      });

      trackCodeIndexingSearch({
        organizationId,
        userId: ctx.user.id,
        projectId: input.projectId,
        hasQuery: Boolean(input.query),
        hasPath: Boolean(input.path),
        hasPreferBranch: Boolean(input.preferBranch),
        hasFallbackBranch: Boolean(input.fallbackBranch),
        excludeFilesCount: input.excludeFiles.length,
        resultsCount: finalResults.length,
        hasResults: finalResults.length > 0,
      });

      const auditInput = {
        organizationId,
        kiloUserId: ctx.user.id,
        query: input.query,
        projectId: input.projectId,
        path: input.path,
        preferBranch: input.preferBranch,
        fallbackBranch: input.fallbackBranch,
        excludeFiles: input.excludeFiles,
        results: finalResults,
      };
      try {
        await runAfterResponse(
          () => persistCodeIndexingSearchAudit(auditInput),
          reportCodeIndexingSearchAuditFailure
        );
      } catch (error) {
        reportCodeIndexingSearchAuditFailure(error);
      }

      return finalResults;
    }),
  delete: codeIndexingProcedure
    .input(CodebaseIndexingDeleteRequestSchema)
    .mutation(({ ctx, input }) => deleteCodeIndexFiles(ctx, input)),
  getManifest: codeIndexingProcedure
    .input(CodebaseIndexingManifestRequestSchema)
    .output(CodebaseIndexingManifestResponseSchema)
    .query(async ({ ctx, input }) => {
      const organizationId = await getCodeIndexOrganizationId(ctx, input, {
        actionClass: 'platform_read',
      });

      const manifest = await getStorage().getManifest({
        organizationId: organizationId,
        projectId: input.projectId,
        gitBranch: input.gitBranch,
      });

      trackCodeIndexingManifest({
        organizationId,
        userId: ctx.user.id,
        projectId: input.projectId,
        hasGitBranch: Boolean(input.gitBranch),
        totalFiles: manifest.totalFiles,
      });

      return manifest;
    }),
  // Non-admin procedures for organization members to view their own org's stats
  getOrganizationStats: codeIndexingProcedure
    .input(CodebaseIndexingStatsSchema)
    .output(
      z.array(
        z.object({
          project_id: z.string(),
          chunk_count: z.number(),
          file_count: z.number(),
          percentage_of_org: z.number(),
          size_kb: z.number(),
          last_modified: z.string(),
          branches: z.array(
            z.object({
              branch_name: z.string(),
              last_modified: z.string(),
              file_count: z.number(),
              chunk_count: z.number(),
              size_kb: z.number(),
            })
          ),
        })
      )
    )
    .query(async ({ ctx, input }) => {
      const organizationId = await resolveOrganizationIdWithOverride(ctx, input);

      const manifestTableName = getTableName(code_indexing_manifest);

      const { rows } = await db.execute(sql`
        WITH grouped AS MATERIALIZED (
            SELECT
                project_id,
                git_branch,
                GROUPING(git_branch) as is_project_total,
                MAX(created_at) as last_modified,
                COUNT(DISTINCT file_path)::int as file_count,
                SUM(chunk_count)::int as chunk_count
            FROM ${sql.identifier(manifestTableName)}
            WHERE organization_id = ${organizationId}
            GROUP BY GROUPING SETS ((project_id, git_branch), (project_id))
        ),
        branch_stats AS (
            SELECT
                project_id,
                git_branch,
                last_modified,
                file_count,
                chunk_count as branch_chunk_count
            FROM grouped
            WHERE is_project_total = 0
        ),
        project_stats AS (
            SELECT
                project_id,
                last_modified,
                file_count as total_file_count,
                chunk_count
            FROM grouped
            WHERE is_project_total = 1
        ),
        org_stats AS (
            SELECT
                ps.project_id,
                ps.chunk_count,
                ps.total_file_count as file_count,
                JSON_AGG(
                    JSON_BUILD_OBJECT(
                        'branch_name', bs.git_branch,
                        'last_modified', bs.last_modified,
                        'file_count', bs.file_count,
                        'chunk_count', bs.branch_chunk_count,
                        'size_kb', ${chunkCountToSizeKbSql(sql.raw('bs.branch_chunk_count'))}
                    ) ORDER BY bs.last_modified DESC
                ) as branches,
                ps.last_modified
            FROM project_stats ps
            JOIN branch_stats bs ON ps.project_id = bs.project_id
            GROUP BY ps.project_id, ps.chunk_count, ps.total_file_count, ps.last_modified
        )
        SELECT
            os.project_id,
            os.chunk_count::int,
            os.file_count::int,
            ROUND((os.chunk_count * 100.0 / NULLIF(SUM(os.chunk_count) OVER (), 0))::numeric, 2) as percentage_of_org,
            ${chunkCountToSizeKbSql(sql.raw('os.chunk_count'))} as size_kb,
            os.last_modified,
            os.branches
        FROM org_stats os
        ORDER BY os.chunk_count DESC;
      `);

      const result = rows.map(row => ({
        project_id: String(row.project_id),
        chunk_count: Number(row.chunk_count),
        file_count: Number(row.file_count),
        percentage_of_org: Number(row.percentage_of_org),
        size_kb: Number(row.size_kb),
        last_modified: String(row.last_modified),
        branches: row.branches as Array<{
          branch_name: string;
          last_modified: string;
          file_count: number;
          chunk_count: number;
          size_kb: number;
        }>,
      }));

      const totalChunks = result.reduce((sum, p) => sum + p.chunk_count, 0);
      const totalFiles = result.reduce((sum, p) => sum + p.file_count, 0);
      const totalSizeKb = result.reduce((sum, p) => sum + p.size_kb, 0);

      trackCodeIndexingStats({
        organizationId,
        userId: ctx.user.id,
        projectsCount: result.length,
        totalChunks,
        totalFiles,
        totalSizeKb,
        isAdminOverride: !!input.overrideUser,
      });

      return result;
    }),
  getProjectFiles: codeIndexingProcedure
    .input(CodebaseIndexingProjectFilesRequestSchema)
    .output(CodebaseIndexingProjectFilesResponseSchema)
    .query(async ({ ctx, input }) => {
      const organizationId = await resolveOrganizationIdWithOverride(ctx, input);

      const manifestTableName = getTableName(code_indexing_manifest);
      const offset = (input.page - 1) * input.pageSize;

      const branchFilter = input.gitBranch ? sql`AND git_branch = ${input.gitBranch}` : sql``;
      const fileSearchFilter = input.fileSearch
        ? sql`AND file_path ILIKE ${'%' + input.fileSearch + '%'}`
        : sql``;

      // Scan the manifest slice once; totals use the latest row per file while
      // the page groups every matching row per file.
      const { rows } = await db.execute(sql`
        WITH filtered AS MATERIALIZED (
          SELECT
            file_path,
            git_branch,
            chunk_count,
            total_lines,
            total_ai_lines,
            created_at
          FROM ${sql.identifier(manifestTableName)}
          WHERE organization_id = ${organizationId}
            AND project_id = ${input.projectId}
            ${branchFilter}
            ${fileSearchFilter}
        ),
        -- Use the latest row per file to avoid double-counting across branches
        unique_files AS (
          SELECT DISTINCT ON (file_path)
            file_path,
            total_lines,
            total_ai_lines
          FROM filtered
          ORDER BY file_path, created_at DESC
        ),
        totals AS (
          SELECT
            COUNT(*)::int as total,
            COALESCE(SUM(total_lines), 0)::int as total_lines,
            COALESCE(SUM(total_ai_lines), 0)::int as total_ai_lines
          FROM unique_files
        ),
        -- Use MAX for total_lines and total_ai_lines since they should be the same across branches for the same file
        page_files AS (
          SELECT
            file_path,
            SUM(chunk_count)::int as chunk_count,
            ${chunkCountToSizeKbSql(sql.raw('SUM(chunk_count)'))} as size_kb,
            ARRAY_AGG(DISTINCT git_branch ORDER BY git_branch) as branches,
            COALESCE(MAX(total_lines), 0)::int as total_lines,
            COALESCE(MAX(total_ai_lines), 0)::int as total_ai_lines
          FROM filtered
          GROUP BY file_path
          ORDER BY SUM(chunk_count) DESC
          LIMIT ${input.pageSize}
          OFFSET ${offset}
        )
        SELECT
          t.total,
          t.total_lines,
          t.total_ai_lines,
          p.file_path,
          p.chunk_count,
          p.size_kb,
          p.branches,
          p.total_lines as page_total_lines,
          p.total_ai_lines as page_total_ai_lines
        FROM totals t
        LEFT JOIN page_files p ON TRUE
        ORDER BY p.chunk_count DESC NULLS LAST
      `);

      const total = Number(rows[0]?.total || 0);
      const totalPages = Math.ceil(total / input.pageSize);
      const totalLines = Number(rows[0]?.total_lines || 0);
      const totalAILines = Number(rows[0]?.total_ai_lines || 0);
      const percentageOfAILines = totalLines > 0 ? (totalAILines / totalLines) * 100 : 0;

      const files = rows
        .filter(row => row.file_path != null)
        .map(row => {
          const fileTotalLines = Number(row.page_total_lines || 0);
          const fileTotalAILines = Number(row.page_total_ai_lines || 0);
          const filePercentageOfAILines =
            fileTotalLines > 0 ? (fileTotalAILines / fileTotalLines) * 100 : 0;
          return {
            file_path: String(row.file_path),
            chunk_count: Number(row.chunk_count),
            size_kb: Number(row.size_kb),
            branches: row.branches as string[],
            total_lines: fileTotalLines,
            total_ai_lines: fileTotalAILines,
            percentage_of_ai_lines: filePercentageOfAILines,
          };
        });

      const response = {
        files,
        total,
        page: input.page,
        pageSize: input.pageSize,
        totalPages,
        totalLines,
        totalAILines,
        percentageOfAILines,
      };

      trackCodeIndexingProjectFiles({
        organizationId,
        userId: ctx.user.id,
        projectId: input.projectId,
        page: input.page,
        pageSize: input.pageSize,
        totalFiles: total,
        totalPages,
        isAdminOverride: !!input.overrideUser,
      });

      return response;
    }),
  deleteBeforeDate: codeIndexingProcedure
    .input(CodebaseIndexingDeleteBeforeDateRequestSchema)
    .mutation(async ({ ctx, input }) => {
      const resolution = await resolveCodeIndexOrganization(ctx, input, {
        actionClass: 'platform_write',
        roles: ORGANIZATION_MANAGE_ROLES,
      });
      const auditMetadata = { beforeDate: input.beforeDate.toISOString() };

      try {
        await getStorage().deleteByOrganizationBeforeDate({
          organizationId: resolution.organizationId,
          beforeDate: input.beforeDate,
        });
      } catch (e) {
        await recordCodeIndexStaffAction(
          ctx,
          resolution.staffTarget,
          'code_index.delete_before_date',
          'Failed to delete code index files before a date',
          auditMetadata,
          adminAuditErrorCode(e)
        );
        throw e;
      }

      trackCodeIndexingDeleteBeforeDate({
        organizationId: resolution.organizationId,
        userId: ctx.user.id,
        beforeDate: input.beforeDate.toISOString(),
        success: true,
      });

      await recordCodeIndexStaffAction(
        ctx,
        resolution.staffTarget,
        'code_index.delete_before_date',
        'Deleted code index files before a date',
        auditMetadata
      );

      return { success: true };
    }),
  admin: codeIndexingAdminRouter,
});
