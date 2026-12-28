import { eq, isNull } from 'drizzle-orm';
import {
  SsoDomainSchema,
  UTS_SSO_MAX_CACHED_DOMAINS,
  UTS_SSO_RESOLVE_SCOPE,
  type UtsSsoDomainsResponse,
} from '@kilocode/uts-contracts';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import { organization_sso_domains, organizations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';

/**
 * Returns the deduplicated, sorted list of normalized domains currently claimed by any
 * non-deleted organization in `organization_sso_domains`. UTS caches this tiny read-only set
 * briefly so non-SSO personal grants do not pay a synchronous `/api/internal/uts/sso/resolve`
 * hop, while any domain in this set still resolves live through `/api/internal/uts/sso/resolve`.
 */

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_SSO_RESOLVE_SCOPE, workload: 'uts', caller: 'uts' }];
const retry = { outcome: 'retry' } as const;

export async function POST(request: Request): Promise<Response> {
  const admission = await verifyInternalServiceCall(request, grants, retry);
  if (!admission.ok) return admission.response;

  try {
    const rows = await db
      .select({ domain: organization_sso_domains.domain })
      .from(organization_sso_domains)
      .innerJoin(organizations, eq(organizations.id, organization_sso_domains.organization_id))
      .where(isNull(organizations.deleted_at));

    const domainSet = new Set<string>();
    for (const row of rows) {
      const normalized = normalizeSsoDomain(row.domain);
      if (normalized === null) {
        console.error(
          JSON.stringify({
            event: 'uts.sso_domains.invalid_stored_domain',
          })
        );
        return Response.json(retry, { status: 503, headers });
      }
      const parsed = SsoDomainSchema.safeParse(normalized);
      if (!parsed.success) {
        // `UtsSsoResolveRequestSchema` already requires `SsoDomainSchema`, so no valid UTS
        // domain request can match this row; log and skip rather than disabling the cache.
        console.warn(
          JSON.stringify({
            event: 'uts.sso_domains.unmatchable_stored_domain',
          })
        );
        continue;
      }
      domainSet.add(parsed.data);
    }

    if (domainSet.size > UTS_SSO_MAX_CACHED_DOMAINS) {
      console.error(
        JSON.stringify({
          event: 'uts.sso_domains.limit_exceeded',
          count: domainSet.size,
          limit: UTS_SSO_MAX_CACHED_DOMAINS,
        })
      );
      return Response.json(retry, { status: 503, headers });
    }

    const body: UtsSsoDomainsResponse = {
      outcome: 'ok',
      domains: [...domainSet].sort(),
    };
    return Response.json(body, { status: 200, headers });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'uts.sso_domains.error',
        name: error instanceof Error ? error.name : typeof error,
      })
    );
    return Response.json(retry, { status: 503, headers });
  }
}
