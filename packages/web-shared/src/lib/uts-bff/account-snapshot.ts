import 'server-only';
import { createHash } from 'node:crypto';
import { and, eq, gt, gte, lt, sql } from 'drizzle-orm';
import {
  kilocode_users,
  passkey_credentials,
  user_auth_provider,
  uts_auth_import_handoffs as proofHolds,
  uts_mailbox_proof_corrections as proofCorrections,
} from '@kilocode/db/schema';
import {
  isSoftDeletedBlockedReason,
  isDeletionInProgressBlockedReason,
} from '@kilocode/db/user-soft-delete';
import {
  AccountImportRequestSchema,
  aaguidOrNull,
  googleEmailIsAuthoritative,
  type AccountImportRequest,
  type AccountImportContinuityRead,
} from '@kilocode/uts-contracts';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
import { resolveSsoAuthoritiesForDomains } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { CLAUDE_OIDC_ISSUER } from '@kilocode/web-shared/lib/auth/claude/config';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';
import { verifiedProviderEmail } from '@kilocode/web-shared/lib/user/verified-provider-email';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { readWebAuthorityAdmission, webAuthorityAdmissionEnabled } from './web-authority-admission';
import { webAuthorityEnabled } from './web-authority-outbox';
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

type ImportedIdentity = AccountImportRequest['verified_identities'][number];

// The resend window outlives both a sign-in code and its confirmation reservation.
const DELETION_INTENT_HOLD_MS = 60 * 60_000;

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
        | 'authority_not_enrolled'
        | 'authority_work_pending'
        | 'too_many_identities'
        | 'invalid_snapshot_contract'
        | 'too_many_passkeys'
        | 'unsupported_passkey';
    };

export type AccountSnapshotResult =
  | { outcome: 'snapshot'; snapshot: AccountImportRequest }
  | AccountSnapshotRefusal;
type SnapshotRead = AccountSnapshotResult | { outcome: 'needs_registration' };
type SnapshotEntry = { id: string; source: AccountSnapshotResult };
type SnapshotPhase = { phase: 'ready'; entries: SnapshotEntry[] } | { phase: 'needs_registration' };
type SnapshotMode = 'manual' | 'bulk';

export const UTS_ACCOUNT_SNAPSHOT_PAGE_SIZE = 500;
const MAX_IDENTITIES = 32;
const MAX_PASSKEYS = 16;
const snapshotTransaction = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

const userColumns = {
  id: kilocode_users.id,
  google_user_email: kilocode_users.google_user_email,
  updated_at: kilocode_users.updated_at,
  blocked_reason: kilocode_users.blocked_reason,
  blocked_at: kilocode_users.blocked_at,
  account_deletion_requested_at: kilocode_users.account_deletion_requested_at,
};
type SnapshotUser = Pick<typeof kilocode_users.$inferSelect, keyof typeof userColumns>;
const methodColumns = {
  provider: user_auth_provider.provider,
  provider_account_id: user_auth_provider.provider_account_id,
  email: user_auth_provider.email,
  hosted_domain: user_auth_provider.hosted_domain,
  created_at: user_auth_provider.created_at,
  uts_import_proof: user_auth_provider.uts_import_proof,
};
type SnapshotMethod = Pick<typeof user_auth_provider.$inferSelect, keyof typeof methodColumns>;
const passkeyColumns = {
  credential_id: passkey_credentials.credential_id,
  public_key: passkey_credentials.public_key,
  sign_count: passkey_credentials.sign_count,
  transports: passkey_credentials.transports,
  device_type: passkey_credentials.device_type,
  backed_up: passkey_credentials.backed_up,
  aaguid: passkey_credentials.aaguid,
  name: passkey_credentials.name,
  created_at: passkey_credentials.created_at,
};
type SnapshotPasskey = Pick<typeof passkey_credentials.$inferSelect, keyof typeof passkeyColumns>;
const accountMissing = { outcome: 'no_available_account', reason: 'account_missing' } as const;

