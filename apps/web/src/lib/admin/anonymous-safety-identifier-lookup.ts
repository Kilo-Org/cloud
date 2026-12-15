import { isIP } from 'node:net';
import { eq, or } from 'drizzle-orm';
import { anonymous_safety_identifiers as identifiers, http_ip } from '@kilocode/db';
import { db } from '@kilocode/web-shared/lib/drizzle';

export async function lookupAnonymousSafetyIdentifier(value: string) {
  // Keep each search on one side of the join so PostgreSQL can use the lookup indexes.
  const match = isIP(value)
    ? eq(http_ip.http_ip, value)
    : or(
        eq(identifiers.openrouter_upstream_safety_identifier, value),
        eq(identifiers.openrouter_downstream_safety_identifier, value),
        eq(identifiers.vercel_downstream_safety_identifier, value)
      );
  const [row] = await db
    .select({
      ip: http_ip.http_ip,
      openRouterUpstream: identifiers.openrouter_upstream_safety_identifier,
      openRouterDownstream: identifiers.openrouter_downstream_safety_identifier,
      vercelDownstream: identifiers.vercel_downstream_safety_identifier,
    })
    .from(identifiers)
    .innerJoin(http_ip, eq(http_ip.http_ip_id, identifiers.http_ip_id))
    .where(match)
    .limit(1);
  return row ?? null;
}
