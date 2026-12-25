import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { verifyInternalServiceCall, type WebStsDeployment } from '@/lib/internal-api-auth';
import { persistUtsSignInProof } from '@/lib/auth/uts-account-import';
import { lookupWorkosConnection } from '@/lib/organizations/workos-authority';
import {
  announceWorkosSettlement,
  createOrUpdateUser,
  releaseWorkosSettlement,
  settleWorkosMethod,
} from '@/lib/user';
import {
  isEmailLocalPartFallback,
  isSearchableDisplayName,
  syncSsoDisplayName,
  validHttpsImageUrl,
} from '@/lib/user/profile-image-url';
import { exactProviderKey } from '@/lib/auth/uts-signin-identity';
import {
  hasUntrustedMailboxProof,
  mailboxEnrollment,
  type MailboxHandoffReceipt,
} from '@/lib/user/verified-address';
import {
  deletionFenceVerdict,
  precomputeDeletionEmailHmac,
} from '@/lib/user/deletion-queue/deletion-identity-fence';
import { settleMirror, ssoRequiredForEmail } from '@/lib/auth/uts-signin-settle';
import {
  kilocode_users as users,
  organization_membership_removals,
  organization_memberships,
  organization_sso_domains,
  organizations,
  passkey_credentials as passkeys,
  user_auth_provider as methods,
  user_deletion_requests,
  uts_auth_import_handoffs,
  uts_mailbox_proof_corrections,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import {
  UTS_PROVIDER_CLIENT_HEADER,
  UTS_MAILBOX_RECOVERY_HEADER,
  UTS_SIGN_IN_RESOLVE_CAPABILITY_BOUND_MAILBOX_RECOVERY,
  UTS_SIGN_IN_RESOLVE_CAPABILITY_OAUTH_STEP_UP,
  UtsMailboxRecoveryClaimsSchema,
  UtsMailboxRecoveryHeaderSchema,
  UtsOAuthProviderSchema,
  UTS_PROVIDER_OBSERVED_AT_HEADER,
  UTS_SIGN_IN_RESOLVE_CAPABILITIES_HEADER,
  UTS_SIGN_IN_RESOLVE_CAPABILITY_MAILBOX_UNVERIFIED,
  UTS_SIGN_IN_RESOLVE_SCOPE,
  UtsSignInResolveRequestSchema,
  type UtsOAuthProvider,
  type UtsSignInResolveRequest,
  type UtsSignInResolveResponse,
} from '@kilocode/uts-contracts';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
  normalizeEmail,
} from '@kilocode/web-shared/lib/email-address';
import {
  addSsoUserToOrganization,
  hasPendingWorkosRestorationInvite,
  lockOrganizationMembershipMutation,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { lockOrganizationGroupPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies.server';
import {
  ASCII_SSO_DOMAIN,
  domainAuthorityFromClaims,
  resolveSsoAuthorityForDomain,
  type SsoAuthorityRow,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { lockSsoDomainAuthorities } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import {
  ACTIVE_DELETION_REQUEST_STATUSES,
  hasPendingDeletionRequest,
  isBlockedAccount,
} from '@kilocode/web-shared/lib/user/account-status';
import {
  hasNonAsciiCodePoint,
  normalizeSsoDomain,
} from '@kilocode/app-shared/organizations/sso-domain';
import { normalizeDeletionEmail } from '@/lib/user/deletion-queue/deletion-intake';
import { ssoClaimsJsonAgg } from '@kilocode/web-shared/lib/uts-bff/user-sso-authority';
import { isBlockedTLD } from '@kilocode/web-shared/lib/user/domain-gates';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete-reasons';
import {
  getWebCopyRpId,
  webAccountCopyEnabled,
} from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import { webMirrorAccountOperator } from '@kilocode/web-shared/lib/uts-bff/account-operator';
import {
  MAILBOX_OBSERVATION_WINDOW_MS,
  utsAuthMethodObservationSchema,
  utsAuthMethodProofSchema,
  WORKOS_PROOF_ISSUER,
  type UtsAuthMethodProof,
} from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';
import { hasPendingWebAuthorityEffectsSql } from '@kilocode/web-shared/lib/uts-bff/account-import-outbox';
import { loadWebAccountMirror } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { createUtsImportContinuityReader } from '@kilocode/web-shared/lib/uts-bff/account-import-provider-registration';
import {
  advanceUserAuthorityVersion,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_SIGN_IN_RESOLVE_SCOPE, workload: 'uts', caller: 'uts' }];
const MAX_SIGN_IN_RESOLVE_BODY_BYTES = 32 * 1024;
const missing = { outcome: 'missing' } as const;
const refused = { outcome: 'refused' } as const;
const retry = { outcome: 'retry' } as const;
const emailInUse = { outcome: 'email_in_use' } as const;
const ssoRequired = { outcome: 'sso_required' } as const;
const mailboxUnverified = { outcome: 'mailbox_unverified' } as const;

/**
 * The answer carries `mailbox_unverified` only to a caller that names it. A Worker deployed before
 * the answer existed would parse it as invalid and answer a retry, so an older caller keeps the
 * refusal it knows.
 */
const RESOLVE_CAPABILITIES_HEADER = UTS_SIGN_IN_RESOLVE_CAPABILITIES_HEADER;
const MAILBOX_UNVERIFIED_CAPABILITY = UTS_SIGN_IN_RESOLVE_CAPABILITY_MAILBOX_UNVERIFIED;
/** The OAuth client UTS authenticated the provider sign-in with, for the proof it may record. */
const PROVIDER_CLIENT_HEADER = UTS_PROVIDER_CLIENT_HEADER;
/** When UTS's provider exchange completed: the proof records that instant, not Web's lock time. */
const PROVIDER_OBSERVED_AT_HEADER = UTS_PROVIDER_OBSERVED_AT_HEADER;

/**
 * The instant UTS's provider exchange completed, from its header. A value more than a minute ahead
 * or ten minutes old cannot order a receipt window, so the resolve records nothing instead.
 */
function observedAtOf(value: string | null): string | undefined {
  if (value === null) return undefined;
  const parsed = Date.parse(value);
  const now = Date.now();
  if (!Number.isFinite(parsed) || parsed > now + 60_000 || parsed < now - 600_000) return undefined;
  return new Date(parsed).toISOString();
}

function primaryMailboxIndex(email: string) {
  return or(
    eq(sql`lower(${users.google_user_email})`, email),
    eq(users.normalized_email, normalizeEmail(email))
  );
}

function mailboxOwnerRefusal(owner: {
  id: string;
  is_bot: boolean;
  blocked_at: string | null;
  blocked_reason: string | null;
  account_deletion_requested_at: string | null;
}) {
  // `webCopySubject`'s rule: a bot or a UTS/demo subject never takes the mailbox.
  if (
    owner.is_bot ||
    owner.id.startsWith('uts_') ||
    owner.id.startsWith('sales-demo-member-') ||
    isGoneOrDeletingBlockedReason(owner.blocked_reason)
  )
    return 'account_ineligible';
  if (isBlockedAccount(owner)) return 'account_blocked';
  if (hasPendingDeletionRequest(owner)) return 'deletion_requested';
  return null;
}

const signInMethodColumns = {
  provider: true,
  email: true,
  hosted_domain: true,
  provider_account_id: true,
  uts_import_proof: true,
} as const;

async function readMailboxEnrollState(
  executor: DrizzleConnection,
  accountId: string,
  email: string
) {
  const { rows } = await executor.execute<{
    auth_deleted: boolean | null;
    auth_mailbox_unconfirmed: boolean | null;
    auth_hold_required: boolean | null;
    pending_authority: boolean;
    correction_pending: boolean;
    handoff_hold: boolean;
    handoff_receipts: MailboxHandoffReceipt[] | null;
    existing_method: { kilo_user_id: string; email: string } | null;
  }>(sql`
    SELECT
      v.deleted AS auth_deleted,
      v.mailbox_unconfirmed AS auth_mailbox_unconfirmed,
      v.hold_required AS auth_hold_required,
      ${hasPendingWebAuthorityEffectsSql(accountId)} AS pending_authority,
      EXISTS (
        SELECT 1 FROM ${uts_mailbox_proof_corrections}
        WHERE ${uts_mailbox_proof_corrections.user_id} = ${accountId}
      ) AS correction_pending,
      EXISTS (
        SELECT 1 FROM ${uts_auth_import_handoffs}
        WHERE ${uts_auth_import_handoffs.user_id} = ${accountId}
          AND ${uts_auth_import_handoffs.cancelled} = false
          AND ${uts_auth_import_handoffs.hold_until} > now()
      ) AS handoff_hold,
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'provider', ${uts_auth_import_handoffs.receipt_provider},
          'providerAccountId', ${uts_auth_import_handoffs.receipt_method},
          'receiptAt', cast(${uts_auth_import_handoffs.receipt_at} as text)
        ))
        FROM ${uts_auth_import_handoffs}
        WHERE ${uts_auth_import_handoffs.user_id} = ${accountId}
          AND ${uts_auth_import_handoffs.cancelled} = false
          AND ${uts_auth_import_handoffs.receipt_at} IS NOT NULL
      ), '[]'::jsonb) AS handoff_receipts,
      (
        SELECT jsonb_build_object(
          'kilo_user_id', ${methods.kilo_user_id},
          'email', ${methods.email}
        )
        FROM ${methods}
        WHERE ${methods.provider} = 'email'
          AND ${methods.provider_account_id} = ${email}
        LIMIT 1
      ) AS existing_method
    FROM (SELECT 1) AS anchor
    LEFT JOIN ${uts_web_authority_versions} v
      ON v.stream = 'user'
      AND v.subject = ${accountId}
  `);
  return rows[0];
}

/**
 * The answer to a provider sign-in whose verified address is another account's primary mailbox.
 * Only a caller that names the step-up capability learns which providers that account signs in
 * with, and only after every fence an email enrollment of the same mailbox would pass.
 */
async function collisionOutcome(emailHint: string, stepUp: boolean, servingProduction: boolean) {
  const email = getDeliveredEmailAddress(emailHint);
  const candidates = await db
    .select({
      id: users.id,
      google_user_email: users.google_user_email,
      is_bot: users.is_bot,
      blocked_at: users.blocked_at,
      blocked_reason: users.blocked_reason,
      account_deletion_requested_at: users.account_deletion_requested_at,
    })
    .from(users)
    .where(primaryMailboxIndex(email))
    .orderBy(users.id)
    .limit(2);
  if (candidates.length === 0) return missing;
  const [owner] = candidates;
  if (await ssoRequiredForEmail(owner.google_user_email)) return ssoRequired;
  if (!stepUp) {
    if (candidates.length !== 1 || getDeliveredEmailAddress(owner.google_user_email) !== email)
      return emailInUse;
    const [state, signInMethods] = await Promise.all([
      readMailboxEnrollState(db, owner.id, email),
      db.query.user_auth_provider.findMany({
        where: eq(methods.kilo_user_id, owner.id),
        columns: signInMethodColumns,
      }),
    ]);
    if (
      state?.auth_deleted ||
      state?.auth_mailbox_unconfirmed ||
      state?.auth_hold_required ||
      state?.correction_pending
    )
      return enrollmentRefused('mailbox_quarantined');
    if (state?.pending_authority || state?.handoff_hold) return retry;
    const handoffReceipts = state?.handoff_receipts ?? [];
    const enrollment = mailboxEnrollment(email, signInMethods, {
      servingProduction,
      handoffReceipts,
    });
    const options = { servingProduction, handoffReceipts };
    if (enrollment.kind === 'step_up' && hasUntrustedMailboxProof(email, signInMethods, options))
      return enrollmentRefused('mailbox_quarantined');
    return emailInUse;
  }
  if (candidates.length !== 1 || getDeliveredEmailAddress(owner.google_user_email) !== email)
    return enrollmentRefused('mailbox_ambiguous');
  const ownerRefusal = mailboxOwnerRefusal(owner);
  if (ownerRefusal) return enrollmentRefused(ownerRefusal);
  const [reserved, precomputedHmac] = await Promise.all([
    webMirrorAccountOperator()?.emailReserved(owner.id, email),
    precomputeDeletionEmailHmac(owner.google_user_email),
  ]);
  if (reserved !== false) return reserved ? enrollmentRefused('mailbox_reserved') : retry;
  const deletion = await deletionFenceVerdict({
    email: owner.google_user_email,
    userId: owner.id,
    executor: db,
    precomputed: precomputedHmac,
  });
  if (deletion === 'unavailable') return retry;
  if (deletion === 'active') return enrollmentRefused('deletion_requested');
  const enrollState = await readMailboxEnrollState(db, owner.id, email);
  const handoffReceipts = enrollState?.handoff_receipts ?? [];
  if (enrollState?.auth_deleted || enrollState?.auth_mailbox_unconfirmed)
    return enrollmentRefused('mailbox_quarantined');
  if (enrollState?.pending_authority) return retry;
  const domain = getLowerDomainFromEmail(email);
  if (enrollState?.correction_pending) return enrollmentRefused('mailbox_quarantined');
  if (!domain || (await resolveSsoAuthorityForDomain(domain)).status !== 'not_required')
    return enrollmentRefused('sso_required');
  const existing = enrollState?.existing_method ?? undefined;
  if (existing)
    return existing.kilo_user_id === owner.id && getDeliveredEmailAddress(existing.email) === email
      ? emailInUse
      : enrollmentRefused('method_conflict');
  if (enrollState?.auth_hold_required) return enrollmentRefused('mailbox_quarantined');
  if (enrollState?.handoff_hold) return retry;
  const signInMethods = await db.query.user_auth_provider.findMany({
    where: eq(methods.kilo_user_id, owner.id),
    columns: signInMethodColumns,
  });
  const enrollment = mailboxEnrollment(email, signInMethods, {
    servingProduction,
    handoffReceipts,
  });
  if (enrollment.kind === 'enrollable') return emailInUse;
  if (enrollment.providers.length === 0) return enrollmentRefused('primary_unverified');
  return { outcome: 'email_in_use', providers: enrollment.providers } as const;
}

async function mailboxWriteFence(
  executor: DrizzleConnection,
  accountId: string
): Promise<'refused' | 'retry' | null> {
  // Single statement replaces 4 serial existence checks (version, correction, intents, outbox).
  const { rows } = await executor.execute<{
    refused: boolean;
    pending: boolean;
  }>(sql`
    SELECT
      (
        EXISTS (
          SELECT 1 FROM ${uts_web_authority_versions}
          WHERE ${uts_web_authority_versions.stream} = 'user'
            AND ${uts_web_authority_versions.subject} = ${accountId}
            AND (
              ${uts_web_authority_versions.deleted}
              OR ${uts_web_authority_versions.mailbox_unconfirmed}
              OR ${uts_web_authority_versions.hold_required}
            )
        )
        OR EXISTS (
          SELECT 1 FROM ${uts_mailbox_proof_corrections}
          WHERE ${uts_mailbox_proof_corrections.user_id} = ${accountId}
        )
      ) AS refused,
      ${hasPendingWebAuthorityEffectsSql(accountId)} AS pending
  `);
  const row = rows[0];
  if (row?.refused) return 'refused';
  return row?.pending ? 'retry' : null;
}

type RecoveryOwner = { accountId: string; provider: UtsOAuthProvider; subject: string };

type EnrollmentRefusal =
  | 'mailbox_ambiguous'
  | 'mailbox_reserved'
  | 'recovery_mismatch'
  | 'account_ineligible'
  | 'account_blocked'
  | 'deletion_requested'
  | 'mailbox_quarantined'
  | 'sso_required'
  | 'method_conflict'
  | 'primary_unverified';

function enrollmentRefused(reason: EnrollmentRefusal) {
  return { outcome: 'refused', reason } as const;
}

async function enrollMailbox(
  email: string,
  recovery: RecoveryOwner | undefined,
  servingProduction: boolean
): Promise<
  | { id: string }
  | { outcome: 'step_up'; accountId: string; providers: UtsOAuthProvider[] }
  | typeof missing
  | ReturnType<typeof enrollmentRefused>
  | typeof retry
> {
  const candidates = await db
    .select({
      id: users.id,
      email: users.google_user_email,
      is_bot: users.is_bot,
      blocked_at: users.blocked_at,
      blocked_reason: users.blocked_reason,
      account_deletion_requested_at: users.account_deletion_requested_at,
      existing_method: sql<{ kilo_user_id: string; email: string } | null>`(
        SELECT jsonb_build_object(
          'kilo_user_id', ${methods.kilo_user_id},
          'email', ${methods.email}
        )
        FROM ${methods}
        WHERE ${methods.provider} = 'email'
          AND ${methods.provider_account_id} = ${email}
        LIMIT 1
      )`,
    })
    .from(users)
    .where(primaryMailboxIndex(email))
    .orderBy(users.id)
    .limit(2);
  if (candidates.length === 0) return recovery ? enrollmentRefused('recovery_mismatch') : missing;
  if (candidates.length !== 1 || getDeliveredEmailAddress(candidates[0].email) !== email)
    return enrollmentRefused('mailbox_ambiguous');
  if (recovery && candidates[0].id !== recovery.accountId)
    return enrollmentRefused('recovery_mismatch');
  // A returning sign-in whose matching email method already exists in Web needs no
  // reservation, write transaction, or row lock; settleMirror still verifies and delivers
  // the copy.
  const candidate = candidates[0];
  const existingMethod = candidate.existing_method ?? undefined;
  if (
    !recovery &&
    existingMethod?.kilo_user_id === candidate.id &&
    getDeliveredEmailAddress(existingMethod.email) === email
  ) {
    const ownerRefusal = mailboxOwnerRefusal(candidate);
    if (ownerRefusal) return enrollmentRefused(ownerRefusal);
    return { id: candidate.id };
  }
  const [reserved, precomputedHmac] = await Promise.all([
    webMirrorAccountOperator()?.emailReserved(candidates[0].id, email),
    precomputeDeletionEmailHmac(candidates[0].email),
  ]);
  if (reserved !== false) return reserved ? enrollmentRefused('mailbox_reserved') : retry;
  return withWebAuthorityWriter(async tx => {
    const locked = await tx
      .select({
        id: users.id,
        email: users.google_user_email,
        is_bot: users.is_bot,
        blocked_at: users.blocked_at,
        blocked_reason: users.blocked_reason,
        account_deletion_requested_at: users.account_deletion_requested_at,
      })
      .from(users)
      .where(primaryMailboxIndex(email))
      .orderBy(users.id)
      .limit(2)
      .for('update');
    if (
      locked.length !== 1 ||
      locked[0].id !== candidates[0].id ||
      getDeliveredEmailAddress(locked[0].email) !== email
    )
      return retry;
    const [owner] = locked;
    const { id } = owner;
    // The locked row answers the owner's status, so no second users query runs.
    const ownerRefusal = mailboxOwnerRefusal(owner);
    if (ownerRefusal) return enrollmentRefused(ownerRefusal);
    // An enqueued deletion request sets no column on the user row; only the fence sees it.
    const fence = await deletionFenceVerdict({
      email: owner.email,
      userId: id,
      executor: tx,
      precomputed: precomputedHmac,
    });
    if (fence === 'unavailable') return retry;
    if (fence === 'active') return enrollmentRefused('deletion_requested');
    // One statement reads the authority version, pending authority (the canonical intents /
    // non-membership outbox predicates), any mailbox correction, and the existing email
    // method. The answers are then judged in the exact serial precedence below: a deleted
    // or unconfirmed-mailbox version refuses, pending authority retries, a correction or a
    // live SSO requirement refuses, and only then does the existing-method exemption apply.
    const enrollState = await readMailboxEnrollState(tx, id, email);
    if (enrollState?.auth_deleted || enrollState?.auth_mailbox_unconfirmed)
      return enrollmentRefused('mailbox_quarantined');
    if (enrollState?.pending_authority) return retry;
    const domain = getLowerDomainFromEmail(email);
    if (enrollState?.correction_pending) return enrollmentRefused('mailbox_quarantined');
    if (!domain || (await resolveSsoAuthorityForDomain(domain, tx)).status !== 'not_required')
      return enrollmentRefused('sso_required');
    if (recovery) {
      const [method] = await tx
        .select({ owner: methods.kilo_user_id })
        .from(methods)
        .where(
          and(eq(methods.kilo_user_id, id), exactProviderKey(recovery.provider, recovery.subject))
        )
        .limit(1)
        .for('update');
      if (!method) return enrollmentRefused('recovery_mismatch');
    }
    const existingMethod = () =>
      tx.query.user_auth_provider.findFirst({
        where: and(eq(methods.provider, 'email'), eq(methods.provider_account_id, email)),
        columns: { kilo_user_id: true, email: true },
      });
    const matches = (method: { kilo_user_id: string; email: string } | undefined) =>
      method?.kilo_user_id === id && getDeliveredEmailAddress(method.email) === email;
    // An already-enrolled matching method needs no write, so a hold never blocks it; only a new
    // method is a mailbox write, and the fence refuses it deterministically under a hold instead
    // of the write failing inside the transaction as a retryable 503.
    const existing = enrollState?.existing_method ?? undefined;
    if (existing) return matches(existing) ? { id } : enrollmentRefused('method_conflict');
    if (enrollState?.auth_hold_required) return enrollmentRefused('mailbox_quarantined');
    // The mailbox-proof quarantine every sibling settlement path enforces: a
    // new email method never enrolls while an import handoff hold is live.
    // The caller retries after the hold, exactly as the WorkOS fence answers.
    if (enrollState?.handoff_hold) return retry;
    if (!recovery) {
      const signInMethods = await tx.query.user_auth_provider.findMany({
        where: eq(methods.kilo_user_id, id),
        columns: signInMethodColumns,
      });
      const enrollment = mailboxEnrollment(email, signInMethods, {
        servingProduction,
        handoffReceipts: enrollState?.handoff_receipts ?? [],
      });
      if (enrollment.kind === 'step_up')
        return enrollment.providers.length > 0
          ? ({ outcome: 'step_up', accountId: id, providers: enrollment.providers } as const)
          : enrollmentRefused('primary_unverified');
    }

    const inserted = await tx
      .insert(methods)
      .values({
        provider: 'email',
        provider_account_id: email,
        kilo_user_id: id,
        email,
        avatar_url: '',
      })
      .onConflictDoNothing()
      .returning({ owner: methods.kilo_user_id });
    if (inserted.length !== 0) {
      await advanceUserAuthorityVersion(tx, id);
      return { id };
    }
    return matches(await existingMethod()) ? { id } : enrollmentRefused('method_conflict');
  });
}

type WorkosSignIn = Extract<UtsSignInResolveRequest, { provider: 'workos' }>;

function canonicalDomainFromEmail(email: string): string | null {
  const domain = getLowerDomainFromEmail(email);
  return domain === null ? null : normalizeSsoDomain(domain);
}

type ExistingAccount = {
  id: string;
  google_user_email: string;
  is_bot: boolean;
  blocked_at: string | null;
  blocked_reason: string | null;
  account_deletion_requested_at: string | null;
};

/** The proof of the WorkOS identity UTS authenticated, when WorkOS still ties it to this org. */
async function workosProof(input: WorkosSignIn, environment: WebStsDeployment['environment']) {
  const deliveredEmail = getDeliveredEmailAddress(input.email);
  const rawEmailDomain = getLowerDomainFromEmail(deliveredEmail);
  const emailDomain = rawEmailDomain === null ? null : normalizeSsoDomain(rawEmailDomain);
  const inputDomain = normalizeSsoDomain(input.domain);
  if (emailDomain === null || inputDomain === null || emailDomain !== inputDomain) return null;
  const policy = await resolveSsoAuthorityForDomain(input.domain, undefined, {
    includeNonAsciiLegacy: rawEmailDomain !== null && hasNonAsciiCodePoint(rawEmailDomain),
  });
  if (policy.status !== 'required' || policy.sourceOrganizationId !== input.appOrganizationId)
    return null;
  const workos = await lookupWorkosConnection(input.appOrganizationId, input.connection);
  const verifiedDomains = new Set(
    (workos?.verifiedDomains ?? []).map(
      domain => normalizeSsoDomain(domain) ?? domain.trim().toLowerCase()
    )
  );
  if (
    !workos ||
    workos.id !== input.organization ||
    !workos.connectionIds.includes(input.connection) ||
    !verifiedDomains.has(inputDomain)
  )
    return null;
  return utsAuthMethodProofSchema.parse({
    provider: 'workos',
    providerAccountId: input.subject,
    subject: input.subject,
    issuer: WORKOS_PROOF_ISSUER,
    clientId: input.clientId,
    verifiedEmail: null,
    workosConnectionId: input.connection,
    workosOrganizationId: input.organization,
    observedAt: new Date().toISOString(),
    sourceEnvironment: environment,
  });
}

async function provisionWorkos(input: WorkosSignIn, proof: UtsAuthMethodProof) {
  const email = getDeliveredEmailAddress(input.email);
  const hostedDomain = normalizeSsoDomain(input.domain) ?? input.domain.trim().toLowerCase();
  const ssoDomain = getLowerDomainFromEmail(email) ?? input.domain;
  const [blacklistedResult, blockedTldResult] = await Promise.allSettled([
    isEmailBlacklisted(email),
    isBlockedTLD(email),
  ]);
  if (blacklistedResult.status === 'rejected') throw blacklistedResult.reason;
  if (blacklistedResult.value)
    return { outcome: 'refused', reason: 'email_domain_blocked' } as const;
  if (blockedTldResult.status === 'rejected') throw blockedTldResult.reason;
  if (blockedTldResult.value)
    return { outcome: 'refused', reason: 'email_domain_blocked' } as const;
  const provisionedName =
    typeof input.name === 'string' &&
    isSearchableDisplayName(input.name) &&
    !isEmailLocalPartFallback(input.name, [email, input.email])
      ? input.name.trim()
      : '';
  const result = await createOrUpdateUser(
    {
      provider: 'workos',
      provider_account_id: input.subject,
      google_user_email: email,
      google_user_name: provisionedName,
      google_user_image_url: input.imageUrl ?? '',
      hosted_domain: hostedDomain,
    },
    undefined,
    false,
    input.clientIp ? new Headers({ 'x-vercel-forwarded-for': input.clientIp }) : undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      newAccountOnly: true,
      ssoSignup: { organizationId: input.appOrganizationId, domain: ssoDomain, proof },
    }
  );
  if (result.success) return { outcome: 'created', id: result.user.id } as const;
  if (result.error === 'EMAIL-ALREADY-USED') {
    const raced = await db.query.user_auth_provider.findFirst({
      where: exactProviderKey(input.provider, input.subject),
      columns: { kilo_user_id: true },
    });
    return raced
      ? ({ outcome: 'linked', id: raced.kilo_user_id } as const)
      : ({ outcome: 'email_in_use' } as const);
  }
  return result.error === 'SIGNUP-UNAVAILABLE'
    ? retry
    : ({ outcome: 'refused', reason: 'signup_refused' } as const);
}

type MailboxOwner =
  | { outcome: 'none' }
  | { outcome: 'ambiguous' }
  | { outcome: 'owner'; account: ExistingAccount };

/** The account whose primary address delivers to this mailbox, when exactly one does. */
async function mailboxOwner(email: string): Promise<MailboxOwner> {
  const found = await db
    .select({
      id: users.id,
      google_user_email: users.google_user_email,
      is_bot: users.is_bot,
      blocked_at: users.blocked_at,
      blocked_reason: users.blocked_reason,
      account_deletion_requested_at: users.account_deletion_requested_at,
    })
    .from(users)
    .where(primaryMailboxIndex(email))
    .orderBy(users.id)
    .limit(2);
  if (found.length === 0) return { outcome: 'none' };
  const [account] = found;
  if (found.length !== 1 || getDeliveredEmailAddress(account.google_user_email) !== email)
    return { outcome: 'ambiguous' };
  return { outcome: 'owner', account };
}

/**
 * Why this account must not take the live WorkOS identity, or `null` when it may.
 */
function workosIdentityRefusal(account: ExistingAccount, input: WorkosSignIn) {
  if (
    account.is_bot ||
    account.id.startsWith('uts_') ||
    account.id.startsWith('sales-demo-member-')
  )
    return 'account_ineligible';
  if (isGoneOrDeletingBlockedReason(account.blocked_reason)) return 'account_deleted';
  if (isBlockedAccount(account)) return 'account_blocked';
  if (hasPendingDeletionRequest(account)) return 'account_deletion_requested';
  const accountDomain = canonicalDomainFromEmail(account.google_user_email);
  const inputDomain = normalizeSsoDomain(input.domain);
  if (accountDomain === null || inputDomain === null || accountDomain !== inputDomain) {
    return 'domain_mismatch';
  }
  return null;
}

/** The organization refused the membership the settlement needs, so nothing may commit. */
class WorkosMembershipMissingError extends Error {
  constructor() {
    super('The SSO source organization accepted no membership');
    this.name = 'WorkosMembershipMissingError';
  }
}

/**
 * Settles the live WorkOS identity onto the Web account that holds it in one locked transaction:
 * the exact WorkOS subject, or else the one account whose primary address delivers to the proven
 * mailbox. Linking replaces the account's sign-in methods exactly as a Web SSO sign-in does, so a
 * stale WorkOS profile id is replaced rather than refused. Every invariant is re-verified on the
 * locked row before the first write.
 */
async function reconcileWorkosSignIn(
  input: WorkosSignIn,
  proof: UtsAuthMethodProof,
  exactId: string | undefined
): Promise<
  | { outcome: 'account'; id: string; admission: 'member' | 'pending_workos_invite' }
  | { outcome: 'refused'; reason: string }
  | typeof retry
  | typeof emailInUse
> {
  const deliveredEmail = getDeliveredEmailAddress(input.email);
  const rawEmailDomain = getLowerDomainFromEmail(deliveredEmail);
  const includeNonAsciiLegacy = rawEmailDomain !== null && hasNonAsciiCodePoint(rawEmailDomain);
  let accountId: string;
  if (exactId !== undefined) {
    const existing = await db.query.kilocode_users.findFirst({
      where: eq(users.id, exactId),
      columns: { id: true },
    });
    if (!existing) return { outcome: 'refused', reason: 'account_missing' };
    accountId = existing.id;
  } else {
    const owner = await mailboxOwner(deliveredEmail);
    if (owner.outcome === 'ambiguous') return { outcome: 'refused', reason: 'account_ambiguous' };
    if (owner.outcome === 'none') {
      const provisioned = await provisionWorkos(input, proof);
      if (provisioned.outcome === 'created')
        return { outcome: 'account', id: provisioned.id, admission: 'member' };
      if (provisioned.outcome === 'linked')
        return reconcileWorkosSignIn(input, proof, provisioned.id);
      return provisioned;
    }
    accountId = owner.account.id;
  }
  // A mailbox UTS already holds for another sign-up must never be adopted by this one.
  // Precompute the deletion HMAC alongside the reservation check so periodic STS revalidation
  // never stalls inside the locked writer transaction.
  const [reserved, precomputedHmac] = await Promise.all([
    webMirrorAccountOperator()?.emailReserved(accountId, deliveredEmail),
    precomputeDeletionEmailHmac(deliveredEmail),
  ]);
  if (reserved !== false)
    return reserved ? { outcome: 'refused', reason: 'email_reserved' } : retry;

  try {
    const settled = await withWebAuthorityWriter(
      async tx => {
        // Canonical order for a membership write: the membership mutation, the group-policy advisory
        // lock and the organization row the first settings row takes a key share on, the SSO domain
        // authority, then the account row.
        await lockOrganizationMembershipMutation(tx, input.appOrganizationId, accountId);
        const memberBefore = await tx.query.organization_memberships.findFirst({
          where: and(
            eq(organization_memberships.organization_id, input.appOrganizationId),
            eq(organization_memberships.kilo_user_id, accountId)
          ),
          columns: { organization_id: true },
        });
        if (!memberBefore) {
          await lockOrganizationGroupPolicy(tx, input.appOrganizationId);
          await tx
            .select({ id: organizations.id })
            .from(organizations)
            .where(eq(organizations.id, input.appOrganizationId))
            .for('key share');
        }
        await lockSsoDomainAuthorities(tx, [input.domain]);
        const [locked] = await tx.select().from(users).where(eq(users.id, accountId)).for('update');
        if (!locked) return { outcome: 'refused', reason: 'account_missing' } as const;

        // One statement evaluates every post-lock read: SSO policy, exact method owner, ambiguous
        // mailbox, deletion fence, authority version, pending authority, mailbox correction,
        // active import handoff, and organization removal. Non-ASCII domains and a locked email
        // that differs from the precomputed HMAC email fall back to their canonical readers.
        const authorityOn = webAuthorityEnabled();
        const normalizedInputDomain = normalizeSsoDomain(input.domain);
        const inlineSsoDomain =
          !includeNonAsciiLegacy &&
          normalizedInputDomain !== null &&
          normalizedInputDomain === input.domain &&
          ASCII_SSO_DOMAIN.test(normalizedInputDomain) &&
          !normalizedInputDomain.includes('xn--')
            ? normalizedInputDomain
            : null;
        const { rows: checkRows } = await tx.execute<{
          auth_deleted: boolean | null;
          auth_mailbox_unconfirmed: boolean | null;
          pending_authority: boolean;
          has_correction: boolean;
          has_handoff: boolean;
          has_removal: boolean;
          method_owner_id: string | null;
          mailbox_ambiguous: boolean;
          deletion_active: boolean;
          sso_claims: SsoAuthorityRow[] | null;
        }>(sql`
        SELECT
          ${
            authorityOn
              ? sql`(
                  SELECT ${uts_web_authority_versions.deleted}
                  FROM ${uts_web_authority_versions}
                  WHERE ${uts_web_authority_versions.stream} = 'user'
                    AND ${uts_web_authority_versions.subject} = ${locked.id}
                  LIMIT 1
                )`
              : sql`NULL::boolean`
          } AS auth_deleted,
          ${
            authorityOn
              ? sql`(
                  SELECT ${uts_web_authority_versions.mailbox_unconfirmed}
                  FROM ${uts_web_authority_versions}
                  WHERE ${uts_web_authority_versions.stream} = 'user'
                    AND ${uts_web_authority_versions.subject} = ${locked.id}
                  LIMIT 1
                )`
              : sql`NULL::boolean`
          } AS auth_mailbox_unconfirmed,
          ${hasPendingWebAuthorityEffectsSql(locked.id)} AS pending_authority,
          EXISTS (
            SELECT 1 FROM ${uts_mailbox_proof_corrections}
            WHERE ${uts_mailbox_proof_corrections.user_id} = ${locked.id}
          ) AS has_correction,
          EXISTS (
            SELECT 1 FROM ${uts_auth_import_handoffs}
            WHERE ${uts_auth_import_handoffs.user_id} = ${locked.id}
              AND ${uts_auth_import_handoffs.cancelled} = false
              AND ${uts_auth_import_handoffs.hold_until} > now()
          ) AS has_handoff,
          EXISTS (
            SELECT 1 FROM ${organization_membership_removals}
            WHERE ${organization_membership_removals.organization_id} = ${input.appOrganizationId}
              AND ${organization_membership_removals.kilo_user_id} = ${locked.id}
          ) AS has_removal,
          (
            SELECT ${methods.kilo_user_id}
            FROM ${methods}
            WHERE ${exactProviderKey('workos', input.subject)}
            LIMIT 1
          ) AS method_owner_id,
          ${
            exactId === undefined
              ? sql`EXISTS (
                  SELECT 1 FROM ${users}
                  WHERE ${primaryMailboxIndex(deliveredEmail)}
                    AND ${users.id} <> ${locked.id}
                )`
              : sql`false`
          } AS mailbox_ambiguous,
          ${
            precomputedHmac.ok
              ? sql`EXISTS (
                  SELECT 1 FROM ${user_deletion_requests}
                  WHERE ${inArray(user_deletion_requests.status, ACTIVE_DELETION_REQUEST_STATUSES)}
                    AND (
                      ${user_deletion_requests.target_email_hmac} = ${precomputedHmac.hmac}
                      OR (
                        ${user_deletion_requests.user_id} = ${locked.id}
                        AND ${user_deletion_requests.user_id} IS NOT NULL
                      )
                    )
                )`
              : sql`false`
          } AS deletion_active,
          ${
            inlineSsoDomain === null
              ? sql`NULL::jsonb`
              : sql`(
                  SELECT ${ssoClaimsJsonAgg}
                  FROM ${organization_sso_domains}
                  INNER JOIN ${organizations}
                    ON ${organizations.id} = ${organization_sso_domains.organization_id}
                  WHERE ${organization_sso_domains.domain} = ${inlineSsoDomain}
                    AND ${organizations.deleted_at} IS NULL
                )`
          } AS sso_claims
      `);
        const check = checkRows[0];
        if (!check) return retry;
        const authority =
          inlineSsoDomain !== null
            ? domainAuthorityFromClaims(
                inlineSsoDomain,
                (check.sso_claims ?? []).filter(claim => claim.matchedDomain === inlineSsoDomain)
              )
            : await resolveSsoAuthorityForDomain(input.domain, tx, { includeNonAsciiLegacy });
        if (
          authority.status !== 'required' ||
          authority.sourceOrganizationId !== input.appOrganizationId
        )
          return { outcome: 'refused', reason: 'sso_policy_changed' } as const;

        // A concurrent callback can link the exact subject after the pre-lock lookup, so the locked
        // state decides: an already-linked account only refreshes its proof.
        const methodOwnerId = check.method_owner_id ?? undefined;
        const alreadyLinked = methodOwnerId === locked.id;
        if (exactId !== undefined && !alreadyLinked)
          return { outcome: 'refused', reason: 'workos_subject_moved' } as const;
        if (exactId === undefined) {
          // The mailbox still names this account, and nothing else.
          if (getDeliveredEmailAddress(locked.google_user_email) !== deliveredEmail)
            return { outcome: 'refused', reason: 'mailbox_changed' } as const;
          if (check.mailbox_ambiguous)
            return { outcome: 'refused', reason: 'account_ambiguous' } as const;
          if (methodOwnerId && !alreadyLinked)
            return { outcome: 'refused', reason: 'workos_subject_taken' } as const;
        }

        const identityRefusal = workosIdentityRefusal(locked, input);
        if (identityRefusal) return { outcome: 'refused', reason: identityRefusal } as const;

        // A fence that cannot be evaluated is retried, never reported as a deletion.
        if (!precomputedHmac.ok) {
          if (precomputedHmac.verdict === 'unavailable') return retry;
        } else if (
          precomputedHmac.normalizedEmail !== normalizeDeletionEmail(locked.google_user_email)
        ) {
          const fence = await deletionFenceVerdict({
            email: locked.google_user_email,
            userId: locked.id,
            executor: tx,
            precomputed: precomputedHmac,
          });
          if (fence === 'unavailable') return retry;
          if (fence === 'active')
            return { outcome: 'refused', reason: 'account_deletion_requested' } as const;
        } else if (check.deletion_active) {
          return { outcome: 'refused', reason: 'account_deletion_requested' } as const;
        }

        if (check.auth_deleted) return { outcome: 'refused', reason: 'account_deleted' } as const;
        if (check.auth_mailbox_unconfirmed)
          return { outcome: 'refused', reason: 'mailbox_unconfirmed' } as const;
        if (check.pending_authority) return retry;
        if (check.has_correction)
          return { outcome: 'refused', reason: 'mailbox_proof_correction' } as const;
        if (check.has_handoff) return retry;
        // An active membership supersedes any leftover removal tombstone. A removed non-member is
        // refused unless an explicitly authorized, newer WorkOS restoration invitation is waiting;
        // that invitation restores membership only upon acceptance, never during sign-in.
        const restoring = !memberBefore && check.has_removal;
        if (
          restoring &&
          !(await hasPendingWorkosRestorationInvite(
            input.appOrganizationId,
            {
              id: locked.id,
              email: locked.google_user_email,
              normalizedEmail: locked.normalized_email,
            },
            tx
          ))
        )
          return { outcome: 'refused', reason: 'organization_removed' } as const;

        // Every write below commits together or not at all. An already-linked account refreshes its
        // proof instead of replacing its methods again, which would end the other callback's session.
        const linked = alreadyLinked
          ? undefined
          : await settleWorkosMethod(
              tx,
              locked,
              {
                provider: 'workos',
                provider_account_id: input.subject,
                google_user_email: locked.google_user_email,
                google_user_name: input.name ?? '',
                google_user_image_url: input.imageUrl ?? '',
                hosted_domain:
                  normalizeSsoDomain(input.domain) ?? input.domain.trim().toLowerCase(),
                display_name: null,
              },
              { proof, workosConnectionId: proof.workosConnectionId ?? null }
            );
        if (alreadyLinked) {
          await persistUtsSignInProof(
            tx,
            locked.id,
            { provider: 'workos', provider_account_id: input.subject },
            proof
          );
          const backfilledName = syncSsoDisplayName(
            locked.google_user_name,
            input.name,
            [locked.google_user_email, input.email],
            { userEdited: locked.display_name_edited_at !== null }
          );
          const validatedImageUrl = validHttpsImageUrl(input.imageUrl);
          const imageUrlChanged =
            locked.avatar_edited_at === null &&
            validatedImageUrl !== null &&
            locked.google_user_image_url !== validatedImageUrl;
          if (backfilledName !== null || imageUrlChanged) {
            await tx
              .update(users)
              .set({
                ...(backfilledName !== null ? { google_user_name: backfilledName } : {}),
                ...(imageUrlChanged
                  ? {
                      google_user_image_url: sql`CASE WHEN ${users.avatar_edited_at} IS NULL
                        THEN ${validatedImageUrl}
                        ELSE ${users.google_user_image_url}
                      END`,
                    }
                  : {}),
              })
              .where(eq(users.id, locked.id));
          }
        }
        if (!restoring) {
          await addSsoUserToOrganization(input.appOrganizationId, locked.id, {
            isNewUser: false,
            tx,
          });
          if (!memberBefore) {
            const membership = await tx.query.organization_memberships.findFirst({
              where: and(
                eq(organization_memberships.organization_id, input.appOrganizationId),
                eq(organization_memberships.kilo_user_id, locked.id)
              ),
              columns: { organization_id: true },
            });
            if (!membership) throw new WorkosMembershipMissingError();
          }
        }
        return {
          outcome: 'settled',
          id: locked.id,
          linked,
          admission: restoring ? 'pending_workos_invite' : 'member',
        } as const;
      },
      { awaitDelivery: true }
    );
    if (settled.outcome === 'refused') return settled;
    if (settled.outcome === 'retry') return retry;
    if (settled.linked) {
      await releaseWorkosSettlement(settled.linked);
      await announceWorkosSettlement(
        { google_user_email: settled.linked.user.google_user_email, display_name: null },
        settled.linked
      );
    }
    return { outcome: 'account', id: settled.id, admission: settled.admission };
  } catch (error) {
    if (error instanceof WorkosMembershipMissingError)
      return { outcome: 'refused', reason: 'membership_missing' };
    throw error;
  }
}

/**
 * The providers whose legacy rows never prove the mailbox they were linked with. A live sign-in
 * can: UTS names the provider-verified address in `emailHint`. Google is not one of them: a Google
 * row proves its own address through Web's `googleEmailIsAuthoritative` rule, and an address Google
 * is not authoritative for is never a proof here either.
 */
const LIVE_PROOF_ISSUERS: Partial<Record<UtsOAuthProvider, string>> = {
  github: 'https://github.com/login/oauth',
  discord: 'https://discord.com/oauth2',
};

/**
 * Records the proof this OAuth sign-in just gave for its own legacy method, so the mirror reads
 * the row as proving the account's primary address. The write keeps one source version for the
 * snapshot: this resolve and the background drain read the same row and publish the same mirror.
 *
 * Only a row with no proof, or one from another environment, is written. A production observation
 * stays authoritative whatever it says, including a negative one.
 */
async function persistLiveMailboxProof(
  accountId: string,
  provider: UtsOAuthProvider,
  subject: string,
  emailHint: string,
  providerClientId: string | undefined,
  providerObservedAt: string | undefined,
  environment: WebStsDeployment['environment']
): Promise<'recorded' | 'skipped' | 'retry' | 'refused'> {
  // Only these two are legacy providers whose row proves its subject but never its mailbox.
  if (provider !== 'github' && provider !== 'discord') return 'skipped';
  const issuer = LIVE_PROOF_ISSUERS[provider];
  // A proof records when the provider said so; without that instant there is nothing to record.
  if (issuer === undefined || providerClientId === undefined || providerObservedAt === undefined)
    return 'skipped';
  const mailbox = getDeliveredEmailAddress(emailHint);
  const precomputedHmac = await precomputeDeletionEmailHmac(mailbox);
  return await withWebAuthorityWriter(async tx => {
    const [account] = await tx
      .select({
        email: users.google_user_email,
        blocked_at: users.blocked_at,
        blocked_reason: users.blocked_reason,
        account_deletion_requested_at: users.account_deletion_requested_at,
      })
      .from(users)
      .where(eq(users.id, accountId))
      .for('update');
    if (!account || isBlockedAccount(account) || hasPendingDeletionRequest(account))
      return 'refused';
    const deletion = await deletionFenceVerdict({
      email: account.email,
      userId: accountId,
      executor: tx,
      precomputed: precomputedHmac,
    });
    if (deletion === 'unavailable') return 'retry';
    if (deletion === 'active') return 'refused';
    const fence = await mailboxWriteFence(tx, accountId);
    if (fence !== null) return fence;
    if (getDeliveredEmailAddress(account.email) !== mailbox) return 'skipped';
    // Use the same receipt scope and observation window as the mirror.
    const [handoff] = await tx
      .select({
        pending: sql<boolean | null>`bool_or(${uts_auth_import_handoffs.hold_until} > now())`,
        observedAt: sql<string | null>`max(${uts_auth_import_handoffs.receipt_at})::text`,
      })
      .from(uts_auth_import_handoffs)
      .where(
        and(
          eq(uts_auth_import_handoffs.user_id, accountId),
          eq(uts_auth_import_handoffs.receipt_provider, provider),
          eq(uts_auth_import_handoffs.receipt_method, subject),
          eq(uts_auth_import_handoffs.cancelled, false),
          isNotNull(uts_auth_import_handoffs.receipt_at)
        )
      );
    if (handoff.pending) return 'retry';
    if (
      handoff.observedAt !== null &&
      Date.parse(providerObservedAt) <=
        Date.parse(handoff.observedAt) + MAILBOX_OBSERVATION_WINDOW_MS
    )
      return 'skipped';
    const [method] = await tx
      .select({
        providerAccountId: methods.provider_account_id,
        email: methods.email,
        proof: methods.uts_import_proof,
      })
      .from(methods)
      .where(and(eq(methods.kilo_user_id, accountId), exactProviderKey(provider, subject)))
      .limit(1)
      .for('update');
    if (!method || getDeliveredEmailAddress(method.email) !== mailbox) return 'skipped';
    // A production observation of this method is authoritative, whatever shape it has: a full
    // proof, a negative one, or a receipt-only withdrawal. Refreshing any would rewrite what
    // production saw.
    if (
      utsAuthMethodObservationSchema.safeParse(method.proof).data?.sourceEnvironment ===
      'production'
    )
      return 'skipped';
    await persistUtsSignInProof(
      tx,
      accountId,
      { provider, provider_account_id: method.providerAccountId },
      utsAuthMethodProofSchema.parse({
        provider,
        providerAccountId: method.providerAccountId,
        subject: method.providerAccountId,
        issuer,
        clientId: providerClientId,
        verifiedEmail: mailbox,
        observedAt: providerObservedAt,
        sourceEnvironment: environment,
      })
    );
    await advanceUserAuthorityVersion(tx, accountId);
    return 'recorded';
  });
}

async function resolve(
  input: UtsSignInResolveRequest,
  environment: WebStsDeployment['environment'],
  capabilities: ReadonlySet<string>,
  providerClientId: string | undefined,
  providerObservedAt: string | undefined,
  recovery?: RecoveryOwner
): Promise<UtsSignInResolveResponse> {
  // The reason names no account or credential, only which check refused the copy. Only a blocked
  // account and one whose methods only support can restore get a reason the user can act on; a
  // prefixed collision reason proves another credential, so it stays a plain refusal.
  const refuse = (
    reason: string,
    outcome: typeof refused | typeof ssoRequired | typeof mailboxUnverified = refused
  ): UtsSignInResolveResponse => {
    console.warn(
      JSON.stringify({
        event:
          outcome === mailboxUnverified
            ? 'uts.sign_in_resolve.mailbox_unverified'
            : 'uts.sign_in_resolve.refused',
        provider: input.provider,
        reason,
      })
    );
    if (outcome !== refused) return outcome;
    if (reason === 'credential_recovery_required')
      return { outcome: 'refused', reason: 'recovery_required' };
    if (reason === 'account_blocked') return { outcome: 'refused', reason: 'account_blocked' };
    return outcome;
  };
  let id: string | undefined;
  let pendingWorkosRestorationFor: string | undefined;
  if (input.provider === 'email') {
    const enrolled = await enrollMailbox(
      getDeliveredEmailAddress(input.subject),
      recovery,
      environment === 'production'
    );
    if ('outcome' in enrolled) {
      if (enrolled.outcome === 'refused') return refuse(enrolled.reason);
      if (enrolled.outcome !== 'step_up') return enrolled;
      if (!capabilities.has(UTS_SIGN_IN_RESOLVE_CAPABILITY_OAUTH_STEP_UP))
        return refuse('primary_unverified');
      console.warn(
        JSON.stringify({
          event: 'uts.sign_in_resolve.step_up',
          provider: 'email',
          reason: 'primary_unverified',
          providers: enrolled.providers,
        })
      );
      return {
        outcome: 'mailbox_step_up',
        accountId: enrolled.accountId,
        providers: enrolled.providers,
      };
    }
    id = enrolled.id;
  } else if (input.provider === 'passkey') {
    if (input.rpId !== getWebCopyRpId()) return refused;
    const key = await db.query.passkey_credentials.findFirst({
      where: eq(passkeys.credential_id, input.subject),
      columns: { kilo_user_id: true },
    });
    id = key?.kilo_user_id;
  } else {
    if (input.provider === 'workos') {
      // Look up the exact method first, then verify live WorkOS authority/connection last so no
      // active-connection observation predates settlement.
      const method = await db.query.user_auth_provider.findFirst({
        where: exactProviderKey(input.provider, input.subject),
        columns: { kilo_user_id: true },
      });
      const proof = await workosProof(input, environment);
      if (!proof) return refuse('workos_identity');
      const settled = await reconcileWorkosSignIn(input, proof, method?.kilo_user_id);
      if (settled.outcome === 'refused') return refuse(settled.reason);
      if (settled.outcome !== 'account') return settled;
      id = settled.id;
      if (settled.admission === 'pending_workos_invite')
        pendingWorkosRestorationFor = input.appOrganizationId;
    } else {
      // Provider e-mail is only a collision hint when the exact key is absent. It never names an owner.
      const method = await db.query.user_auth_provider.findFirst({
        where: exactProviderKey(input.provider, input.subject),
        columns: { kilo_user_id: true },
      });
      if (!method && input.emailHint) {
        const collision = await collisionOutcome(
          input.emailHint,
          capabilities.has(UTS_SIGN_IN_RESOLVE_CAPABILITY_OAUTH_STEP_UP),
          environment === 'production'
        );
        if (collision.outcome === 'refused') return refuse(`collision_${collision.reason}`);
        if (collision.outcome === 'email_in_use' && 'providers' in collision) {
          console.warn(
            JSON.stringify({
              event: 'uts.sign_in_resolve.step_up',
              provider: input.provider,
              reason: 'collision_primary_unverified',
              providers: collision.providers,
            })
          );
          return collision;
        }
        if (collision !== missing) return collision;
      }
      id = method?.kilo_user_id;
    }
  }
  if (id === undefined) return missing;
  const subject = id;
  const mailboxStep =
    capabilities.has(MAILBOX_UNVERIFIED_CAPABILITY) &&
    input.provider !== 'email' &&
    input.provider !== 'passkey' &&
    input.provider !== 'workos'
      ? async (source: { outcome: 'unverified_primary_email'; reason: string }) => {
          const fence = await mailboxWriteFence(db, subject);
          if (fence === 'retry') return retry;
          return fence === null
            ? ({ outcome: 'mailbox_unverified', reason: source.reason } as const)
            : null;
        }
      : undefined;
  // The owner's own row answers a blocked or deleted status before anything downstream: the copy
  // may refuse such an account for another reason and the SSO redirect may still be configured,
  // but neither may hide that the account is gone.
  const readContinuity = createUtsImportContinuityReader();
  const settled = await settleMirror<UtsSignInResolveResponse>({
    subject,
    // A resolved SSO redirect answers before the copy: its provider-registration lookup can stall
    // for the whole outer deadline, and no copy state can change that answer.
    sso: input.provider !== 'workos' && input.provider !== 'passkey',
    pendingWorkosRestorationFor,
    readContinuity,
    // The copy already accepts what it can (a hold-enrolled account among them) in one read. Only a
    // refusal this live sign-in can improve is worth the write and the second read, and only after
    // the owner and SSO checks pass.
    refreshSource: async source => {
      if (
        input.provider !== 'email' &&
        input.provider !== 'passkey' &&
        input.provider !== 'workos' &&
        input.emailHint !== undefined &&
        (source.outcome === 'unverified_primary_email' ||
          (source.outcome === 'unsupported_snapshot' &&
            source.reason === 'mailbox_proof_refresh_required'))
      ) {
        const proof = await persistLiveMailboxProof(
          subject,
          input.provider,
          input.subject,
          input.emailHint,
          providerClientId,
          providerObservedAt,
          environment
        );
        if (proof === 'retry') return { outcome: 'retry' };
        if (proof === 'refused') return { outcome: 'refused', reason: 'mailbox_proof' };
        if (proof === 'recorded') return loadWebAccountMirror(subject, readContinuity);
      }
      return source;
    },
    mailboxStep,
    answerFor: snapshot => {
      if (input.provider === 'passkey') {
        const key = snapshot.passkeys.find(row => row.credential_id === input.subject);
        if (!key || input.rpId !== snapshot.rp_id || snapshot.sso_authority !== null)
          return refused;
        return input.phase === 'verify'
          ? {
              outcome: 'credential',
              accountId: subject,
              publicKey: key.public_key,
              userHandle: key.user_handle,
              signCount: key.sign_count,
            }
          : null;
      }
      const exact = snapshot.verified_identities.some(
        row =>
          row.provider === input.provider &&
          row.provider_subject ===
            (input.provider === 'email' ? getDeliveredEmailAddress(input.subject) : input.subject)
      );
      if (!exact) return refuse('method_not_in_snapshot');
      const sso = snapshot.sso_authority;
      if (input.provider === 'workos') {
        const snapshotDomain = canonicalDomainFromEmail(snapshot.primary_email);
        const inputDomain = normalizeSsoDomain(input.domain);
        if (
          sso === null ||
          sso.app_organization_id !== input.appOrganizationId ||
          sso.workos_connection_id !== input.connection ||
          sso.workos_organization_id !== input.organization ||
          snapshotDomain === null ||
          inputDomain === null ||
          snapshotDomain !== inputDomain
        )
          return refuse('sso_authority_mismatch');
      } else if (sso !== null) return ssoRequired;
      return null;
    },
  });
  if (settled.outcome === 'refused') {
    return 'reason' in settled && settled.reason !== undefined ? refuse(settled.reason) : settled;
  }
  if (settled.outcome === 'mailbox_unverified') {
    if ('reason' in settled) refuse(settled.reason, mailboxUnverified);
    return capabilities.has(UTS_SIGN_IN_RESOLVE_CAPABILITY_BOUND_MAILBOX_RECOVERY)
      ? { outcome: 'mailbox_unverified', accountId: subject }
      : mailboxUnverified;
  }
  // A pre-copy SSO answer is a refusal too, so it reports like every other one.
  if (settled.outcome === 'sso_required') return refuse('sso_required', ssoRequired);
  if (recovery && settled.outcome === 'ready') return { ...settled, mailboxRecovery: true };
  return settled;
}

export async function POST(request: Request): Promise<Response> {
  const admission = await verifyInternalServiceCall(request, grants, retry);
  if (!admission.ok) return admission.response;
  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, MAX_SIGN_IN_RESOLVE_BODY_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return Response.json({ error: 'payload_too_large' }, { status: 413, headers });
    }
    throw error;
  }
  const parsed = UtsSignInResolveRequestSchema.safeParse(rawBody);
  if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  if (!webAccountCopyEnabled()) return new Response(null, { status: 404, headers });
  const capabilities = new Set(
    (request.headers.get(RESOLVE_CAPABILITIES_HEADER) ?? '')
      .split(',')
      .map(entry => entry.trim())
      .filter(entry => entry !== '')
  );
  const providerClientId = request.headers.get(PROVIDER_CLIENT_HEADER) ?? undefined;
  const rawObservedAt = request.headers.get(PROVIDER_OBSERVED_AT_HEADER);
  const providerObservedAt = observedAtOf(rawObservedAt);
  const rawRecovery = request.headers.get(UTS_MAILBOX_RECOVERY_HEADER);
  let input = parsed.data;
  let recovery: RecoveryOwner | undefined;
  if (rawRecovery !== null) {
    const provider = UtsOAuthProviderSchema.safeParse(input.provider);
    const encoded = UtsMailboxRecoveryHeaderSchema.safeParse(rawRecovery);
    if (
      !provider.success ||
      'emailHint' in input ||
      !capabilities.has(MAILBOX_UNVERIFIED_CAPABILITY) ||
      !capabilities.has(UTS_SIGN_IN_RESOLVE_CAPABILITY_BOUND_MAILBOX_RECOVERY) ||
      providerObservedAt === undefined ||
      providerObservedAt !== rawObservedAt ||
      Date.parse(providerObservedAt) > Date.now() ||
      !encoded.success
    )
      return Response.json({ error: 'invalid_request' }, { status: 400, headers });
    let decoded: unknown;
    try {
      decoded = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(encoded.data, 'base64url'))
      );
    } catch {
      return Response.json({ error: 'invalid_request' }, { status: 400, headers });
    }
    const claims = UtsMailboxRecoveryClaimsSchema.safeParse(decoded);
    if (!claims.success)
      return Response.json({ error: 'invalid_request' }, { status: 400, headers });
    recovery = {
      accountId: claims.data.accountId,
      provider: provider.data,
      subject: input.subject,
    };
    input = { provider: 'email', subject: claims.data.email };
  }
  try {
    return Response.json(
      await resolve(
        input,
        admission.deployment.environment,
        capabilities,
        providerClientId,
        providerObservedAt,
        recovery
      ),
      { headers }
    );
  } catch {
    return Response.json(retry, { status: 503, headers });
  }
}
