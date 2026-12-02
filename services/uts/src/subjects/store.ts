import {
  type AccountImportEnrollment,
  type AccountImportRequest,
  type AppUserCreatedEvent,
  type AuthorityHoldAction,
  type AuthorityHoldAnswer,
  type AuthorityHoldCancelAnswer,
  AuthorityHoldCancelAnswerSchema,
  type AuthorityHoldCancelRequest,
  type AuthorityHoldChunkAnswer,
  AuthorityHoldChunkAnswerSchema,
  type AuthorityHoldChunkRequest,
  type AuthorityHoldPrepare,
  type AuthorityHoldReference,
  AuthorityHoldRefusalSchema,
  AuthorityHoldStateSchema,
  type CredentialRemovalRequest,
  type ImportReplayMode,
  type SubjectOperation,
  type UtsEnvironment,
  UTS_EXACT_MAILBOX_REPLAY,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { IdentityStoreError, type IdentityStore } from '../db/client';
import { type FeedEntry, StatementFeedEntriesSchema } from '../revocation/entries';
import type { ImportContinuity } from './import-continuity';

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
  enrollment?: AccountImportEnrollment;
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
  | { outcome: 'write_not_started' }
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
        | 'unverified_primary_email'
        | 'enrollment_not_admitted';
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
      exact?: true;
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
    | { action: 'cancel'; request: AuthorityHoldCancelRequest }
    | { action: 'prepare-chunk'; request: AuthorityHoldChunkRequest }
  );

export type SubjectStore = {
  applyOperation(input: OperationInput): Promise<OperationRow>;
  importAccount(input: ImportInput): Promise<ImportRow>;
  syncPrimaryEmail(input: EmailSyncInput): Promise<SyncRow>;
  syncCredentialRemoval(input: CredentialRemovalInput): Promise<SyncRow>;
  syncMembership(input: MembershipSyncInput): Promise<SyncRow>;
  syncSsoOrganization(input: SsoOrganizationSyncInput): Promise<SyncRow>;
  authorityHold(
    input: AuthorityHoldInput
  ): Promise<AuthorityHoldAnswer | AuthorityHoldCancelAnswer | AuthorityHoldChunkAnswer>;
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
      'unsupported_provider',
      'unverified_primary_email',
      'enrollment_not_admitted',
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
  z.object({ outcome: z.enum(['applied', 'already_applied']), exact: z.boolean() }),
  z.object({
    outcome: z.literal('retry_later'),
    error: z.enum(['connection_conflict', 'domain_conflict']),
  }),
]);

const AppEventRowSchema = z.object({
  event_id: z.uuid(),
  account_id: z.string(),
  primary_email: z.string(),
  occurred_at: z.date(),
});

const CountSchema = z.object({ acknowledged: z.number().int().nonnegative() });

/** The providers the bulk import statement admits without an additional-provider setting. */
const BULK_BASE_PROVIDERS: Readonly<Record<string, true>> = {
  google: true,
  github: true,
  gitlab: true,
  discord: true,
  email: true,
};

