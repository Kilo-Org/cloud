import {
  type AccountImportAnswer,
  type AccountImportRequest,
  type AppUserCreatedEvent,
  type AuthorityAnswer,
  type AuthorityHoldAction,
  type AuthorityHoldAnswer,
  AuthorityHoldPrepareSchema,
  AuthorityHoldReferenceSchema,
  type AuthorityKind,
  CredentialRemovalRequestSchema,
  EmailSyncRequestSchema,
  type ImportReplayMode,
  MembershipSyncRequestSchema,
  type SubjectOperation,
  SubjectOperationRequestSchema,
  type SubjectOperationResult,
  SsoOrganizationSyncRequestSchema,
  type UtsEnvironment,
  type WebMirrorImportRequest,
  UTS_EXACT_PORTABLE_REPLAY,
  reasonAllowed,
} from '@kilocode/uts-contracts';
import { IdentityStoreError } from '../db/client';
import type { FeedPublish } from '../revocation/publish';
import type { SubjectAccess, SyncRow } from './store';

/**
 * The subject operations, the identity import and the authority syncs, shared by the HTTPS routes
 * (src/subjects/routes.ts) and the `SubjectRevocation` entrypoint (src/subjects/entrypoint.ts).
 * Each validates its body, runs one statement, and hands the feed entries the statement wrote to
 * the feed objects; it answers success only once a vouching feed object took them (design 5.6).
 */
export type SubjectDeps = {
  environment: UtsEnvironment;
  /** The relying-party id of imported passkeys: the app host (design 5.14). */
  rpId: string;
  subjects: SubjectAccess;
  publish: FeedPublish;
};

/** Seconds a caller waits after a store failure or a publish no feed object vouched for. */
export const RETRY_AFTER_SECONDS = 2;

/** The answer to a failure that no retry of the same request fixes, and to a retryable one. */
type Failure = { kind: 'invalid_request' } | { kind: 'unavailable'; retryAfterSeconds: number };

/**
 * A statement failure: a retryable store failure asks for a retry; `22023` (the statement refused
 * its input, such as an `operation_id` reused for another operation) is a caller error; anything
 * else is a bug and throws. The log line carries the SQLSTATE, never a value.
 */
function storeFailure(error: unknown, statement: string): Failure {
  if (!(error instanceof IdentityStoreError)) throw error;
  console.error(
    JSON.stringify({
      event: 'uts.subjects.store_failed',
      statement,
      failure: error.failure,
      sqlState: error.sqlState,
      systemCode: error.systemCode,
    })
  );
  if (error.failure === 'retryable') {
    return { kind: 'unavailable', retryAfterSeconds: RETRY_AFTER_SECONDS };
  }
  if (error.sqlState === '22023') return { kind: 'invalid_request' };
  throw error;
}

export async function runSubjectOperation(
  deps: SubjectDeps,
  operation: SubjectOperation,
  body: unknown,
  workload: string
): Promise<SubjectOperationResult> {
  const parsed = SubjectOperationRequestSchema.safeParse(body);
  if (!parsed.success) return { outcome: 'invalid_request' };
  const request = parsed.data;
  if (!reasonAllowed(operation, request.reason)) {
    return { outcome: 'refused', error: 'reason_not_allowed' };
  }
  // The Web workload ends browser sessions for a user's own sign out everywhere (`sign_out`, asked
  // as that same user) and for its authority outbox's two reasons. `actor` narrows the shape only:
  // the trust boundary is the Web workload itself, not a proof from the end user.
  if (
    workload === 'web' &&
    operation === 'end-browser-sessions' &&
    !(request.reason === 'sign_out'
      ? request.actor === `user:${request.subject}`
      : request.reason === 'apple_consent_revoked' || request.reason === 'workos_relink')
  ) {
    return { outcome: 'refused', error: 'reason_not_allowed' };
  }
  let row;
  try {
    row = await deps.subjects(store =>
      store.applyOperation({
        environment: deps.environment,
        workload,
        operation,
        operationId: request.operation_id,
        subject: request.subject,
        reason: request.reason,
        actor: request.actor,
        sourceVersion: request.source_version,
      })
    );
  } catch (error) {
    const failure = storeFailure(error, `subjects.${operation}`);
    return failure.kind === 'invalid_request'
      ? { outcome: 'invalid_request' }
      : { outcome: 'unavailable', retryAfterSeconds: failure.retryAfterSeconds };
  }
  switch (row.outcome) {
    case 'retry_later':
      return {
        outcome: 'retry_later',
        error: 'unblock_too_soon',
        operationId: request.operation_id,
        retryAfterSeconds: row.retryAfterSeconds,
      };
    case 'refused':
      return { outcome: 'refused', error: row.error };
    default:
      if ((await deps.publish(row.feedEntries)) === 'unpublished') {
        return { outcome: 'unavailable', retryAfterSeconds: RETRY_AFTER_SECONDS };
      }
      return { outcome: row.outcome, operationId: request.operation_id };
  }
}

