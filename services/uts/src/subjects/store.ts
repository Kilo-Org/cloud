import {
  type AccountImportRequest,
  type AppUserCreatedEvent,
  type AuthorityHoldAction,
  type AuthorityHoldAnswer,
  type AuthorityHoldPrepare,
  type AuthorityHoldReference,
  type CredentialRemovalRequest,
  type ImportReplayMode,
  type MembershipProjectionAnswer,
  type MembershipProjectionRequest,
  type MembershipRepair,
  type SubjectOperation,
  type UtsEnvironment,
  type WebMirrorImportRequest,
} from '@kilocode/uts-contracts';
import { and, eq, inArray } from 'drizzle-orm';
import { IdentityStoreError, type IdentityStore } from '../db/client';
import { accounts, appAccountEvents, orgMemberships } from '../db/schema';
import type { FeedEntry } from '../revocation/entries';
import type { ImportContinuity } from './import-continuity';
import { abortedImport, importAccountRows } from './account-import';
import { syncCredentialRemoval } from './credential-removal';
import { authorityHold } from './hold-store';
import { syncPrimaryEmail } from './mailbox-sync';
import { syncOrgMembership } from './membership-sync';
import { freshReadiness } from './readiness-store';
import { applySubjectOperation } from './revoke-store';
import { syncSsoOrganization } from './sso-sync';
import { advanceWebInvalidationFloor } from './web-invalidation-floor';
import { reconcileWebAccount, type MirrorImportRow } from './web-account-mirror';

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
};

export type ImportRow =
  | { outcome: 'imported' | 'already_imported' | 'replayed_exact' }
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
  repair?: MembershipRepair;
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
  reconcileWebAccount(
    request: WebMirrorImportRequest,
    environment: UtsEnvironment,
    rpId: string
  ): Promise<MirrorImportRow>;
  syncPrimaryEmail(input: EmailSyncInput): Promise<SyncRow>;
  syncCredentialRemoval(input: CredentialRemovalInput): Promise<SyncRow>;
  syncMembership(input: MembershipSyncInput): Promise<SyncRow>;
  readMembershipProjection(
    request: MembershipProjectionRequest
  ): Promise<MembershipProjectionAnswer>;
  syncSsoOrganization(input: SsoOrganizationSyncInput): Promise<SyncRow>;
  authorityHold(input: AuthorityHoldInput): Promise<AuthorityHoldAnswer>;
  readAppEvents(limit: number): Promise<AppUserCreatedEvent[]>;
  ackAppEvents(eventIds: readonly string[]): Promise<number>;
};

/** Runs `work` with the subject store of one request's identity-store connection. */
export type SubjectAccess = <Result>(
  work: (store: SubjectStore) => Promise<Result>
) => Promise<Result>;

/** The providers the bulk import statement admits without an additional-provider setting. */
const BULK_BASE_PROVIDERS: Readonly<Record<string, true>> = {
  google: true,
  github: true,
  gitlab: true,
  discord: true,
  email: true,
};

const MIRROR_READINESS_EXPIRED = Symbol('Web authority readiness expired during copy');

