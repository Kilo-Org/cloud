import 'server-only';

import { createHash } from 'node:crypto';
import { headers } from 'next/headers';
import { decodeJwt } from 'jose';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  agent_configs,
  kilocode_users,
  organizations,
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
  type PlatformIntegration,
} from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import { GITLAB_CREDENTIALS_READ_SCOPE } from '@kilocode/uts-contracts';
import {
  isGitLabMaintainerRoleRefusalMessage,
  isGitLabProjectAccessTokenGroupPlanRefusalMessage,
} from '@kilocode/app-shared/code-review';
import {
  GITLAB_FORGE_GRANT_METADATA_KEY,
  readGitLabForgeGrantBinding,
  type GitLabForgeGrantBinding,
} from '@kilocode/worker-utils/gitlab-credential';
import {
  gitLabReviewProjectSelected,
  lockAgentConfigForOwner,
  type AgentConfigOwner,
} from '@/lib/agent-config/db/agent-configs';
import { RetryableWorkGrantEnrollmentError } from '@/lib/agent-config/db/unattended-work-grants';
import { getUnblockedBotUserForOrg } from '@/lib/bot-users/bot-user-service';
import {
  configAllowsGitLabProject,
  configSelectedGitLabProjectIds,
  gitLabSelectionEntries,
  parseGitLabManualRepositoryId,
  parseLegacyGitLabProjectId,
} from '@/lib/code-reviews/core/repository-selection';
import { platformIntegrationHealthSql } from '@/lib/integrations/core/health';
import {
  createGitForgeGrant,
  hasForgeGrantMetadataKey,
  isUnenrolledGitForgeFallbackEnabled,
  logUnenrolledGitForgeFallback,
  mintGitForgeToken,
  type GitForgeGrantCreation,
} from '../git-forge-grants';
import {
  GitLabAuthenticationError,
  GitLabProjectAccessTokenPermissionError,
  GitLabProjectAccessTokenRequestError,
} from './adapter';

/** A GitLab project turned off during partial enrollment so the remaining selection can enable. */
export type SkippedGitLabRepository = {
  projectId: number;
  repoFullName: string;
  reason: string;
  webhookCleanupFailed?: boolean;
};

export type GitLabProjectEnrollmentFailureClassification =
  | { kind: 'abort' }
  | { kind: 'project_permanent'; reason: string }
  | { kind: 'project_server_error'; reason: string };

/**
 * Classifies one per-project preparation error during partial GitLab enrollment.
 * Connection-wide failures (401, 429, broker/UTS unavailability, conflicts, network/DB errors)
 * always abort so the user's selection stays untouched. Only clear per-project failures may be
 * skipped, with 5xx server errors capped separately so a GitLab outage still fails fast.
 */
export function classifyGitLabProjectEnrollmentError(
  error: unknown
): GitLabProjectEnrollmentFailureClassification {
  if (error instanceof GitLabAuthenticationError) {
    if (error.statusCode === 403) {
      return {
        kind: 'project_permanent',
        reason: 'Missing Maintainer role or higher on this GitLab project.',
      };
    }
    return { kind: 'abort' };
  }

  if (error instanceof GitLabProjectAccessTokenPermissionError) {
    return {
      kind: 'project_permanent',
      reason:
        error.statusCode === 400
          ? 'Project Access Tokens are not allowed by this project or group settings.'
          : 'Missing Maintainer role or higher on this GitLab project.',
    };
  }

  if (error instanceof GitLabProjectAccessTokenRequestError) {
    if (error.statusCode === 404) {
      return {
        kind: 'project_permanent',
        reason: 'Project was not found or Project Access Tokens are disabled for this project.',
      };
    }
    if (error.statusCode === 400) {
      return {
        kind: 'project_permanent',
        reason: 'GitLab rejected Project Access Token creation for this project (HTTP 400).',
      };
    }
    if (error.statusCode >= 500 && error.statusCode <= 599) {
      return {
        kind: 'project_server_error',
        reason: `GitLab returned a server error (HTTP ${error.statusCode}) while setting up this project.`,
      };
    }
    return { kind: 'abort' };
  }

  if (error instanceof TRPCError) {
    if (error.code === 'FORBIDDEN') {
      if (isGitLabProjectAccessTokenGroupPlanRefusalMessage(error.message)) {
        return {
          kind: 'project_permanent',
          reason: 'Project Access Tokens are not allowed by this project or group settings.',
        };
      }
      if (isGitLabMaintainerRoleRefusalMessage(error.message)) {
        return {
          kind: 'project_permanent',
          reason: 'Missing Maintainer role or higher on this GitLab project.',
        };
      }
      return { kind: 'project_permanent', reason: error.message };
    }
    return { kind: 'abort' };
  }

  return { kind: 'abort' };
}

/**
 * Maps a raw GitLab enrollment refusal to the tRPC error the UI should surface.
 * `TRPCError` values pass through unchanged; permanent project refusals become
 * actionable non-5xx errors; abort, server and settlement errors stay retryable.
 */
export function toGitLabEnrollmentTRPCError(error: unknown, fallbackMessage: string): TRPCError {
  if (error instanceof TRPCError) return error;

  const classification = classifyGitLabProjectEnrollmentError(error);
  if (classification.kind === 'project_permanent') {
    const code =
      error instanceof GitLabProjectAccessTokenRequestError
        ? error.statusCode === 404
          ? 'NOT_FOUND'
          : 'PRECONDITION_FAILED'
        : 'FORBIDDEN';
    return new TRPCError({ code, message: classification.reason, cause: error });
  }

  return new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: fallbackMessage,
    cause: error,
  });
}

