import 'server-only';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organizations,
  organization_memberships,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions as versions,
  uts_web_organization_authority_intents,
} from '@kilocode/db/schema';
import {
  AuthorityBootstrapReceiptSchema,
  type AuthorityBootstrapRequest,
  AuthorityEnrollmentCheckpointSchema,
  AuthorityEnrollmentCohortSchema,
  AuthorityImportFinalizationSchema,
  AuthorityMembershipsSchema,
  AuthorityPoliciesSchema,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_AUTHORITY_IMPORT_FINALIZATION_PATH,
  UTS_AUTHORITY_BOOTSTRAP_PATH,
  UTS_AUTHORITY_BOOTSTRAP_SCOPE,
  UTS_AUTHORITY_ENROLLMENT_MAX_AGE_MS,
  UTS_AUTHORITY_ENROLLMENT_PATH,
  UTS_AUTHORITY_SCOPE,
  UTS_ENDPOINTS,
  UTS_INTERNAL_AUDIENCE,
  authorityEvidenceDigest,
  bootstrapReceiptDigest,
} from '@kilocode/uts-contracts';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getLowerDomainFromEmail, normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { lockAndFindConflictingPrimaryMailbox } from '@kilocode/web-shared/lib/mailbox-claim';
import { lockSsoDomainAuthorities } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { webAuthorityHoldEnabled } from './web-authority-hold';
import { enqueueUtsAccountImport } from './account-import-outbox';

export type EnrollmentKind = 'bootstrap' | 'checkpoint';
type Evidence = Pick<
  AuthorityBootstrapRequest,
  'sourceVersion' | 'mailboxDomain' | 'memberships' | 'policies'
> & { email: string };
type EnrollOptions = {
  epoch: string;
  subject: string;
  kind: EnrollmentKind;
  signal: AbortSignal;
  confirm: (
    request: AuthorityBootstrapRequest,
    kind: EnrollmentKind,
    signal: AbortSignal
  ) => Promise<boolean | (() => Promise<boolean>)>;
};

const subjectVersion = (subject: string) =>
  and(eq(versions.stream, 'user'), eq(versions.subject, subject));

async function readMailbox(tx: DrizzleTransaction, subject: string, lock: boolean) {
  const query = tx
    .select({
      email: kilocode_users.google_user_email,
      blockedAt: kilocode_users.blocked_at,
      blockedReason: kilocode_users.blocked_reason,
      deletion: kilocode_users.account_deletion_requested_at,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, subject));
  const [row] = await (lock ? query.for('update') : query);
  return row && !row.blockedAt && !row.blockedReason && !row.deletion ? row.email : null;
}

