import 'server-only';
import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  passkey_credentials,
  user_auth_provider,
  uts_auth_import_handoffs as proofHolds,
  uts_mailbox_proof_corrections as proofCorrections,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions as versions,
  uts_web_organization_authority_intents,
} from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
  normalizeEmail,
} from '@kilocode/web-shared/lib/email-address';
import { tryLockSsoDomainAuthorities } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import { resolveSsoAuthoritiesForDomains } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';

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
  held: boolean;
  epoch: string | null;
  pending: boolean;
};

export async function readWebAuthorityAdmission(tx: DrizzleTransaction, ids: readonly string[]) {
  const rows = await tx
    .select({
      subject: versions.subject,
      version: versions.source_version,
      deleted: versions.deleted,
      held: versions.hold_required,
      epoch: sql<
        string | null
      >`CASE WHEN ${versions.hold_required} THEN ${versions.enrolled_epoch} END`,
      pending: sql<boolean>`
      EXISTS (SELECT 1 FROM ${uts_web_authority_intents} i WHERE i.subject = ${versions.subject}) OR
      EXISTS (SELECT 1 FROM ${uts_web_authority_outbox} q WHERE q.stream = 'user' AND q.subject = ${versions.subject})
      `,
    })
    .from(versions)
    .where(
      and(eq(versions.stream, 'user'), sql`${versions.subject} = ANY(${sql.param(ids)}::text[])`)
    );
  return new Map<string, AuthorityVersion>(rows.map(row => [row.subject, row]));
}

export type ImportAuthorityFence = {
  subject: string;
  version: number;
  email: string;
  epoch: string;
  proofFingerprint: string;
  passkeyFingerprint: string;
};

const candidateId = sql<string>`candidate.id`;
const receiptIsUsable = sql`${proofHolds.cancelled} = false and ${proofHolds.receipt_at} is not null`;

export const MAX_IDENTITIES = 32;

export async function readProofFences(tx: DrizzleTransaction, ids: string[]) {
  const correction = tx
    .select({ id: proofCorrections.user_id })
    .from(proofCorrections)
    .where(eq(proofCorrections.user_id, candidateId))
    .limit(1)
    .as('correction');
  const pending = tx
    .select({ id: proofHolds.user_id })
    .from(proofHolds)
    .where(
      and(
        eq(proofHolds.user_id, candidateId),
        receiptIsUsable,
        sql`${proofHolds.hold_until} > now()`
      )
    )
    .limit(1)
    .as('pending');
  const rows = await tx
    .select({
      id: candidateId,
      correction: sql<boolean>`${correction.id} is not null`,
      pending: sql<boolean>`${pending.id} is not null`,
    })
    .from(sql`unnest(${sql.param(ids)}::text[]) as candidate(id)`)
    .leftJoinLateral(correction, sql`true`)
    .leftJoinLateral(pending, sql`true`);
  return new Map(rows.map(row => [row.id, row]));
}

const methodColumns = {
  provider: user_auth_provider.provider,
  provider_account_id: user_auth_provider.provider_account_id,
  email: user_auth_provider.email,
  hosted_domain: user_auth_provider.hosted_domain,
  created_at: user_auth_provider.created_at,
  uts_import_proof: user_auth_provider.uts_import_proof,
};
export type SnapshotMethod = Pick<
  typeof user_auth_provider.$inferSelect,
  keyof typeof methodColumns
>;

export function groupByAccount<Row extends { userId: string }>(rows: Row[]): Map<string, Row[]> {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const group = groups.get(row.userId);
    if (group) group.push(row);
    else groups.set(row.userId, [row]);
  }
  return groups;
}

export async function readMethods(tx: DrizzleTransaction, ids: string[]) {
  const method = tx
    .select(methodColumns)
    .from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, candidateId))
    .limit(MAX_IDENTITIES + 1)
    .as('account_method');
  return groupByAccount(
    await tx
      .select({
        userId: candidateId,
        provider: method.provider,
        provider_account_id: method.provider_account_id,
        email: method.email,
        hosted_domain: method.hosted_domain,
        created_at: method.created_at,
        uts_import_proof: method.uts_import_proof,
        latestReceiptAt: sql<string | null>`(
          select ${proofHolds.receipt_at}::text from ${proofHolds}
          where ${proofHolds.user_id} = ${candidateId}
            and ${proofHolds.receipt_provider} = "account_method"."provider"
            and ${proofHolds.receipt_method} = "account_method"."provider_account_id"
            and ${receiptIsUsable}
          order by ${proofHolds.receipt_at} desc nulls last limit 1
        )`,
      })
      .from(sql`unnest(${sql.param(ids)}::text[]) as candidate(id)`)
      .innerJoinLateral(method, sql`true`)
  );
}

