import {
  isUtsBaseImportProvider,
  type AccountImportRequest,
  type AuthorityHoldAction,
  type AuthorityHoldAnswer,
  type AuthorityHoldCancelAnswer,
  type AuthorityHoldCancelRequest,
  type AuthorityHoldPrepare,
  type AuthorityHoldReference,
  type CredentialRemovalRequest,
  type CredentialResetRequest,
  type MembershipRemovedRequest,
  type SubjectOperation,
  type UtsEnvironment,
  type WebMirrorImportRequest,
  type WorkosRelinkRequest,
} from '@kilocode/uts-contracts';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../db/client';
import { entryKey, type FeedEntry } from '../revocation/entries';
import type { ImportContinuity } from './import-continuity';
import type { OrgAuthority, SsoAuthority } from '../sso-authority/ports';
import { ssoAuthorityForConnection, ssoAuthorityForOrganization } from '../sso-authority/ports';
import { abortedImport, importAccountRows } from './account-import';
import {
  accountEmailAndUnmirroredWorkosOf,
  remainingAuthorityUnavailable,
  requiredSsoOrganization,
  resolveUnmirroredWorkos,
  unmirroredWorkosOf,
  workosAnswerOf,
  type RequiredSso,
  type SsoRequirement,
  type WorkosAnswer,
} from './credential-authority';
import { syncCredentialRemoval } from './credential-removal';
import { syncCredentialReset } from './credential-reset';
import { authorityHold, cancelHold } from './hold-store';
import { syncPrimaryEmail } from './mailbox-sync';
import { syncMembershipRemoval } from './membership-removal';
import { freshReadiness } from './readiness-store';
import { applySubjectOperation } from './revoke-store';
import { advanceWebInvalidationFloor } from './web-invalidation-floor';
import { syncWorkosRelink } from './workos-relink';
import {
  reconcileWebAccount,
  type MirrorAuthority,
  type MirrorImportRow,
} from './web-account-mirror';
import { orgAuthorityUnavailable } from './selected-sso';

/** The live authority of the one connection a mirror snapshot names, if it names one. */
async function mirrorConnection(
  sso: SsoAuthority | null,
  named: { workos_connection_id: string } | null
): Promise<OrgAuthority | null> {
  if (named === null) return null;
  return sso === null
    ? { kind: 'unavailable' }
    : await ssoAuthorityForConnection(sso, named.workos_connection_id);
}

/** The live policy answer, or a refusal: a failed read never means "no policy applies". */
function policyOf(required: RequiredSso): SsoRequirement {
  if (required.kind === 'unavailable') orgAuthorityUnavailable();
  return required;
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
  /** Set only by web-mirror reconciliation sub-operations (see `beginAuthorityEffect`). */
  mirrorReconciliation?: boolean;
};

export type OperationRow =
  | { outcome: 'applied' | 'already_applied' | 'no_subject'; feedEntries: FeedEntry[] }
  | { outcome: 'retry_later'; retryAfterSeconds: number }
  | { outcome: 'refused'; error: 'account_deleted' | 'credential_recovery_required' };

export type ImportInput = Caller & {
  request: AccountImportRequest;
  rpId: string;
  enforceSsoPolicy?: boolean;
};

export type ImportRow =
  | { outcome: 'imported' | 'already_imported' }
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
};

export type CredentialRemovalInput = Caller & {
  request: CredentialRemovalRequest;
  /** Set only by web-mirror reconciliation sub-operations (see `beginAuthorityEffect`). */
  mirrorReconciliation?: boolean;
};

export type CredentialResetInput = Caller & { request: CredentialResetRequest };

export type WorkosRelinkInput = Caller & { request: WorkosRelinkRequest };

export type MembershipRemovalInput = Caller & { request: MembershipRemovedRequest };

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
      error: 'email_taken';
    };

export type AuthorityHoldInput = Caller &
  (
    | { action: 'prepare'; request: AuthorityHoldPrepare }
    | { action: Exclude<AuthorityHoldAction, 'prepare'>; request: AuthorityHoldReference }
  );

