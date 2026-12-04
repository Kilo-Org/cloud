import {
  type AccountImportRequest,
  type AppUserCreatedEvent,
  type AuthorityHoldAction,
  type AuthorityHoldAnswer,
  type AuthorityHoldPrepare,
  type AuthorityHoldReference,
  AuthorityHoldRefusalSchema,
  AuthorityHoldStateSchema,
  type CredentialRemovalRequest,
  type ImportReplayMode,
  type GuidedImportEvidence,
  type SubjectOperation,
  type UtsEnvironment,
  UTS_EXACT_IMPORT_REPLAY,
  UTS_EXACT_MAILBOX_REPLAY,
  UTS_EXACT_PORTABLE_REPLAY,
} from '@kilocode/uts-contracts';
import { and, eq, exists, inArray, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../db/client';
import {
  accounts,
  appAccountEvents,
  authorityHolds,
  guidedProviderAttempts,
  orgSsoPolicies,
  signInMethods,
  ssoConnections,
  ssoDomains,
  subjectTombstones,
} from '../db/schema';
import { type FeedEntry, StatementFeedEntriesSchema } from '../revocation/entries';
import { ssoConnection } from '../signin/guided-store';
import type { ImportContinuity } from './import-continuity';
import { freshReadiness } from './readiness-store';

const READINESS_EXPIRED = Symbol('authority readiness expired');
const BOUND_REPLACEMENT_LOST = Symbol('bound replacement no longer attested');

async function lockSubject(tx: UtsDb, subject: string) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || ${subject}::text, 0))`
  );
}

async function lockSsoDomain(tx: UtsDb, mailbox: string) {
  const domain = sql`split_part(${mailbox}::text, '@', 2)`;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(hashtextextended('uts.sso_domain:' || ${domain}, 0))`
  );
  return domain;
}