async function captureAuthority(tx: DrizzleTransaction, subject: string): Promise<Evidence | null> {
  const email = await readMailbox(tx, subject, false);
  const mailboxDomain = email ? getLowerDomainFromEmail(email) : null;
  if (!email || !mailboxDomain) return null;
  const membershipQuery = tx
    .select({
      organizationId: organization_memberships.organization_id,
      role: organization_memberships.role,
      parent: organizations.parent_organization_id,
      deleted: organizations.deleted_at,
    })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .where(eq(organization_memberships.kilo_user_id, subject))
    .orderBy(organization_memberships.organization_id)
    .limit(65);
  const candidates = await membershipQuery;
  if (candidates.length > 64 || candidates.some(row => row.deleted)) return null;
  const organizationIds = new Set(candidates.map(row => row.organizationId));
  for (const row of candidates) if (row.parent) organizationIds.add(row.parent);
  const domainOwner = await resolveSsoAuthorityForDomain(mailboxDomain, tx);
  if (domainOwner.status === 'misconfigured') return null;
  if (domainOwner.status === 'required' && !organizationIds.has(domainOwner.sourceOrganizationId))
    return null;
  if (organizationIds.size > 64) return null;

  const ids = [...organizationIds].sort();
  const lockedOrganizations =
    ids.length === 0
      ? []
      : await tx
          .select({
            id: organizations.id,
            domain: organizations.sso_domain,
            parent: organizations.parent_organization_id,
            deleted: organizations.deleted_at,
          })
          .from(organizations)
          .where(sql`${organizations.id} = ANY(${sql.param(ids)}::uuid[])`)
          .orderBy(organizations.id)
          .for('update');
  if (
    lockedOrganizations.length !== ids.length ||
    lockedOrganizations.some(row => row.deleted || (row.parent && !organizationIds.has(row.parent)))
  )
    return null;
  await lockSsoDomainAuthorities(tx, [
    mailboxDomain,
    ...lockedOrganizations.map(row => row.domain),
  ]);
  const currentOwner = await resolveSsoAuthorityForDomain(mailboxDomain, tx);
  if (JSON.stringify(currentOwner) !== JSON.stringify(domainOwner)) return null;
  if (await lockAndFindConflictingPrimaryMailbox(tx, email, normalizeEmail(email), subject))
    return null;
  if ((await readMailbox(tx, subject, true)) !== email) return null;
  let [version] = await tx
    .select({ version: versions.source_version, deleted: versions.deleted })
    .from(versions)
    .where(subjectVersion(subject))
    .for('update');
  if (!version) {
    // An untouched legacy account has no version row. Ordinary signup never created one, so
    // establish the same canonical initial value the snapshot falls back to, under this lock.
    const [account] = await tx
      .select({ updatedAt: kilocode_users.updated_at })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, subject));
    if (!account) return null;
    await tx
      .insert(versions)
      .values({
        stream: 'user',
        subject,
        source_version: Math.max(Date.parse(account.updatedAt), 1),
      })
      .onConflictDoNothing();
    [version] = await tx
      .select({ version: versions.source_version, deleted: versions.deleted })
      .from(versions)
      .where(subjectVersion(subject))
      .for('update');
  }
  if (!version || version.deleted) return null;
  const directVersionIds = [...new Set(candidates.map(row => row.organizationId))].sort();
  const orgVersions =
    directVersionIds.length === 0
      ? []
      : await tx
          .select({
            id: versions.subject,
            version: versions.source_version,
            policy: versions.settled_sso,
            held: versions.hold_required,
            provider: versions.workos_organization_id,
          })
          .from(versions)
          .where(
            and(
              eq(versions.stream, 'organization'),
              eq(versions.deleted, false),
              sql`${versions.subject} = ANY(${sql.param(directVersionIds)}::text[])`
            )
          )
          .orderBy(versions.subject)
          .for('update');
  // Parents are locked and hierarchy-checked above, but they are outside the attested roster
  // and need no policy version of their own.
  if (
    orgVersions.length !== directVersionIds.length ||
    orgVersions.some(row => !row.held && row.provider !== null)
  )
    return null;
  const currentMemberships = await membershipQuery;
  if (JSON.stringify(currentMemberships) !== JSON.stringify(candidates)) return null;
  const { rows } = await tx.execute<{ settled: boolean }>(sql`
    SELECT NOT (
      EXISTS (SELECT 1 FROM ${uts_web_authority_outbox} WHERE
        (stream = 'user' AND subject = ${subject}) OR (stream = 'organization' AND subject = ANY(${sql.param(ids)}::text[]))) OR
      EXISTS (SELECT 1 FROM ${uts_web_authority_intents} WHERE subject = ${subject}) OR
      EXISTS (SELECT 1 FROM ${uts_web_organization_authority_intents} WHERE organization_id = ANY(${sql.param(ids)}::uuid[]))
    ) AS settled
  `);
  if (rows[0]?.settled !== true) return null;
  const memberships = AuthorityMembershipsSchema.safeParse(
    currentMemberships.map(row => [row.organizationId, row.role])
  );
  // UTS builds its policy digest from direct active membership organizations only. Parents are
  // locked for the domain-ownership check but are not policy evidence.
  const directIds = new Set(candidates.map(row => row.organizationId));
  const evidenceVersions = orgVersions.filter(row => directIds.has(row.id));
  const policies = AuthorityPoliciesSchema.safeParse(evidenceVersions.map(row => row.policy));
  if (!memberships.success || !policies.success) return null;
  const lockedById = new Map(lockedOrganizations.map(row => [row.id, row]));
  for (const [index, [id, policyVersion, , enforcement, , domains]] of policies.data.entries()) {
    const organization = lockedById.get(id);
    const evidence = evidenceVersions[index];
    if (
      id !== evidence.id ||
      policyVersion !== evidence.version ||
      organization === undefined ||
      (organization.domain === null
        ? enforcement === 'required'
        : enforcement !== 'required' || !domains.includes(organization.domain))
    )
      return null;
  }
  return {
    sourceVersion: version.version,
    mailboxDomain,
    memberships: memberships.data,
    policies: policies.data,
    email,
  };
}