function resolveGitLabProjectFullName(
  integration: Pick<PlatformIntegration, 'repositories'>,
  config: unknown,
  projectId: number
): string {
  if (Array.isArray(integration.repositories)) {
    for (const entry of integration.repositories) {
      if (typeof entry !== 'object' || entry === null) continue;
      const record = entry as Record<string, unknown>;
      if (parseLegacyGitLabProjectId(record.id) !== projectId) continue;
      if (typeof record.full_name === 'string' && record.full_name.length > 0) {
        return record.full_name;
      }
      if (typeof record.name === 'string' && record.name.length > 0) {
        return record.name;
      }
    }
  }
  for (const entry of gitLabSelectionEntries(config).manuallyAdded) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (parseGitLabManualRepositoryId(entry) !== projectId) continue;
    if (typeof record.full_name === 'string' && record.full_name.length > 0) {
      return record.full_name;
    }
    if (typeof record.name === 'string' && record.name.length > 0) {
      return record.name;
    }
  }
  return `Project ${projectId}`;
}

class ForgeGrantTransactionRefusedError extends Error {
  constructor(readonly aborted: boolean = false) {
    super('GitLab forge grant transaction refused');
  }
}

/** The actor a GitLab credential or forge-grant request is resolved for. */
export type GitLabCredentialActor = {
  userId: string;
  organizationId?: string;
};

export { configAllowsGitLabProject, configSelectedGitLabProjectIds, parseLegacyGitLabProjectId };

/**
 * The metadata patch that retires an integration's binding when its credential is replaced or the
 * integration is suspended. An integration that once carried the binding key keeps a null
 * tombstone, so it can never return to the unenrolled fallback; one that never carried it stays
 * key-absent and is unaffected by the cutover.
 */
export function retireGitLabForgeGrantMetadata(metadata: unknown): {
  set?: Record<string, unknown>;
  delete: string[];
} {
  const binding = readGitLabForgeGrantBinding(metadata);
  if (binding !== null) invalidateGitLabForgeTokenCache(binding.grant_id);
  return hasForgeGrantMetadataKey(metadata, GITLAB_FORGE_GRANT_METADATA_KEY)
    ? { set: { [GITLAB_FORGE_GRANT_METADATA_KEY]: null }, delete: [] }
    : { delete: [GITLAB_FORGE_GRANT_METADATA_KEY] };
}

export type GitLabForgeGrantEnrollment =
  | 'off'
  | 'enrolled'
  | 'already_enrolled'
  | 'aborted'
  | 'subject_revoked'
  | 'not_eligible'
  | 'denied'
  | 'unavailable'
  | 'connection_changed';

/**
 * Whether the connection carries a binding a repair must not overwrite. The `null` tombstone
 * `retireGitLabForgeGrantMetadata` writes records that a binding was retired, not a live one: a
 * reconnect's repair replaces exactly that tombstone, as it did before this fence existed.
 */
function carriesGitLabForgeGrantBinding(metadata: unknown): boolean {
  return (
    hasForgeGrantMetadataKey(metadata, GITLAB_FORGE_GRANT_METADATA_KEY) &&
    typeof metadata === 'object' &&
    metadata !== null &&
    Reflect.get(metadata, GITLAB_FORGE_GRANT_METADATA_KEY) !== null
  );
}

/** The exact connection a repair or backfill read before it started any provider work. */
export type GitLabForgeGrantExpectedConnection = {
  integrationId: string;
  credentialTable: 'pat' | 'oauth';
  credentialId: string;
  /**
   * The primary credential's generation at the time the caller read the connection. `pat` must
   * still be exactly this version; `oauth` may have advanced, because a token refresh rewrites
   * the same row in place.
   */
  credentialVersion: number;
  /**
   * Whether the binding carries a `null` tombstone may be replaced. Only an interactive repair
   * with a live browser session may re-enrol one; the server-side backfill never does.
   */
  allowTombstone: boolean;
};

/**
 * How a repair or backfill reconciles an existing connection: it must never overwrite a binding a
 * concurrent save already wrote, must stop starting provider work when its run ends, and must hand
 * back a minted grant it could not bind so the caller can retire it.
 */
export type GitLabForgeGrantEnrollmentOptions = {
  /**
   * The connection the caller read before starting: enrolment refuses `connection_changed` when
   * the integration, its active primary credential or its binding moved meanwhile, so a
   * concurrent same-account reconnect is never overwritten with the older connector's grant.
   */
  expectedConnection?: GitLabForgeGrantExpectedConnection;
  /** Stops starting new provider work; an aborted run binds nothing. */
  signal?: AbortSignal;
  /** Called with a grant this enrolment minted but did not bind. */
  onAbandonedGrant?: (grantId: string) => Promise<void>;
  /**
   * Runs inside the binding transaction, after the existing-binding check and before the binding
   * write. The backfill uses it to take the per-grant advisory lock and refuse the bind when the
   * durable intent state says the grant is being retired. Return false to abort the binding.
   */
  beforeCommitInTx?: (tx: DrizzleTransaction, grantId: string) => Promise<boolean>;
  /**
   * Whether `enrollSelectedGitLabProjects` raises a TRPC error for an outcome a UI caller must
   * see. The backfill reads the outcome itself and passes false; the default keeps the throwing.
   */
  throwOnEnrollmentFailure?: boolean;
  /**
   * Enables partial enrollment on interactive enable: per-project failures skip that project and
   * pass the skipped list into `onCommitInTx` so config pruning commits atomically with the grant.
   */
  partialEnrollment?: {
    onSkippedProjects?: (skipped: readonly SkippedGitLabRepository[]) => void;
    maxServerErrorProjects?: number;
  };
};