async function boundGuidedImport(
  tx: UtsDb,
  input: Pick<ImportInput, 'environment' | 'workload' | 'request' | 'replayMode'>,
  evidence: GuidedImportEvidence,
  bulk: boolean,
  attestedArgs: readonly unknown[]
): Promise<ImportRow> {
  const { environment, workload, request, replayMode } = input;
  if (
    workload !== 'web' ||
    (replayMode !== UTS_EXACT_IMPORT_REPLAY && replayMode !== UTS_EXACT_MAILBOX_REPLAY)
  ) {
    throw new IdentityStoreError('permanent', {
      sqlState: '22004',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
  }
  await lockSubject(tx, request.app_user_id);
  if (bulk && (await freshReadiness(tx, environment)).length === 0) return { outcome: 'not_ready' };

  const intentKey = (ref: GuidedImportEvidence['attempts'][number]) => ref.intent_id.toLowerCase();
  const aliasKey = (provider: string, subject: string) => `${provider}\0${subject}`;
  const aliases = new Set(
    evidence.attempts.map(ref => aliasKey(ref.provider, ref.legacy_provider_subject))
  );
  const mismatch: ImportRow = { outcome: 'refused', error: 'provider_continuity_mismatch' };
  if (
    aliases.size !== evidence.attempts.length ||
    new Set(evidence.attempts.map(intentKey)).size !== evidence.attempts.length ||
    request.verified_identities.some(
      identity =>
        identity.legacy_provider_subject !== undefined &&
        identity.continuity === undefined &&
        !aliases.has(aliasKey(identity.provider, identity.legacy_provider_subject))
    )
  ) {
    return mismatch;
  }

  const domain = await lockSsoDomain(tx, request.primary_email);
  const attempts = guidedProviderAttempts;
  const locked = [];
  for (const ref of evidence.attempts.toSorted((first, second) => {
    const a = intentKey(first);
    const b = intentKey(second);
    return a < b ? -1 : a > b ? 1 : 0;
  })) {
    const identity = request.verified_identities.find(
      candidate =>
        candidate.provider === ref.provider &&
        candidate.legacy_provider_subject === ref.legacy_provider_subject
    );
    const [attempt] = await tx
      .select({
        provider: attempts.provider,
        subject: attempts.subject,
        registration: attempts.registration,
        issuer: attempts.issuer,
        claimedAt: attempts.claimedAt,
        settledAt: attempts.settledAt,
        expiresAt: attempts.expiresAt,
        accountId: attempts.importAccountId,
        webFlowId: attempts.importWebFlowId,
        legacySubject: attempts.importLegacyProviderSubject,
        appOrg: attempts.appOrganizationId,
        workosOrg: attempts.workosOrganizationId,
        connection: attempts.workosConnectionId,
        domain: attempts.ssoVerifiedDomain,
      })
      .from(attempts)
      .where(and(eq(attempts.environment, environment), eq(attempts.intentId, ref.intent_id)))
      .for('share');
    if (
      attempt === undefined ||
      identity === undefined ||
      identity.verified_email !== null ||
      attempt.claimedAt === null ||
      attempt.settledAt === null ||
      attempt.accountId !== request.app_user_id ||
      attempt.webFlowId !== evidence.web_flow_id.toLowerCase() ||
      attempt.legacySubject !== ref.legacy_provider_subject ||
      attempt.provider !== ref.provider ||
      attempt.registration !== ref.registration ||
      attempt.issuer !== ref.issuer ||
      attempt.subject !== identity.provider_subject
    )
      return mismatch;
    const {
      rows: [clock],
    } = await tx.execute<{ live: boolean }>(
      sql`SELECT ${attempt.expiresAt}::timestamptz > clock_timestamp() AS live`
    );
    if (!clock.live) return mismatch;
    if (attempt.provider === 'workos') {
      const sso = request.sso_authority;
      const [current] = await ssoConnection(
        tx,
        sql`${attempt.appOrg}::uuid`,
        sql`${attempt.workosOrg}::text`,
        domain
      );
      const primaryDomain = request.primary_email.slice(request.primary_email.indexOf('@') + 1);
      if (
        sso === null ||
        attempt.appOrg !== sso.app_organization_id.toLowerCase() ||
        attempt.workosOrg !== sso.workos_organization_id ||
        attempt.connection !== sso.workos_connection_id ||
        attempt.connection !== identity.workos_connection_id ||
        attempt.domain !== primaryDomain ||
        attempt.connection !== current.connection
      )
        return { outcome: 'refused', error: 'sso_authority_mismatch' };
    }
    locked.push({
      provider: attempt.provider,
      subject: identity.provider_subject,
      legacySubject: ref.legacy_provider_subject,
    });
  }

  const { rows } = await tx.execute(sql`
    SELECT outcome, error FROM uts.import_account_attested(${sql.join(
      attestedArgs.map(value => sql`${value}`),
      sql`, `
    )})
  `);
  const result = ImportRowSchema.parse(rows[0]);
  if (
    result.outcome === 'imported' ||
    result.outcome === 'imported_mailbox' ||
    result.outcome === 'replayed_exact' ||
    result.outcome === 'replayed_mailbox'
  ) {
    for (const attempt of locked) {
      const [method] = await tx
        .select({ accountId: signInMethods.accountId })
        .from(signInMethods)
        .where(
          and(
            eq(signInMethods.accountId, request.app_user_id),
            eq(signInMethods.provider, attempt.provider),
            eq(signInMethods.providerSubject, attempt.subject),
            eq(
              signInMethods.legacyCredentialRef,
              sql`sha256(convert_to('identity:' || ${attempt.provider}::text || ':' || ${attempt.legacySubject}::text, 'UTF8'))`
            )
          )
        );
      if (method === undefined) throw BOUND_REPLACEMENT_LOST;
    }
    const [expired] = await tx
      .select({ intent: attempts.intentId })
      .from(attempts)
      .where(
        and(
          eq(attempts.environment, environment),
          inArray(
            attempts.intentId,
            evidence.attempts.map(ref => ref.intent_id)
          ),
          sql`${attempts.expiresAt} <= clock_timestamp()`
        )
      )
      .limit(1);
    if (expired !== undefined) throw BOUND_REPLACEMENT_LOST;
  }
  return result;
}

async function guardedImport(
  tx: UtsDb,
  { environment, workload, request, rpId }: ImportInput
): Promise<ImportRow> {
  const subject = request.app_user_id;
  const mailbox = request.primary_email;
  const sso = request.sso_authority;
  await lockSubject(tx, subject);
  const living = tx.select({ id: accounts.id }).from(accounts).where(eq(accounts.id, subject));
  const deleted = tx
    .select({ subject: subjectTombstones.subject })
    .from(subjectTombstones)
    .where(
      and(eq(subjectTombstones.subject, subject), eq(subjectTombstones.reason, 'account_deleted'))
    );
  const {
    rows: [state],
  } = await tx.execute<{ known: boolean }>(sql`
    SELECT ${exists(living)} OR ${exists(deleted)} AS known
  `);
  if (!state.known) {
    const domain = await lockSsoDomain(tx, mailbox);
    const [required] = await tx
      .select({ org: ssoDomains.orgId })
      .from(ssoDomains)
      .innerJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, ssoDomains.orgId))
      .where(
        and(
          eq(ssoDomains.domain, domain),
          eq(ssoDomains.status, 'verified'),
          eq(orgSsoPolicies.enforcement, 'required')
        )
      );
    if (
      required !== undefined &&
      (sso === null ||
        sso.app_organization_id.toLowerCase() !== required.org ||
        !request.verified_identities.some(
          identity =>
            identity.provider === 'workos' &&
            identity.workos_connection_id === sso.workos_connection_id
        ))
    ) {
      return { outcome: 'refused', error: 'sso_authority_mismatch' };
    }
  }
  // The canonical writer continues to couple account creation to ownership and audit effects.
  const { rows } = await tx.execute(sql`
    SELECT outcome, error FROM uts.import_account(
      ${environment}, ${workload}, ${subject}, ${mailbox}, ${request.status},
      ${JSON.stringify(request.verified_identities)}::jsonb,
      ${sso === null ? null : JSON.stringify(sso)}::jsonb,
      ${JSON.stringify(request.passkeys)}::jsonb, ${rpId}, ${request.source_version}
    )
  `);
  return ImportRowSchema.parse(rows[0]);
}

