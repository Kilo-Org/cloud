import { sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { workSources } from '../db/schema';

export type WorkflowGrantSsoColumns = {
  ssoConnectionId: AnyPgColumn;
  ssoOrganizationId: AnyPgColumn;
};

/**
 * The effective WorkOS connection and organization of a workflow grant: the work source's value
 * when present, otherwise the grant's own binding.
 */
export function effectiveSsoBinding(
  grant: WorkflowGrantSsoColumns,
  workSource: WorkflowGrantSsoColumns = workSources
) {
  return {
    ssoConnectionId: sql<
      string | null
    >`COALESCE(${workSource.ssoConnectionId}, ${grant.ssoConnectionId})`,
    ssoOrganizationId: sql<
      string | null
    >`COALESCE(${workSource.ssoOrganizationId}, ${grant.ssoOrganizationId})`,
  };
}
