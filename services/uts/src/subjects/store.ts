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
  UTS_EXACT_MAILBOX_REPLAY,
  UTS_EXACT_PORTABLE_REPLAY,
} from '@kilocode/uts-contracts';
import { and, eq, exists, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { IdentityStore } from '../db/client';
import { accounts, appAccountEvents, authorityHolds } from '../db/schema';
import { type FeedEntry, StatementFeedEntriesSchema } from '../revocation/entries';
import type { ImportContinuity } from './import-continuity';
import { freshReadiness } from './readiness-store';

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
        const imported = exists(db.select({ id: accounts.id }).from(accounts)
          .where(and(eq(accounts.id, appUserId), isNotNull(accounts.importedAt))));
        const expression = additionalBulkProviders === undefined ? imported :
          sql`CASE WHEN ${exists(freshReadiness(db, environment))} THEN ${imported} END`;
        const { rows } = await db.execute<{ imported: boolean | null }>(sql`SELECT ${expression} AS imported`);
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
        const ready = await store.drizzle(async db => (await freshReadiness(db, environment)).length !== 0);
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
          values.push(JSON.stringify(guidedImport));
          return await one(
            'SELECT result.outcome, result.error FROM uts.import_bound_guided_account($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) AS result',
            values,
            ImportRowSchema
          );
        }
        return await one(
          'SELECT result.outcome, result.error FROM uts.import_account_attested($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) AS result',
          values,
          ImportRowSchema
        );
      }
      if (additionalBulkProviders !== undefined) {
        values.push(additionalBulkProviders);
        return await one(
          'SELECT result.outcome, result.error FROM uts.import_bulk_account($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) AS result',
          values,
          ImportRowSchema
        );
      }
      return await one(
        enforceSsoPolicy
          ? 'SELECT result.outcome, result.error FROM uts.import_account_guarded($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) AS result'
          : 'SELECT result.outcome, result.error FROM uts.import_account($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) AS result',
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
        const prepare = requireFreshHold
          ? 'prepare_fresh_authority_hold'
          : 'prepare_authority_hold';
        return await one(
          `SELECT result.*, $3::uuid AS intent_id FROM uts.${prepare}($1, $2, $3, $4, $5, $6, $7) AS result`,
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
        return await store.transaction(async tx => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || ${request.subject}::text, 0))`);
          const [held] = await tx.select({
            outcome: authorityHolds.state,
            applied_count: authorityHolds.appliedCount,
          }).from(authorityHolds).where(and(
            eq(authorityHolds.intentId, request.intent_id),
            eq(authorityHolds.subject, request.subject),
            eq(authorityHolds.batchDigest, Buffer.from(request.batch_digest, 'hex')),
          ));
          return held === undefined
            ? { outcome: 'refused', error: 'intent_unknown', intent_id: request.intent_id }
            : AuthorityHoldStateSchema.parse({
                ...held,
                intent_id: request.intent_id,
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
      const rows = await store.drizzle(db => db.select({
        eventId: appAccountEvents.eventId,
        accountId: appAccountEvents.accountId,
        primaryEmail: appAccountEvents.primaryEmail,
        occurredAt: appAccountEvents.occurredAt,
      }).from(appAccountEvents)
        .orderBy(appAccountEvents.occurredAt, appAccountEvents.eventId)
        .limit(Math.min(Math.max(limit, 1), 100)));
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