/**
 * The identity-import, authority-sync and subject-operation statements (migration
 * `0014_identity_import_subject_operations.sql`). Each call is one SQL statement: a SECURITY
 * DEFINER function that writes its rows, its tombstone or operation record and its audit row
 * together, and returns the feed entries it wrote, which the caller publishes.
 */

/** The database spelling of each operation (`uts.subject_operation`). */
const DB_OPERATION: Readonly<Record<SubjectOperation, string>> = {
  revoke: 'revoke',
  unblock: 'unblock',
  'end-browser-sessions': 'end_browser_sessions',
  'end-device-sessions': 'end_device_sessions',
  'revoke-api-credentials': 'revoke_api_credentials',
};

/** Who called and what the app said, for every statement here. */
type Caller = { environment: UtsEnvironment; workload: string };

export type OperationInput = Caller & {
  operation: SubjectOperation;
  operationId: string;
  subject: string;
  reason: string;
  actor: string;
  sourceVersion: number;
};

export type OperationRow =
  | { outcome: 'applied' | 'already_applied' | 'no_subject'; feedEntries: FeedEntry[] }
  | { outcome: 'retry_later'; retryAfterSeconds: number }
  | { outcome: 'refused'; error: 'account_deleted' | 'credential_recovery_required' };

export type ImportInput = Caller & {
  request: AccountImportRequest;
  rpId: string;
  enforceSsoPolicy?: boolean;
  replayMode?: ImportReplayMode;
  guidedImport?: GuidedImportEvidence;
};

export type ImportRow =
  | {
      outcome:
        | 'imported'
        | 'already_imported'
        | 'replayed_exact'
        | 'imported_mailbox'
        | 'replayed_mailbox';
    }
  | { outcome: 'retry_later'; error: 'sso_connection_unknown' }
  | { outcome: 'unavailable' }
  | { outcome: 'not_ready' }
  | {
      outcome: 'refused';
      error:
        | 'deleted'
        | 'stale'
        | 'credential_recovery_required'
        | 'identity_taken'
        | 'email_taken'
        | 'passkey_taken'
        | 'sso_authority_mismatch'
        | 'provider_continuity_mismatch'
        | 'unsupported_provider'
        | 'unverified_primary_email';
    };

