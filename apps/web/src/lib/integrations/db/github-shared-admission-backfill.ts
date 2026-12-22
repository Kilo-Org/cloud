import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  GITHUB_SHARED_ADMISSION_ALLOWLIST,
  GITHUB_SHARED_ADMISSION_METADATA_KEY,
  githubSharedAllowlistAdmissionMetadataSql,
} from '@kilocode/db';
import { platform_integrations } from '@kilocode/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';

/**
 * Stamps the stored allowlist admission on existing active organization-only
 * GitHub associations for the given allowlisted organizations. New and
 * reconnected associations write the marker themselves; this backfills rows
 * that predate it while those organizations are still listed in the allowlist.
 */
export async function backfillGitHubSharedAdmissionMarkers(
  organizationIds: readonly string[]
): Promise<{ updated: number }> {
  const ids = [...new Set(organizationIds)];
  if (ids.length === 0) return { updated: 0 };

  const updated = await db
    .update(platform_integrations)
    .set({ metadata: githubSharedAllowlistAdmissionMetadataSql() })
    .where(
      and(
        eq(platform_integrations.platform, PLATFORM.GITHUB),
        eq(platform_integrations.github_connection_role, 'agent_only'),
        eq(platform_integrations.integration_status, INTEGRATION_STATUS.ACTIVE),
        isNull(platform_integrations.github_disconnected_at),
        inArray(platform_integrations.owned_by_organization_id, ids),
        sql`COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ->> ${GITHUB_SHARED_ADMISSION_METADATA_KEY} IS DISTINCT FROM ${GITHUB_SHARED_ADMISSION_ALLOWLIST}`
      )
    )
    .returning({ id: platform_integrations.id });

  return { updated: updated.length };
}
