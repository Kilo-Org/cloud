import 'server-only';
import { and, eq, sql } from 'drizzle-orm';
import {
  organization_memberships,
  organizations,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions as versions,
  uts_web_organization_authority_intents,
} from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

export function webAuthorityAdmissionEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return (
    env.UTS_WEB_AUTHORITY_SCRUB === 'on' &&
    env.UTS_WEB_AUTHORITY_OUTBOX === 'on' &&
    env.UTS_WEB_AUTHORITY_HOLD === 'on' &&
    env.UTS_WEB_ORGANIZATION_AUTHORITY_HOLD === 'on' &&
    env.UTS_WEB_AUTHORITY_HEARTBEAT === 'on'
  );
}
export type AuthorityVersion = {
  version: number;
  deleted: boolean;
  enrolled: boolean;
  pending: boolean;
};

export async function readWebAuthorityAdmission(tx: DrizzleTransaction, ids: readonly string[]) {
  const rows = await tx
    .select({
      subject: versions.subject,
      version: versions.source_version,
      deleted: versions.deleted,
      enrolled: sql<boolean>`${versions.hold_required} AND ${versions.enrolled_epoch} IS NOT NULL`,
      pending: sql<boolean>`
      EXISTS (SELECT 1 FROM ${uts_web_authority_intents} i WHERE i.subject = ${versions.subject}) OR
      EXISTS (SELECT 1 FROM ${uts_web_authority_outbox} q WHERE q.stream = 'user' AND q.subject = ${versions.subject}) OR
      EXISTS (
        SELECT 1 FROM ${organization_memberships} m
        JOIN ${organizations} o ON o.id = m.organization_id
        LEFT JOIN ${organizations} parent ON parent.id = o.parent_organization_id
        WHERE m.kilo_user_id = ${versions.subject} AND (
          o.deleted_at IS NOT NULL OR parent.deleted_at IS NOT NULL OR
          EXISTS (SELECT 1 FROM ${uts_web_organization_authority_intents} i
            WHERE i.organization_id IN (o.id, parent.id)) OR
          EXISTS (SELECT 1 FROM ${uts_web_authority_outbox} q
            WHERE q.stream = 'organization' AND q.subject IN (o.id::text, parent.id::text))
        )
      )`,
    })
    .from(versions)
    .where(
      and(eq(versions.stream, 'user'), sql`${versions.subject} = ANY(${sql.param(ids)}::text[])`)
    );
  return new Map<string, AuthorityVersion>(rows.map(row => [row.subject, row]));
}

export async function holdsMatchImportVersions(
  tx: DrizzleTransaction,
  expected: readonly { subject: string; version: number }[]
): Promise<boolean> {
  const current = await readWebAuthorityAdmission(
    tx,
    expected.map(row => row.subject)
  );
  return expected.every(row => {
    const source = current.get(row.subject);
    return (
      source?.enrolled === true &&
      !source.deleted &&
      !source.pending &&
      source.version === row.version
    );
  });
}
