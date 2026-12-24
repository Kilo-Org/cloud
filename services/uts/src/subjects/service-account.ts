import { type UtsOrgRole, isServiceAccountUserId } from '@kilocode/uts-contracts';
import { and, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { writeAuditEvents } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  oidcTrustPolicies,
  orgBotKeys,
  REVOKING_TOMBSTONE_OPERATIONS,
  revocations,
  subjectTombstones,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
} from '../db/schema';
import { revokeThirdPartyFamilies } from '../grants/end';
import { grantFeedExpiry } from '../revocation/entries';
import { orgMembershipOf, type OrgMembership, type OrgsDirectory } from '../sso-authority/ports';
import { assertMembershipAuthorityFence, orgAuthorityUnavailable } from './selected-sso';

const revokingOperations = sql.raw(
  REVOKING_TOMBSTONE_OPERATIONS.map(operation => `'${operation}'`).join(', ')
);

/** An unblock supersedes an access block, but cannot undo a deletion or reset. */
export function serviceAccountRevokingTombstone(subject: string) {
  return sql<boolean>`exists (
    select 1 from ${subjectTombstones} t
    where t.subject = ${subject}
      and (t.reason = 'account_deleted' or t.operation in (${revokingOperations}))
      and (t.reason is distinct from 'access_block' or not exists (
        select 1 from ${subjectTombstones} u
        where u.subject = t.subject and u.operation = 'unblock'
          and u.source_version > t.source_version
      ))
  )`;
}

/** Call under a shared subject lock, after checking the live membership's version. */
export async function serviceAccountUnblocked(tx: UtsDb, subject: string): Promise<boolean> {
  const { rows } = await tx.execute<{ blocked: boolean }>(sql`
    select (${serviceAccountRevokingTombstone(subject)} or exists (
      select 1 from ${accounts} a where a.id = ${subject} and a.status <> 'active'
    )) as blocked
  `);
  return rows[0]?.blocked !== true;
}

export type ServiceAccountMembership = { subject: string; membership: OrgMembership };

export async function delegatedServiceAccountMembership(
  orgs: OrgsDirectory,
  binding: { orgId: string | null; serviceAccountId?: string | null } | null
): Promise<ServiceAccountMembership | null> {
  const subject = binding?.serviceAccountId;
  if (binding?.orgId == null || subject == null || !isServiceAccountUserId(subject)) return null;
  return { subject, membership: await orgMembershipOf(orgs, subject, binding.orgId) };
}

/** Third-party service-account delegation needs both a current approver and a live subject. */
export async function serviceAccountDelegationAdmitted(
  tx: UtsDb,
  subject: string | null,
  role: UtsOrgRole | null,
  answer: ServiceAccountMembership | null
): Promise<boolean> {
  if (subject === null) return true;
  if ((role !== 'owner' && role !== 'admin') || answer?.subject !== subject) return false;
  const { membership } = answer;
  if (membership.kind === 'unavailable') orgAuthorityUnavailable();
  if (membership.kind !== 'ok') return false;
  await assertMembershipAuthorityFence(tx, subject, membership.authorityVersion);
  return serviceAccountUnblocked(tx, subject);
}

export type RevokedServiceAccountBotKey = { id: string; org: string };

export type RevokedServiceAccountCredentials = {
  revokedKeys: RevokedServiceAccountBotKey[];
  revokedPolicies: { id: string; org: string }[];
  familyFeedIds: string[];
  endedFamilies: { id: string; accountId: string; amr: string[] }[];
  consentIds: string[];
};

export async function revokeServiceAccountBotKeys(
  tx: UtsDb,
  subject: string,
  orgId?: string
): Promise<RevokedServiceAccountBotKey[]> {
  const keys = orgBotKeys;
  const now = sql`now()`;
  return tx
    .update(keys)
    .set({ status: 'revoked', revokedAt: now, revokedBy: subject })
    .where(
      and(
        eq(keys.botUserId, subject),
        orgId === undefined ? undefined : eq(keys.orgId, orgId),
        ne(keys.status, 'revoked')
      )
    )
    .returning({ id: keys.id, org: keys.orgId });
}