export async function enrollWebAuthority({ epoch, subject, kind, signal, confirm }: EnrollOptions) {
  if (signal.aborted) return false;
  const issuedAt = Date.now();
  const before = await db.transaction(tx => captureAuthority(tx, subject));
  if (!before || (kind === 'bootstrap' && before.memberships.length > 0)) return false;
  const [membershipDigest, policyDigest] = await Promise.all([
    authorityEvidenceDigest(before.memberships),
    authorityEvidenceDigest([before.mailboxDomain, before.policies]),
  ]);
  const expiresAt = issuedAt + UTS_AUTHORITY_ENROLLMENT_MAX_AGE_MS;
  const remaining = expiresAt - Date.now();
  if (remaining <= 0 || signal.aborted) return false;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
  const request: AuthorityBootstrapRequest = {
    sourceVersion: before.sourceVersion,
    mailboxDomain: before.mailboxDomain,
    memberships: before.memberships,
    policies: before.policies,
    epoch,
    subject,
    membershipDigest,
    policyDigest,
    requestId: randomUUID(),
    issuedAt,
    environment: 'production',
  };
  const confirmed = await confirm(request, kind, deadline);
  if (!confirmed || (kind === 'bootstrap' && typeof confirmed !== 'function')) return false;
  const enrolled = await db.transaction(async tx => {
    const current = await captureAuthority(tx, subject);
    if (!current || JSON.stringify(current) !== JSON.stringify(before) || deadline.aborted)
      return false;
    const result = await tx
      .update(versions)
      .set({ hold_required: true, enrolled_epoch: null })
      .where(
        and(
          subjectVersion(subject),
          eq(versions.source_version, before.sourceVersion),
          sql`clock_timestamp() < to_timestamp(${expiresAt}::numeric / 1000)`
        )
      );
    if (result.rowCount !== 1) return false;
    if (current.policies.length > 0) {
      await tx
        .update(versions)
        .set({ hold_required: true })
        .where(
          and(
            eq(versions.stream, 'organization'),
            eq(versions.hold_required, false),
            sql`${versions.subject} = ANY(${sql.param(current.policies.map(policy => policy[0]))}::text[])`
          )
        );
    }
    return true;
  });
  if (!enrolled || kind === 'checkpoint') return enrolled;
  if (typeof confirmed !== 'function' || !(await confirmed())) return false;
  return db.transaction(async tx => {
    if ((await readMailbox(tx, subject, true)) !== before.email) return false;
    const { rowCount } = await tx
      .update(versions)
      .set({ enrolled_epoch: epoch })
      .where(
        and(
          subjectVersion(subject),
          eq(versions.source_version, before.sourceVersion),
          eq(versions.deleted, false)
        )
      );
    if (rowCount !== 1) return false;
    await enqueueUtsAccountImport(subject, tx);
    return true;
  });
}