export type ImportResult =
  | AccountImportAnswer
  | { outcome: 'invalid_request' }
  | { outcome: 'not_ready' }
  | { outcome: 'unavailable'; retryAfterSeconds: number };

/** Seconds an import waits for the SSO sync it needs. */
export const SSO_SYNC_RETRY_SECONDS = 60;

export async function runWebMirrorImport(
  deps: SubjectDeps,
  request: WebMirrorImportRequest
): Promise<ImportResult> {
  const unavailable = { outcome: 'unavailable', retryAfterSeconds: RETRY_AFTER_SECONDS } as const;
  try {
    const row = await deps.subjects(store =>
      store.reconcileWebAccount(request, deps.environment, deps.rpId)
    );
    if (row.outcome === 'unavailable') return unavailable;
    if (row.outcome === 'refused') {
      if (row.feedEntries && (await deps.publish(row.feedEntries)) === 'unpublished')
        return unavailable;
      return { outcome: 'refused', error: row.error };
    }
    if (row.outcome === 'retry_later' || row.outcome === 'not_ready') return row;
    if ((await deps.publish(row.feedEntries)) === 'unpublished') return unavailable;
    return {
      outcome: row.outcome,
      account_id: request.app_user_id,
      source_version: request.source_version,
    };
  } catch (error) {
    if (error instanceof IdentityStoreError && error.sqlState === '23505') {
      if (error.constraint === 'sign_in_methods_provider_subject_key')
        return { outcome: 'refused', error: 'identity_taken' };
      if (error.constraint === 'passkey_credentials_credential_id_key')
        return { outcome: 'refused', error: 'passkey_taken' };
    }
    return storeFailure(error, 'accounts.web_mirror').kind === 'invalid_request'
      ? { outcome: 'invalid_request' }
      : unavailable;
  }
}

