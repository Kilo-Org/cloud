import 'server-only';
import { createHash } from 'node:crypto';
import { and, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
  passkey_credentials,
  user_auth_provider,
  uts_auth_import_handoffs as proofHolds,
  uts_mailbox_proof_corrections,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import {
  isSoftDeletedBlockedReason,
  isDeletionInProgressBlockedReason,
} from '@kilocode/db/user-soft-delete';
import {
  AccountImportRequestSchema,
  OrgRoleSchema,
  UTS_LEGACY_IMPORT_METHOD_LIMIT,
  UTS_LEGACY_IMPORT_PASSKEY_LIMIT,
  UTS_WEB_MIRROR_PASSKEY_LIMIT,
  isUtsBaseImportProvider,
  WebMirrorImportRequestSchema,
  type WebMirrorImportRequest,
  aaguidOrNull,
  googleEmailIsAuthoritative,
  type AccountImportContinuityRead,
  type AccountImportRequest,
} from '@kilocode/uts-contracts';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
import {
  ASCII_SSO_DOMAIN,
  domainAuthorityFromClaims,
  resolveSsoAuthoritiesForDomains,
  type SsoAuthorityRow,
  type SsoDomainAuthority,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { hasPendingWorkosRestorationInvite } from '@kilocode/web-shared/lib/organizations/organizations';
import { CLAUDE_OIDC_ISSUER } from '@kilocode/web-shared/lib/auth/claude/config';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';
import { verifiedProviderEmail } from '@kilocode/web-shared/lib/user/verified-provider-email';
import {
  hasPendingDeletionRequest,
  isBlockedAccount,
} from '@kilocode/web-shared/lib/user/account-status';
import { webAuthorityEnabled, type UserAuthorityRecord } from './web-authority-outbox';
import { authorityVersionOrUserUpdatedAt } from './web-authority-events';
import { getWebCopyRpId } from './account-import-config';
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

type SnapshotMode = 'manual' | 'bulk' | 'mirror';
type LegacySsoAuthority = NonNullable<AccountImportRequest['sso_authority']>;
type SsoAuthorityIds = Omit<LegacySsoAuthority, 'role'>;
type SsoAdmission =
  | { kind: 'member'; role: LegacySsoAuthority['role'] }
  | { kind: 'pending_workos_invite' };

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
        | 'authority_effect_pending'
        | 'too_many_identities'
        | 'invalid_snapshot_contract'
        | 'too_many_passkeys'
        | 'unsupported_passkey';
    };

/** The refusal reasons a drain records against an account's import row. */
export type SourceRefusal = AccountSnapshotRefusal['reason'];

export type AccountSnapshotResult =
  | { outcome: 'snapshot'; snapshot: AccountImportRequest }
  | AccountSnapshotRefusal
  // The tick's deadline ended a registration readback; the account was not evaluated.
  | { outcome: 'budget_exhausted' };
type SnapshotRead = AccountSnapshotResult | { outcome: 'needs_registration' };
export type WebMirrorSnapshotResult =
  | { outcome: 'snapshot'; snapshot: WebMirrorImportRequest }
  | AccountSnapshotRefusal
  | { outcome: 'budget_exhausted' };
type MirrorRead = WebMirrorSnapshotResult | { outcome: 'needs_registration' };
/**
 * One account of a batched mirror read: its snapshot answer, or the throw that building it raised.
 * A malformed account then fails alone instead of failing every peer in the wave.
 */
export type WebMirrorAccountRead =
  | WebMirrorSnapshotResult
  | { outcome: 'read_failed'; error: unknown };
type MirrorAccountRead = MirrorRead | { outcome: 'read_failed'; error: unknown };

/** The most provider methods one account may keep; one extra row tells the read it exceeded it. */
const METHOD_ROWS = UTS_LEGACY_IMPORT_METHOD_LIMIT + 1;
/** The passkey cap of the pre-mirror import, whose passkeys are not capped by the mirror limit. */
const LEGACY_PASSKEY_CAP = UTS_LEGACY_IMPORT_PASSKEY_LIMIT;
/**
 * Effects that revoke credentials without changing the method set. One must settle before a mirror
 * snapshot publishes, or its delayed delivery ends the sessions the replacement issues. A method
 * removal is the opposite: the snapshot must publish first, because a removal that lands ahead of
 * its replacement can quarantine an account whose last mirrored method it removes.
 */
const SESSION_ENDING_AUTHORITY_EFFECTS = [
  'end-browser-sessions',
  'end-device-sessions',
  'revoke-api-credentials',
] as const;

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
    sourceEnvironment: proof.sourceEnvironment === 'staging' ? undefined : proof.sourceEnvironment,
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
        observed: row.uts_import_proof !== null,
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
  if (!isUtsBaseImportProvider(provider)) return 'unsupported_provider';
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
export function loadUtsAccountSnapshot(
  userId: string,
  mode: 'manual' | 'bulk' = 'manual',
  readContinuity: UtsImportContinuityReader = createUtsImportContinuityReader()
): Promise<AccountSnapshotResult> {
  return readQualifiedSnapshot(userId, mode, readContinuity);
}

export type WebAccountMirrorOptions = {
  /**
   * The live WorkOS sign-in's source organization, when settlement found a pending restoration
   * invitation. Recheck that invitation in the snapshot; background drains require membership.
   */
  pendingWorkosRestorationFor?: string;
};

export async function loadWebAccountMirror(
  userId: string,
  readContinuity: UtsImportContinuityReader = createUtsImportContinuityReader(),
  continuityRegistrations?: Extract<
    AccountImportContinuityRead,
    { status: 'read' }
  >['registrations'],
  options?: WebAccountMirrorOptions
): Promise<WebMirrorSnapshotResult> {
  // One implementation for one account and many: the batch read answers `read_failed` instead of
  // throwing, and the single read rethrows it as the transaction always did.
  const [read] = await loadWebAccountMirrors(
    [userId],
    readContinuity,
    continuityRegistrations,
    options
  );
  if (read === undefined) throw new Error('Missing Web account mirror');
  if (read.outcome === 'read_failed') throw read.error;
  return read;
}

/** The most accounts one batched mirror read binds into its per-table queries. */
const MIRROR_READ_CHUNK = 64;

function chunkIds(ids: readonly string[], size: number): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += size)
    chunks.push(ids.slice(index, index + size));
  return chunks;
}