/**
 * How enrolment mints its grant: the caller's live browser session by default. The flag-gated
 * backfill passes the audited server-side migration mint instead, once for a connection that
 * predates the cutover.
 */
export type GitLabForgeGrantCreate = (request: {
  scopes: string[];
  org?: string;
}) => Promise<GitForgeGrantCreation>;

/** The exact active primary credential an enrolment may bind under. */
type GitLabPrimaryCredential = { id: string; version: number };

/** The active OAuth credential row a GitLab connection may bind under. */
export function activeGitLabOAuthCredentialWhere(integrationId: string) {
  return and(
    eq(platform_oauth_credentials.platform_integration_id, integrationId),
    isNull(platform_oauth_credentials.revoked_at)
  );
}

/** The active integration-level personal access token row a GitLab connection may bind under. */
export function activeGitLabPatCredentialWhere(integrationId: string) {
  return and(
    eq(platform_access_token_credentials.platform_integration_id, integrationId),
    isNull(platform_access_token_credentials.provider_resource_id),
    eq(platform_access_token_credentials.provider_credential_type, 'personal_access_token')
  );
}

/** The exact active primary credential of a GitLab connection, or null when there is none. */
export type GitLabPrimaryCredentialSnapshot = {
  credentialTable: 'pat' | 'oauth';
  credentialId: string;
  credentialVersion: number;
  authorizedByUserId: string | null;
  authorizedAt: string | null;
};

/**
 * Reads the active primary credential of a GitLab connection: the active OAuth row for a
 * non-PAT connection first, falling back to the integration-level personal access token row.
 */
export async function readActiveGitLabPrimaryCredential(
  integrationId: string,
  integrationType: string | null,
  executor: typeof db | DrizzleTransaction = db
): Promise<GitLabPrimaryCredentialSnapshot | null> {
  if (integrationType !== 'pat') {
    const [oauth] = await executor
      .select({
        id: platform_oauth_credentials.id,
        version: platform_oauth_credentials.credential_version,
        authorizedByUserId: platform_oauth_credentials.authorized_by_user_id,
        createdAt: platform_oauth_credentials.created_at,
      })
      .from(platform_oauth_credentials)
      .where(activeGitLabOAuthCredentialWhere(integrationId))
      .limit(1);
    if (oauth) {
      return {
        credentialTable: 'oauth',
        credentialId: oauth.id,
        credentialVersion: oauth.version,
        authorizedByUserId: oauth.authorizedByUserId,
        authorizedAt: oauth.createdAt,
      };
    }
  }

  const [pat] = await executor
    .select({
      id: platform_access_token_credentials.id,
      version: platform_access_token_credentials.credential_version,
      authorizedByUserId: platform_access_token_credentials.authorized_by_user_id,
      providerVerifiedAt: platform_access_token_credentials.provider_verified_at,
      createdAt: platform_access_token_credentials.created_at,
    })
    .from(platform_access_token_credentials)
    .where(activeGitLabPatCredentialWhere(integrationId))
    .limit(1);

  return pat
    ? {
        credentialTable: 'pat',
        credentialId: pat.id,
        credentialVersion: pat.version,
        authorizedByUserId: pat.authorizedByUserId,
        authorizedAt: pat.providerVerifiedAt ?? pat.createdAt,
      }
    : null;
}

/** The active primary credential of a GitLab connection, or null when there is none. */
async function readGitLabPrimaryCredential(
  executor: typeof db | DrizzleTransaction,
  integrationId: string,
  table: 'pat' | 'oauth'
): Promise<GitLabPrimaryCredential | null> {
  if (table === 'oauth') {
    const [row] = await executor
      .select({
        id: platform_oauth_credentials.id,
        version: platform_oauth_credentials.credential_version,
      })
      .from(platform_oauth_credentials)
      .where(activeGitLabOAuthCredentialWhere(integrationId))
      .limit(1);
    return row ?? null;
  }
  const [row] = await executor
    .select({
      id: platform_access_token_credentials.id,
      version: platform_access_token_credentials.credential_version,
    })
    .from(platform_access_token_credentials)
    .where(activeGitLabPatCredentialWhere(integrationId))
    .limit(1);
  return row ?? null;
}

/**
 * Why the connection the caller read before starting may no longer be the one to enrol, or null.
 * A live binding answers `already_enrolled` to an interactive repair; the backfill's strict rule
 * answers `connection_changed` for any key, including the `null` tombstone it never replaces.
 */
async function expectedConnectionRefusal(
  executor: typeof db | DrizzleTransaction,
  integrationId: string,
  metadata: unknown,
  expected: GitLabForgeGrantExpectedConnection
): Promise<'already_enrolled' | 'connection_changed' | null> {
  if (integrationId !== expected.integrationId) return 'connection_changed';
  if (expected.allowTombstone) {
    if (carriesGitLabForgeGrantBinding(metadata)) return 'already_enrolled';
  } else if (hasForgeGrantMetadataKey(metadata, GITLAB_FORGE_GRANT_METADATA_KEY)) {
    return 'connection_changed';
  }
  const primary = await readGitLabPrimaryCredential(
    executor,
    integrationId,
    expected.credentialTable
  );
  // The `id` is the identity fence on both tables: every OAuth reconnect deletes the row and
  // inserts a new one under a fresh UUID, and a revoked OAuth row is never read here at all.
  if (primary === null || primary.id !== expected.credentialId) return 'connection_changed';
  // A personal access token never refreshes, so only the exact generation the caller read is the
  // same credential: a same-instance PAT reconnect updates the row in place and advances its
  // `credential_version`.
  if (expected.credentialTable === 'pat') {
    return primary.version === expected.credentialVersion ? null : 'connection_changed';
  }
  // An OAuth access token expires every two hours, and the refresh service writes the rotated
  // secrets in place: the row keeps this `id` and only advances `credential_version`. That
  // refresh is the same connection, so a newer version is not a reconnect.
  return primary.version >= expected.credentialVersion ? null : 'connection_changed';
}