export async function runAccountImport(
  deps: SubjectDeps,
  request: AccountImportRequest,
  workload: string,
  {
    enforceSsoPolicy = false,
    replayMode,
  }: {
    enforceSsoPolicy?: boolean;
    replayMode?: ImportReplayMode;
  } = {}
): Promise<ImportResult> {
  try {
    const row = await deps.subjects(store =>
      store.importAccount({
        environment: deps.environment,
        workload,
        request,
        rpId: deps.rpId,
        enforceSsoPolicy,
        replayMode,
      })
    );
    switch (row.outcome) {
      case 'unavailable':
        return { outcome: 'unavailable', retryAfterSeconds: RETRY_AFTER_SECONDS };
      case 'imported':
      case 'already_imported':
        return { outcome: row.outcome, account_id: request.app_user_id };
      case 'replayed_exact':
        return replayMode === UTS_EXACT_PORTABLE_REPLAY
          ? {
              outcome: 'already_imported',
              account_id: request.app_user_id,
              replay_attestation: replayMode,
            }
          : { outcome: 'unavailable', retryAfterSeconds: RETRY_AFTER_SECONDS };
      default:
        return row;
    }
  } catch (error) {
    if (
      replayMode !== undefined &&
      error instanceof IdentityStoreError &&
      error.sqlState === '42883'
    ) {
      return { outcome: 'unavailable', retryAfterSeconds: RETRY_AFTER_SECONDS };
    }
    // A concurrent link can win after the pre-check. PostgreSQL rolls back the entire import.
    if (
      error instanceof IdentityStoreError &&
      error.sqlState === '23505' &&
      error.table === 'sign_in_methods' &&
      error.constraint === 'sign_in_methods_provider_subject_key'
    ) {
      return { outcome: 'refused', error: 'identity_taken' };
    }
    const failure = storeFailure(error, 'accounts.import');
    return failure.kind === 'invalid_request'
      ? { outcome: 'invalid_request' }
      : { outcome: 'unavailable', retryAfterSeconds: failure.retryAfterSeconds };
  }
}

export type AuthorityResult =
  | AuthorityAnswer
  | { outcome: 'invalid_request' }
  | { outcome: 'unavailable'; retryAfterSeconds: number };

export type AuthoritySyncKind = AuthorityKind | 'email-unconfirmed';

async function syncOf(
  deps: SubjectDeps,
  kind: AuthoritySyncKind,
  body: unknown,
  workload: string,
  revokeEmailAccess: boolean
): Promise<{ operationId: string; row: SyncRow } | null> {
  const caller = { environment: deps.environment, workload };
  switch (kind) {
    case 'credential-removal': {
      const parsed = CredentialRemovalRequestSchema.safeParse(body);
      if (!parsed.success) return null;
      const request = parsed.data;
      const row = await deps.subjects(store => store.syncCredentialRemoval({ ...caller, request }));
      return { operationId: request.operation_id, row };
    }
    case 'email':
    case 'email-unconfirmed': {
      const parsed = EmailSyncRequestSchema.safeParse(body);
      if (!parsed.success) return null;
      const request = parsed.data;
      if ((kind === 'email-unconfirmed') !== (request.move !== undefined)) return null;
      const row = await deps.subjects(store =>
        store.syncPrimaryEmail({
          ...caller,
          operationId: request.operation_id,
          actor: request.actor,
          sourceVersion: request.source_version,
          subject: request.subject,
          primaryEmail: request.primary_email,
          move: request.move?.kind,
          revokeEmailAccess,
        })
      );
      return { operationId: request.operation_id, row };
    }
    case 'membership': {
      const parsed = MembershipSyncRequestSchema.safeParse(body);
      if (!parsed.success) return null;
      const request = parsed.data;
      if (request.repair && (workload !== 'web' || request.role === null)) return null;
      const row = await deps.subjects(store =>
        store.syncMembership({
          ...caller,
          operationId: request.operation_id,
          actor: request.actor,
          sourceVersion: request.source_version,
          subject: request.subject,
          orgId: request.app_organization_id,
          role: request.role,
          repair: request.repair,
        })
      );
      return { operationId: request.operation_id, row };
    }
    case 'sso-organization': {
      const parsed = SsoOrganizationSyncRequestSchema.safeParse(body);
      if (!parsed.success) return null;
      const request = parsed.data;
      const row = await deps.subjects(store =>
        store.syncSsoOrganization({
          ...caller,
          operationId: request.operation_id,
          actor: request.actor,
          sourceVersion: request.source_version,
          orgId: request.app_organization_id,
          workosOrganizationId: request.workos_organization_id,
          workosConnectionIds: request.workos_connection_ids,
          verifiedDomains: request.verified_domains,
          enforcement: request.enforcement,
        })
      );
      return { operationId: request.operation_id, row };
    }
  }
}