export type SubjectStore = {
  applyOperation(input: OperationInput): Promise<OperationRow>;
  /** Applies ordered operations in bounded transactions, one per subject. */
  applyOperations(inputs: readonly OperationInput[]): Promise<OperationRow[]>;
  importAccount(input: ImportInput): Promise<ImportRow>;
  reconcileWebAccount(
    request: WebMirrorImportRequest,
    environment: UtsEnvironment,
    rpId: string
  ): Promise<MirrorImportRow>;
  syncPrimaryEmail(input: EmailSyncInput): Promise<SyncRow>;
  syncCredentialRemoval(input: CredentialRemovalInput): Promise<SyncRow>;
  syncCredentialReset(input: CredentialResetInput): Promise<SyncRow>;
  syncWorkosRelink(input: WorkosRelinkInput): Promise<SyncRow>;
  syncMembershipRemoval(input: MembershipRemovalInput): Promise<SyncRow>;
  authorityHold(input: AuthorityHoldInput): Promise<AuthorityHoldAnswer>;
  cancelHold(
    input: Caller & { request: AuthorityHoldCancelRequest }
  ): Promise<AuthorityHoldCancelAnswer>;
};

/** Runs `work` with the subject store of one request's identity-store connection. */
export type SubjectAccess = <Result>(
  work: (store: SubjectStore) => Promise<Result>
) => Promise<Result>;

/**
 * The live authority the subject statements read before a transaction for a WorkOS method the
 * mirror does not hold: the answers decide whether such a method keeps the account usable. Without
 * one, an unmirrored method that matters is a retry, never a guess.
 */
export type SubjectAuthorityPorts = { sso?: SsoAuthority | null };

const MIRROR_READINESS_EXPIRED = Symbol('Web authority readiness expired during copy');

