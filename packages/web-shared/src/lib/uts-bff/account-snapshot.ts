import 'server-only';
import { createHash } from 'node:crypto';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import {
  kilocode_users,
  passkey_credentials,
  user_auth_provider,
  uts_auth_import_handoffs as proofHolds,
  uts_mailbox_proof_corrections,
} from '@kilocode/db/schema';
import {
  isSoftDeletedBlockedReason,
  isDeletionInProgressBlockedReason,
} from '@kilocode/db/user-soft-delete';
import {
  aaguidOrNull,
  googleEmailIsAuthoritative,
  type AccountImportRequest,
} from '@kilocode/uts-contracts';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { verifiedProviderEmail } from '@kilocode/web-shared/lib/user/verified-provider-email';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { MAILBOX_OBSERVATION_WINDOW_MS, utsAuthMethodProofSchema } from './auth-method-proof';

type ImportedIdentity = AccountImportRequest['verified_identities'][number];

// The resend window outlives both a sign-in code and its confirmation reservation.
const DELETION_INTENT_HOLD_MS = 60 * 60_000;

type IdentityRefusal =
  | 'unsupported_provider'
  | 'workos_authority_unsynced'
  | 'unverified_email_method';
export type AccountSnapshotRefusal =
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
        | 'too_many_passkeys'
        | 'unsupported_passkey';
    };

function identityFor(
  row: Pick<
    typeof user_auth_provider.$inferSelect,
    | 'provider'
    | 'provider_account_id'
    | 'email'
    | 'hosted_domain'
    | 'created_at'
    | 'uts_import_proof'
  >
): ImportedIdentity | IdentityRefusal {
  // Other providers may have pairwise subjects; a shared issuer alone is not continuity.
  const { provider } = row;
  if (provider === 'workos') return 'workos_authority_unsynced';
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
  if (provider === 'email' || row.uts_import_proof === null) {
    verifiedEmail = verifiedProviderEmail(row);
  } else {
    // An observed refusal or a removed claim must not fall back to older mailbox evidence.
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
    }
  }
  if (provider === 'google' && verifiedEmail !== null) {
    const hasHostedDomain =
      !!hostedDomain && hostedDomain !== hosted_domain_specials.non_workspace_google_account;
    if (!googleEmailIsAuthoritative(verifiedEmail, hasHostedDomain)) verifiedEmail = null;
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
  mode: 'manual' | 'bulk' = 'manual'
): Promise<{ outcome: 'snapshot'; snapshot: AccountImportRequest } | AccountSnapshotRefusal> {
  return db.transaction(
    async tx => {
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
      const primaryEmail = getDeliveredEmailAddress(user.google_user_email);
      const domain = getLowerDomainFromEmail(primaryEmail);
      // A one-time import cannot reproduce the authority of an SSO-managed account.
      if (domain === null) {
        return { outcome: 'unsupported_snapshot', reason: 'invalid_primary_email' } as const;
      }
      const sso = await resolveSsoAuthorityForDomain(domain, tx);
      if (sso.status !== 'not_required') {
        return {
          outcome: 'unsupported_snapshot',
          reason: sso.status === 'required' ? 'sso_domain_required' : 'sso_policy_misconfigured',
        } as const;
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
      for (const row of methods) {
        const identity = identityFor(row);
        if (typeof identity === 'string') {
          return { outcome: 'unsupported_snapshot', reason: identity } as const;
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
      // UTS may attach a newly verified identity using primary_email. Never seed that link
      // with an address Web only received as unverified profile data.
      if (!identities.some(identity => identity.verified_email === primaryEmail)) {
        return {
          outcome: 'unverified_primary_email',
          reason: 'unverified_primary_email',
        } as const;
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
        limit: 17,
      });
      if (credentials.length > 16) {
        return { outcome: 'unsupported_snapshot', reason: 'too_many_passkeys' } as const;
      }
      const passkeys: AccountImportRequest['passkeys'] = [];
      // This is the WebAuthn user handle used to enroll the legacy credential.
      const userHandle =
        credentials.length === 0 ? '' : createHash('sha256').update(user.id).digest('base64url');
      for (const credential of credentials) {
        if (credential.device_type !== 'singleDevice' && credential.device_type !== 'multiDevice') {
          return { outcome: 'unsupported_snapshot', reason: 'unsupported_passkey' } as const;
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
        sso_authority: null,
        passkeys,
        source_version: Date.parse(user.updated_at),
      } satisfies AccountImportRequest;
      return { outcome: 'snapshot', snapshot } as const;
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