export async function writeServiceAccountBotKeyRevocations(
  tx: UtsDb,
  subject: string,
  revokedKeys: RevokedServiceAccountBotKey[],
  reason: string,
  environment: string,
  { publishFeed = true }: { publishFeed?: boolean } = {}
) {
  if (revokedKeys.length === 0) return;
  const now = sql`now()`;
  await writeAuditEvents(
    tx,
    revokedKeys.map(({ id, org }) => ({
      environment,
      classUid: 6003,
      activityId: 4,
      outcome: 'success' as const,
      accountId: subject,
      actor: { kind: 'system' as const, id: 'uts' },
      type: 'ai.kilo.uts.bot_key.revoked',
      attributes: { botKeyId: id, org, reason },
    }))
  );
  if (!publishFeed) return;
  const rows = revokedKeys.map(
    ({ id }) => sql`('bot_key'::uts.revocation_kind, ${id}, ${now} + interval '15 minutes')`
  );
  await tx.execute(sql`
    insert into ${revocations} (kind, subject_id, feed_expires_at)
    values ${sql.join(rows, sql`, `)}
    on conflict (kind, subject_id) do nothing
  `);
}

/** Revokes SA credentials under its exclusive subject lock, even without an accounts row. */
export async function revokeServiceAccountCredentials(
  tx: UtsDb,
  subject: string,
  environment: string,
  reason: NonNullable<typeof thirdPartyGrantFamilies.$inferSelect.revokeReason>,
  orgId?: string
): Promise<RevokedServiceAccountCredentials> {
  const policies = oidcTrustPolicies;
  const consents = thirdPartyConsents;
  const families = thirdPartyGrantFamilies;
  const now = sql`now()`;
  const revokedKeys = await revokeServiceAccountBotKeys(tx, subject, orgId);
  const revokedPolicies = await tx
    .update(policies)
    .set({ status: 'revoked', revokedAt: now, revokedBy: subject })
    .where(
      and(
        eq(policies.botUserId, subject),
        orgId === undefined ? undefined : eq(policies.orgId, orgId),
        eq(policies.status, 'active')
      )
    )
    .returning({ id: policies.id, org: policies.orgId });
  const consentMatch = and(
    eq(consents.serviceAccountId, subject),
    orgId === undefined ? undefined : eq(consents.orgId, orgId),
    eq(consents.status, 'active')
  );
  // Lock matching consents before revoking their families so withdrawal and revocation share one
  // lock order, and end families before updating consent status for the deferred consent guard.
  const familyFeedIds: string[] = [];
  const lockedConsents = await tx
    .select({ id: consents.id })
    .from(consents)
    .where(consentMatch)
    .orderBy(consents.id)
    .for('update');
  const consentIds = lockedConsents.map(row => row.id);
  const bySubject = eq(families.serviceAccountId, subject);
  const familyMatch =
    orgId === undefined ? bySubject : (and(bySubject, eq(families.orgId, orgId)) ?? bySubject);
  const familyFilter =
    consentIds.length === 0
      ? familyMatch
      : (or(familyMatch, inArray(families.consentId, consentIds)) ?? familyMatch);
  const endedFamilies = await revokeThirdPartyFamilies(
    tx,
    familyFilter,
    reason,
    'credential',
    familyFeedIds
  );
  // Issued codes still reference these consent IDs, so withdrawal makes them unusable. The
  // authorization-code delete guard only allows an early delete with the human's own cutoff.
  if (consentIds.length !== 0)
    await tx
      .update(consents)
      .set({ status: 'revoked', revokedAt: now })
      .where(inArray(consents.id, consentIds));

  const common = {
    environment,
    classUid: 6003,
    activityId: 4,
    outcome: 'success',
    accountId: subject,
    actor: { kind: 'system' as const, id: 'uts' },
  };
  await writeServiceAccountBotKeyRevocations(tx, subject, revokedKeys, reason, environment, {
    publishFeed: false,
  });
  await writeAuditEvents(
    tx,
    revokedPolicies.map(({ id, org }) => ({
      ...common,
      type: 'ai.kilo.uts.oidc_policy.revoked',
      attributes: { policyId: id, org, reason },
    }))
  );
  return { revokedKeys, revokedPolicies, familyFeedIds, endedFamilies, consentIds };
}

/** Publish after all credential row locks and audits, so the feed's global lock is held last. */
export async function writeServiceAccountRevocations(
  tx: UtsDb,
  creds: RevokedServiceAccountCredentials
) {
  const rows = [
    ...creds.revokedKeys.map(
      ({ id }) => sql`('bot_key'::uts.revocation_kind, ${id}, now() + interval '15 minutes')`
    ),
    ...creds.revokedPolicies.map(
      ({ id }) => sql`('grant'::uts.revocation_kind, ${id}, ${grantFeedExpiry})`
    ),
    ...creds.familyFeedIds.map(
      id => sql`('third_party_family'::uts.revocation_kind, ${id}, ${grantFeedExpiry})`
    ),
  ];
  if (rows.length === 0) return;
  await tx.execute(sql`
    insert into ${revocations} (kind, subject_id, feed_expires_at)
    values ${sql.join(rows, sql`, `)}
    on conflict (kind, subject_id) do nothing
  `);
}
