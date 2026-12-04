import 'server-only';
import { and, count, eq, isNotNull, isNull, notExists, sql } from 'drizzle-orm';
import {
  organizations,
  uts_web_authority_outbox as outbox,
  uts_web_authority_versions as versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { WEB_AUTHORITY_BATCH_SIZE, type SsoLookup } from './web-authority-drain';
import {
  enqueueSsoAuthority,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from './web-authority-outbox';

export const SSO_AUTHORITY_BACKFILL_ACTOR = 'system:sso-authority-backfill';

const requiredSso = and(
  isNull(organizations.deleted_at),
  isNull(organizations.parent_organization_id),
  isNotNull(organizations.sso_domain)
);

const neverSynced = notExists(
  db
    .select({ subject: versions.subject })
    .from(versions)
    .where(
      and(eq(versions.stream, 'organization'), eq(versions.subject, sql`${organizations.id}::text`))
    )
);

async function verifiedDomain(lookupSso: SsoLookup, id: string, domain: string) {
  const normalized = domain.toLowerCase();
  try {
    const workos = await lookupSso(id);
    return workos?.verifiedDomains.includes(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

/**
 * Sends UTS the organizations whose required SSO predates Web authority sync. Web enqueues an
 * `sso-organization` event only when an organization's SSO changes, so an organization configured
 * earlier is missing from UTS and its SSO sign-in finds no connection.
 *
 * A candidate is a live root organization with an `sso_domain` and no organization authority
 * version. It is enqueued, with the intent `updateSsoDomain` enqueues, only when its WorkOS
 * organization verifies that domain; the authority drain would retry anything else forever. The
 * rest are counted as `skipped`. Backfill rows waiting in the outbox and this run's lookups
 * together stay within one drain batch, which also bounds the WorkOS calls of a run. Candidates
 * are drawn in random order, so skipped organizations cannot starve the others. The first enqueue
 * creates the version row, so later runs skip the organization.
 *
 * An organization without an `sso_domain` (optional SSO) is not a candidate. UTS starts SSO only
 * from a verified domain, and Web syncs no domain for such an organization, so a sync would not
 * let its members sign in. Its next SSO change syncs it through the existing writers.
 *
 * Off unless `UTS_SSO_AUTHORITY_BACKFILL=on`; returns null when off.
 */
export async function backfillSsoAuthority({
  lookupSso,
}: {
  lookupSso: SsoLookup;
}): Promise<{ pending: number; enqueued: number; skipped: number } | null> {
  if (process.env.UTS_SSO_AUTHORITY_BACKFILL !== 'on' || !webAuthorityEnabled()) return null;
  const [{ pending }] = await db
    .select({ pending: count() })
    .from(outbox)
    .where(
      and(
        eq(outbox.stream, 'organization'),
        isNull(outbox.dead_reason),
        sql`${outbox.body}->>'actor' = ${SSO_AUTHORITY_BACKFILL_ACTOR}`
      )
    );
  const result = { pending, enqueued: 0, skipped: 0 };
  if (pending >= WEB_AUTHORITY_BATCH_SIZE) return result;
  const candidates = await db
    .select({ id: organizations.id, domain: organizations.sso_domain })
    .from(organizations)
    .where(and(requiredSso, neverSynced))
    .orderBy(sql`random()`)
    .limit(WEB_AUTHORITY_BATCH_SIZE - pending);
  for (const candidate of candidates) {
    const domain =
      candidate.domain && (await verifiedDomain(lookupSso, candidate.id, candidate.domain));
    const queued =
      domain &&
      (await withWebAuthorityWriter(async tx => {
        const [organization] = await tx
          .select({ domain: organizations.sso_domain })
          .from(organizations)
          .where(and(eq(organizations.id, candidate.id), requiredSso))
          .for('update');
        if (organization?.domain?.toLowerCase() !== domain) return false;
        // A new statement after the row lock sees a version a concurrent SSO writer committed.
        const [synced] = await tx
          .select({ subject: versions.subject })
          .from(versions)
          .where(
            and(
              eq(versions.stream, 'organization'),
              eq(versions.subject, candidate.id.toLowerCase())
            )
          );
        if (synced) return false;
        await enqueueSsoAuthority(tx, candidate.id, {
          actor: SSO_AUTHORITY_BACKFILL_ACTOR,
          domain,
          released: false,
        });
        return true;
      }));
    if (queued) result.enqueued++;
    else result.skipped++;
  }
  return result;
}
