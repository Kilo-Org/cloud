import { and, eq, exists, sql, type SQL } from 'drizzle-orm';
import type { UtsDb } from '../../db/client';
import { orgSsoPolicies, ssoConnections, ssoDomains } from '../../db/schema';

export function ssoConnection(db: UtsDb, org: SQL, workosOrg: SQL, domain: SQL = sql`NULL::text`) {
  return db
    .select({
      connection: sql<
        string | null
      >`CASE WHEN count(*) = 1 THEN min(${ssoConnections.workosConnectionId}) FILTER (WHERE ${ssoConnections.workosOrganizationId} = ${workosOrg}) END`.as(
        'connection'
      ),
    })
    .from(ssoConnections)
    .innerJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, ssoConnections.orgId))
    .where(
      and(
        sql`${ssoConnections.orgId} = ${org}`,
        eq(ssoConnections.status, 'active'),
        sql`${orgSsoPolicies.enforcement} IN ('required', 'optional')`,
        exists(
          db
            .select({ domain: ssoDomains.domain })
            .from(ssoDomains)
            .where(
              and(
                eq(ssoDomains.orgId, ssoConnections.orgId),
                eq(ssoDomains.status, 'verified'),
                sql`(${domain} IS NULL OR ${ssoDomains.domain} = ${domain})`
              )
            )
        )
      )
    );
}