/** Every subject statement over one identity-store connection. */
export function identityStoreSubjects(
  store: IdentityStore,
  continuity?: ImportContinuity,
  additionalBulkProviders?: readonly string[],
  requireFreshHold = false
): SubjectStore {
  return {
    applyOperation: input =>
      store.transaction(async tx => {
        const result = await applySubjectOperation(tx, input);
        if (input.workload === 'web' && input.operation !== 'unblock' && 'feedEntries' in result)
          await advanceWebInvalidationFloor(
            tx,
            input.subject,
            input.sourceVersion,
            input.operationId
          );
        return result;
      }),
    async reconcileWebAccount(request, environment, rpId) {
      if (request.status !== 'deleted') {
        const admission = await continuity?.admits(request);
        if (admission === 'unavailable') return { outcome: 'unavailable' };
        if (admission === 'refused')
          return { outcome: 'refused', error: 'provider_continuity_mismatch' };
      }
      const bulk = additionalBulkProviders !== undefined;
      try {
        return await store.transaction(async tx => {
          if (bulk && (await freshReadiness(tx, environment)).length === 0)
            return { outcome: 'not_ready' };
          const result = await reconcileWebAccount(tx, request, environment, rpId);
          if (
            bulk &&
            result.outcome === 'imported' &&
            (await freshReadiness(tx, environment)).length === 0
          )
            throw MIRROR_READINESS_EXPIRED;
          return result;
        });
      } catch (error) {
        if (error === MIRROR_READINESS_EXPIRED) return { outcome: 'not_ready' };
        throw error;
      }
    },

    async importAccount({ environment, workload, request, rpId, enforceSsoPolicy, replayMode }) {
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
      const admission = await continuity?.admits(request);
      if (admission === 'unavailable') return { outcome: 'unavailable' };
      if (admission === 'refused')
        return { outcome: 'refused', error: 'provider_continuity_mismatch' };
      const input = {
        environment,
        workload,
        request,
        rpId,
        ...(enforceSsoPolicy === undefined ? {} : { enforceSsoPolicy }),
        ...(replayMode === undefined ? {} : { replayMode }),
      };
      const bulk = additionalBulkProviders !== undefined;
      try {
        return await store.transaction(tx => importAccountRows(tx, input, bulk));
      } catch (error) {
        const aborted = abortedImport(error);
        if (aborted) return aborted;
        throw error;
      }
    },

    syncPrimaryEmail: input =>
      store.transaction(async tx => {
        const result = await syncPrimaryEmail(tx, input);
        if (input.workload === 'web' && input.move === 'unconfirmed' && 'feedEntries' in result)
          await advanceWebInvalidationFloor(
            tx,
            input.subject,
            input.sourceVersion,
            input.operationId
          );
        return result;
      }),

    syncCredentialRemoval: input =>
      store.transaction(async tx => {
        const result = await syncCredentialRemoval(tx, input);
        if (input.workload === 'web' && 'feedEntries' in result)
          await advanceWebInvalidationFloor(
            tx,
            input.request.subject,
            input.request.source_version,
            input.request.operation_id
          );
        return result;
      }),

    syncMembership: input =>
      store.transaction(async tx => {
        const result = await syncOrgMembership(tx, input);
        if (input.workload === 'web' && input.role === null && 'feedEntries' in result)
          await advanceWebInvalidationFloor(
            tx,
            input.subject,
            input.sourceVersion,
            input.operationId
          );
        return result;
      }),

    async readMembershipProjection({ subject, organization_ids }) {
      const rows = await store.drizzle(db =>
        db
          .select({
            accountStatus: accounts.status,
            membership: {
              organization_id: orgMemberships.orgId,
              role: orgMemberships.role,
              status: orgMemberships.status,
              source_version: orgMemberships.eventVersion,
            },
          })
          .from(accounts)
          .leftJoin(
            orgMemberships,
            and(
              eq(orgMemberships.accountId, accounts.id),
              inArray(orgMemberships.orgId, organization_ids)
            )
          )
          .where(eq(accounts.id, subject))
      );
      if (!rows[0]) return { outcome: 'absent' };
      if (rows[0].accountStatus !== 'active') return { outcome: 'inactive' };
      return {
        outcome: 'active',
        memberships: rows.flatMap(({ membership }) =>
          membership ? [{ ...membership, source_version: Number(membership.source_version) }] : []
        ),
      };
    },

    syncSsoOrganization: input => syncSsoOrganization(store, input),

    authorityHold: input => authorityHold(store, input, requireFreshHold),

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
      if (eventIds.length > 100) {
        throw new IdentityStoreError('permanent', {
          sqlState: '22023',
          constraint: undefined,
          table: undefined,
          systemCode: undefined,
        });
      }
      return await store.transaction(async tx => {
        const deleted = await tx
          .delete(appAccountEvents)
          .where(inArray(appAccountEvents.eventId, eventIds));
        return deleted.rowCount ?? 0;
      });
    },
  };
}