const ReadinessRowSchema = z.object({ ready: z.boolean() });
const PermitRowSchema = z.object({ admitted: z.boolean() });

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

    async importAccount({
      environment,
      workload,
      request,
      rpId,
      enforceSsoPolicy,
      replayMode,
      enrollment,
    }) {
      try {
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
          const readiness = await one(
            'SELECT uts.bulk_import_ready($1, false) AS ready',
            [environment],
            ReadinessRowSchema
          );
          return readiness.ready
            ? { outcome: 'refused', error: 'unsupported_provider' }
            : { outcome: 'not_ready' };
        }
        // The enrollment reservation permits the import. Check it before provider
        // continuity I/O, so an unreserved or expired batch item is refused without
        // reading sign-in secrets; the import transaction rechecks it.
        if (enrollment !== undefined) {
          const permit =
            additionalBulkProviders === undefined
              ? undefined
              : await one(
                  'SELECT uts.web_authority_import_permit($1, $2, $3, $4, $5) AS admitted',
                  [
                    environment,
                    request.app_user_id,
                    enrollment.epoch,
                    request.source_version,
                    enrollment.snapshotDigest,
                  ],
                  PermitRowSchema
                );
          if (permit?.admitted !== true)
            return { outcome: 'refused', error: 'enrollment_not_admitted' };
        }
        // Only the route-validated exact mailbox replay may omit a provider mailbox here; SQL 0035
        // still attests the inbox and strongest evidence. Any other replay keeps the ordinary proof.
        const admission = continuity
          ? await continuity.admits(
              request,
              replayMode === UTS_EXACT_MAILBOX_REPLAY ? { exactMailboxReplay: true } : undefined
            )
          : 'admitted';
        if (admission === 'unavailable') return { outcome: 'write_not_started' };
        if (admission === 'refused')
          return { outcome: 'refused', error: 'provider_continuity_mismatch' };
      } catch (error) {
        if (error instanceof IdentityStoreError && error.failure === 'retryable')
          return { outcome: 'write_not_started' };
        throw error;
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
      if (enrollment !== undefined) {
        if (additionalBulkProviders === undefined)
          return { outcome: 'refused', error: 'enrollment_not_admitted' };
        values.push(additionalBulkProviders, enrollment.epoch, enrollment.snapshotDigest);
        return await one(
          'SELECT result.outcome, result.error FROM uts.import_enrolled_bulk_account($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) AS result',
          values,
          ImportRowSchema
        );
      }
      if (replayMode !== undefined) {
        values.push(enforceSsoPolicy ?? false, additionalBulkProviders ?? null, replayMode);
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
        'SELECT * FROM uts.sync_sso_organization_exact($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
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
      return row.outcome === 'retry_later'
        ? row
        : { outcome: row.outcome, feedEntries: [], ...(row.exact ? { exact: true } : {}) };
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
      if (action === 'cancel') {
        return await one(
          `SELECT CASE result.outcome WHEN 'refused' THEN jsonb_build_object('outcome', result.outcome, 'error', result.error)
           ELSE jsonb_strip_nulls(jsonb_build_object('outcome', result.outcome, 'intent_id', $3::uuid,
             'subject', $4::text, 'batch_digest', result.batch_digest, 'applied_count', result.applied_count)) END AS receipt
           FROM uts.cancel_web_authority_hold($1, $2, 'user', $4, $3) AS result`,
          [environment, workload, request.intent_id, request.subject],
          z.object({ receipt: AuthorityHoldCancelAnswerSchema })
        ).then(row => row.receipt);
      }
      if (action === 'prepare-chunk') {
        return await one(
          `SELECT CASE result.outcome WHEN 'refused' THEN jsonb_build_object('outcome', result.outcome, 'error', result.error)
           WHEN 'staged' THEN jsonb_build_object('outcome', result.outcome, 'intent_id', $3::jsonb->>'intent_id',
             'subject', $3::jsonb->>'subject', 'plan_digest', $3::jsonb->>'plan_digest', 'next_offset', result.next_offset)
           ELSE jsonb_build_object('outcome', result.outcome, 'intent_id', $3::jsonb->>'intent_id',
             'batch_digest', result.batch_digest, 'applied_count', result.applied_count) END AS receipt
           FROM uts.stage_authority_hold_chunk($1, $2, $3) AS result`,
          [environment, workload, JSON.stringify(request)],
          z.object({ receipt: AuthorityHoldChunkAnswerSchema })
        ).then(row => row.receipt);
      }
      return await one(
        `SELECT result.*, $4::uuid AS intent_id FROM uts.resolve_authority_hold($1, $2, $3, $4, $5, $6) AS result`,
        [environment, workload, action, request.intent_id, request.subject, request.batch_digest],
        HoldRowSchema
      );
    },

    async readAppEvents(limit) {
      const rows = await store.rows(
        {
          text: 'SELECT event_id, account_id, primary_email, occurred_at FROM uts.read_app_account_events($1)',
          values: [limit],
        },
        AppEventRowSchema
      );
      return rows.map((row): AppUserCreatedEvent => ({
        event_id: row.event_id,
        type: 'user.created',
        occurred_at: row.occurred_at.toISOString(),
        account: { id: row.account_id, primary_email: row.primary_email },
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