export async function enrollGitLabForgeGrant(
  owner: AgentConfigOwner,
  userId: string,
  prepareProject: (
    integration: PlatformIntegration,
    projectId: string,
    actor: GitLabCredentialActor,
    signal?: AbortSignal
  ) => Promise<
    | { token: string; credentialId: string; credentialVersion: number }
    | { tokenDigest: string; credentialId: string; credentialVersion: number }
  >,
  /**
   * Runs inside the final fenced transaction, after every enrolment check passes and before
   * the binding write, so a caller's companion write commits atomically with the binding.
   * Return false to abort the binding write (`connection_changed`); a throw rolls the whole
   * transaction back.
   */
  onCommitInTx?: (
    tx: DrizzleTransaction,
    skippedProjects: readonly SkippedGitLabRepository[]
  ) => Promise<boolean>,
  /**
   * The config row identity the caller's own write produced. When the live row no longer
   * matches, a newer save superseded this one, so enrolment refuses (`connection_changed`)
   * before minting a grant or preparing any project credential.
   */
  expectedConfig?: { id: string; configRevision: number; updatedAt: string },
  createGrant?: GitLabForgeGrantCreate,
  options?: GitLabForgeGrantEnrollmentOptions
): Promise<GitLabForgeGrantEnrollment> {
  const organizationId = owner.type === 'org' ? owner.id : null;
  if (owner.type === 'user' && owner.id !== userId) return 'denied';
  if (options?.signal?.aborted) return 'aborted';
  const expectedConnection = options?.expectedConnection;
  const [snapshot, ambiguous] = await db
    .select({
      integration: platform_integrations,
      connectionVersion: sql<string>`${platform_integrations}.xmin::text`,
      config: agent_configs.config,
      configId: agent_configs.id,
      configRevision: agent_configs.config_revision,
      configUpdatedAt: agent_configs.updated_at,
    })
    .from(platform_integrations)
    .innerJoin(
      agent_configs,
      and(
        owner.type === 'org'
          ? eq(agent_configs.owned_by_organization_id, owner.id)
          : eq(agent_configs.owned_by_user_id, owner.id),
        eq(agent_configs.platform, 'gitlab'),
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.is_enabled, true)
      )
    )
    .where(
      and(
        eq(platform_integrations.platform, 'gitlab'),
        platformIntegrationHealthSql(),
        owner.type === 'org'
          ? eq(platform_integrations.owned_by_organization_id, owner.id)
          : eq(platform_integrations.owned_by_user_id, owner.id)
      )
    )
    .limit(2);
  if (!snapshot?.integration.platform_account_id) return 'not_eligible';
  if (ambiguous) return 'connection_changed';
  // A repair or backfill must never mint for a connection another writer changed: the exact
  // integration, its active primary credential and the binding state must all still be the ones
  // the caller read before any provider work.
  if (expectedConnection) {
    const refusal = await expectedConnectionRefusal(
      db,
      snapshot.integration.id,
      snapshot.integration.metadata,
      expectedConnection
    );
    if (refusal !== null) return refusal;
  }
  if (
    expectedConfig &&
    (snapshot.configId !== expectedConfig.id ||
      snapshot.configRevision !== expectedConfig.configRevision ||
      new Date(snapshot.configUpdatedAt).getTime() !== new Date(expectedConfig.updatedAt).getTime())
  )
    return 'connection_changed';
  // Runtime admission treats manually added repositories as selected, so enrolment binds the
  // union of both lists — a manual-only project must release its credential too. Every entry is
  // parsed on its own: one malformed or legacy string id never drops its valid siblings.
  const selectedProjectIds = configSelectedGitLabProjectIds(snapshot.config);
  if (selectedProjectIds.length === 0) return 'not_eligible';

  const request = {
    scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
    ...(organizationId === null ? {} : { org: organizationId }),
  };
  let mintedGrantId: string | null = null;
  const abandonMintedGrant = async (): Promise<void> => {
    const abandoned = mintedGrantId;
    mintedGrantId = null;
    if (abandoned === null) return;
    invalidateGitLabForgeTokenCache(abandoned);
    try {
      await options?.onAbandonedGrant?.(abandoned);
    } catch {
      // The caller's own structured logging owns this failure; the enrolment answer must not
      // depend on the retirement path.
    }
  };

  try {
    // The snapshot and fence reads above may have outlived the run: minting now would leave an
    // unbound grant for the caller to retire.
    if (options?.signal?.aborted) return 'aborted';
    const grant = await (
      createGrant ??
      (async minted => createGitForgeGrant(new Headers(await headers()), userId, minted))
    )(request);
    if (grant.kind !== 'created') return grant.kind;
    mintedGrantId = grant.grantId;

    const projectIds = selectedProjectIds.map(String);
    const actor = { userId, ...(organizationId === null ? {} : { organizationId }) };
    const prepared = new Map<
      string,
      { digest: string; credentialId: string; credentialVersion: number }
    >();
    const partial = options?.partialEnrollment;
    const maxServerErrorProjects =
      partial?.maxServerErrorProjects ?? Math.min(3, Math.floor(projectIds.length / 2));
    const skippedProjects: SkippedGitLabRepository[] = [];
    let serverErrorCount = 0;
    let firstFailureError: unknown = undefined;

    // A grant enrolment does not bind must be retired by the caller; it cannot release a
    // credential because the release path requires the exact active binding.
    if (options?.signal?.aborted) {
      await abandonMintedGrant();
      return 'aborted';
    }
    type ProjectOutcome =
      | {
          kind: 'prepared';
          value: { digest: string; credentialId: string; credentialVersion: number };
        }
      | { kind: 'error'; error: unknown }
      | { kind: 'superseded' }
      | { kind: 'aborted' }
      | { kind: 'stopped' };
    const outcomes: Array<ProjectOutcome | undefined> = Array.from({ length: projectIds.length });
    const child = new AbortController();
    const abortChild = (reason?: unknown): void => {
      if (!child.signal.aborted) child.abort(reason);
    };
    const onParentAbort = (): void => abortChild(options?.signal?.reason);
    if (options?.signal) {
      if (options.signal.aborted) abortChild(options.signal.reason);
      else options.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    let nextIndex = 0;
    let observedServerErrors = 0;
    let stopReason: 'fatal' | 'superseded' | 'aborted' | null = null;
    const stop = (reason: 'fatal' | 'superseded' | 'aborted', cause?: unknown): void => {
      if (stopReason === null) stopReason = reason;
      abortChild(cause);
    };
    const CONCURRENCY = 5;
    const worker = async (): Promise<void> => {
      while (true) {
        if (child.signal.aborted || stopReason !== null) return;
        if (options?.signal?.aborted) {
          stop('aborted', options.signal.reason);
          return;
        }
        if (nextIndex >= projectIds.length) return;
        const index = nextIndex++;
        const projectId = projectIds[index];
        if (expectedConfig) {
          // The grant mint and each preparation above are external calls; a save superseding this
          // one may have landed meanwhile. Recheck the expected identity before preparing
          // (rotating or provisioning) each provider credential for a config this write no
          // longer owns, so a mid-loop supersession never prepares the remaining projects.
          const [liveConfig] = await db
            .select({
              id: agent_configs.id,
              configRevision: agent_configs.config_revision,
              updatedAt: agent_configs.updated_at,
            })
            .from(agent_configs)
            .where(eq(agent_configs.id, expectedConfig.id))
            .limit(1);
          if (
            !liveConfig ||
            liveConfig.configRevision !== expectedConfig.configRevision ||
            new Date(liveConfig.updatedAt).getTime() !==
              new Date(expectedConfig.updatedAt).getTime()
          ) {
            outcomes[index] = { kind: 'superseded' };
            stop('superseded');
            return;
          }
        }
        if (child.signal.aborted || stopReason !== null) {
          outcomes[index] = { kind: 'stopped' };
          return;
        }
        try {
          const preparedCredential = await prepareProject(
            snapshot.integration,
            projectId,
            actor,
            child.signal
          );
          outcomes[index] = {
            kind: 'prepared',
            value: {
              digest:
                'token' in preparedCredential
                  ? createHash('sha256').update(preparedCredential.token).digest('hex')
                  : preparedCredential.tokenDigest,
              credentialId: preparedCredential.credentialId,
              credentialVersion: preparedCredential.credentialVersion,
            },
          };
        } catch (error) {
          if (child.signal.aborted && !options?.signal?.aborted && isAbortLikeError(error)) {
            outcomes[index] = { kind: 'stopped' };
            return;
          }
          outcomes[index] = { kind: 'error', error };
          if (!partial) {
            stop('fatal', error);
            return;
          }
          const classification = classifyGitLabProjectEnrollmentError(error);
          if (classification.kind === 'abort') {
            stop('fatal', error);
            return;
          }
          if (classification.kind === 'project_server_error') {
            observedServerErrors += 1;
            if (observedServerErrors > maxServerErrorProjects) {
              stop('fatal', error);
              return;
            }
          }
        }
      }
    };
    try {
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, projectIds.length) }, () => worker())
      );
    } finally {
      options?.signal?.removeEventListener('abort', onParentAbort);
    }

    const failProject = async (projectId: string, error: unknown): Promise<never> => {
      if (!partial || options?.signal?.aborted) throw error;
      const classification = classifyGitLabProjectEnrollmentError(error);
      if (classification.kind === 'abort') throw error;
      const numericProjectId = Number(projectId);
      const repoFullName = resolveGitLabProjectFullName(
        snapshot.integration,
        snapshot.config,
        numericProjectId
      );
      if (classification.kind === 'project_server_error') {
        serverErrorCount += 1;
        if (serverErrorCount > maxServerErrorProjects) {
          throw new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message:
              projectIds.length === 1
                ? `GitLab returned a server error while setting up ${repoFullName}. Try enabling again later.`
                : 'GitLab returned server errors for multiple repositories. Your repository selection was not changed. Try enabling again later.',
            cause: error,
          });
        }
      }
      if (firstFailureError === undefined) firstFailureError = error;
      skippedProjects.push({
        projectId: numericProjectId,
        repoFullName,
        reason: classification.reason,
      });
      throw new ProjectSetupFailed();
    };

    for (let index = 0; index < projectIds.length; index++) {
      const outcome = outcomes[index];
      if (outcome === undefined) break;
      if (outcome.kind === 'stopped') continue;
      if (outcome.kind === 'superseded') {
        await abandonMintedGrant();
        return 'connection_changed';
      }
      if (outcome.kind === 'aborted') {
        await abandonMintedGrant();
        return 'aborted';
      }
      if (outcome.kind === 'prepared') {
        prepared.set(projectIds[index], outcome.value);
        continue;
      }
      try {
        await failProject(projectIds[index], outcome.error);
      } catch (error) {
        if (!(error instanceof ProjectSetupFailed)) throw error;
      }
    }
    if (options?.signal?.aborted) {
      await abandonMintedGrant();
      return 'aborted';
    }

    if (prepared.size === 0) {
      await abandonMintedGrant();
      if (skippedProjects.length === 1 && firstFailureError !== undefined) {
        if (firstFailureError instanceof TRPCError) {
          throw firstFailureError;
        }
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `Could not set up ${skippedProjects[0].repoFullName}: ${skippedProjects[0].reason}`,
          cause: firstFailureError,
        });
      }
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'Could not set up any of the selected GitLab repositories. Check project permissions or adjust your repository selection, then try enabling again.',
        cause: firstFailureError,
      });
    }

    const enrolledProjectIds = [...prepared.keys()];

    // Enrolment rotates and binds project credentials, and the binding lives in the integration
    // row: that write advances the row's xmin and timestamp. The reconnect fence compares against
    // the version the enrolment itself produced (the locked read below drops the stale
    // pre-enrolment timestamp), or enrolment would report its own sync as a reconnect.
    const [ownWrite] = await db
      .select({ version: sql<string>`${platform_integrations}.xmin::text` })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, snapshot.integration.id))
      .limit(1);
    const expectedConnectionVersion = ownWrite?.version ?? snapshot.connectionVersion;

    let abortedInCommit = false;
    const commit = () =>
      db.transaction(async (tx): Promise<'stored' | 'already_bound' | 'refused'> => {
        // Lock in the same order as the agent-config writers — advisory config lock before any
        // row lock — so a concurrent save and this enrolment serialize instead of deadlocking.
        await lockAgentConfigForOwner(tx, owner, 'code_review', 'gitlab');
        const [live] = await tx
          .select({
            version: sql<string>`${platform_integrations}.xmin::text`,
            metadata: platform_integrations.metadata,
          })
          .from(platform_integrations)
          .where(
            and(
              eq(platform_integrations.id, snapshot.integration.id),
              platformIntegrationHealthSql()
            )
          )
          .for('update');
        if (!live) return 'refused';
        // An overlapping tick already bound this exact mint: the connection is enrolled, and the
        // grant must never be abandoned or revoked. The check precedes the connection-version
        // fence because the binding itself advanced the row's xmin.
        if (readGitLabForgeGrantBinding(live.metadata)?.grant_id === grant.grantId)
          return 'already_bound';
        if (live.version !== expectedConnectionVersion) return 'refused';
        // The preparation above made provider calls: a same-account reconnect that rotated this
        // connection's primary credential meanwhile must keep the credential it now holds, never
        // this older connector's grant. The locked row also re-proves the binding precondition.
        if (expectedConnection) {
          const refusal = await expectedConnectionRefusal(
            tx,
            snapshot.integration.id,
            live.metadata,
            expectedConnection
          );
          if (refusal !== null) return 'refused';
        }
        const [config] = await tx
          .select({ id: agent_configs.id, updatedAt: agent_configs.updated_at })
          .from(agent_configs)
          .where(
            and(
              eq(agent_configs.id, snapshot.configId),
              eq(agent_configs.config_revision, snapshot.configRevision),
              eq(agent_configs.is_enabled, true)
            )
          );
        if (!config) return 'refused';
        // A concurrent non-selection save keeps the revision but bumps `updated_at`; never bind
        // over it when the caller fenced enrolment on the exact row its own write produced.
        if (
          expectedConfig &&
          new Date(config.updatedAt).getTime() !== new Date(expectedConfig.updatedAt).getTime()
        )
          return 'refused';
        const rows = await tx
          .select({
            id: platform_access_token_credentials.id,
            version: platform_access_token_credentials.credential_version,
            project: platform_access_token_credentials.provider_resource_id,
          })
          .from(platform_access_token_credentials)
          .where(
            and(
              eq(
                platform_access_token_credentials.platform_integration_id,
                snapshot.integration.id
              ),
              eq(
                platform_access_token_credentials.provider_credential_type,
                'project_access_token'
              ),
              inArray(platform_access_token_credentials.provider_resource_id, enrolledProjectIds)
            )
          );
        if (rows.length !== enrolledProjectIds.length) return 'refused';
        const rowsByProject = new Map(rows.map(row => [row.project, row] as const));
        const projects: GitLabForgeGrantBinding['projects'] = {};
        for (const projectId of enrolledProjectIds) {
          const row = rowsByProject.get(projectId);
          const entry = prepared.get(projectId);
          if (row === undefined || entry === undefined) return 'refused';
          // The digest belongs to the exact credential the preparation wrote: pairing an old
          // digest with a newer stored identity or version would bind a credential the caller
          // never prepared.
          if (entry.credentialId !== row.id || entry.credentialVersion !== row.version)
            return 'refused';
          projects[projectId] = {
            credential_id: row.id,
            credential_version: row.version,
            token_digest: entry.digest,
          };
        }
        // The deadline may have ended during the provider work above: bind nothing and let the
        // caller retire the minted grant instead of committing a write the run no longer owns.
        if (options?.signal?.aborted) {
          abortedInCommit = true;
          return 'refused';
        }
        if (onCommitInTx && !(await onCommitInTx(tx, skippedProjects))) {
          throw new ForgeGrantTransactionRefusedError(false);
        }
        if (options?.beforeCommitInTx && !(await options.beforeCommitInTx(tx, grant.grantId))) {
          throw new ForgeGrantTransactionRefusedError(false);
        }
        if (options?.signal?.aborted) {
          throw new ForgeGrantTransactionRefusedError(true);
        }
        // The binding write is the fence: a concurrent save that bound this connection after the
        // snapshot must win, so a repair never overwrites it. A `null` tombstone is a retirement,
        // not a binding, so a reconnect's repair may replace it, while the backfill may not.
        const [bound] = await tx
          .update(platform_integrations)
          .set({
            metadata: sql`COALESCE(${platform_integrations.metadata}, '{}'::jsonb) || ${JSON.stringify(
              {
                [GITLAB_FORGE_GRANT_METADATA_KEY]: {
                  grant_id: grant.grantId,
                  subject_user_id: userId,
                  organization_id: organizationId,
                  provider_account_id: snapshot.integration.platform_account_id,
                  config_id: snapshot.configId,
                  config_revision: snapshot.configRevision,
                  projects,
                },
              }
            )}::jsonb`,
          })
          .where(
            and(
              eq(platform_integrations.id, snapshot.integration.id),
              expectedConnection === undefined
                ? undefined
                : expectedConnection.allowTombstone
                  ? sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${GITLAB_FORGE_GRANT_METADATA_KEY} AND COALESCE(${platform_integrations.metadata}, '{}'::jsonb) -> ${GITLAB_FORGE_GRANT_METADATA_KEY} <> 'null'::jsonb)`
                  : sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${GITLAB_FORGE_GRANT_METADATA_KEY})`
            )
          )
          .returning({ id: platform_integrations.id });
        if (bound === undefined) {
          throw new ForgeGrantTransactionRefusedError(false);
        }
        return 'stored';
      });
    const commitWithRetry = async (): Promise<'stored' | 'already_bound' | 'refused'> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await commit();
        } catch (error) {
          if (error instanceof ForgeGrantTransactionRefusedError) {
            abortedInCommit = error.aborted;
            return 'refused';
          }
          if (attempt === 0 && error instanceof RetryableWorkGrantEnrollmentError) {
            await error.enroll();
            continue;
          }
          throw error;
        }
      }
    };
    const stored = await commitWithRetry();
    if (stored === 'already_bound') {
      mintedGrantId = null;
      return 'enrolled';
    }
    if (stored === 'refused') {
      await abandonMintedGrant();
      return abortedInCommit ? 'aborted' : 'connection_changed';
    }
    // The binding committed: the grant is no longer abandoned. A displaced grant's cached
    // tokens are dropped now that the connection no longer binds it.
    const displaced = readGitLabForgeGrantBinding(snapshot.integration.metadata)?.grant_id;
    if (displaced !== undefined && displaced !== grant.grantId) {
      invalidateGitLabForgeTokenCache(displaced);
    }
    mintedGrantId = null;
    if (skippedProjects.length > 0) {
      partial?.onSkippedProjects?.(skippedProjects);
    }
    return 'enrolled';
  } catch (error) {
    await abandonMintedGrant();
    throw error;
  }
}