/**
 * Read the Web mirror snapshot of many accounts with one query per source table per chunk, so a
 * drain wave costs a constant number of statements instead of one set per account.
 *
 * Each position answers exactly what `loadWebAccountMirror` answers for that id: the same rows are
 * read and the same builder decides; an account whose build throws answers `read_failed` alone.
 * Ids may repeat. The registration readback runs at most once per call and only for the accounts
 * that need it; those are re-read after it, as the single read does, so a new hold or withdrawal
 * still wins. A caller that already resolved that registration evidence (signup planning)
 * passes it in: the first read is then qualified, so a qualifying account is built once
 * instead of twice, while the lazy reader above still runs for any account it leaves
 * unqualified.
 */
export async function loadWebAccountMirrors(
  userIds: readonly string[],
  readContinuity: UtsImportContinuityReader = createUtsImportContinuityReader(),
  continuityRegistrations?: Extract<
    AccountImportContinuityRead,
    { status: 'read' }
  >['registrations'],
  options?: WebAccountMirrorOptions
): Promise<WebMirrorAccountRead[]> {
  if (userIds.length === 0) return [];
  const continuity: ContinuityContext = {
    ...continuityContextFromEnv(process.env, {
      openai: OPENAI_ISSUER,
      claude: CLAUDE_OIDC_ISSUER,
    }),
    ...(continuityRegistrations === undefined ? {} : { uts: continuityRegistrations }),
  };
  const unqualified: string[] = [];
  const results = new Map<string, WebMirrorAccountRead>();
  for (const chunk of chunkIds([...new Set(userIds)], MIRROR_READ_CHUNK)) {
    const reads = await readMirrorSnapshots(chunk, continuity, options);
    for (const [index, read] of reads.entries()) {
      const userId = chunk[index];
      if (read.outcome === 'read_failed') results.set(userId, read);
      else if (read.outcome === 'needs_registration') unqualified.push(userId);
      else results.set(userId, read);
    }
  }
  if (unqualified.length > 0) {
    let registration: AccountImportContinuityRead | null = null;
    try {
      registration = await readContinuity();
    } catch (error) {
      // A readback that throws fails only the accounts that needed it; qualified peers answer.
      for (const userId of unqualified) results.set(userId, { outcome: 'read_failed', error });
    }
    if (registration !== null) {
      if (registration.status === 'budget_exhausted') {
        for (const userId of unqualified) results.set(userId, { outcome: 'budget_exhausted' });
      } else if (registration.status === 'unavailable') {
        for (const userId of unqualified)
          results.set(userId, {
            outcome: 'temporarily_unavailable',
            reason: 'uts_registration_unavailable',
            retryAfterMs: registration.retryAfterMs,
          });
      } else if (registration.status === 'invalid') {
        for (const userId of unqualified)
          results.set(userId, {
            outcome: 'unsupported_snapshot',
            reason: 'uts_registration_evidence_invalid',
          });
      } else {
        const qualified = { ...continuity, uts: registration.registrations };
        for (const chunk of chunkIds(unqualified, MIRROR_READ_CHUNK)) {
          let reads: MirrorAccountRead[];
          try {
            reads = await readMirrorSnapshots(chunk, qualified, options);
          } catch (error) {
            // A failed qualifying re-read fails only its own accounts; other chunks still answer.
            for (const userId of chunk) results.set(userId, { outcome: 'read_failed', error });
            continue;
          }
          for (const [index, read] of reads.entries()) {
            if (read.outcome === 'read_failed') {
              results.set(chunk[index], read);
              continue;
            }
            if (read.outcome === 'needs_registration')
              throw new Error('Missing continuity qualification');
            results.set(chunk[index], read);
          }
        }
      }
    }
  }
  return userIds.map(userId => {
    const read = results.get(userId);
    if (read === undefined) throw new Error('Missing Web account mirror');
    return read;
  });
}

