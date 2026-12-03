import 'server-only';
import { createHash } from 'node:crypto';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organization_memberships,
  passkey_credentials,
  user_auth_provider,
  uts_auth_import_handoffs as proofHolds,
  uts_mailbox_proof_corrections,
} from '@kilocode/db/schema';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import {
  isSoftDeletedBlockedReason,
  isDeletionInProgressBlockedReason,
} from '@kilocode/db/user-soft-delete';
import {
  ACCOUNT_IMPORT_MAX_PASSKEYS,
  AccountImportRequestSchema,
  ImportedPasskeySchema,
  OrgRoleSchema,
  aaguidOrNull,
  googleEmailIsAuthoritative,
  type AccountImportRequest,
} from '@kilocode/uts-contracts';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { CLAUDE_OIDC_ISSUER } from '@kilocode/web-shared/lib/auth/claude/config';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';
import { verifiedProviderEmail } from '@kilocode/web-shared/lib/user/verified-provider-email';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { readUserAuthorityVersion, webAuthorityEnabled } from './web-authority-outbox';
import { guidedMethodKey, type GuidedWorkosBinding } from './guided-method-key';
import {
  isContinuityProvider,
  resolveContinuityIdentity,
  type ContinuityContext,
  type ContinuityProof,
  type ProviderContinuityRefusal,
} from './account-import-provider-continuity';
import {
  continuityContextFromEnv,
  createUtsImportContinuityReader,
  type UtsImportContinuityReader,
} from './account-import-provider-registration';
import { MAILBOX_OBSERVATION_WINDOW_MS, utsAuthMethodProofSchema } from './auth-method-proof';
import { guidedSubjectOwnedElsewhere, type GuidedProviderSubject } from './guided-subject-owner';

type ImportedIdentity = AccountImportRequest['verified_identities'][number];

// The resend window outlives both a sign-in code and its confirmation reservation.
const DELETION_INTENT_HOLD_MS = 60 * 60_000;

const reconnectProviders = {
  anaconda: 'anaconda',
  apple: 'apple',
  claude: 'anthropic',
  gitlab: 'gitlab',
  linkedin: 'linkedin',
  openai: 'openai',
  workos: 'workos',
} as const satisfies Partial<Record<AuthProviderId, ImportedIdentity['provider']>>;

export type GuidedProvider = (typeof reconnectProviders)[keyof typeof reconnectProviders];

export type GuidedReplacement = GuidedProviderSubject & { oldSubject: string };

type GuidedRead = {
  replacements: readonly GuidedReplacement[];
  confirmedPrimaryEmail?: string;
  workos?: GuidedWorkosBinding;
};

type PendingMethod = { provider: GuidedProvider; oldSubject: string };

export type GuidedSnapshotAuthority = {
  fingerprint: string;
  primaryEmail: string;
  hasPasskeys: boolean;
  passkeyIds: string[];
  providers: AuthProviderId[];
  methodKeys: string[];
  needsMailbox: boolean;
  company?: GuidedWorkosBinding;
};

type GuidedOnlyRefusal =
  | { outcome: 'passkey_review'; reason: 'too_many_passkeys' | 'unsupported_passkey' }
  | { outcome: 'company'; status: 'required' | 'misconfigured' }
  | { outcome: 'identity_taken' }
  | { outcome: 'no_available_account'; reason: 'account_blocked' };

export type GuidedSnapshotReview =
  | AccountSnapshotRefusal
  | GuidedOnlyRefusal
  | { outcome: 'guided'; pending: PendingMethod[]; current: GuidedSnapshotAuthority }
  | { outcome: 'snapshot'; snapshot: AccountImportRequest; current: GuidedSnapshotAuthority };

function reconnectProvider(provider: AuthProviderId): GuidedProvider | undefined {
  switch (provider) {
    case 'anaconda':
    case 'apple':
    case 'claude':
    case 'gitlab':
    case 'linkedin':
    case 'openai':
    case 'workos':
      return reconnectProviders[provider];
    default:
      return undefined;
  }
}

type IdentityRefusal =
  | 'unsupported_provider'
  | 'workos_authority_unsynced'
  | 'unverified_email_method'
  | ProviderContinuityRefusal;