export function webAuthorityEnrollmentCohort() {
  const raw = process.env.UTS_WEB_AUTHORITY_ENROLLMENT_COHORT;
  if (
    !webAuthorityHoldEnabled() ||
    process.env.UTS_WEB_ORGANIZATION_AUTHORITY_HOLD !== 'on' ||
    process.env.UTS_WEB_AUTHORITY_HEARTBEAT !== 'on' ||
    process.env.UTS_WEB_AUTHORITY_ENROLLMENT !== 'on' ||
    process.env.VERCEL_ENV !== 'production' ||
    process.env.VERCEL_TARGET_ENV !== 'production' ||
    !raw ||
    raw.length > 20_000
  )
    return null;
  try {
    return AuthorityEnrollmentCohortSchema.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
}

export async function confirmWebEnrollment(
  request: AuthorityBootstrapRequest,
  kind: EnrollmentKind,
  signal: AbortSignal
) {
  const { epoch, subject, sourceVersion, membershipDigest, policyDigest } = request;
  const checkpoint = { epoch, subject, sourceVersion, membershipDigest, policyDigest };
  const bootstrap = kind === 'bootstrap';
  try {
    const token = await stsServiceToken('production', {
      audience: UTS_INTERNAL_AUDIENCE,
      scope: bootstrap ? UTS_AUTHORITY_BOOTSTRAP_SCOPE : UTS_AUTHORITY_SCOPE,
    });
    const response = await fetch(
      new URL(
        bootstrap ? UTS_AUTHORITY_BOOTSTRAP_PATH : UTS_AUTHORITY_ENROLLMENT_PATH,
        UTS_ENDPOINTS.production.issuer
      ),
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(bootstrap ? request : checkpoint),
        signal,
        redirect: 'error',
      }
    );
    if (response.status !== 200) {
      await response.body?.cancel();
      return false;
    }
    const body: unknown = await response.json();
    if (!bootstrap) {
      const answer = AuthorityEnrollmentCheckpointSchema.safeParse(body).data;
      return JSON.stringify(answer) === JSON.stringify(checkpoint);
    }
    const answer = AuthorityBootstrapReceiptSchema.safeParse(body).data;
    const expected = {
      ...checkpoint,
      environment: request.environment,
      kind: 'web_authority_bootstrap_v1' as const,
      requestId: request.requestId,
      issuedAt: request.issuedAt,
      expiresAt: request.issuedAt + UTS_AUTHORITY_ENROLLMENT_MAX_AGE_MS,
    };
    if (!answer || Date.now() >= expected.expiresAt) return false;
    const digest = await bootstrapReceiptDigest(expected);
    if (answer.receiptDigest !== digest || (await bootstrapReceiptDigest(answer)) !== digest)
      return false;
    const finalization = {
      epoch,
      subject,
      sourceVersion,
      requestId: answer.requestId,
      receiptDigest: digest,
    };
    return async () => {
      if (signal.aborted) return false;
      try {
        const token = await stsServiceToken('production', {
          audience: UTS_INTERNAL_AUDIENCE,
          scope: UTS_ACCOUNT_IMPORT_SCOPE,
        });
        const response = await fetch(
          new URL(UTS_AUTHORITY_IMPORT_FINALIZATION_PATH, UTS_ENDPOINTS.production.issuer),
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(finalization),
            signal,
            redirect: 'error',
          }
        );
        if (response.status !== 200) {
          await response.body?.cancel();
          return false;
        }
        const confirmed = AuthorityImportFinalizationSchema.safeParse(await response.json()).data;
        return (
          confirmed?.epoch === epoch &&
          confirmed.subject === subject &&
          confirmed.sourceVersion === sourceVersion &&
          confirmed.requestId === answer.requestId &&
          confirmed.receiptDigest === digest
        );
      } catch {
        return false;
      }
    };
  } catch {
    return false;
  }
}
