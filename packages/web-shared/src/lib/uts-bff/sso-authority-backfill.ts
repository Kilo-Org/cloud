import 'server-only';
import { and, eq, isNotNull, isNull, notExists, sql } from 'drizzle-orm';
import { organizations, uts_web_authority_versions as versions } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  enqueueSsoAuthority,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from './web-authority-outbox';

const BATCH_SIZE = 100;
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

/**
 * Sends UTS the organizations whose required SSO predates Web authority sync. Web enqueues an
 * `sso-organization` event only when an organization's SSO changes, so an organization configured
 * earlier is missing from UTS and its SSO sign-in finds no connection.
 *
 * Each pass enqueues, for at most 100 live root organizations with an `sso_domain` and no
 * organization authority version, the intent `updateSsoDomain` enqueues; the authority drain then
 * reads the WorkOS connections. The first enqueue creates the version row, so later passes skip
 * the organization and a rerun enqueues nothing.
 *
 * An organization without an `sso_domain` (optional SSO) is skipped. UTS starts SSO only from a
 * verified domain, and Web syncs no domain for such an organization, so a sync would not let its
 * members sign in. Its next SSO change syncs it through the existing writers.
 *
 * Off unless `UTS_SSO_AUTHORITY_BACKFILL=on`; returns null when off.
 */
export async function backfillSsoAuthority(): Promise<{ enqueued: number } | null> {
  if (process.env.UTS_SSO_AUTHORITY_BACKFILL !== 'on' || !webAuthorityEnabled()) return null;
  const candidates = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(requiredSso, neverSynced))
    .orderBy(organizations.id)
    .limit(BATCH_SIZE);
  let enqueued = 0;
  for (const { id } of candidates) {
    const queued = await withWebAuthorityWriter(async tx => {
      const [organization] = await tx
        .select({ domain: organizations.sso_domain })
        .from(organizations)
        .where(and(eq(organizations.id, id), requiredSso))
        .for('update');
      if (!organization?.domain) return false;
      // A new statement after the row lock sees a version a concurrent SSO writer committed.
      const [synced] = await tx
        .select({ subject: versions.subject })
        .from(versions)
        .where(and(eq(versions.stream, 'organization'), eq(versions.subject, id.toLowerCase())));
      if (synced) return false;
      await enqueueSsoAuthority(tx, id, {
        actor: SSO_AUTHORITY_BACKFILL_ACTOR,
        domain: organization.domain,
        released: false,
      });
      return true;
    });
    if (queued) enqueued++;
  }
  return { enqueued };
}