export type AccountSnapshotRefusal =
  | {
      outcome: 'temporarily_unavailable';
      reason: 'uts_registration_unavailable';
      retryAfterMs: number;
    }
  | {
      outcome: 'no_available_account';
      reason:
        | 'account_missing'
        | 'account_deleted'
        | 'account_deletion_requested'
        | 'account_deletion_in_progress';
    }
  | { outcome: 'unverified_primary_email'; reason: 'unverified_primary_email' }
  | {
      outcome: 'unsupported_snapshot';
      reason:
        | IdentityRefusal
        | 'invalid_primary_email'
        | 'sso_domain_required'
        | 'sso_policy_misconfigured'
        | 'mailbox_proof_pending'
        | 'mailbox_proof_correction_pending'
        | 'too_many_identities'
        | 'invalid_snapshot_contract'
        | 'too_many_passkeys'
        | 'unsupported_passkey';
    };

export type AccountSnapshotResult =
  | { outcome: 'snapshot'; snapshot: AccountImportRequest }
  | AccountSnapshotRefusal;
type SnapshotRead = AccountSnapshotResult | { outcome: 'needs_registration' };

type MethodChecks = { needsRegistration: boolean; refreshesPrimary: boolean; primaryEmail: string };

/** The stored proof observation, or null when it is absent or no longer a valid assertion. */
function continuityProofFor(stored: unknown): ContinuityProof | null {
  const parsed = utsAuthMethodProofSchema.safeParse(stored);
  if (!parsed.success) return null;
  const proof = parsed.data;
  const provider = proof.provider;
  if (!isContinuityProvider(provider)) return null;
  return {
    provider,
    providerAccountId: proof.providerAccountId,
    subject: proof.subject,
    issuer: proof.issuer,
    clientId: proof.clientId,
    appleTeamId: proof.appleTeamId ?? null,
    verifiedEmail: proof.verifiedEmail,
    workosConnectionId: proof.workosConnectionId ?? null,
    workosOrganizationId: proof.workosOrganizationId ?? null,
    sourceEnvironment: proof.sourceEnvironment,
    observedAt: proof.observedAt,
  };
}

function identityFor(
  row: Pick<
    typeof user_auth_provider.$inferSelect,
    | 'provider'
    | 'provider_account_id'
    | 'email'
    | 'hosted_domain'
    | 'created_at'
    | 'uts_import_proof'
  >,
  continuity: ContinuityContext,
  checks: MethodChecks
): ImportedIdentity | IdentityRefusal {
  const { provider } = row;
  if (
    isContinuityProvider(provider) &&
    (provider !== 'gitlab' || continuity.approvedProviders.has(provider))
  ) {
    // Approval is the only switch for continuity. Without it, keep the exact pre-PR reason
    // codes so flag-off refusal telemetry and dashboards do not change.
    if (!continuity.approvedProviders.has(provider)) {
      return provider === 'workos' ? 'workos_authority_unsynced' : 'unsupported_provider';
    }
    const decision = resolveContinuityIdentity(
      {
        provider,
        providerAccountId: row.provider_account_id,
        email: row.email,
        createdAt: new Date(row.created_at).toISOString(),
      },
      continuityProofFor(row.uts_import_proof),
      continuity
    );
    if (decision.status === 'importable') return decision.identity;
    if (decision.status === 'needs_registration') {
      checks.needsRegistration = true;
      return decision.identity;
    }
    if (decision.status === 'refused') return decision.reason;
    return 'unsupported_provider';
  }
  if (
    provider !== 'google' &&
    provider !== 'github' &&
    provider !== 'gitlab' &&
    provider !== 'discord' &&
    provider !== 'email'
  )
    return 'unsupported_provider';
  let subject = row.provider_account_id;
  let hostedDomain = row.hosted_domain;
  let verifiedEmail: string | null = null;
  let nonProductionProof = false;
  if (provider === 'email' || row.uts_import_proof === null) {
    verifiedEmail = verifiedProviderEmail(row);
  } else {
    // New negative proof never falls back to older mailbox evidence.
    const proof = utsAuthMethodProofSchema.safeParse(row.uts_import_proof).data;
    const verified = proof?.verifiedEmail ? getDeliveredEmailAddress(proof.verifiedEmail) : null;
    if (
      proof?.provider === provider &&
      proof.providerAccountId === subject &&
      proof.subject === subject &&
      verified !== null &&
      verified === getDeliveredEmailAddress(row.email)
    ) {
      verifiedEmail = verified;
      hostedDomain = proof.googleHostedDomain ?? null;
      nonProductionProof =
        continuity.sourceEnvironment === 'production' && proof.sourceEnvironment !== 'production';
    }
  }
  if (provider === 'google' && verifiedEmail !== null) {
    const hasHostedDomain =
      !!hostedDomain && hostedDomain !== hosted_domain_specials.non_workspace_google_account;
    if (!googleEmailIsAuthoritative(verifiedEmail, hasHostedDomain)) verifiedEmail = null;
  }
  if (nonProductionProof) {
    if (verifiedEmail === checks.primaryEmail) checks.refreshesPrimary = true;
    verifiedEmail = null;
  }
  if (provider === 'email') {
    subject = getDeliveredEmailAddress(subject);
    if (verifiedEmail !== subject) return 'unverified_email_method';
  }
  return {
    provider,
    provider_subject: subject,
    verified_email: verifiedEmail,
    workos_connection_id: null,
    linked_at: new Date(row.created_at).toISOString(),
  };
}