type ProofMethod = SnapshotMethod & { userId: string; latestReceiptAt: string | null };

export function mailboxProofFingerprint(methods: ProofMethod[]): string {
  // Proof changes invalidate the import without advancing the sequence that binds remote holds.
  methods.sort((a, b) => {
    if (a.provider !== b.provider) return a.provider < b.provider ? -1 : 1;
    return a.provider_account_id < b.provider_account_id
      ? -1
      : Number(a.provider_account_id !== b.provider_account_id);
  });
  return createHash('sha256').update(JSON.stringify(methods)).digest('hex');
}

export function passkeyStateFingerprint(
  credentials: readonly { credential_id: string; sign_count: number; backed_up: boolean }[]
): string {
  const state = credentials
    .map(row => [row.credential_id, row.sign_count, row.backed_up])
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(state)).digest('hex');
}

async function readPasskeyStates(tx: DrizzleTransaction, ids: string[]) {
  const rows = await tx
    .select({
      subject: passkey_credentials.kilo_user_id,
      userId: passkey_credentials.kilo_user_id,
      credential_id: passkey_credentials.credential_id,
      sign_count: passkey_credentials.sign_count,
      backed_up: passkey_credentials.backed_up,
    })
    .from(passkey_credentials)
    .where(sql`${passkey_credentials.kilo_user_id} = ANY(${sql.param(ids)}::text[])`)
    .orderBy(passkey_credentials.kilo_user_id, passkey_credentials.credential_id)
    .for('share', { skipLocked: true });
  return groupByAccount(rows);
}