type SyncCommon = Caller & { operationId: string; actor: string; sourceVersion: number };

export type EmailSyncInput = SyncCommon & {
  subject: string;
  primaryEmail: string;
  move?: 'unconfirmed';
  revokeEmailAccess?: boolean;
};
export type MembershipSyncInput = SyncCommon & {
  subject: string;
  orgId: string;
  role: 'owner' | 'admin' | 'member' | 'billing_manager' | null;
};
export type SsoOrganizationSyncInput = SyncCommon & {
  orgId: string;
  workosOrganizationId: string;
  workosConnectionIds: readonly string[];
  verifiedDomains: readonly string[];
  enforcement: 'off' | 'optional' | 'required';
};

export type CredentialRemovalInput = Caller & { request: CredentialRemovalRequest };

export type SyncRow =
  | {
      outcome: 'applied' | 'already_applied' | 'no_subject';
      feedEntries: FeedEntry[];
      mailboxAction?: 'confirm_with_existing_method';
      mailboxMove?: 'unconfirmed';
    }
  | {
      outcome: 'refused';
      error: 'credential_recovery_required';
      feedEntries: FeedEntry[];
      mailboxAction?: 'assisted_recovery';
      mailboxMove?: 'unconfirmed';
    }
  | {
      outcome: 'retry_later';
      error: 'connection_conflict' | 'domain_conflict' | 'email_taken';
    };

export type AuthorityHoldInput = Caller &
  (
    | { action: 'prepare'; request: AuthorityHoldPrepare }
    | { action: Exclude<AuthorityHoldAction, 'prepare'>; request: AuthorityHoldReference }
  );

export type SubjectStore = {
  applyOperation(input: OperationInput): Promise<OperationRow>;
  importAccount(input: ImportInput): Promise<ImportRow>;
  readGuidedImportStatus(appUserId: string, environment: UtsEnvironment): Promise<boolean | null>;
  syncPrimaryEmail(input: EmailSyncInput): Promise<SyncRow>;
  syncCredentialRemoval(input: CredentialRemovalInput): Promise<SyncRow>;
  syncMembership(input: MembershipSyncInput): Promise<SyncRow>;
  syncSsoOrganization(input: SsoOrganizationSyncInput): Promise<SyncRow>;
  authorityHold(input: AuthorityHoldInput): Promise<AuthorityHoldAnswer>;
  readAppEvents(limit: number): Promise<AppUserCreatedEvent[]>;
  ackAppEvents(eventIds: readonly string[]): Promise<number>;
};

/** Runs `work` with the subject store of one request's identity-store connection. */
export type SubjectAccess = <Result>(
  work: (store: SubjectStore) => Promise<Result>
) => Promise<Result>;

const OperationRowSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.enum(['applied', 'already_applied', 'no_subject']),
    feed_entries: StatementFeedEntriesSchema,
  }),
  z.object({
    outcome: z.literal('retry_later'),
    retry_after_seconds: z.number().int().min(1).max(60),
  }),
  z.object({
    outcome: z.literal('refused'),
    error: z.enum(['account_deleted', 'credential_recovery_required']),
  }),
]);

const ImportRowSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.enum([
      'imported',
      'already_imported',
      'replayed_exact',
      'imported_mailbox',
      'replayed_mailbox',
    ]),
  }),
  z.object({ outcome: z.literal('retry_later'), error: z.literal('sso_connection_unknown') }),
  z.object({ outcome: z.literal('not_ready') }),
  z.object({
    outcome: z.literal('refused'),
    error: z.enum([
      'deleted',
      'stale',
      'credential_recovery_required',
      'identity_taken',
      'email_taken',
      'passkey_taken',
      'sso_authority_mismatch',
      'provider_continuity_mismatch',
      'unsupported_provider',
      'unverified_primary_email',
    ]),
  }),
]);

const MembershipRowSchema = z.object({
  outcome: z.enum(['applied', 'already_applied', 'no_subject']),
  feed_entries: StatementFeedEntriesSchema,
});

const HoldRowSchema = z.union([
  AuthorityHoldStateSchema.strip(),
  AuthorityHoldRefusalSchema.strip(),
]);