export function isUtsAccountCanary(
  userId: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return (
    env.VERCEL_ENV === 'production' &&
    env.VERCEL_TARGET_ENV === 'production' &&
    env.UTS_ACCOUNT_IMPORT_CANARY_ID === userId
  );
}

/** Read the account and its credentials together, without holding a Web DB transaction over HTTP. */
export async function loadUtsAccountSnapshot(
  userId: string,
  mode: 'manual' | 'bulk' = 'manual',
  readContinuity: UtsImportContinuityReader = createUtsImportContinuityReader()
): Promise<AccountSnapshotResult> {
  const continuity = continuityContextFromEnv(process.env, {
    openai: OPENAI_ISSUER,
    claude: CLAUDE_OIDC_ISSUER,
  });
  const first = await readSnapshot(userId, mode, continuity);
  if (first.outcome !== 'needs_registration') return first;
  const result = await readContinuity();
  if (result.status === 'unavailable') {
    return {
      outcome: 'temporarily_unavailable',
      reason: 'uts_registration_unavailable',
      retryAfterMs: result.retryAfterMs,
    };
  }
  if (result.status === 'invalid') {
    return { outcome: 'unsupported_snapshot', reason: 'uts_registration_evidence_invalid' };
  }
  // Re-read primary authority after the remote wait; a new hold or withdrawal must still win.
  const qualified = await readSnapshot(userId, mode, { ...continuity, uts: result.registrations });
  if (qualified.outcome === 'needs_registration')
    throw new Error('Missing continuity qualification');
  return qualified;
}

export async function loadGuidedUtsAccountSnapshot(
  userId: string,
  guided: GuidedRead,
  transaction?: DrizzleTransaction
): Promise<GuidedSnapshotReview> {
  return readSnapshot(
    userId,
    'manual',
    continuityContextFromEnv(process.env, { openai: OPENAI_ISSUER, claude: CLAUDE_OIDC_ISSUER }),
    guided,
    transaction
  );
}