class ProjectSetupFailed extends Error {}

function isAbortLikeError(error: unknown): boolean {
  return (
    (error instanceof Error || error instanceof DOMException) &&
    (error.name === 'AbortError' || error.name === 'TimeoutError' || /abort/i.test(error.message))
  );
}

const GITLAB_TOKEN_CACHE_MAX_SIZE = 256;
const GITLAB_TOKEN_CACHE_TTL_MS = 120_000;
const GITLAB_TOKEN_CACHE_EXP_SAFETY_MS = 15_000;

type CachedGitLabForgeToken = { grantId: string; token: string; expiresAt: number };

const gitLabForgeTokenCache = new Map<string, CachedGitLabForgeToken>();
const gitLabForgeTokenMints = new Map<
  string,
  { grantId: string; promise: Promise<Awaited<ReturnType<typeof mintGitForgeToken>>> }
>();
let gitLabForgeTokenCacheEpoch = 0;

function gitLabForgeTokenCacheKey(input: {
  grantId: string;
  scope: string;
  userId: string;
  org: string | null;
  destination: string;
}): string {
  return JSON.stringify([input.grantId, input.scope, input.userId, input.org, input.destination]);
}

function gitLabForgeTokenExpiresAt(token: string, now: number): number {
  const fallback = now + GITLAB_TOKEN_CACHE_TTL_MS;
  try {
    const { exp } = decodeJwt(token);
    if (typeof exp === 'number' && Number.isFinite(exp)) {
      return Math.min(fallback, exp * 1000 - GITLAB_TOKEN_CACHE_EXP_SAFETY_MS);
    }
  } catch {
    // Non-JWT test fixtures fall back to the bounded process-local TTL.
  }
  return fallback;
}