type MethodChecks = { needsRegistration: boolean; refreshesPrimary: boolean; primaryEmail: string };

/** The stored proof observation, or null when it is absent or no longer a valid assertion. */
function continuityProofFor(stored: unknown): ContinuityProof | null {
  const parsed = utsAuthMethodProofSchema.safeParse(stored);
  if (!parsed.success) return null;
  const proof = parsed.data;
  if (!isContinuityProvider(proof.provider)) return null;
  return {
    provider: proof.provider,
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
  row: SnapshotMethod,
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
  // Other providers may have pairwise subjects; a shared issuer alone is not continuity.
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

function availabilityRefusal(
  user: SnapshotUser,
  mode: SnapshotMode,
  now: number
): AccountSnapshotRefusal | undefined {
  if (isSoftDeletedBlockedReason(user.blocked_reason)) {
    return { outcome: 'no_available_account', reason: 'account_deleted' };
  }
  if (isDeletionInProgressBlockedReason(user.blocked_reason)) {
    return { outcome: 'no_available_account', reason: 'account_deletion_in_progress' };
  }
  if (user.account_deletion_requested_at !== null) {
    const requestedAt = Date.parse(user.account_deletion_requested_at);
    if (
      mode === 'manual' ||
      !Number.isFinite(requestedAt) ||
      now - requestedAt < DELETION_INTENT_HOLD_MS
    ) {
      return { outcome: 'no_available_account', reason: 'account_deletion_requested' };
    }
  }
  return undefined;
}

function groupByAccount<Row extends { userId: string }>(rows: Row[]): Map<string, Row[]> {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const group = groups.get(row.userId);
    if (group) group.push(row);
    else groups.set(row.userId, [row]);
  }
  return groups;
}

// LIMIT within the lateral join bounds work and returned rows per account even on overflow.
// The equality correlates to the kilo_user_id index, rather than ranking all matching rows.
const candidateId = sql<string>`candidate.id`;
const receiptIsUsable = sql`${proofHolds.cancelled} = false and ${proofHolds.receipt_at} is not null`;

async function readProofFences(tx: DrizzleTransaction, ids: string[]) {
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

function snapshotContinuity(registration?: AccountImportContinuityRead): ContinuityContext {
  const context = continuityContextFromEnv(process.env, {
    openai: OPENAI_ISSUER,
    claude: CLAUDE_OIDC_ISSUER,
  });
  if (registration?.status === 'read') context.uts = registration.registrations;
  return context;
}

function registrationUnavailable(retryAfterMs: number): AccountSnapshotRefusal {
  return {
    outcome: 'temporarily_unavailable',
    reason: 'uts_registration_unavailable',
    retryAfterMs,
  };
}

async function readMethods(tx: DrizzleTransaction, ids: string[]) {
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

async function readPasskeys(tx: DrizzleTransaction, ids: string[]) {
  const passkey = tx
    .select(passkeyColumns)
    .from(passkey_credentials)
    .where(eq(passkey_credentials.kilo_user_id, candidateId))
    .limit(MAX_PASSKEYS + 1)
    .as('account_passkey');
  return groupByAccount(
    await tx
      .select({
        userId: candidateId,
        credential_id: passkey.credential_id,
        public_key: passkey.public_key,
        sign_count: passkey.sign_count,
        transports: passkey.transports,
        device_type: passkey.device_type,
        backed_up: passkey.backed_up,
        aaguid: passkey.aaguid,
        name: passkey.name,
        created_at: passkey.created_at,
      })
      .from(sql`unnest(${sql.param(ids)}::text[]) as candidate(id)`)
      .innerJoinLateral(passkey, sql`true`)
  );
}

function snapshotFromPasskeys(
  user: SnapshotUser,
  primaryEmail: string,
  identities: ImportedIdentity[],
  credentials: SnapshotPasskey[],
  sourceVersion: number
): AccountSnapshotResult {
  if (credentials.length > MAX_PASSKEYS) {
    return { outcome: 'unsupported_snapshot', reason: 'too_many_passkeys' };
  }
  const passkeys: AccountImportRequest['passkeys'] = [];
  // This is the WebAuthn user handle used to enroll the legacy credential.
  const userHandle =
    credentials.length === 0 ? '' : createHash('sha256').update(user.id).digest('base64url');
  for (const credential of credentials) {
    if (credential.device_type !== 'singleDevice' && credential.device_type !== 'multiDevice') {
      return { outcome: 'unsupported_snapshot', reason: 'unsupported_passkey' };
    }
    passkeys.push({
      credential_id: credential.credential_id,
      public_key: credential.public_key,
      sign_count: credential.sign_count,
      transports: credential.transports ?? [],
      backup_eligible: credential.device_type === 'multiDevice',
      backed_up: credential.backed_up,
      aaguid: aaguidOrNull(credential.aaguid),
      name: credential.name ?? 'Passkey',
      user_handle: userHandle,
      created_at: new Date(credential.created_at).toISOString(),
    });
  }
  return {
    outcome: 'snapshot',
    snapshot: {
      app_user_id: user.id,
      primary_email: primaryEmail,
      status: isBlockedAccount(user) ? 'blocked' : 'active',
      verified_identities: identities,
      sso_authority: null,
      passkeys,
      source_version: sourceVersion,
    },
  };
}

async function readSnapshotUsers(
  tx: DrizzleTransaction,
  users: SnapshotUser[],
  mode: SnapshotMode,
  registration?: AccountImportContinuityRead
): Promise<Map<string, SnapshotRead>> {
  const results = new Map<string, SnapshotRead>();
  const available: { user: SnapshotUser; primaryEmail: string; domain: string }[] = [];
  const availableIds: string[] = [];
  const domains = new Set<string>();
  const now = Date.now();
  for (const user of users) {
    const refusal = availabilityRefusal(user, mode, now);
    if (refusal) {
      results.set(user.id, refusal);
      continue;
    }
    availableIds.push(user.id);
  }
  if (availableIds.length === 0) return results;
  const held = mode === 'bulk' && webAuthorityAdmissionEnabled();
  const knownVersions = webAuthorityEnabled()
    ? await readWebAuthorityAdmission(tx, availableIds)
    : undefined;
  const fences = await readProofFences(tx, availableIds);
  for (const user of users) {
    if (results.has(user.id)) continue;
    const authority = knownVersions?.get(user.id);
    if (authority?.deleted) {
      results.set(user.id, { outcome: 'no_available_account', reason: 'account_deleted' });
      continue;
    }
    if (held && (authority?.enrolled !== true || authority.pending)) {
      results.set(user.id, {
        outcome: 'unsupported_snapshot',
        reason: authority?.enrolled ? 'authority_work_pending' : 'authority_not_enrolled',
      });
      continue;
    }
    const fence = fences.get(user.id);
    if (!fence) throw new Error('Missing Web import proof fence');
    if (fence.correction) {
      results.set(user.id, {
        outcome: 'unsupported_snapshot',
        reason: 'mailbox_proof_correction_pending',
      });
      continue;
    }
    const primaryEmail = getDeliveredEmailAddress(user.google_user_email);
    const domain = getLowerDomainFromEmail(primaryEmail);
    if (domain === null) {
      results.set(user.id, { outcome: 'unsupported_snapshot', reason: 'invalid_primary_email' });
      continue;
    }
    available.push({ user, primaryEmail, domain });
    domains.add(domain);
  }

  const authorities = await resolveSsoAuthoritiesForDomains(domains, tx);
  const methodIds: string[] = [];
  for (const { user, domain } of available) {
    const sso = authorities.get(domain);
    if (sso?.status === 'not_required') methodIds.push(user.id);
    else
      results.set(user.id, {
        outcome: 'unsupported_snapshot',
        reason: sso?.status === 'required' ? 'sso_domain_required' : 'sso_policy_misconfigured',
      });
  }
  if (methodIds.length === 0) return results;
  const methodsById = await readMethods(tx, methodIds);
  const continuity = snapshotContinuity(registration);
  const passkeyCandidates: {
    user: SnapshotUser;
    primaryEmail: string;
    identities: ImportedIdentity[];
    needsRegistration: boolean;
  }[] = [];
  const passkeyIds: string[] = [];
  for (const { user, primaryEmail } of available) {
    if (results.has(user.id)) continue;
    const methods = methodsById.get(user.id) ?? [];
    if (methods.length > MAX_IDENTITIES) {
      results.set(user.id, { outcome: 'unsupported_snapshot', reason: 'too_many_identities' });
      continue;
    }
    if (fences.get(user.id)?.pending) {
      results.set(user.id, { outcome: 'unsupported_snapshot', reason: 'mailbox_proof_pending' });
      continue;
    }
    const identities: ImportedIdentity[] = [];
    let primaryProved = false;
    const checks = { needsRegistration: false, refreshesPrimary: false, primaryEmail };
    for (const row of methods) {
      const identity = identityFor(row, continuity, checks);
      if (typeof identity === 'string') {
        results.set(
          user.id,
          identity === 'uts_registration_unavailable'
            ? registrationUnavailable(0)
            : { outcome: 'unsupported_snapshot', reason: identity }
        );
        break;
      }
      if (
        webAuthorityEnabled() &&
        row.provider !== 'email' &&
        identity.provider_subject !== row.provider_account_id
      )
        identity.legacy_provider_subject = row.provider_account_id;
      if (row.latestReceiptAt !== null) {
        const proof = utsAuthMethodProofSchema.safeParse(row.uts_import_proof).data;
        if (
          !proof ||
          Date.parse(proof.observedAt) <=
            Date.parse(row.latestReceiptAt) + MAILBOX_OBSERVATION_WINDOW_MS
        ) {
          identity.verified_email = null;
        }
      }
      if (identity.verified_email === primaryEmail) primaryProved = true;
      identities.push(identity);
    }
    if (results.has(user.id)) continue;
    // Do not seed a primary-email link with unverified provider profile data.
    if (!primaryProved) {
      results.set(
        user.id,
        checks.refreshesPrimary
          ? { outcome: 'unsupported_snapshot', reason: 'mailbox_proof_refresh_required' }
          : { outcome: 'unverified_primary_email', reason: 'unverified_primary_email' }
      );
      continue;
    }
    passkeyCandidates.push({
      user,
      primaryEmail,
      identities,
      needsRegistration: checks.needsRegistration,
    });
    passkeyIds.push(user.id);
  }
  if (passkeyIds.length === 0) return results;
  const passkeysById = await readPasskeys(tx, passkeyIds);
  for (const { user, primaryEmail, identities, needsRegistration } of passkeyCandidates) {
    let result: SnapshotRead = snapshotFromPasskeys(
      user,
      primaryEmail,
      identities,
      passkeysById.get(user.id) ?? [],
      knownVersions?.get(user.id)?.version ?? Date.parse(user.updated_at)
    );
    if (needsRegistration && result.outcome === 'snapshot') {
      if (!AccountImportRequestSchema.safeParse(result.snapshot).success) {
        result = { outcome: 'unsupported_snapshot', reason: 'invalid_snapshot_contract' };
      } else if (registration === undefined) {
        result = { outcome: 'needs_registration' };
      } else if (registration.status === 'unavailable') {
        result = registrationUnavailable(registration.retryAfterMs);
      } else if (registration.status === 'invalid') {
        result = { outcome: 'unsupported_snapshot', reason: 'uts_registration_evidence_invalid' };
      } else {
        throw new Error('Missing continuity qualification');
      }
    }
    results.set(user.id, result);
  }
  return results;
}

async function readSnapshotMapByIds(
  tx: DrizzleTransaction,
  ids: readonly string[],
  mode: SnapshotMode,
  registration?: AccountImportContinuityRead
): Promise<Map<string, SnapshotRead>> {
  if (ids.length > UTS_ACCOUNT_SNAPSHOT_PAGE_SIZE)
    throw new RangeError('Too many UTS snapshot IDs');
  if (ids.length === 0) return new Map();
  const byId = new Map<string, SnapshotRead>();
  for (const id of ids) byId.set(id, accountMissing);
  const users = await tx
    .select(userColumns)
    .from(kilocode_users)
    .where(eq(kilocode_users.id, sql`any(${sql.param([...byId.keys()])}::text[])`));
  for (const [id, source] of await readSnapshotUsers(tx, users, mode, registration))
    byId.set(id, source);
  return byId;
}

function snapshotPhase(rows: Iterable<[string, SnapshotRead]>): SnapshotPhase {
  const entries: SnapshotEntry[] = [];
  for (const [id, source] of rows) {
    if (source.outcome === 'needs_registration') return { phase: 'needs_registration' };
    entries.push({ id, source });
  }
  return { phase: 'ready', entries };
}

/** Read trusted facts within the caller's primary repeatable-read transaction. */
export async function readUtsAccountSnapshotsByIds(
  tx: DrizzleTransaction,
  ids: readonly string[],
  registration?: AccountImportContinuityRead
): Promise<SnapshotPhase> {
  return snapshotPhase(await readSnapshotMapByIds(tx, ids, 'bulk', registration));
}

/** Select candidate IDs and classify them under the same primary repeatable-read snapshot. */
export async function readUtsAccountSnapshotPage(
  tx: DrizzleTransaction,
  {
    lowerInclusive,
    upperExclusive,
    cursor,
    limit,
  }: {
    lowerInclusive: string | null;
    upperExclusive: string | null;
    cursor: string | null;
    limit: number;
  },
  registration?: AccountImportContinuityRead
): Promise<SnapshotPhase> {
  if (!Number.isInteger(limit) || limit < 1 || limit > UTS_ACCOUNT_SNAPSHOT_PAGE_SIZE) {
    throw new RangeError('Invalid UTS snapshot page size');
  }
  const users = await tx
    .select(userColumns)
    .from(kilocode_users)
    .where(
      and(
        lowerInclusive === null ? undefined : gte(kilocode_users.id, lowerInclusive),
        upperExclusive === null ? undefined : lt(kilocode_users.id, upperExclusive),
        cursor === null ? undefined : gt(kilocode_users.id, cursor)
      )
    )
    .orderBy(kilocode_users.id)
    .limit(limit);
  const results = await readSnapshotUsers(tx, users, 'bulk', registration);
  return snapshotPhase(
    users.map(({ id }) => {
      const source = results.get(id);
      if (!source) throw new Error('Missing classification for UTS snapshot candidate');
      return [id, source];
    })
  );
}

/** Complete the read before handing any snapshot to the HTTP sender. */
export async function loadUtsAccountSnapshots(
  ids: readonly string[],
  mode: SnapshotMode = 'bulk',
  readContinuity: UtsImportContinuityReader = createUtsImportContinuityReader()
): Promise<Map<string, AccountSnapshotResult>> {
  let rows = await db.transaction(tx => readSnapshotMapByIds(tx, ids, mode), snapshotTransaction);
  if ([...rows.values()].some(source => source.outcome === 'needs_registration')) {
    const registration = await readContinuity();
    rows = await db.transaction(
      tx => readSnapshotMapByIds(tx, ids, mode, registration),
      snapshotTransaction
    );
  }
  const result = new Map<string, AccountSnapshotResult>();
  for (const [id, source] of rows) {
    if (source.outcome === 'needs_registration')
      throw new Error('Missing continuity qualification');
    result.set(id, source);
  }
  return result;
}

export async function loadUtsAccountSnapshot(
  userId: string,
  mode: SnapshotMode = 'manual',
  readContinuity?: UtsImportContinuityReader
): Promise<AccountSnapshotResult> {
  return (
    (await loadUtsAccountSnapshots([userId], mode, readContinuity)).get(userId) ?? accountMissing
  );
}