function readQualifiedSnapshot(
  userId: string,
  mode: 'manual' | 'bulk',
  read: UtsImportContinuityReader
): Promise<AccountSnapshotResult>;
async function readQualifiedSnapshot(
  userId: string,
  mode: 'manual' | 'bulk',
  readContinuity: UtsImportContinuityReader
): Promise<AccountSnapshotResult> {
  const continuity = continuityContextFromEnv(process.env, {
    openai: OPENAI_ISSUER,
    claude: CLAUDE_OIDC_ISSUER,
  });
  const first = await readSnapshot(userId, mode, continuity);
  if (first.outcome !== 'needs_registration') return first;
  const result = await readContinuity();
  if (result.status === 'budget_exhausted') return { outcome: 'budget_exhausted' };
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

async function readSnapshot(
  userId: string,
  mode: 'manual' | 'bulk',
  continuity: ContinuityContext
): Promise<SnapshotRead> {
  // One statement on the plain connection is already one MVCC snapshot, so the read skips
  // BEGIN/COMMIT unless a domain needs the canonical resolver fallback; that re-read runs
  // inside the repeatable-read transaction, as before, so its statements share a snapshot.
  const direct = await readSnapshotRows(db, [userId], LEGACY_PASSKEY_CAP + 1, false);
  if (direct !== null) return buildSnapshot(userId, mode, continuity, rowsFor(direct, userId));
  return db.transaction(
    async (tx): Promise<SnapshotRead> => {
      const rows = await readSnapshotRows(tx, [userId], LEGACY_PASSKEY_CAP + 1, true);
      if (rows === null) throw new Error('Missing snapshot rows');
      return buildSnapshot(userId, mode, continuity, rowsFor(rows, userId));
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

async function readPendingRestorationInvites(
  rows: Map<string, SnapshotRows>,
  userIds: readonly string[],
  organizationId: string,
  tx: DrizzleTransaction
): Promise<void> {
  for (const userId of userIds) {
    const entry = rowsFor(rows, userId);
    if (
      entry.ssoAdmission !== undefined ||
      entry.sso?.status !== 'required' ||
      entry.sso.sourceOrganizationId !== organizationId ||
      entry.user === undefined ||
      entry.user.is_bot
    )
      continue;
    const hasInvite = await hasPendingWorkosRestorationInvite(
      organizationId,
      {
        id: userId,
        email: entry.user.google_user_email,
        normalizedEmail: entry.user.normalized_email,
      },
      tx
    );
    if (hasInvite) entry.ssoAdmission = { kind: 'pending_workos_invite' };
  }
}

async function readMirrorSnapshots(
  userIds: readonly string[],
  continuity: ContinuityContext,
  options?: WebAccountMirrorOptions
): Promise<MirrorAccountRead[]> {
  const restorationOrg = options?.pendingWorkosRestorationFor;
  const build = (rows: Map<string, SnapshotRows>) =>
    userIds.map(userId => {
      try {
        return buildSnapshot(userId, 'mirror', continuity, rowsFor(rows, userId));
      } catch (error) {
        // One account's malformed data fails that account alone; its peers still answer.
        return { outcome: 'read_failed', error } as const;
      }
    });
  if (restorationOrg === undefined) {
    const direct = await readSnapshotRows(db, userIds, UTS_WEB_MIRROR_PASSKEY_LIMIT + 1, false);
    if (direct !== null) return build(direct);
  }
  return db.transaction(
    async (tx): Promise<MirrorAccountRead[]> => {
      const rows = await readSnapshotRows(tx, userIds, UTS_WEB_MIRROR_PASSKEY_LIMIT + 1, true);
      if (rows === null) throw new Error('Missing snapshot rows');
      if (restorationOrg !== undefined)
        await readPendingRestorationInvites(rows, userIds, restorationOrg, tx);
      return build(rows);
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

type UserRow = Pick<
  typeof kilocode_users.$inferSelect,
  | 'id'
  | 'google_user_email'
  | 'normalized_email'
  | 'updated_at'
  | 'is_bot'
  | 'blocked_reason'
  | 'blocked_at'
  | 'account_deletion_requested_at'
>;

type MethodRow = Pick<
  typeof user_auth_provider.$inferSelect,
  'provider' | 'provider_account_id' | 'email' | 'hosted_domain' | 'created_at' | 'uts_import_proof'
> & { kilo_user_id: string };

type PasskeyRow = Pick<
  typeof passkey_credentials.$inferSelect,
  | 'kilo_user_id'
  | 'credential_id'
  | 'public_key'
  | 'sign_count'
  | 'transports'
  | 'device_type'
  | 'backed_up'
  | 'aaguid'
  | 'name'
  | 'created_at'
>;

type HoldRow = {
  userId: string | null;
  provider: typeof user_auth_provider.$inferSelect.provider | null;
  method: string | null;
  pending: boolean;
  observedAt: string;
};

/** The rows one account's decision reads, loaded with a whole wave at once. */
type SnapshotRows = {
  authority?: UserAuthorityRecord;
  user?: UserRow;
  correctionPending: boolean;
  /**
   * An undelivered session-ending authority effect. A mirror snapshot published before it settles
   * could be followed by the delayed effect, which would end the sessions the snapshot issues.
   */
  pendingSessionEnd: boolean;
  sso?: SsoDomainAuthority;
  ssoAdmission?: SsoAdmission;
  methods: MethodRow[];
  holds: HoldRow[];
  passkeys: PasskeyRow[];
};

function rowsFor(rows: Map<string, SnapshotRows>, userId: string): SnapshotRows {
  const row = rows.get(userId);
  if (row === undefined) throw new Error('Missing snapshot rows');
  return row;
}

/**
 * Read every account's rows with one query per source table, not one set per account.
 *
 * On the ASCII path the claiming organizations and the claiming-org membership role ride
 * the same statement as guarded laterals, so one statement answers the whole read. A domain
 * that is not inline-usable (non-ASCII, invalid, or a SQL/JS domain mismatch) answers
 * `null` when `allowDomainFallback` is false, so the caller re-reads inside its
 * repeatable-read transaction with the canonical resolver; with the fallback allowed the
 * resolver runs on this executor for those domains only.
 */
async function readSnapshotRows(
  tx: DrizzleConnection,
  userIds: readonly string[],
  passkeyRowLimit: number,
  allowDomainFallback: boolean
): Promise<Map<string, SnapshotRows> | null> {
  const rows = new Map<string, SnapshotRows>(
    userIds.map(userId => [
      userId,
      { correctionPending: false, pendingSessionEnd: false, methods: [], holds: [], passkeys: [] },
    ])
  );
  const ids = [...userIds];
  if (ids.length === 0) return rows;
  const authorityOn = webAuthorityEnabled();
  const idsSql = sql.join(
    ids.map(id => sql`${id}`),
    sql`, `
  );
  const sessionEndingSql = sql.join(
    SESSION_ENDING_AUTHORITY_EFFECTS.map(kind => sql`${kind}`),
    sql`, `
  );
  const domainSql = sql<
    string | null
  >`substring(btrim(lower(${kilocode_users.google_user_email})) from '@([^@]*)$')`;

  // One repeatable-read query per wave rooted in `unnest(ids)` fetches authority versions (preserving
  // deleted tombstones even without a user row), user rows, correction/session-end flags, bounded
  // methods, holds, and bounded passkeys (replaces 7 serial DB round-trips with 1).
  type CombinedOwnerRow = {
    owner_id: string;
    auth_present: boolean;
    auth_deleted: boolean | null;
    auth_version: string | number | null;
    auth_last_invalidating_version: string | number | null;
    auth_mailbox_unconfirmed: boolean | null;
    user_id: string | null;
    google_user_email: string | null;
    normalized_email: string | null;
    updated_at: string | null;
    is_bot: boolean | null;
    blocked_reason: string | null;
    blocked_at: string | null;
    account_deletion_requested_at: string | null;
    correction_pending: boolean;
    pending_session_end: boolean;
    methods: MethodRow[] | null;
    holds: HoldRow[] | null;
    passkeys: PasskeyRow[] | null;
    sso_domain: string | null;
    sso_claims: SsoAuthorityRow[] | null;
    membership_role: string | null;
  };
  const ownerRows = (
    await tx.execute<CombinedOwnerRow>(sql`
      SELECT
        owner.user_id AS owner_id,
        ${authorityOn ? sql`(${uts_web_authority_versions.subject} IS NOT NULL)` : sql`false`} AS auth_present,
        ${authorityOn ? uts_web_authority_versions.deleted : sql`NULL::boolean`} AS auth_deleted,
        ${authorityOn ? uts_web_authority_versions.source_version : sql`NULL::bigint`} AS auth_version,
        ${authorityOn ? uts_web_authority_versions.last_invalidating_version : sql`NULL::bigint`} AS auth_last_invalidating_version,
        ${authorityOn ? uts_web_authority_versions.mailbox_unconfirmed : sql`NULL::boolean`} AS auth_mailbox_unconfirmed,
        ${kilocode_users.id} AS user_id,
        ${kilocode_users.google_user_email} AS google_user_email,
        ${kilocode_users.normalized_email} AS normalized_email,
        ${kilocode_users.updated_at}::text AS updated_at,
        ${kilocode_users.is_bot} AS is_bot,
        ${kilocode_users.blocked_reason} AS blocked_reason,
        ${kilocode_users.blocked_at}::text AS blocked_at,
        ${kilocode_users.account_deletion_requested_at}::text AS account_deletion_requested_at,
        EXISTS (
          SELECT 1 FROM ${uts_mailbox_proof_corrections}
          WHERE ${uts_mailbox_proof_corrections.user_id} = owner.user_id
        ) AS correction_pending,
        EXISTS (
          SELECT 1 FROM ${uts_web_authority_outbox}
          WHERE ${uts_web_authority_outbox.stream} = 'user'
            AND ${uts_web_authority_outbox.kind} IN (${sessionEndingSql})
            AND ${uts_web_authority_outbox.dead_reason} IS NULL
            AND ${uts_web_authority_outbox.subject} = owner.user_id
        ) AS pending_session_end,
        COALESCE(m.methods, '[]'::jsonb) AS methods,
        COALESCE(h.holds, '[]'::jsonb) AS holds,
        COALESCE(p.passkeys, '[]'::jsonb) AS passkeys,
        (${domainSql}) AS sso_domain,
        ssoClaims.claims AS sso_claims,
        claimingMembership.membership_role AS membership_role
      FROM unnest(ARRAY[${idsSql}]::text[]) AS owner(user_id)
      LEFT JOIN ${kilocode_users}
        ON ${kilocode_users.id} = owner.user_id
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object(
          'id', ${organizations.id},
          'domain', ${organization_sso_domains.domain},
          'matchedDomain', lower(${organization_sso_domains.domain}),
          'parentOrganizationId', ${organizations.parent_organization_id},
          'workosOrganizationId', ${organizations.external_org_id}
        )) AS claims
        FROM ${organization_sso_domains}
        INNER JOIN ${organizations}
          ON ${organizations.id} = ${organization_sso_domains.organization_id}
        WHERE ${organization_sso_domains.domain} = (${domainSql})
          AND (${domainSql}) ~ '^[a-z0-9.-]+$'
          AND ${organizations.deleted_at} IS NULL
      ) AS ssoClaims ON true
      LEFT JOIN LATERAL (
        SELECT ${organization_memberships.role} AS membership_role
        FROM ${organization_sso_domains}
        INNER JOIN ${organizations}
          ON ${organizations.id} = ${organization_sso_domains.organization_id}
        INNER JOIN ${organization_memberships}
          ON ${organization_memberships.organization_id} = ${organizations.id}
          AND ${organization_memberships.kilo_user_id} = owner.user_id
        WHERE ${organization_sso_domains.domain} = (${domainSql})
          AND (${domainSql}) ~ '^[a-z0-9.-]+$'
          AND ${organizations.deleted_at} IS NULL
        LIMIT 1
      ) AS claimingMembership ON true
      ${
        authorityOn
          ? sql`LEFT JOIN ${uts_web_authority_versions}
              ON ${uts_web_authority_versions.stream} = 'user'
              AND ${uts_web_authority_versions.subject} = owner.user_id`
          : sql``
      }
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object(
          'kilo_user_id', sub.kilo_user_id,
          'provider', sub.provider,
          'provider_account_id', sub.provider_account_id,
          'email', sub.email,
          'hosted_domain', sub.hosted_domain,
          'created_at', sub.created_at,
          'uts_import_proof', sub.uts_import_proof
        )) AS methods
        FROM (
          SELECT ${user_auth_provider.kilo_user_id} AS kilo_user_id,
                 ${user_auth_provider.provider} AS provider,
                 ${user_auth_provider.provider_account_id} AS provider_account_id,
                 ${user_auth_provider.email} AS email,
                 ${user_auth_provider.hosted_domain} AS hosted_domain,
                 ${user_auth_provider.created_at}::text AS created_at,
                 ${user_auth_provider.uts_import_proof} AS uts_import_proof
          FROM ${user_auth_provider}
          WHERE ${user_auth_provider.kilo_user_id} = owner.user_id
          LIMIT ${METHOD_ROWS}
        ) AS sub
      ) AS m ON true
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object(
          'userId', hsub.user_id,
          'provider', hsub.receipt_provider,
          'method', hsub.receipt_method,
          'pending', hsub.pending,
          'observedAt', hsub.observed_at
        )) AS holds
        FROM (
          SELECT ${proofHolds.user_id} AS user_id,
                 ${proofHolds.receipt_provider} AS receipt_provider,
                 ${proofHolds.receipt_method} AS receipt_method,
                 bool_or(${proofHolds.hold_until} > now()) AS pending,
                 max(${proofHolds.receipt_at})::text AS observed_at
          FROM ${proofHolds}
          WHERE ${proofHolds.user_id} = owner.user_id
            AND ${proofHolds.cancelled} = false
            AND ${proofHolds.receipt_at} IS NOT NULL
          GROUP BY ${proofHolds.user_id}, ${proofHolds.receipt_provider}, ${proofHolds.receipt_method}
        ) AS hsub
      ) AS h ON COALESCE(jsonb_array_length(m.methods), 0) < ${METHOD_ROWS}
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object(
          'kilo_user_id', psub.kilo_user_id,
          'credential_id', psub.credential_id,
          'public_key', psub.public_key,
          'sign_count', psub.sign_count,
          'transports', psub.transports,
          'device_type', psub.device_type,
          'backed_up', psub.backed_up,
          'aaguid', psub.aaguid,
          'name', psub.name,
          'created_at', psub.created_at
        )) AS passkeys
        FROM (
          SELECT ${passkey_credentials.kilo_user_id} AS kilo_user_id,
                 ${passkey_credentials.credential_id} AS credential_id,
                 ${passkey_credentials.public_key} AS public_key,
                 ${passkey_credentials.sign_count} AS sign_count,
                 ${passkey_credentials.transports} AS transports,
                 ${passkey_credentials.device_type} AS device_type,
                 ${passkey_credentials.backed_up} AS backed_up,
                 ${passkey_credentials.aaguid} AS aaguid,
                 ${passkey_credentials.name} AS name,
                 ${passkey_credentials.created_at}::text AS created_at
          FROM ${passkey_credentials}
          WHERE ${passkey_credentials.kilo_user_id} = owner.user_id
          LIMIT ${passkeyRowLimit}
        ) AS psub
      ) AS p ON true
    `)
  ).rows;

  const domainByUser = new Map<string, string>();
  const sqlDomainByUser = new Map<string, string | null>();
  const claimsByUser = new Map<string, SsoAuthorityRow[]>();
  const roleByUser = new Map<string, string | null>();
  for (const r of ownerRows) {
    sqlDomainByUser.set(r.owner_id, r.sso_domain);
    claimsByUser.set(r.owner_id, r.sso_claims ?? []);
    roleByUser.set(r.owner_id, r.membership_role);
    const entry = rowsFor(rows, r.owner_id);
    if (r.auth_present) {
      entry.authority = {
        deleted: Boolean(r.auth_deleted),
        version: Number(r.auth_version),
        lastInvalidatingVersion:
          r.auth_last_invalidating_version === null
            ? null
            : Number(r.auth_last_invalidating_version),
        mailboxUnconfirmed: Boolean(r.auth_mailbox_unconfirmed),
      };
    }
    if (r.user_id !== null && r.google_user_email !== null && r.updated_at !== null) {
      entry.user = {
        id: r.user_id,
        google_user_email: r.google_user_email,
        normalized_email: r.normalized_email,
        updated_at: r.updated_at,

        is_bot: Boolean(r.is_bot),
        blocked_reason: r.blocked_reason,
        blocked_at: r.blocked_at,
        account_deletion_requested_at: r.account_deletion_requested_at,
      };
      const domain = getLowerDomainFromEmail(getDeliveredEmailAddress(r.google_user_email));
      if (domain !== null) domainByUser.set(r.user_id, domain);
    }
    entry.correctionPending = Boolean(r.correction_pending);
    entry.pendingSessionEnd = Boolean(r.pending_session_end);
    if (Array.isArray(r.methods)) entry.methods = r.methods;
    if (Array.isArray(r.holds)) entry.holds = r.holds;
    if (Array.isArray(r.passkeys)) entry.passkeys = r.passkeys;
  }

  const fallbackDomains = new Set<string>();
  const fallbackUserIds: string[] = [];
  for (const [userId, domain] of domainByUser) {
    const normalized = normalizeSsoDomain(domain);
    if (
      normalized !== null &&
      normalized === domain &&
      ASCII_SSO_DOMAIN.test(domain) &&
      sqlDomainByUser.get(userId) === domain
    ) {
      const authority = domainAuthorityFromClaims(
        domain,
        (claimsByUser.get(userId) ?? []).filter(claim => claim.matchedDomain === domain)
      );
      const entry = rowsFor(rows, userId);
      entry.sso = authority;
      if (authority.status === 'required') {
        const role = OrgRoleSchema.safeParse(roleByUser.get(userId)).data;
        if (role !== undefined) entry.ssoAdmission = { kind: 'member', role };
      }
    } else {
      fallbackDomains.add(domain);
      fallbackUserIds.push(userId);
    }
  }
  if (fallbackDomains.size > 0 && !allowDomainFallback) return null;
  await resolveFallbackSsoAuthorities(rows, fallbackUserIds, domainByUser, fallbackDomains, tx);
  return rows;
}

async function resolveFallbackSsoAuthorities(
  rows: Map<string, SnapshotRows>,
  fallbackUserIds: readonly string[],
  domainByUser: ReadonlyMap<string, string>,
  fallbackDomains: ReadonlySet<string>,
  tx: DrizzleConnection
): Promise<void> {
  if (fallbackDomains.size === 0) return;
  const sso = await resolveSsoAuthoritiesForDomains([...fallbackDomains], tx);
  const required: { userId: string; organizationId: string }[] = [];
  for (const userId of fallbackUserIds) {
    const domain = domainByUser.get(userId);
    if (domain === undefined) continue;
    const authority = sso.get(domain);
    if (authority === undefined) continue;
    rowsFor(rows, userId).sso = authority;
    if (authority.status === 'required')
      required.push({ userId, organizationId: authority.sourceOrganizationId });
  }
  if (required.length > 0) {
    const memberships = await tx
      .select({
        organizationId: organization_memberships.organization_id,
        userId: organization_memberships.kilo_user_id,
        role: organization_memberships.role,
      })
      .from(organization_memberships)
      .where(
        and(
          inArray(organization_memberships.organization_id, [
            ...new Set(required.map(entry => entry.organizationId)),
          ]),
          inArray(
            organization_memberships.kilo_user_id,
            required.map(entry => entry.userId)
          )
        )
      );
    for (const membership of memberships) {
      // The primary domain names the organization whose membership admits the account.
      if (
        required.some(
          entry =>
            entry.userId === membership.userId && entry.organizationId === membership.organizationId
        )
      ) {
        const role = OrgRoleSchema.safeParse(membership.role).data;
        if (role !== undefined)
          rowsFor(rows, membership.userId).ssoAdmission = { kind: 'member', role };
      }
    }
  }
}

function mirrorSsoAuthority(authority: SsoAuthorityIds, admission: SsoAdmission) {
  // Enable only after every UTS mirror reader accepts role-free input. Until then the role is
  // a wire compatibility field only; a restoration invite never stands for membership.
  if (process.env.UTS_WEB_MIRROR_ROLE_FREE === 'on') return authority;
  return { ...authority, role: admission.kind === 'member' ? admission.role : 'member' };
}

/**
 * Decide one account from rows that are already read. A single read and a batched read share this
 * function, so their answers cannot drift.
 */
function buildSnapshot(
  userId: string,
  mode: 'mirror',
  continuity: ContinuityContext,
  rows: SnapshotRows
): MirrorRead;
function buildSnapshot(
  userId: string,
  mode: 'manual' | 'bulk',
  continuity: ContinuityContext,
  rows: SnapshotRows
): SnapshotRead;
function buildSnapshot(
  userId: string,
  mode: SnapshotMode,
  continuity: ContinuityContext,
  rows: SnapshotRows
): SnapshotRead | MirrorRead {
  const mirror = mode === 'mirror';
  const deletion = (version: number): WebMirrorSnapshotResult => ({
    outcome: 'snapshot',
    snapshot: {
      mode: 'web_mirror',
      app_user_id: userId,
      status: 'deleted',
      source_version: version,
    },
  });
  const authority = rows.authority;
  if (authority?.deleted) {
    return mirror
      ? deletion(authority.version)
      : { outcome: 'no_available_account', reason: 'account_deleted' };
  }
  if (mirror && authority?.mailboxUnconfirmed)
    return { outcome: 'unsupported_snapshot', reason: 'mailbox_proof_correction_pending' };
  const user = rows.user;
  if (
    !user ||
    (mirror &&
      (user.is_bot || user.id.startsWith('uts_') || user.id.startsWith('sales-demo-member-')))
  )
    return { outcome: 'no_available_account', reason: 'account_missing' };
  const version = authorityVersionOrUserUpdatedAt(authority?.version, user.updated_at);
  if (isSoftDeletedBlockedReason(user.blocked_reason)) {
    if (mirror) return deletion(version);
    return { outcome: 'no_available_account', reason: 'account_deleted' } as const;
  }
  if (isDeletionInProgressBlockedReason(user.blocked_reason)) {
    if (mirror) return deletion(version);
    return { outcome: 'no_available_account', reason: 'account_deletion_in_progress' } as const;
  }
  if (hasPendingDeletionRequest(user)) {
    return { outcome: 'no_available_account', reason: 'account_deletion_requested' } as const;
  }
  // Receipt cleanup and disabling producers do not retire an accepted correction obligation.
  if (rows.correctionPending) {
    return {
      outcome: 'unsupported_snapshot',
      reason: 'mailbox_proof_correction_pending',
    } as const;
  }
  // A pending session end must land before this snapshot publishes, or its delayed delivery would
  // end the sessions the replacement issues.
  if (mirror && rows.pendingSessionEnd)
    return { outcome: 'unsupported_snapshot', reason: 'authority_effect_pending' } as const;
  const primaryEmail = getDeliveredEmailAddress(user.google_user_email);
  const domain = getLowerDomainFromEmail(primaryEmail);
  if (domain === null) return { outcome: 'unsupported_snapshot', reason: 'invalid_primary_email' };
  const sso = rows.sso;
  if (sso === undefined) throw new Error('Missing SSO authority');
  if (sso.status !== 'not_required' && (!mirror || sso.status === 'misconfigured')) {
    return {
      outcome: 'unsupported_snapshot',
      reason: sso.status === 'required' ? 'sso_domain_required' : 'sso_policy_misconfigured',
    };
  }
  let company: SsoAuthorityIds | null = null;
  const admission = rows.ssoAdmission;
  if (sso.status === 'required' && admission === undefined)
    return { outcome: 'unsupported_snapshot', reason: 'workos_authority_unsynced' };
  const methods = rows.methods;
  if (methods.length >= METHOD_ROWS) {
    return { outcome: 'unsupported_snapshot', reason: 'too_many_identities' } as const;
  }
  const holds = rows.holds;
  if (holds.some(hold => hold.pending)) {
    return { outcome: 'unsupported_snapshot', reason: 'mailbox_proof_pending' } as const;
  }
  const identities: ImportedIdentity[] = [];
  const checks = { needsRegistration: false, refreshesPrimary: false, primaryEmail };
  const preserveLegacySubjects = mirror || webAuthorityEnabled();
  for (const row of methods) {
    // Until LinkedIn is approved, the mirror leaves its methods out as before, rather than
    // refusing every account that has one; once approved it maps like any continuity provider.
    if (mirror && row.provider === 'linkedin' && !continuity.approvedProviders.has('linkedin'))
      continue;
    if (mirror && row.provider === 'workos' && sso.status === 'required') {
      const proof = utsAuthMethodProofSchema.safeParse(row.uts_import_proof).data;
      if (
        proof?.provider !== 'workos' ||
        proof.providerAccountId !== row.provider_account_id ||
        proof.subject !== row.provider_account_id ||
        !proof.workosConnectionId ||
        !proof.workosOrganizationId ||
        (continuity.sourceEnvironment === 'production' &&
          proof.sourceEnvironment !== 'production') ||
        getLowerDomainFromEmail(row.email) !== domain ||
        (company !== null &&
          (company.workos_connection_id !== proof.workosConnectionId ||
            company.workos_organization_id !== proof.workosOrganizationId))
      )
        return { outcome: 'unsupported_snapshot', reason: 'workos_authority_unsynced' };
      company = {
        app_organization_id: sso.sourceOrganizationId,
        workos_connection_id: proof.workosConnectionId,
        workos_organization_id: proof.workosOrganizationId,
      };
      identities.push({
        provider: 'workos',
        provider_subject: proof.subject,
        verified_email: null,
        workos_connection_id: proof.workosConnectionId,
        linked_at: new Date(row.created_at).toISOString(),
      });
      continue;
    }
    if (
      mirror &&
      row.provider === 'email' &&
      getDeliveredEmailAddress(row.provider_account_id) !== primaryEmail
    )
      continue;
    const identity = identityFor(row, continuity, checks);
    if (mirror && identity === 'unverified_email_method') continue;
    // A row linked before Web's current registration stays out of the mirror, as before the
    // registration proof, instead of refusing the whole account.
    if (mirror && identity === 'proof_required_before_registration') continue;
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
        Date.parse(proof.observedAt) <= Date.parse(hold.observedAt) + MAILBOX_OBSERVATION_WINDOW_MS)
    ) {
      identity.verified_email = null;
    }
    identities.push(identity);
  }
  if (sso.status === 'required' && company === null)
    return { outcome: 'unsupported_snapshot', reason: 'workos_authority_unsynced' };
  const primaryProved = identities.some(identity => identity.verified_email === primaryEmail);
  // Ordinary imports require an independent observation of the exact current primary.
  if (!primaryProved && (!mirror || (company === null && !isBlockedAccount(user)))) {
    if (checks.refreshesPrimary)
      return { outcome: 'unsupported_snapshot', reason: 'mailbox_proof_refresh_required' };
    return { outcome: 'unverified_primary_email', reason: 'unverified_primary_email' };
  }
  const cap = mirror ? UTS_WEB_MIRROR_PASSKEY_LIMIT : LEGACY_PASSKEY_CAP;
  const credentials = rows.passkeys;
  if (credentials.length > cap) {
    return {
      outcome: 'unsupported_snapshot',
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
        outcome: 'unsupported_snapshot',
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
    sso_authority: null,
    passkeys,
    source_version: version,
  } satisfies AccountImportRequest;
  if (mirror) {
    const parsed = WebMirrorImportRequestSchema.safeParse({
      ...snapshot,
      mode: 'web_mirror',
      sso_authority: company !== null && admission ? mirrorSsoAuthority(company, admission) : null,
      rp_id: getWebCopyRpId(),
    });
    if (!parsed.success)
      return { outcome: 'unsupported_snapshot', reason: 'invalid_snapshot_contract' };
    return checks.needsRegistration
      ? { outcome: 'needs_registration' }
      : { outcome: 'snapshot', snapshot: parsed.data };
  }
  if (checks.needsRegistration) {
    return AccountImportRequestSchema.safeParse(snapshot).success
      ? { outcome: 'needs_registration' }
      : { outcome: 'unsupported_snapshot', reason: 'invalid_snapshot_contract' };
  }
  return { outcome: 'snapshot', snapshot };
}