function withAccountRead<T>(
  transaction: DrizzleTransaction | undefined,
  read: (tx: DrizzleTransaction) => Promise<T>
): Promise<T> {
  return transaction
    ? read(transaction)
    : db.transaction(read, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

function readSnapshot(
  userId: string,
  mode: 'manual' | 'bulk',
  continuity: ContinuityContext
): Promise<SnapshotRead>;
function readSnapshot(
  userId: string,
  mode: 'manual',
  continuity: ContinuityContext,
  guided: GuidedRead,
  transaction?: DrizzleTransaction
): Promise<GuidedSnapshotReview>;
function readSnapshot(
  userId: string,
  mode: 'manual' | 'bulk',
  continuity: ContinuityContext,
  guided?: GuidedRead,
  transaction?: DrizzleTransaction
): Promise<SnapshotRead | GuidedSnapshotReview> {
  return withAccountRead(transaction, async (tx): Promise<SnapshotRead | GuidedSnapshotReview> => {
    const user = await tx.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, userId),
      columns: {
        id: true,
        google_user_email: true,
        updated_at: true,
        blocked_reason: true,
        blocked_at: true,
        account_deletion_requested_at: true,
      },
    });
    if (!user) {
      return { outcome: 'no_available_account', reason: 'account_missing' } as const;
    }
    if (isSoftDeletedBlockedReason(user.blocked_reason)) {
      return { outcome: 'no_available_account', reason: 'account_deleted' } as const;
    }
    if (isDeletionInProgressBlockedReason(user.blocked_reason)) {
      return { outcome: 'no_available_account', reason: 'account_deletion_in_progress' } as const;
    }
    const requestedAt = Date.parse(user.account_deletion_requested_at ?? '');
    if (
      user.account_deletion_requested_at &&
      (mode === 'manual' ||
        !Number.isFinite(requestedAt) ||
        Date.now() - requestedAt < DELETION_INTENT_HOLD_MS)
    ) {
      return { outcome: 'no_available_account', reason: 'account_deletion_requested' } as const;
    }
    const authority = await readUserAuthorityVersion(tx, user.id);
    if (authority?.deleted)
      return { outcome: 'no_available_account', reason: 'account_deleted' } as const;
    // Receipt cleanup and disabling producers do not retire an accepted correction obligation.
    const correction = await tx.query.uts_mailbox_proof_corrections.findFirst({
      where: eq(uts_mailbox_proof_corrections.user_id, userId),
      columns: { id: true },
    });
    if (correction) {
      return {
        outcome: 'unsupported_snapshot',
        reason: 'mailbox_proof_correction_pending',
      } as const;
    }
    if (guided !== undefined && isBlockedAccount(user))
      return { outcome: 'no_available_account', reason: 'account_blocked' };
    const primaryEmail = getDeliveredEmailAddress(user.google_user_email);
    const domain = getLowerDomainFromEmail(primaryEmail);
    if (domain === null)
      return { outcome: 'unsupported_snapshot', reason: 'invalid_primary_email' };
    const sso = await resolveSsoAuthorityForDomain(domain, tx);
    if (guided === undefined && sso.status !== 'not_required') {
      return {
        outcome: 'unsupported_snapshot',
        reason: sso.status === 'required' ? 'sso_domain_required' : 'sso_policy_misconfigured',
      };
    }
    let company:
      | (GuidedWorkosBinding & {
          role: NonNullable<AccountImportRequest['sso_authority']>['role'];
          updatedAt: string;
        })
      | undefined;
    if (sso.status === 'required') {
      const workos = guided?.workos;
      if (!workos || workos.appOrganizationId !== sso.sourceOrganizationId)
        return { outcome: 'company', status: 'required' };
      const membership = await tx.query.organization_memberships.findFirst({
        where: and(
          eq(organization_memberships.organization_id, workos.appOrganizationId),
          eq(organization_memberships.kilo_user_id, user.id)
        ),
        columns: { role: true, updated_at: true },
      });
      const role = OrgRoleSchema.safeParse(membership?.role);
      if (!membership || !role.success) return { outcome: 'company', status: 'misconfigured' };
      company = { ...workos, role: role.data, updatedAt: membership.updated_at };
    } else if (sso.status !== 'not_required') {
      return { outcome: 'company', status: 'misconfigured' };
    }
    const methods = await tx.query.user_auth_provider.findMany({
      where: eq(user_auth_provider.kilo_user_id, userId),
      columns: {
        provider: true,
        provider_account_id: true,
        email: true,
        hosted_domain: true,
        created_at: true,
        uts_import_proof: true,
      },
      limit: 33,
    });
    if (methods.length > 32) {
      return { outcome: 'unsupported_snapshot', reason: 'too_many_identities' } as const;
    }
    const holds = await tx
      .select({
        provider: proofHolds.receipt_provider,
        method: proofHolds.receipt_method,
        pending: sql<boolean>`bool_or(${proofHolds.hold_until} > now())`,
        observedAt: sql<string>`max(${proofHolds.receipt_at})::text`,
      })
      .from(proofHolds)
      .where(
        and(
          eq(proofHolds.user_id, userId),
          eq(proofHolds.cancelled, false),
          isNotNull(proofHolds.receipt_at)
        )
      )
      .groupBy(proofHolds.receipt_provider, proofHolds.receipt_method);
    if (holds.some(hold => hold.pending)) {
      return { outcome: 'unsupported_snapshot', reason: 'mailbox_proof_pending' } as const;
    }
    const identities: ImportedIdentity[] = [];
    const checks = { needsRegistration: false, refreshesPrimary: false, primaryEmail };
    const preserveLegacySubjects = webAuthorityEnabled();
    const pending: PendingMethod[] | undefined = guided === undefined ? undefined : [];
    let used = 0;
    let companyConnection: string | undefined;
    for (const row of methods) {
      const provider = guided === undefined ? undefined : reconnectProvider(row.provider);
      if (provider === 'workos' && !company) return { outcome: 'company', status: 'misconfigured' };
      const replacement = guided?.replacements.find(
        item => item.provider === provider && item.oldSubject === row.provider_account_id
      );
      if (replacement) {
        if (await guidedSubjectOwnedElsewhere(tx, user.id, replacement))
          return { outcome: 'identity_taken' };
        used++;
        if (replacement.provider === 'workos') {
          if (
            !replacement.workosConnectionId ||
            (companyConnection !== undefined &&
              companyConnection !== replacement.workosConnectionId)
          )
            return { outcome: 'company', status: 'misconfigured' };
          companyConnection = replacement.workosConnectionId;
        }
        const identity = {
          provider: replacement.provider,
          provider_subject: replacement.subject,
          legacy_provider_subject: row.provider_account_id,
          verified_email: null,
          workos_connection_id:
            replacement.provider === 'workos' ? (companyConnection ?? null) : null,
          linked_at: new Date(row.created_at).toISOString(),
        };
        identities.push(identity);
        continue;
      }
      const identity = identityFor(row, continuity, checks);
      if (
        pending &&
        provider !== undefined &&
        (typeof identity === 'string' || checks.needsRegistration)
      ) {
        checks.needsRegistration = false;
        pending.push({ provider, oldSubject: row.provider_account_id });
        continue;
      }
      if (typeof identity === 'string') {
        if (identity === 'uts_registration_unavailable') {
          return { outcome: 'temporarily_unavailable', reason: identity, retryAfterMs: 0 };
        }
        return { outcome: 'unsupported_snapshot', reason: identity };
      }
      if (
        preserveLegacySubjects &&
        row.provider !== 'email' &&
        identity.provider_subject !== row.provider_account_id
      ) {
        identity.legacy_provider_subject = row.provider_account_id;
      }
      const hold = holds.find(
        candidate =>
          candidate.provider === row.provider && candidate.method === row.provider_account_id
      );
      const proof = hold && utsAuthMethodProofSchema.safeParse(row.uts_import_proof).data;
      if (
        hold &&
        (!proof ||
          Date.parse(proof.observedAt) <=
            Date.parse(hold.observedAt) + MAILBOX_OBSERVATION_WINDOW_MS)
      ) {
        identity.verified_email = null;
      }
      identities.push(identity);
    }
    if (company && !methods.some(method => method.provider === 'workos'))
      return { outcome: 'company', status: 'misconfigured' };
    if (guided !== undefined && used !== guided.replacements.length)
      return { outcome: 'unsupported_snapshot', reason: 'unsupported_provider' };
    const primaryProved = identities.some(identity => identity.verified_email === primaryEmail);
    // Ordinary imports require an independent observation of the exact current primary.
    if (guided === undefined && !primaryProved) {
      if (checks.refreshesPrimary)
        return { outcome: 'unsupported_snapshot', reason: 'mailbox_proof_refresh_required' };
      return { outcome: 'unverified_primary_email', reason: 'unverified_primary_email' };
    }
    const credentials = await tx.query.passkey_credentials.findMany({
      where: eq(passkey_credentials.kilo_user_id, userId),
      columns: {
        credential_id: true,
        public_key: true,
        sign_count: true,
        transports: true,
        device_type: true,
        backed_up: true,
        aaguid: true,
        name: true,
        created_at: true,
      },
      limit: ACCOUNT_IMPORT_MAX_PASSKEYS + 1,
    });
    // Read one row past the cap so an over-limit account is refused, never truncated.
    if (credentials.length > ACCOUNT_IMPORT_MAX_PASSKEYS) {
      return {
        outcome: guided === undefined ? 'unsupported_snapshot' : 'passkey_review',
        reason: 'too_many_passkeys',
      };
    }
    const passkeys: AccountImportRequest['passkeys'] = [];
    // This is the WebAuthn user handle used to enroll the legacy credential.
    const userHandle =
      credentials.length === 0 ? '' : createHash('sha256').update(user.id).digest('base64url');
    for (const credential of credentials) {
      if (credential.device_type !== 'singleDevice' && credential.device_type !== 'multiDevice') {
        return {
          outcome: guided === undefined ? 'unsupported_snapshot' : 'passkey_review',
          reason: 'unsupported_passkey',
        };
      }
      passkeys.push({
        credential_id: credential.credential_id,
        public_key: credential.public_key,
        sign_count: credential.sign_count,
        transports: credential.transports ?? [],
        backup_eligible: credential.device_type === 'multiDevice',
        backed_up: credential.backed_up,
        // Web stores this metadata as text; keep only what enrollment would record.
        aaguid: aaguidOrNull(credential.aaguid),
        name: credential.name ?? 'Passkey',
        user_handle: userHandle,
        created_at: new Date(credential.created_at).toISOString(),
      });
    }
    const snapshot = {
      app_user_id: user.id,
      primary_email: primaryEmail,
      status: isBlockedAccount(user) ? 'blocked' : 'active',
      verified_identities: identities,
      sso_authority:
        company && companyConnection
          ? {
              app_organization_id: company.appOrganizationId,
              workos_connection_id: companyConnection,
              workos_organization_id: company.workosOrganizationId,
              role: company.role,
            }
          : null,
      passkeys,
      source_version: authority?.version ?? Date.parse(user.updated_at),
    } satisfies AccountImportRequest;
    if (guided === undefined || pending === undefined) {
      if (checks.needsRegistration) {
        return AccountImportRequestSchema.safeParse(snapshot).success
          ? { outcome: 'needs_registration' }
          : { outcome: 'unsupported_snapshot', reason: 'invalid_snapshot_contract' };
      }
      return { outcome: 'snapshot', snapshot };
    }
    if (passkeys.some(passkey => !ImportedPasskeySchema.safeParse(passkey).success))
      return { outcome: 'passkey_review', reason: 'unsupported_passkey' };
    const current = {
      fingerprint: createHash('sha256')
        .update(
          JSON.stringify([
            user.id,
            primaryEmail,
            user.updated_at,
            snapshot.source_version,
            company,
            methods.map(method => JSON.stringify(method)).sort(),
            passkeys
              .map(({ sign_count: _signCount, ...passkey }) => JSON.stringify(passkey))
              .sort(),
          ])
        )
        .digest('hex'),
      primaryEmail,
      hasPasskeys: passkeys.length > 0,
      passkeyIds: passkeys.map(passkey => passkey.credential_id),
      providers: methods.map(method => method.provider),
      methodKeys: methods.map(method =>
        guidedMethodKey(method.provider, method.provider_account_id)
      ),
      company,
      needsMailbox: !primaryProved && guided.confirmedPrimaryEmail !== primaryEmail,
    };
    if (pending.length !== 0 || current.needsMailbox) {
      pending.sort(
        (a, b) =>
          Number(b.provider === 'workos') - Number(a.provider === 'workos') ||
          a.provider.localeCompare(b.provider) ||
          a.oldSubject.localeCompare(b.oldSubject)
      );
      return { outcome: 'guided', pending, current };
    }
    if (!AccountImportRequestSchema.safeParse(snapshot).success)
      return { outcome: 'unsupported_snapshot', reason: 'unsupported_provider' };
    return { outcome: 'snapshot', snapshot, current } as const;
  });
}