const CredentialRemovalRowSchema = z.discriminatedUnion('outcome', [
  MembershipRowSchema,
  z.object({
    outcome: z.literal('refused'),
    error: z.literal('credential_recovery_required'),
    feed_entries: StatementFeedEntriesSchema,
  }),
]);

const EmailRowSchema = z.union([
  MembershipRowSchema.extend({
    mailbox_action: z.literal('confirm_with_existing_method').nullable(),
    mailbox_move: z.literal('unconfirmed').nullable(),
  }),
  z.object({
    outcome: z.literal('refused'),
    error: z.literal('credential_recovery_required'),
    feed_entries: StatementFeedEntriesSchema,
    mailbox_action: z.literal('assisted_recovery').nullable(),
    mailbox_move: z.literal('unconfirmed').nullable(),
  }),
  z.object({ outcome: z.literal('retry_later'), error: z.literal('email_taken') }),
]);

const SsoRowSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.enum(['applied', 'already_applied']) }),
  z.object({
    outcome: z.literal('retry_later'),
    error: z.enum(['connection_conflict', 'domain_conflict']),
  }),
]);

const CountSchema = z.object({ acknowledged: z.number().int().nonnegative() });

/** The providers the bulk import statement admits without an additional-provider setting. */
const BULK_BASE_PROVIDERS: Readonly<Record<string, true>> = {
  google: true,
  github: true,
  gitlab: true,
  discord: true,
  email: true,
};

