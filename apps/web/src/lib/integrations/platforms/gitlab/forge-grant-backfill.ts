import 'server-only';

import { and, asc, eq, gt, isNotNull, isNull, or, sql } from 'drizzle-orm';
import {
  agent_configs,
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
} from '@kilocode/db/schema';
import {
  GITLAB_CREDENTIALS_READ_SCOPE,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
  WorkflowGrantMigrateGitForgeResponseSchema,
  WorkflowGrantMigrateGitForgeRevokeResponseSchema,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { GITLAB_FORGE_GRANT_METADATA_KEY } from '@kilocode/worker-utils/gitlab-credential';
import type { AgentConfigOwner } from '@/lib/agent-config/db/agent-configs';
import { enrollSelectedGitLabProjects } from '../../gitlab-service';
import { gitForgeUtsConnection, type GitForgeGrantCreation } from '../git-forge-grants';
import { GitLabAuthenticationError, GitLabProjectAccessTokenPermissionError } from './adapter';
import { configSelectedGitLabProjectIds } from './forge-grant';

const UTS_REQUEST_TIMEOUT_MS = 8_000;
const BATCH_SIZE = 20;
const MAX_SCANNED_PER_TICK = 50;
const MAX_ENROLLED_PER_TICK = 20;

export type GitLabForgeGrantBackfillSummary = {
  enabled: boolean;
  scanned: number;
  enrolled: number;
  skipped: number;
  unavailable: number;
};

/**
 * Whether the scheduled server-side GitLab `git-forge` grant backfill is enabled. Default off:
 * nothing scans or calls UTS until `UTS_GITLAB_FORGE_GRANT_BACKFILL=on`.
 */
export function isGitLabForgeGrantBackfillEnabled(): boolean {
  return process.env.UTS_GITLAB_FORGE_GRANT_BACKFILL === 'on';
}

/** Deterministic per-connection idempotency key so replays derive the same migration grant id. */
export function gitlabForgeGrantMigrationIdempotencyKey(
  integrationId: string,
  authorizedAt: string
): string {
  return `gitlab-backfill:${integrationId}:${authorizedAt}`;
}

function normalizeIsoDatetime(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function responseErrorCode(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
  return typeof body.error === 'string' ? body.error : undefined;
}

/**
 * Mints one audited `git-forge` migration grant for a pre-cutover GitLab connection via
 * `POST /internal/workflow-grants/migrate-git-forge`.
 */
export async function migrateGitLabForgeGrant(input: {
  userId: string;
  org?: string;
  authorizedAt: string;
  idempotencyKey: string;
  scopes?: readonly string[];
  signal?: AbortSignal;
}): Promise<GitForgeGrantCreation> {
  const scopes = input.scopes ?? [GITLAB_CREDENTIALS_READ_SCOPE];
  if (scopes.length !== 1 || scopes[0] !== GITLAB_CREDENTIALS_READ_SCOPE) {
    return { kind: 'denied' };
  }
  const connection = await gitForgeUtsConnection();
  if (connection === null) return { kind: 'unavailable' };

  const timeoutSignal = AbortSignal.timeout(UTS_REQUEST_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;

  let response: Response;
  try {
    const sts = await stsServiceTokenFrom(connection.sts, {
      audience: 'uts',
      scope: UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
    });
    response = await fetch(new URL(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH, connection.issuer), {
      method: 'POST',
      headers: { Authorization: `Bearer ${sts}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: input.userId,
        scopes: [GITLAB_CREDENTIALS_READ_SCOPE],
        ...(input.org === undefined ? {} : { org: input.org }),
        authorized_at: input.authorizedAt,
        idempotency_key: input.idempotencyKey,
      }),
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
  } catch {
    return { kind: 'unavailable' };
  }

  const body: unknown = await response.json().catch(() => null);
  if (response.status === 201) {
    const answer = WorkflowGrantMigrateGitForgeResponseSchema.safeParse(body);
    return answer.success
      ? { kind: 'created', grantId: answer.data.grant_id }
      : { kind: 'unavailable' };
  }

  const error = responseErrorCode(body);
  if (response.status === 403) {
    if (error === 'subject_revoked') return { kind: 'subject_revoked' };
    if (error === 'org_denied' || error === 'sso_required') return { kind: 'denied' };
    return { kind: 'unavailable' };
  }
  if (response.status === 404) {
    if (error === 'subject_not_found') return { kind: 'denied', reason: 'subject_not_found' };
    return { kind: 'unavailable' };
  }
  if (response.status === 400) {
    return { kind: 'denied' };
  }
  return { kind: 'unavailable' };
}

/**
 * Retires a migration grant minted during backfill that could not be bound to the integration.
 * Uses an independent timeout signal so an expired batch deadline does not cancel retirement.
 */
export async function revokeMigratedGitLabForgeGrant(input: {
  grantId: string;
  userId: string;
  integrationId: string;
}): Promise<boolean> {
  const connection = await gitForgeUtsConnection();
  if (connection === null) {
    logExceptInTest(
      JSON.stringify({
        event: 'gitlab_forge_grant_backfill.revoke_unavailable',
        integrationId: input.integrationId,
      })
    );
    return false;
  }

  let response: Response;
  try {
    const sts = await stsServiceTokenFrom(connection.sts, {
      audience: 'uts',
      scope: UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
    });
    response = await fetch(
      new URL(UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH, connection.issuer),
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${sts}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_id: input.grantId,
          user_id: input.userId,
        }),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(UTS_REQUEST_TIMEOUT_MS),
      }
    );
  } catch {
    logExceptInTest(
      JSON.stringify({
        event: 'gitlab_forge_grant_backfill.revoke_failed',
        integrationId: input.integrationId,
        reason: 'network_error',
      })
    );
    return false;
  }

  if (response.status === 200) {
    const body: unknown = await response.json().catch(() => null);
    if (WorkflowGrantMigrateGitForgeRevokeResponseSchema.safeParse(body).success) {
      return true;
    }
  }

  logExceptInTest(
    JSON.stringify({
      event: 'gitlab_forge_grant_backfill.revoke_failed',
      integrationId: input.integrationId,
      status: response.status,
    })
  );
  return false;
}

type PrimaryCredentialSnapshot = {
  credentialTable: 'pat' | 'oauth';
  credentialId: string;
  credentialVersion: number;
  authorizedByUserId: string | null;
  authorizedAt: string | null;
};

async function readPrimaryCredentialSnapshot(
  integrationId: string,
  integrationType: string | null
): Promise<PrimaryCredentialSnapshot | null> {
  if (integrationType !== 'pat') {
    const [oauth] = await db
      .select({
        id: platform_oauth_credentials.id,
        version: platform_oauth_credentials.credential_version,
        authorizedByUserId: platform_oauth_credentials.authorized_by_user_id,
        createdAt: platform_oauth_credentials.created_at,
      })
      .from(platform_oauth_credentials)
      .where(
        and(
          eq(platform_oauth_credentials.platform_integration_id, integrationId),
          isNull(platform_oauth_credentials.revoked_at)
        )
      )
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

  const [pat] = await db
    .select({
      id: platform_access_token_credentials.id,
      version: platform_access_token_credentials.credential_version,
      authorizedByUserId: platform_access_token_credentials.authorized_by_user_id,
      providerVerifiedAt: platform_access_token_credentials.provider_verified_at,
      createdAt: platform_access_token_credentials.created_at,
    })
    .from(platform_access_token_credentials)
    .where(
      and(
        eq(platform_access_token_credentials.platform_integration_id, integrationId),
        isNull(platform_access_token_credentials.provider_resource_id),
        eq(platform_access_token_credentials.provider_credential_type, 'personal_access_token')
      )
    )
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

/**
 * Bounded, time-budgeted backfill of pre-cutover GitLab integrations that have an enabled
 * code-review config and lack the `uts_forge_grant` metadata key. Tombstoned connections
 * (`uts_forge_grant: null`) are never selected or modified.
 */
export async function backfillGitLabForgeGrants(
  deadlineMs: number
): Promise<GitLabForgeGrantBackfillSummary> {
  if (!isGitLabForgeGrantBackfillEnabled()) {
    return { enabled: false, scanned: 0, enrolled: 0, skipped: 0, unavailable: 0 };
  }

  const summary: GitLabForgeGrantBackfillSummary = {
    enabled: true,
    scanned: 0,
    enrolled: 0,
    skipped: 0,
    unavailable: 0,
  };
  if (Date.now() >= deadlineMs) return summary;

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error('GitLab forge grant backfill deadline exceeded')),
    Math.max(1, deadlineMs - Date.now())
  );
  timeout.unref?.();

  try {
    let lastIntegrationId: string | null = null;

    while (
      Date.now() < deadlineMs &&
      !controller.signal.aborted &&
      summary.scanned < MAX_SCANNED_PER_TICK &&
      summary.enrolled < MAX_ENROLLED_PER_TICK
    ) {
      const limit = Math.min(BATCH_SIZE, MAX_SCANNED_PER_TICK - summary.scanned);
      const candidates = await db
        .select({
          integrationId: platform_integrations.id,
          integrationType: platform_integrations.integration_type,
          ownedByUserId: platform_integrations.owned_by_user_id,
          ownedByOrganizationId: platform_integrations.owned_by_organization_id,
          createdByUserId: platform_integrations.created_by_user_id,
          config: agent_configs.config,
        })
        .from(platform_integrations)
        .innerJoin(
          agent_configs,
          and(
            eq(agent_configs.platform, 'gitlab'),
            eq(agent_configs.agent_type, 'code_review'),
            eq(agent_configs.is_enabled, true),
            or(
              and(
                isNotNull(platform_integrations.owned_by_organization_id),
                isNull(platform_integrations.owned_by_user_id),
                eq(
                  agent_configs.owned_by_organization_id,
                  platform_integrations.owned_by_organization_id
                )
              ),
              and(
                isNotNull(platform_integrations.owned_by_user_id),
                isNull(platform_integrations.owned_by_organization_id),
                eq(agent_configs.owned_by_user_id, platform_integrations.owned_by_user_id)
              )
            )
          )
        )
        .where(
          and(
            eq(platform_integrations.platform, 'gitlab'),
            eq(platform_integrations.integration_status, 'active'),
            isNull(platform_integrations.suspended_at),
            isNotNull(platform_integrations.platform_account_id),
            sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${GITLAB_FORGE_GRANT_METADATA_KEY})`,
            lastIntegrationId === null ? undefined : gt(platform_integrations.id, lastIntegrationId)
          )
        )
        .orderBy(asc(platform_integrations.id))
        .limit(limit);

      if (candidates.length === 0) break;

      for (const candidate of candidates) {
        if (
          Date.now() >= deadlineMs ||
          controller.signal.aborted ||
          summary.scanned >= MAX_SCANNED_PER_TICK ||
          summary.enrolled >= MAX_ENROLLED_PER_TICK
        ) {
          break;
        }
        lastIntegrationId = candidate.integrationId;
        summary.scanned += 1;

        let owner: AgentConfigOwner;
        if (candidate.ownedByOrganizationId !== null && candidate.ownedByUserId === null) {
          owner = { type: 'org', id: candidate.ownedByOrganizationId };
        } else if (candidate.ownedByUserId !== null && candidate.ownedByOrganizationId === null) {
          owner = { type: 'user', id: candidate.ownedByUserId };
        } else {
          summary.skipped += 1;
          continue;
        }

        if (configSelectedGitLabProjectIds(candidate.config).length === 0) {
          summary.skipped += 1;
          continue;
        }

        const primary = await readPrimaryCredentialSnapshot(
          candidate.integrationId,
          candidate.integrationType
        );
        if (primary === null) {
          summary.skipped += 1;
          continue;
        }

        let userId: string | null;
        if (owner.type === 'user') {
          if (primary.authorizedByUserId !== null && primary.authorizedByUserId !== owner.id) {
            summary.skipped += 1;
            continue;
          }
          userId = owner.id;
        } else {
          userId = primary.authorizedByUserId ?? candidate.createdByUserId;
        }
        if (!userId) {
          summary.skipped += 1;
          continue;
        }

        const authorizedAt = normalizeIsoDatetime(primary.authorizedAt);
        if (authorizedAt === null) {
          summary.skipped += 1;
          continue;
        }

        const idempotencyKey = gitlabForgeGrantMigrationIdempotencyKey(
          candidate.integrationId,
          authorizedAt
        );
        const subjectUserId = userId;

        try {
          const outcome = await enrollSelectedGitLabProjects(
            owner,
            subjectUserId,
            undefined,
            undefined,
            request =>
              migrateGitLabForgeGrant({
                userId: subjectUserId,
                scopes: request.scopes,
                ...(request.org === undefined ? {} : { org: request.org }),
                authorizedAt,
                idempotencyKey,
                signal: controller.signal,
              }),
            {
              expectedConnection: {
                integrationId: candidate.integrationId,
                credentialTable: primary.credentialTable,
                credentialId: primary.credentialId,
                credentialVersion: primary.credentialVersion,
                allowTombstone: false,
              },
              signal: controller.signal,
              throwOnEnrollmentFailure: false,
              onAbandonedGrant: async grantId => {
                await revokeMigratedGitLabForgeGrant({
                  grantId,
                  userId: subjectUserId,
                  integrationId: candidate.integrationId,
                });
              },
            }
          );

          if (outcome === 'enrolled') {
            summary.enrolled += 1;
          } else if (outcome === 'unavailable' || outcome === 'aborted') {
            summary.unavailable += 1;
          } else {
            summary.skipped += 1;
          }
        } catch (error) {
          if (
            error instanceof GitLabAuthenticationError ||
            error instanceof GitLabProjectAccessTokenPermissionError
          ) {
            summary.skipped += 1;
          } else {
            summary.unavailable += 1;
          }
          logExceptInTest(
            JSON.stringify({
              event: 'gitlab_forge_grant_backfill.enrollment_failed',
              integrationId: candidate.integrationId,
              errorName: error instanceof Error ? error.name : 'UnknownError',
            })
          );
        }
      }

      if (candidates.length < limit) break;
    }
  } finally {
    clearTimeout(timeout);
  }

  return summary;
}