/**
 * Drops cached minted GitLab git-forge tokens. Passing no grant clears every entry; passing a
 * grant drops only tokens minted from it. In-flight mints that started before the invalidation
 * are never written to the cache when they settle.
 */
export function invalidateGitLabForgeTokenCache(grantId?: string): void {
  gitLabForgeTokenCacheEpoch += 1;
  if (grantId === undefined) {
    gitLabForgeTokenCache.clear();
    gitLabForgeTokenMints.clear();
    return;
  }
  for (const [key, entry] of gitLabForgeTokenCache) {
    if (entry.grantId === grantId) gitLabForgeTokenCache.delete(key);
  }
  for (const [key, entry] of gitLabForgeTokenMints) {
    if (entry.grantId === grantId) gitLabForgeTokenMints.delete(key);
  }
}

async function mintGitLabForgeTokenCached(input: {
  grantId: string;
  scope: string;
  userId: string;
  org: string | null;
  destination: string;
}): Promise<Awaited<ReturnType<typeof mintGitForgeToken>>> {
  const key = gitLabForgeTokenCacheKey(input);
  const now = Date.now();
  const cached = gitLabForgeTokenCache.get(key);
  if (cached !== undefined) {
    if (cached.expiresAt > now) {
      gitLabForgeTokenCache.delete(key);
      gitLabForgeTokenCache.set(key, cached);
      return { kind: 'ok', token: cached.token };
    }
    gitLabForgeTokenCache.delete(key);
  }
  const inFlight = gitLabForgeTokenMints.get(key);
  if (inFlight !== undefined) return inFlight.promise;
  const epoch = gitLabForgeTokenCacheEpoch;
  const promise: Promise<Awaited<ReturnType<typeof mintGitForgeToken>>> = (async () => {
    const minted = await mintGitForgeToken(input);
    if (minted.kind === 'ok' && epoch === gitLabForgeTokenCacheEpoch) {
      const expiresAt = gitLabForgeTokenExpiresAt(minted.token, Date.now());
      if (expiresAt > Date.now()) {
        gitLabForgeTokenCache.delete(key);
        while (gitLabForgeTokenCache.size >= GITLAB_TOKEN_CACHE_MAX_SIZE) {
          const oldest = gitLabForgeTokenCache.keys().next().value;
          if (oldest === undefined) break;
          gitLabForgeTokenCache.delete(oldest);
        }
        gitLabForgeTokenCache.set(key, { grantId: input.grantId, token: minted.token, expiresAt });
      }
    }
    return minted;
  })().finally(() => {
    if (gitLabForgeTokenMints.get(key)?.promise === promise) gitLabForgeTokenMints.delete(key);
  });
  gitLabForgeTokenMints.set(key, { grantId: input.grantId, promise });
  return promise;
}