async function lockSettledImportOrganizations(tx: DrizzleTransaction, ids: string[]) {
  const { rows } = await tx.execute<{ id: string; parent: string | null; locked: boolean }>(sql`
    WITH related AS MATERIALIZED (
      SELECT DISTINCT relation.id
      FROM ${organization_memberships} AS membership
      JOIN ${organizations} AS child ON child.id = membership.organization_id
      CROSS JOIN LATERAL (VALUES (child.id), (child.parent_organization_id)) AS relation(id)
      WHERE membership.kilo_user_id = ANY(${sql.param(ids)}::text[]) AND relation.id IS NOT NULL
    ), locked AS MATERIALIZED (
      SELECT org.id, org.parent_organization_id AS parent
      FROM ${organizations} AS org JOIN related USING (id)
      ORDER BY org.id FOR SHARE OF org SKIP LOCKED
    )
    SELECT related.id, locked.parent, locked.id IS NOT NULL AS locked
    FROM related LEFT JOIN locked USING (id)
  `);
  if (rows.length === 0) return true;
  const related = new Set(rows.map(row => row.id));
  if (rows.some(row => !row.locked || (row.parent !== null && !related.has(row.parent))))
    return false;

  const orgIds = sql`${sql.param([...related])}`;
  const {
    rows: [lock],
  } = await tx.execute<{ acquired: boolean }>(sql`
    WITH locked AS MATERIALIZED (
      SELECT subject FROM ${versions}
      WHERE stream = 'organization' AND subject = ANY(${orgIds}::text[])
      ORDER BY subject FOR SHARE SKIP LOCKED
    )
    SELECT NOT EXISTS (
      SELECT subject FROM ${versions} WHERE stream = 'organization' AND subject = ANY(${orgIds}::text[])
      EXCEPT SELECT subject FROM locked
    ) AS acquired
  `);
  if (!lock.acquired) return false;
  const {
    rows: [work],
  } = await tx.execute<{ pending: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM ${uts_web_organization_authority_intents}
      WHERE organization_id = ANY(${orgIds}::uuid[])) OR
      EXISTS (SELECT 1 FROM ${uts_web_authority_outbox}
        WHERE stream = 'organization' AND subject = ANY(${orgIds}::text[])) AS pending
  `);
  return !work.pending;
}

export async function holdsMatchImportVersions(
  tx: DrizzleTransaction,
  expected: readonly ImportAuthorityFence[]
): Promise<boolean> {
  const domains = new Set<string>();
  for (const { email } of expected) {
    const domain = getLowerDomainFromEmail(email);
    if (domain === null) return false;
    domains.add(domain);
  }
  // The canonical mailbox claim lock must come before account rows, like signup. Use
  // nonblocking acquisition and one conflict query: this runs under the dispatch permit, so a
  // busy mailbox must fail the fence instead of stalling every lane.
  const tuples = expected
    .map(row => ({ subject: row.subject, raw: row.email, normalized: normalizeEmail(row.email) }))
    .sort((left, right) =>
      left.normalized < right.normalized ? -1 : left.normalized > right.normalized ? 1 : 0
    );
  const keys = [...new Set(tuples.map(tuple => tuple.normalized))];
  const {
    rows: [locked],
  } = await tx.execute<{ ok: boolean }>(sql`
    SELECT bool_and(pg_try_advisory_xact_lock(hashtextextended('primary-mailbox:' || key, 0))) AS ok
    FROM unnest(${sql.param(keys)}::text[]) AS k(key)
  `);
  if (!locked?.ok) return false;
  const { rows: conflicts } = await tx.execute<{ id: string }>(sql`
    SELECT c.id
    FROM unnest(
      ${sql.param(tuples.map(tuple => tuple.subject))}::text[],
      ${sql.param(tuples.map(tuple => tuple.raw))}::text[],
      ${sql.param(tuples.map(tuple => tuple.normalized))}::text[]
    ) AS t(subject, raw_email, normalized)
    JOIN ${kilocode_users} c
      ON c.id <> t.subject
     AND (
       c.normalized_email = t.normalized OR
       (c.normalized_email IS NULL AND lower(c.google_user_email) = lower(t.raw_email))
     )
    LIMIT 1
  `);
  if (conflicts.length > 0) return false;
  const ids = expected.map(row => row.subject);
  const mailboxes = new Map(
    (
      await tx
        .select({
          id: kilocode_users.id,
          email: kilocode_users.google_user_email,
          blockedAt: kilocode_users.blocked_at,
          blockedReason: kilocode_users.blocked_reason,
          deletion: kilocode_users.account_deletion_requested_at,
        })
        .from(kilocode_users)
        .where(sql`${kilocode_users.id} = ANY(${sql.param(ids)}::text[])`)
        .orderBy(kilocode_users.id)
        .for('update', { skipLocked: true })
    ).map(row => [
      row.id,
      row.blockedAt !== null ||
      row.blockedReason !== null ||
      (row.deletion !== null && Date.now() - Date.parse(row.deletion) < 60 * 60_000)
        ? null
        : getDeliveredEmailAddress(row.email),
    ])
  );
  if (mailboxes.size !== ids.length) return false;
  // Hold writers take the user version row exclusively. Nonblocking share locks avoid both the
  // membership-row inversion and a permit stall; a busy row fails the fence instead.
  const versionsLocked = await tx
    .select({ subject: versions.subject })
    .from(versions)
    .where(
      and(eq(versions.stream, 'user'), sql`${versions.subject} = ANY(${sql.param(ids)}::text[])`)
    )
    .orderBy(versions.subject)
    .for('share', { skipLocked: true });
  if (versionsLocked.length !== ids.length) return false;
  // Membership holds require the user version lock; hierarchy and policy writers lock these
  // related organization rows or versions before the domain check. Never queue behind them.
  if (!(await lockSettledImportOrganizations(tx, ids))) return false;
  if (!(await tryLockSsoDomainAuthorities(tx, domains))) return false;
  const current = await readWebAuthorityAdmission(tx, ids);
  const proofs = await readProofFences(tx, ids);
  const authorities = await resolveSsoAuthoritiesForDomains(domains, tx);
  const methods = await readMethods(tx, ids);
  const passkeys = await readPasskeyStates(tx, ids);
  return expected.every(row => {
    const source = current.get(row.subject);
    const proof = proofs.get(row.subject);
    const domain = getLowerDomainFromEmail(row.email);
    return (
      source?.epoch === row.epoch &&
      !source.deleted &&
      !source.pending &&
      source.version === row.version &&
      mailboxes.get(row.subject) === row.email &&
      proof !== undefined &&
      !proof.pending &&
      !proof.correction &&
      domain !== null &&
      authorities.get(domain)?.status === 'not_required' &&
      mailboxProofFingerprint(methods.get(row.subject) ?? []) === row.proofFingerprint &&
      passkeyStateFingerprint(passkeys.get(row.subject) ?? []) === row.passkeyFingerprint
    );
  });
}

export async function readLockedImportVersions(tx: DrizzleTransaction, ids: string[]) {
  const rows = await tx
    .select({ subject: versions.subject, version: versions.source_version })
    .from(versions)
    .where(
      and(eq(versions.stream, 'user'), sql`${versions.subject} = ANY(${sql.param(ids)}::text[])`)
    )
    .orderBy(versions.subject)
    .for('share');
  return new Map(rows.map(row => [row.subject, row.version]));
}
