import {
  type AccountImportRequest,
  type AppUserCreatedEvent,
  type AuthorityHoldAction,
  type AuthorityHoldAnswer,
  type AuthorityHoldPrepare,
  type AuthorityHoldReference,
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
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../db/client';
import { accounts, appAccountEvents, guidedProviderAttempts, signInMethods } from '../db/schema';
import type { FeedEntry } from '../revocation/entries';
import { ssoConnection } from '../signin/guided-store';
import type { ImportContinuity } from './import-continuity';
import { abortedImport, importAccountRows } from './account-import';
import { lockSsoDomain, lockSubject } from './authority-locks';
import { mailboxDomain } from './credential-authority';
import { syncCredentialRemoval } from './credential-removal';
import { authorityHold } from './hold-store';
import { syncPrimaryEmail } from './mailbox-sync';
import { syncOrgMembership } from './membership-sync';
import { freshReadiness } from './readiness-store';
import { applySubjectOperation } from './revoke-store';
import { syncSsoOrganization } from './sso-sync';

const BOUND_REPLACEMENT_LOST = Symbol('bound replacement no longer attested');

async function boundGuidedImport(
  tx: UtsDb,
  input: ImportInput,
  evidence: GuidedImportEvidence,
  bulk: boolean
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

  const domain = mailboxDomain(request.primary_email);
  await lockSsoDomain(tx, domain, 'shared');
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
        sql`${domain}::text`
      );
      if (
        sso === null ||
        attempt.appOrg !== sso.app_organization_id.toLowerCase() ||
        attempt.workosOrg !== sso.workos_organization_id ||
        attempt.connection !== sso.workos_connection_id ||
        attempt.connection !== identity.workos_connection_id ||
        attempt.domain !== domain ||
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

  const result = await importAccountRows(tx, input, bulk);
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
  return {
    applyOperation: input => store.transaction(tx => applySubjectOperation(tx, input)),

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
        return await store.transaction(tx =>
          guidedImport === undefined
            ? importAccountRows(tx, input, bulk)
            : boundGuidedImport(tx, input, guidedImport, bulk)
        );
      } catch (error) {
        if (error === BOUND_REPLACEMENT_LOST)
          return { outcome: 'refused', error: 'provider_continuity_mismatch' };
        const aborted = abortedImport(error);
        if (aborted) return aborted;
        throw error;
      }
    },

    syncPrimaryEmail: input => store.transaction(tx => syncPrimaryEmail(tx, input)),

    syncCredentialRemoval: input => store.transaction(tx => syncCredentialRemoval(tx, input)),

    syncMembership: input => store.transaction(tx => syncOrgMembership(tx, input)),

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