/** The runtime answer of a GitLab project credential gate. */
export type GitLabForgeGrantBearer =
  | { kind: 'token'; token: string; actor: GitLabCredentialActor }
  | { kind: 'unenrolled' }
  | { kind: 'refused' }
  | { kind: 'unavailable' };

export async function gitLabForgeBearer(
  actor: GitLabCredentialActor,
  integrationId: string,
  projectId: string
): Promise<GitLabForgeGrantBearer> {
  const organizationId = actor.organizationId ?? null;
  const projectIdNumber = /^[1-9][0-9]*$/.test(projectId) ? Number(projectId) : Number.NaN;
  if (!Number.isSafeInteger(projectIdNumber)) return { kind: 'refused' } as const;
  const [integration] = await db
    .select({
      account: platform_integrations.platform_account_id,
      metadata: platform_integrations.metadata,
      config: agent_configs.config,
      projectSelected: gitLabReviewProjectSelected(projectIdNumber),
      configId: agent_configs.id,
      configRevision: agent_configs.config_revision,
    })
    .from(platform_integrations)
    .innerJoin(
      agent_configs,
      and(
        organizationId === null
          ? eq(agent_configs.owned_by_user_id, actor.userId)
          : eq(agent_configs.owned_by_organization_id, organizationId),
        eq(agent_configs.platform, 'gitlab'),
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.is_enabled, true)
      )
    )
    .leftJoin(organizations, eq(platform_integrations.owned_by_organization_id, organizations.id))
    .leftJoin(kilocode_users, eq(platform_integrations.owned_by_user_id, kilocode_users.id))
    .where(
      and(
        eq(platform_integrations.id, integrationId),
        eq(platform_integrations.platform, 'gitlab'),
        platformIntegrationHealthSql(),
        organizationId === null
          ? and(
              eq(platform_integrations.owned_by_user_id, actor.userId),
              isNull(platform_integrations.owned_by_organization_id),
              eq(kilocode_users.id, actor.userId),
              isNull(kilocode_users.blocked_at),
              isNull(kilocode_users.blocked_reason)
            )
          : and(
              eq(platform_integrations.owned_by_organization_id, organizationId),
              isNull(platform_integrations.owned_by_user_id),
              eq(organizations.id, organizationId),
              isNull(organizations.deleted_at)
            )
      )
    );
  if (!integration) return { kind: 'refused' } as const;
  if (
    !configAllowsGitLabProject(integration.config, integration.projectSelected, projectIdNumber)
  ) {
    return { kind: 'refused' } as const;
  }
  // A connection that never carried a binding cannot have revoked one, so it keeps the
  // pre-enrolment STS + Ed25519 assertion for the projects its live config authorizes. Any
  // binding value — malformed, mismatched or revoked — stays on the strict UTS answer.
  if (!hasForgeGrantMetadataKey(integration.metadata, GITLAB_FORGE_GRANT_METADATA_KEY)) {
    if (!isUnenrolledGitForgeFallbackEnabled()) {
      return { kind: 'refused' } as const;
    }
    logUnenrolledGitForgeFallback({ platform: 'gitlab', resourceId: integrationId });
    return { kind: 'unenrolled' } as const;
  }
  const binding = readGitLabForgeGrantBinding(integration.metadata);
  if (
    !binding ||
    binding.organization_id !== organizationId ||
    binding.provider_account_id !== integration.account ||
    binding.config_id !== integration.configId ||
    binding.config_revision !== integration.configRevision ||
    !Object.hasOwn(binding.projects, projectId)
  )
    return { kind: 'refused' } as const;
  if (
    binding.subject_user_id !== actor.userId &&
    (organizationId === null ||
      (await getUnblockedBotUserForOrg(organizationId, 'code-review'))?.id !== actor.userId)
  ) {
    return { kind: 'refused' } as const;
  }
  const minted = await mintGitLabForgeTokenCached({
    grantId: binding.grant_id,
    scope: GITLAB_CREDENTIALS_READ_SCOPE,
    userId: binding.subject_user_id,
    org: organizationId,
    destination: GIT_TOKEN_SERVICE_API_URL,
  });
  return minted.kind === 'ok'
    ? ({
        kind: 'token',
        token: minted.token,
        actor: {
          userId: binding.subject_user_id,
          ...(organizationId === null ? {} : { organizationId }),
        },
      } as const)
    : minted;
}