export async function runAuthoritySync(
  deps: SubjectDeps,
  kind: AuthoritySyncKind,
  body: unknown,
  workload: string,
  revokeEmailAccess = false
): Promise<AuthorityResult> {
  let synced;
  try {
    synced = await syncOf(deps, kind, body, workload, revokeEmailAccess);
  } catch (error) {
    const failure = storeFailure(error, `authority.${kind}`);
    return failure.kind === 'invalid_request'
      ? { outcome: 'invalid_request' }
      : { outcome: 'unavailable', retryAfterSeconds: failure.retryAfterSeconds };
  }
  if (synced === null) return { outcome: 'invalid_request' };
  const { operationId, row } = synced;
  if (row.outcome === 'retry_later') {
    return { outcome: 'retry_later', error: row.error, operation_id: operationId };
  }
  if ((await deps.publish(row.feedEntries)) === 'unpublished') {
    return { outcome: 'unavailable', retryAfterSeconds: RETRY_AFTER_SECONDS };
  }
  if (row.outcome === 'refused') {
    return {
      outcome: 'refused',
      error: row.error,
      operation_id: operationId,
      ...(row.mailboxAction === undefined ? {} : { mailbox_action: row.mailboxAction }),
      ...(row.mailboxMove === undefined ? {} : { mailbox_move: row.mailboxMove }),
    };
  }
  return {
    outcome: row.outcome,
    operation_id: operationId,
    ...(row.mailboxAction === undefined ? {} : { mailbox_action: row.mailboxAction }),
    ...(row.mailboxMove === undefined ? {} : { mailbox_move: row.mailboxMove }),
  };
}

export async function runAuthorityHold(
  deps: SubjectDeps,
  action: AuthorityHoldAction,
  body: unknown,
  workload: string
): Promise<
  | AuthorityHoldAnswer
  | { outcome: 'invalid_request' }
  | { outcome: 'unavailable'; retryAfterSeconds: number }
> {
  const caller = { environment: deps.environment, workload };
  try {
    if (action === 'prepare') {
      const parsed = AuthorityHoldPrepareSchema.safeParse(body);
      if (!parsed.success) return { outcome: 'invalid_request' };
      return await deps.subjects(store =>
        store.authorityHold({ ...caller, action, request: parsed.data })
      );
    }
    const parsed = AuthorityHoldReferenceSchema.safeParse(body);
    if (!parsed.success) return { outcome: 'invalid_request' };
    return await deps.subjects(store =>
      store.authorityHold({ ...caller, action, request: parsed.data })
    );
  } catch (error) {
    const failure = storeFailure(error, 'authority.hold');
    return failure.kind === 'invalid_request'
      ? { outcome: 'invalid_request' }
      : { outcome: 'unavailable', retryAfterSeconds: failure.retryAfterSeconds };
  }
}

export type AppEventsResult =
  | { outcome: 'read'; events: AppUserCreatedEvent[] }
  | { outcome: 'acknowledged'; acknowledged: number }
  | { outcome: 'unavailable'; retryAfterSeconds: number };

export async function readAppEvents(deps: SubjectDeps, limit: number): Promise<AppEventsResult> {
  try {
    return { outcome: 'read', events: await deps.subjects(store => store.readAppEvents(limit)) };
  } catch (error) {
    const failure = storeFailure(error, 'app_events.read');
    if (failure.kind === 'invalid_request') throw error;
    return { outcome: 'unavailable', retryAfterSeconds: failure.retryAfterSeconds };
  }
}

export async function ackAppEvents(
  deps: SubjectDeps,
  eventIds: readonly string[]
): Promise<AppEventsResult> {
  try {
    return {
      outcome: 'acknowledged',
      acknowledged: await deps.subjects(store => store.ackAppEvents(eventIds)),
    };
  } catch (error) {
    const failure = storeFailure(error, 'app_events.ack');
    if (failure.kind === 'invalid_request') throw error;
    return { outcome: 'unavailable', retryAfterSeconds: failure.retryAfterSeconds };
  }
}