/** Every subject statement over one identity-store connection. */
export function identityStoreSubjects(
  store: IdentityStore,
  continuity?: ImportContinuity,
  additionalBulkProviders?: readonly string[],
  requireFreshHold = false,
  ports: SubjectAuthorityPorts = {}
): SubjectStore {
  const applyInTransaction = async (
    tx: UtsDb,
    input: OperationInput,
    entryBaseline?: ReadonlyMap<string, FeedEntry>
  ): Promise<OperationRow> => {
    const result = await applySubjectOperation(tx, input, 'credential', entryBaseline);
    if (input.workload === 'web' && input.operation !== 'unblock' && 'feedEntries' in result)
      await advanceWebInvalidationFloor(tx, input.subject, input.sourceVersion, input.operationId);
    return result;
  };
  return {
    applyOperation: input => store.transaction(tx => applyInTransaction(tx, input)),
    applyOperations: async inputs => {
      if (inputs.length === 0) return [];
      // One bounded transaction per subject: a shared batch would hold every subject's advisory
      // lock, every account row lock and the singleton `uts.revocation_feed_meta` row lock until
      // the last account finishes, extending contention and allowing lock-order deadlocks.
      const groups = new Map<string, number[]>();
      inputs.forEach((input, index) => {
        const group = groups.get(input.subject);
        if (group === undefined) groups.set(input.subject, [index]);
        else group.push(index);
      });
      const rows: OperationRow[] = new Array<OperationRow>(inputs.length);
      for (const subject of [...groups.keys()].sort()) {
        const indices = groups.get(subject);
        if (indices === undefined) continue;
        await store.transaction(async tx => {
          const baseline = new Map<string, FeedEntry>();
          for (const index of indices) {
            const result = await applyInTransaction(tx, inputs[index], baseline);
            if ('feedEntries' in result)
              for (const entry of result.feedEntries) baseline.set(entryKey(entry), entry);
            rows[index] = result;
          }
        });
      }
      return rows;
    },
    async reconcileWebAccount(request, environment, rpId) {
      // The bulk writer admits the same providers as the guided bulk import: refuse an
      // out-of-list provider before any continuity read, for live snapshots only.
      if (
        additionalBulkProviders !== undefined &&
        request.status !== 'deleted' &&
        request.verified_identities.some(
          identity =>
            !isUtsBaseImportProvider(identity.provider) &&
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
      if (request.status !== 'deleted') {
        const admission = await continuity?.admits(request);
        if (admission === 'unavailable') return { outcome: 'unavailable' };
        if (admission === 'refused')
          return { outcome: 'refused', error: 'provider_continuity_mismatch' };
      }
      const bulk = additionalBulkProviders !== undefined;
      const sso = ports.sso ?? null;
      let authority: MirrorAuthority;
      if (request.status === 'deleted') {
        authority = { required: { kind: 'not_required' }, connection: null, unmirrored: new Map() };
      } else {
        const ssoConnectionId = request.sso_authority?.workos_connection_id ?? null;
        // Every live answer and the unmirrored-workos DB read are independent and stay
        // pre-transaction, so they run in parallel. Settlement order below replays the
        // original precedence exactly: required policy (including its unavailable refusal)
        // first, then the named connection, then the DB/resolve read.
        const [requiredSettled, connectionSettled, unmirroredSettled] = await Promise.allSettled([
          requiredSsoOrganization(sso, request.primary_email),
          mirrorConnection(sso, request.sso_authority),
          (async () => {
            // The methods the account already holds and the ones the snapshot wants are both
            // settled inside the transaction, so every connection either side can name is
            // answered once before it opens and seeded into `unmirrored` for downstream
            // `remainingMethods` checks.
            const existing = await store.drizzle(db => unmirroredWorkosOf(db, request.app_user_id));
            return resolveUnmirroredWorkos(
              sso,
              [
                ...existing,
                ...request.verified_identities.flatMap(identity =>
                  identity.provider === 'workos' && identity.workos_connection_id !== null
                    ? [identity.workos_connection_id]
                    : []
                ),
              ].filter(id => id !== ssoConnectionId)
            );
          })(),
        ]);
        if (requiredSettled.status === 'rejected') throw requiredSettled.reason;
        const required = policyOf(requiredSettled.value);
        if (connectionSettled.status === 'rejected') throw connectionSettled.reason;
        const connection = connectionSettled.value;
        if (unmirroredSettled.status === 'rejected') throw unmirroredSettled.reason;
        const unmirrored = unmirroredSettled.value;
        authority = {
          required,
          connection,
          unmirrored:
            ssoConnectionId !== null && connection !== null
              ? new Map([
                  ...unmirrored,
                  [ssoConnectionId, workosAnswerOf(connection, ssoConnectionId)],
                ])
              : unmirrored,
        };
      }
      try {
        return await store.transaction(async tx => {
          if (bulk && (await freshReadiness(tx, environment)).length === 0)
            return { outcome: 'not_ready' };
          const result = await reconcileWebAccount(tx, request, environment, rpId, authority);
          if (bulk && (await freshReadiness(tx, environment)).length === 0)
            throw MIRROR_READINESS_EXPIRED;
          return result;
        });
      } catch (error) {
        if (error === MIRROR_READINESS_EXPIRED) return { outcome: 'not_ready' };
        throw error;
      }
    },

    async importAccount({ environment, workload, request, rpId, enforceSsoPolicy }) {
      // The bulk import statement admits only its baseline providers plus the configured
      // additions (`0032_bulk_import_readiness.sql`). Decide that before continuity probing, so a
      // tagged provider outside the allowlist never reads sign-in secrets; the mutating importer
      // runs only when this list agrees with the statement's own allowlist.
      if (
        additionalBulkProviders !== undefined &&
        request.verified_identities.some(
          identity =>
            !isUtsBaseImportProvider(identity.provider) &&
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
      };
      const bulk = additionalBulkProviders !== undefined;
      const ssoPort = ports.sso ?? null;
      // The domain policy and the tie organization's authority are independent live reads,
      // so they run in parallel before the transaction. Settlement order preserves the
      // original precedence: the required policy (including its unavailable refusal) first,
      // then the organization authority.
      const [requiredSettled, authoritySettled] = await Promise.allSettled([
        requiredSsoOrganization(ssoPort, request.primary_email),
        (async (): Promise<OrgAuthority | null> => {
          // The tie names its application organization, whose live authority the import
          // compares against the snapshot's WorkOS ids and verified domain.
          if (request.sso_authority === null) return null;
          if (ssoPort === null) return { kind: 'unavailable' };
          return ssoAuthorityForOrganization(ssoPort, request.sso_authority.app_organization_id);
        })(),
      ]);
      if (requiredSettled.status === 'rejected') throw requiredSettled.reason;
      const required = policyOf(requiredSettled.value);
      if (authoritySettled.status === 'rejected') throw authoritySettled.reason;
      const authority = authoritySettled.value;
      try {
        return await store.transaction(tx =>
          importAccountRows(tx, input, bulk, { required, authority })
        );
      } catch (error) {
        const aborted = abortedImport(error);
        if (aborted) return aborted;
        throw error;
      }
    },

    syncPrimaryEmail: async input => {
      // The live answers are read before the transaction, so no lock spans a Web call. The
      // independent reads run in parallel; settlement order preserves the original precedence:
      // the required policy (including its unavailable refusal) before the unmirrored-workos read.
      const sso = ports.sso ?? null;
      const [requiredSettled, unmirroredSettled] = await Promise.allSettled([
        requiredSsoOrganization(sso, input.primaryEmail),
        (async () => {
          const connections = await store.drizzle(db => unmirroredWorkosOf(db, input.subject));
          return resolveUnmirroredWorkos(sso, connections);
        })(),
      ]);
      if (requiredSettled.status === 'rejected') throw requiredSettled.reason;
      const required = policyOf(requiredSettled.value);
      if (unmirroredSettled.status === 'rejected') throw unmirroredSettled.reason;
      const unmirrored = unmirroredSettled.value;
      return await store.transaction(async tx => {
        const result = await syncPrimaryEmail(tx, input, required, unmirrored);
        if (input.workload === 'web' && input.move === 'unconfirmed' && 'feedEntries' in result)
          await advanceWebInvalidationFloor(
            tx,
            input.subject,
            input.sourceVersion,
            input.operationId
          );
        return result;
      });
    },

    syncCredentialRemoval: async input => {
      const subject = input.request.subject;
      const { email, connections } = await store.drizzle(db =>
        accountEmailAndUnmirroredWorkosOf(db, subject)
      );
      const sso = ports.sso ?? null;
      // The live connection answers and domain policy read are independent and stay
      // pre-transaction, so they run in parallel. Settlement order preserves the original
      // precedence: unmirrored rejections before the domain policy read.
      const [unmirroredSettled, requiredSettled] = await Promise.allSettled([
        resolveUnmirroredWorkos(sso, connections),
        email === null ? Promise.resolve(null) : requiredSsoOrganization(sso, email),
      ]);
      if (unmirroredSettled.status === 'rejected') throw unmirroredSettled.reason;
      if (requiredSettled.status === 'rejected') throw requiredSettled.reason;
      const unmirrored = unmirroredSettled.value;
      const required = requiredSettled.value;
      return await store.transaction(async tx => {
        const result = await syncCredentialRemoval(
          tx,
          input,
          undefined,
          required === null
            ? { kind: 'not_required' }
            : required.kind === 'unavailable'
              ? null
              : required,
          unmirrored,
          'credential',
          email
        );
        if (input.workload === 'web' && 'feedEntries' in result)
          await advanceWebInvalidationFloor(
            tx,
            input.request.subject,
            input.request.source_version,
            input.request.operation_id
          );
        return result;
      });
    },

    syncCredentialReset: async input => {
      const required = await requiredSsoOrganization(
        ports.sso ?? null,
        input.request.primary_email
      );
      return await store.transaction(async tx => {
        const result = await syncCredentialReset(
          tx,
          input,
          required.kind === 'unavailable' ? null : required
        );
        if ('feedEntries' in result)
          await advanceWebInvalidationFloor(
            tx,
            input.request.subject,
            input.request.source_version,
            input.request.operation_id
          );
        return result;
      });
    },

    syncWorkosRelink: async input => {
      const connectionId = input.request.workos_connection_id;
      // A relink that names no proven connection can never keep its method: nothing to ask.
      const connection: WorkosAnswer =
        connectionId === null
          ? { kind: 'unusable' }
          : workosAnswerOf(
              ports.sso
                ? await ssoAuthorityForConnection(ports.sso, connectionId)
                : { kind: 'unavailable' },
              connectionId
            );
      try {
        return await store.transaction(async tx => {
          const result = await syncWorkosRelink(tx, input, connection);
          if ('feedEntries' in result)
            await advanceWebInvalidationFloor(
              tx,
              input.request.subject,
              input.request.source_version,
              input.request.operation_id
            );
          return result;
        });
      } catch (error) {
        // Another account took the identity after the relink read its holders. The retry reads
        // that holder and quarantines this account instead of failing for good.
        if (
          error instanceof IdentityStoreError &&
          error.sqlState === '23505' &&
          error.constraint === 'sign_in_methods_provider_subject_key'
        )
          throw remainingAuthorityUnavailable();
        throw error;
      }
    },

    // A membership change moves no account authority Web copies, so it advances no floor.
    syncMembershipRemoval: input => store.transaction(tx => syncMembershipRemoval(tx, input)),

    authorityHold: input => authorityHold(store, input, requireFreshHold),
    cancelHold: input => cancelHold(store, input),
  };
}
