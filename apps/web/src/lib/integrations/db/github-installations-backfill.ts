import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizationWorkflowGitHubConnectionSql } from '@kilocode/db';
import { github_app_installations, platform_integrations } from '@kilocode/db/schema';
import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { lockGitHubInstallationIdentity, type DbTransaction } from './github-installations';
import { resolveBuiltInGitHubAppType } from '@kilocode/db/schema-types';

const installationIdPattern = /^[1-9][0-9]*$/;

export type GitHubInstallationBackfillResult = {
  scanned: number;
  canonicalCreated: number;
  linked: number;
  roleAssigned: number;
  skipped: number;
  skippedInvalid: number;
  skippedDeduplicated: number;
  skippedAmbiguous: number;
  skippedUnhealthy: number;
  scanComplete: boolean;
  nextCursor: string | null;
};

export async function backfillGitHubInstallations(
  limit = 100,
  afterId?: string
): Promise<GitHubInstallationBackfillResult> {
  const pageSize = Math.max(1, Math.min(limit, 500));
  const selectedRows = await db
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, 'github'),
        eq(platform_integrations.integration_type, 'app'),
        isNull(platform_integrations.github_installation_id),
        afterId ? gt(platform_integrations.id, afterId) : undefined
      )
    )
    .orderBy(asc(platform_integrations.id))
    .limit(pageSize + 1);
  const scanComplete = selectedRows.length <= pageSize;
  const rows = selectedRows.slice(0, pageSize);
  const result = {
    scanned: rows.length,
    canonicalCreated: 0,
    linked: 0,
    roleAssigned: 0,
    skipped: 0,
    skippedInvalid: 0,
    skippedDeduplicated: 0,
    skippedAmbiguous: 0,
    skippedUnhealthy: 0,
    scanComplete,
    nextCursor: scanComplete ? null : (rows.at(-1)?.id ?? null),
  };
  for (const row of rows) {
    const installationId = row.platform_installation_id;
    if (
      typeof row.metadata === 'object' &&
      row.metadata !== null &&
      'github_dedup' in row.metadata
    ) {
      result.skipped++;
      result.skippedDeduplicated++;
      continue;
    }
    if (
      !installationId ||
      !installationIdPattern.test(installationId) ||
      row.integration_status !== 'active'
    ) {
      result.skipped++;
      result.skippedInvalid++;
      continue;
    }
    const appType = resolveBuiltInGitHubAppType(row.github_app_type);
    if (row.github_disconnected_at || row.suspended_at || row.auth_invalid_at || !appType) {
      result.skipped++;
      result.skippedUnhealthy++;
      continue;
    }
    // One snapshot for the peer set, the link and the role claim, under the identity lock.
    // The wait is bounded like the other writers of this lock: a contended installation fails fast and the operator reruns the command.
    await db.transaction(async (tx: DbTransaction) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
      await tx.execute(sql`SET LOCAL idle_in_transaction_session_timeout = '60s'`);
      await lockGitHubInstallationIdentity(tx, appType, installationId);
      const peers = await tx
        .select({ id: platform_integrations.id })
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.platform, 'github'),
            eq(platform_integrations.integration_type, 'app'),
            eq(platform_integrations.platform_installation_id, installationId),
            eq(platform_integrations.integration_status, 'active'),
            isNull(platform_integrations.github_disconnected_at),
            isNull(platform_integrations.suspended_at),
            isNull(platform_integrations.auth_invalid_at),
            sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? 'github_dedup')`,
            appType === 'standard'
              ? sql`(${platform_integrations.github_app_type} = 'standard' OR ${platform_integrations.github_app_type} IS NULL)`
              : eq(platform_integrations.github_app_type, appType)
          )
        )
        .limit(2);
      if (peers.length !== 1 || peers[0]?.id !== row.id) {
        result.skipped++;
        result.skippedAmbiguous++;
        return;
      }
      const inserted = await tx
        .insert(github_app_installations)
        .values({
          github_app_type: appType,
          installation_id: installationId,
          account_id: row.platform_account_id,
          account_login: row.platform_account_login,
          permissions: row.permissions,
          scopes: row.scopes,
          repository_access: row.repository_access,
          repositories: row.repositories,
          repositories_synced_at: row.repositories_synced_at,
          lifecycle_state: 'active',
          observed_at: row.installed_at,
        })
        .onConflictDoNothing()
        .returning({ id: github_app_installations.id });
      if (inserted.length > 0) result.canonicalCreated++;
      const [canonical] = await tx
        .select({ id: github_app_installations.id })
        .from(github_app_installations)
        .where(
          and(
            eq(github_app_installations.github_app_type, appType),
            eq(github_app_installations.installation_id, installationId)
          )
        )
        .limit(1);
      if (!canonical) return;
      const linked = await tx
        .update(platform_integrations)
        .set({ github_installation_id: canonical.id })
        .where(
          and(
            eq(platform_integrations.id, row.id),
            isNull(platform_integrations.github_installation_id),
            eq(platform_integrations.integration_status, 'active'),
            isNull(platform_integrations.github_disconnected_at),
            isNull(platform_integrations.suspended_at),
            isNull(platform_integrations.auth_invalid_at)
          )
        )
        .returning({ id: platform_integrations.id });
      if (linked.length !== 1) return;
      result.linked++;
      // Linking a legacy row to its canonical installation is the last writer
      // that could leave a real organization installation without a connection
      // role, which the organization Security Agent reads to decide between its
      // setup state and its dashboard. The row is classified by the shared
      // definition once the link exists: its canonical clause reads the linked
      // record, so a link to a suspended, deleted or auth-invalid record keeps
      // the row roleless, and the claim and sibling rules apply unchanged. The
      // pre-link row cannot be classified by that clause, which is why the
      // definition is evaluated after the link instead of inside its SET.
      const [classified] = await tx
        .update(platform_integrations)
        .set({ github_connection_role: 'workflow' })
        .where(and(eq(platform_integrations.id, row.id), organizationWorkflowGitHubConnectionSql()))
        .returning({ role: platform_integrations.github_connection_role });
      if (row.github_connection_role === null && classified?.role === 'workflow') {
        result.roleAssigned++;
      }
    });
  }
  return result;
}

export async function reportGitHubConnectionRoleReconciliation(limit = 100, cursor?: string) {
  return db
    .select({
      integrationId: platform_integrations.id,
      installationId: platform_integrations.platform_installation_id,
      appType: platform_integrations.github_app_type,
      canonicalId: platform_integrations.github_installation_id,
      status: platform_integrations.integration_status,
      disconnectedAt: platform_integrations.github_disconnected_at,
    })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, 'github'),
        isNull(platform_integrations.github_connection_role),
        cursor ? gt(platform_integrations.id, cursor) : undefined
      )
    )
    .orderBy(platform_integrations.id)
    .limit(limit);
}