/** Every subject statement over one identity-store connection. */
export function identityStoreSubjects(
  store: IdentityStore,
  continuity?: ImportContinuity,
  additionalBulkProviders?: readonly string[],
  requireFreshHold = false
): SubjectStore {
  async function one<Row extends z.ZodType>(
    text: string,
    values: readonly unknown[],
    row: Row
  ): Promise<z.output<Row>> {
    const result = await store.maybeOne({ text, values }, row);
    if (result === null) throw new Error('a subject function returned no row');
    return result;
  }

  return {
    async applyOperation(input) {
      const row = await one(
        `SELECT result.outcome, result.error, result.retry_after_seconds, result.feed_entries
         FROM uts.apply_subject_operation($1, $2, $3, $4, $5, $6, $7, $8) AS result`,
        [
          input.environment,
          input.operationId,
          DB_OPERATION[input.operation],
          input.subject,
          input.reason,
          input.actor,
          input.workload,
          input.sourceVersion,
        ],
        OperationRowSchema
      );
      switch (row.outcome) {
        case 'retry_later':
          return { outcome: 'retry_later', retryAfterSeconds: row.retry_after_seconds };
        case 'refused':
          return { outcome: 'refused', error: row.error };
        default:
          return { outcome: row.outcome, feedEntries: row.feed_entries };
      }
    },

    async readGuidedImportStatus(appUserId, environment) {
      return await store.drizzle(async db => {
        const imported = exists(
          db
            .select({ id: accounts.id })
            .from(accounts)
            .where(and(eq(accounts.id, appUserId), isNotNull(accounts.importedAt)))
        );
        const expression =
          additionalBulkProviders === undefined
            ? imported
            : sql`CASE WHEN ${exists(freshReadiness(db, environment))} THEN ${imported} END`;
        const { rows } = await db.execute<{ imported: boolean | null }>(
          sql`SELECT ${expression} AS imported`
        );
        return rows[0].imported;
      });
    },

    async importAccount({
      environment,
      workload,
      request,
      rpId,
      enforceSsoPolicy,
      replayMode,
      guidedImport,
    }) {
      // The bulk import statement admits only its baseline providers plus the configured
      // additions (`0032_bulk_import_readiness.sql`). Decide that before continuity probing, so a
      // tagged provider outside the allowlist never reads sign-in secrets; the mutating importer
      // runs only when this list agrees with the statement's own allowlist.
      if (
        additionalBulkProviders !== undefined &&
        request.verified_identities.some(
          identity =>
            !Object.hasOwn(BULK_BASE_PROVIDERS, identity.provider) &&
            !additionalBulkProviders.includes(identity.provider)
        )
      ) {
        const ready = await store.drizzle(
          async db => (await freshReadiness(db, environment)).length !== 0
        );
        return ready
          ? { outcome: 'refused', error: 'unsupported_provider' }
          : { outcome: 'not_ready' };
      }
      if (guidedImport !== undefined && (continuity === undefined || replayMode === undefined)) {
        return { outcome: 'refused', error: 'provider_continuity_mismatch' };
      }
      const admission = continuity
        ? await continuity.admits(
            request,
            replayMode === undefined || replayMode === UTS_EXACT_PORTABLE_REPLAY
              ? undefined
              : {
                  guidedReplay: true,
                  ...(guidedImport === undefined ? {} : { guidedImport }),
                  ...(replayMode === UTS_EXACT_MAILBOX_REPLAY ? { exactMailboxReplay: true } : {}),
                }
          )
        : 'admitted';
      if (admission === 'unavailable') return { outcome: 'unavailable' };
      if (admission === 'refused')
        return { outcome: 'refused', error: 'provider_continuity_mismatch' };
      if (replayMode === undefined && additionalBulkProviders !== undefined) {
        if (workload !== 'web') {
          throw new IdentityStoreError('permanent', {
            sqlState: '22004',
            constraint: undefined,
            table: undefined,
            systemCode: undefined,
          });
        }
        const subject = request.app_user_id;
        const mailbox = request.primary_email;
        const sso = request.sso_authority;
        try {
          return await store.transaction(async tx => {
            await lockSubject(tx, subject);
            if ((await freshReadiness(tx, environment)).length === 0)
              return { outcome: 'not_ready' };
            if (
              sso !== null &&
              !request.verified_identities.some(
                identity =>
                  identity.provider === 'workos' &&
                  identity.workos_connection_id === sso.workos_connection_id
              )
            )
              return { outcome: 'refused', error: 'sso_authority_mismatch' };
            const domain = await lockSsoDomain(tx, mailbox);
            await tx.execute(
              sql`SELECT pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || ${mailbox}::text, 0))`
            );
            if (
              !request.verified_identities.some(identity => identity.verified_email === mailbox)
            ) {
              if (sso === null) return { outcome: 'refused', error: 'unverified_primary_email' };
              const [connection] = await tx
                .select({ id: ssoConnections.id })
                .from(ssoConnections)
                .innerJoin(ssoDomains, eq(ssoDomains.orgId, ssoConnections.orgId))
                .where(
                  and(
                    eq(ssoConnections.status, 'active'),
                    eq(ssoDomains.status, 'verified'),
                    eq(ssoDomains.domain, domain),
                    eq(ssoConnections.orgId, sso.app_organization_id),
                    eq(ssoConnections.workosOrganizationId, sso.workos_organization_id),
                    eq(ssoConnections.workosConnectionId, sso.workos_connection_id)
                  )
                );
              if (connection === undefined)
                return { outcome: 'refused', error: 'sso_authority_mismatch' };
            }
            if ((await freshReadiness(tx, environment)).length === 0)
              return { outcome: 'not_ready' };
            const result = await guardedImport(tx, { environment, workload, request, rpId });
            if (
              result.outcome === 'imported' &&
              (await freshReadiness(tx, environment)).length === 0
            ) {
              throw READINESS_EXPIRED;
            }
            return result;
          });
        } catch (error) {
          if (error === READINESS_EXPIRED) return { outcome: 'not_ready' };
          throw error;
        }
      }
      const values: unknown[] = [
        environment,
        workload,
        request.app_user_id,
        request.primary_email,
        request.status,
        JSON.stringify(request.verified_identities),
        request.sso_authority === null ? null : JSON.stringify(request.sso_authority),
        JSON.stringify(request.passkeys),
        rpId,
        request.source_version,
      ];
      if (replayMode === UTS_EXACT_PORTABLE_REPLAY) {
        values.push(additionalBulkProviders ?? null);
        return await one(
          'SELECT result.outcome, result.error FROM uts.import_portable_account_attested($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) AS result',
          values,
          ImportRowSchema
        );
      }
      if (replayMode !== undefined) {
        values.push(enforceSsoPolicy ?? false, additionalBulkProviders ?? null, replayMode);
        if (guidedImport !== undefined) {
          try {
            return await store.transaction(tx =>
              boundGuidedImport(
                tx,
                { environment, workload, request, replayMode },
                guidedImport,
                additionalBulkProviders !== undefined,
                values
              )
            );
          } catch (error) {
            if (error === BOUND_REPLACEMENT_LOST)
              return { outcome: 'refused', error: 'provider_continuity_mismatch' };
            throw error;
          }
        }
        return await one(
          'SELECT result.outcome, result.error FROM uts.import_account_attested($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) AS result',
          values,
          ImportRowSchema
        );
      }
      if (enforceSsoPolicy) {
        return await store.transaction(tx =>
          guardedImport(tx, { environment, workload, request, rpId })
        );
      }
      return await one(
        'SELECT result.outcome, result.error FROM uts.import_account($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) AS result',
        values,
        ImportRowSchema
      );
    },

    async syncPrimaryEmail(input) {
      const row = await one(
        input.move === 'unconfirmed'
          ? 'SELECT result.outcome, result.error, result.feed_entries, result.mailbox_action, result.mailbox_move FROM uts.sync_unconfirmed_mailbox_move($1, $2, $3, $4, $5, $6, $7, $8) AS result'
          : 'SELECT result.outcome, result.error, result.feed_entries, NULL::text AS mailbox_action, NULL::text AS mailbox_move FROM uts.sync_primary_email($1, $2, $3, $4, $5, $6, $7, $8) AS result',
        [
          input.environment,
          input.operationId,
          input.subject,
          input.primaryEmail,
          input.actor,
          input.workload,
          input.sourceVersion,
          input.revokeEmailAccess ?? false,
        ],
        EmailRowSchema
      );
      switch (row.outcome) {
        case 'retry_later':
          return row;
        case 'refused':
          return {
            outcome: row.outcome,
            error: row.error,
            feedEntries: row.feed_entries,
            ...(row.mailbox_action === null ? {} : { mailboxAction: row.mailbox_action }),
            ...(row.mailbox_move === null ? {} : { mailboxMove: row.mailbox_move }),
          };
        default:
          return {
            outcome: row.outcome,
            feedEntries: row.feed_entries,
            ...(row.mailbox_action === null ? {} : { mailboxAction: row.mailbox_action }),
            ...(row.mailbox_move === null ? {} : { mailboxMove: row.mailbox_move }),
          };
      }
    },

    async syncCredentialRemoval({ request, environment, workload }) {
      const row = await one(
        'SELECT result.outcome, result.error, result.feed_entries FROM uts.sync_credential_removal($1, $2, $3, $4, $5, $6, $7) AS result',
        [
          environment,
          request.operation_id,
          request.subject,
          JSON.stringify(request.credential),
          request.actor,
          workload,
          request.source_version,
        ],
        CredentialRemovalRowSchema
      );
      return row.outcome === 'refused'
        ? { outcome: row.outcome, error: row.error, feedEntries: row.feed_entries }
        : { outcome: row.outcome, feedEntries: row.feed_entries };
    },

    async syncMembership(input) {
      const row = await one(
        'SELECT result.outcome, result.feed_entries FROM uts.sync_org_membership($1, $2, $3, $4, $5, $6, $7, $8) AS result',
        [
          input.environment,
          input.operationId,
          input.subject,
          input.orgId,
          input.role,
          input.actor,
          input.workload,
          input.sourceVersion,
        ],
        MembershipRowSchema
      );
      return { outcome: row.outcome, feedEntries: row.feed_entries };
    },

    async syncSsoOrganization(input) {
      const row = await one(
        'SELECT result.outcome, result.error FROM uts.sync_sso_organization($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) AS result',
        [
          input.environment,
          input.operationId,
          input.orgId,
          input.workosOrganizationId,
          input.workosConnectionIds,
          input.verifiedDomains,
          input.enforcement,
          input.actor,
          input.workload,
          input.sourceVersion,
        ],
        SsoRowSchema
      );
      return row.outcome === 'retry_later' ? row : { outcome: row.outcome, feedEntries: [] };
    },

    async authorityHold(input) {
      const { environment, workload, action, request } = input;
      if (action === 'prepare') {
        if (requireFreshHold) {
          try {
            return await store.transaction(async tx => {
              await lockSubject(tx, request.subject);
              const [prior] = await tx
                .select({ intent: authorityHolds.intentId })
                .from(authorityHolds)
                .where(
                  and(
                    eq(authorityHolds.intentId, request.intent_id),
                    eq(authorityHolds.subject, request.subject)
                  )
                );
              if (prior === undefined && (await freshReadiness(tx, environment)).length === 0) {
                return {
                  outcome: 'refused',
                  error: 'heartbeat_stale',
                  intent_id: request.intent_id.toLowerCase(),
                };
              }
              // Masking, intent/effect insertion and audit stay coupled inside the guarded writer.
              const { rows } = await tx.execute(sql`
                SELECT result.*, ${request.intent_id}::uuid AS intent_id FROM uts.prepare_authority_hold(
                  ${environment}, ${workload}, ${request.intent_id}::uuid, ${request.subject},
                  ${request.predecessor_version}::bigint, ${request.mutation_digest},
                  ${JSON.stringify(request.effects)}::jsonb
                ) AS result
              `);
              const result = HoldRowSchema.parse(rows[0]);
              if (
                prior === undefined &&
                result.outcome === 'prepared' &&
                (await freshReadiness(tx, environment)).length === 0
              )
                throw READINESS_EXPIRED;
              return result;
            });
          } catch (error) {
            if (error === READINESS_EXPIRED) {
              return {
                outcome: 'refused',
                error: 'heartbeat_stale',
                intent_id: request.intent_id.toLowerCase(),
              };
            }
            throw error;
          }
        }
        return await one(
          'SELECT result.*, $3::uuid AS intent_id FROM uts.prepare_authority_hold($1, $2, $3, $4, $5, $6, $7) AS result',
          [
            environment,
            workload,
            request.intent_id,
            request.subject,
            request.predecessor_version,
            request.mutation_digest,
            JSON.stringify(request.effects),
          ],
          HoldRowSchema
        );
      }
      if (action === 'status') {
        if (workload !== 'web') {
          throw new IdentityStoreError('permanent', {
            sqlState: '22004',
            constraint: undefined,
            table: undefined,
            systemCode: undefined,
          });
        }
        return await store.transaction(async tx => {
          await lockSubject(tx, request.subject);
          const [held] = await tx
            .select({
              outcome: authorityHolds.state,
              applied_count: authorityHolds.appliedCount,
            })
            .from(authorityHolds)
            .where(
              and(
                eq(authorityHolds.intentId, request.intent_id),
                eq(authorityHolds.subject, request.subject),
                eq(authorityHolds.batchDigest, Buffer.from(request.batch_digest, 'hex'))
              )
            );
          return held === undefined
            ? {
                outcome: 'refused',
                error: 'intent_unknown',
                intent_id: request.intent_id.toLowerCase(),
              }
            : AuthorityHoldStateSchema.parse({
                ...held,
                intent_id: request.intent_id.toLowerCase(),
                batch_digest: request.batch_digest,
              });
        });
      }
      return await one(
        `SELECT result.*, $4::uuid AS intent_id FROM uts.resolve_authority_hold($1, $2, $3, $4, $5, $6) AS result`,
        [environment, workload, action, request.intent_id, request.subject, request.batch_digest],
        HoldRowSchema
      );
    },

    async readAppEvents(limit) {
      const rows = await store.drizzle(db =>
        db
          .select({
            eventId: appAccountEvents.eventId,
            accountId: appAccountEvents.accountId,
            primaryEmail: appAccountEvents.primaryEmail,
            occurredAt: appAccountEvents.occurredAt,
          })
          .from(appAccountEvents)
          .orderBy(appAccountEvents.occurredAt, appAccountEvents.eventId)
          .limit(Math.min(Math.max(limit, 1), 100))
      );
      return rows.map((row): AppUserCreatedEvent => ({
        event_id: row.eventId,
        type: 'user.created',
        occurred_at: new Date(row.occurredAt).toISOString(),
        account: { id: row.accountId, primary_email: row.primaryEmail },
      }));
    },

    async ackAppEvents(eventIds) {
      const row = await one(
        'SELECT uts.ack_app_account_events($1::uuid[]) AS acknowledged',
        [eventIds],
        CountSchema
      );
      return row.acknowledged;
    },
  };
}
