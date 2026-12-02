import {
  type AccountImportAnswer,
  type AccountImportEnrollment,
  accountImportSnapshotDigest,
  type AccountImportRequest,
  type AppUserCreatedEvent,
  type AuthorityAnswer,
  type AuthorityHoldAction,
  type AuthorityHoldAnswer,
  type AuthorityHoldCancelAnswer,
  AuthorityHoldCancelRequestSchema,
  type AuthorityHoldChunkAnswer,
  AuthorityHoldChunkRequestSchema,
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
  UTS_EXACT_IMPORT_REPLAY,
  UTS_EXACT_MAILBOX_REPLAY,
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
  importEnrollmentCohort?: { epoch: string; subjects: ReadonlySet<string> };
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
  | {
      outcome: 'unavailable';
      retryAfterSeconds: number;
      writeState?: 'not_started' | 'rolled_back';
    };

/** Seconds an import waits for the SSO sync it needs. */
export const SSO_SYNC_RETRY_SECONDS = 60;

export async function runAccountImport(
  deps: SubjectDeps,
  request: AccountImportRequest,
  workload: string,
  {
    enforceSsoPolicy = false,
    replayMode,
    enrollment,
    requireEnrollment = false,
  }: {
    enforceSsoPolicy?: boolean;
    replayMode?: ImportReplayMode;
    enrollment?: AccountImportEnrollment;
    requireEnrollment?: boolean;
  } = {}
): Promise<ImportResult> {
  try {
    if (requireEnrollment || enrollment !== undefined) {
      const cohort = deps.importEnrollmentCohort;
      if (
        !enrollment ||
        !cohort ||
        cohort.epoch !== enrollment.epoch ||
        !cohort.subjects.has(request.app_user_id) ||
        enrollment.snapshotDigest !== (await accountImportSnapshotDigest(request))
      ) {
        return { outcome: 'refused', error: 'enrollment_not_admitted' };
      }
    }
    const row = await deps.subjects(store =>
      store.importAccount({
        environment: deps.environment,
        workload,
        request,
        rpId: deps.rpId,
        enforceSsoPolicy,
        replayMode,
        enrollment,
      })
    );
    switch (row.outcome) {
      case 'write_not_started':
        return {
          outcome: 'unavailable',
          retryAfterSeconds: RETRY_AFTER_SECONDS,
          writeState: 'not_started',
        };
      case 'imported':
      case 'already_imported':
        return { outcome: row.outcome, account_id: request.app_user_id };
      case 'replayed_exact':
        return replayMode === UTS_EXACT_IMPORT_REPLAY
          ? {
              outcome: 'already_imported',
              account_id: request.app_user_id,
              replay_attestation: replayMode,
            }
          : { outcome: 'unavailable', retryAfterSeconds: RETRY_AFTER_SECONDS };
      case 'imported_mailbox':
      case 'replayed_mailbox':
        if (replayMode !== UTS_EXACT_MAILBOX_REPLAY)
          return { outcome: 'unavailable', retryAfterSeconds: RETRY_AFTER_SECONDS };
        return {
          outcome: row.outcome === 'imported_mailbox' ? 'imported' : 'already_imported',
          account_id: request.app_user_id,
          replay_attestation: replayMode,
        };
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
      : {
          outcome: 'unavailable',
          retryAfterSeconds: failure.retryAfterSeconds,
          writeState:
            error instanceof IdentityStoreError &&
            (error.sqlState === '40001' ||
              error.sqlState === '40P01' ||
              error.sqlState === '55P03' ||
              error.sqlState === '57014')
              ? 'rolled_back'
              : undefined,
        };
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
      const row = await deps.subjects(store =>
        store.syncMembership({
          ...caller,
          operationId: request.operation_id,
          actor: request.actor,
          sourceVersion: request.source_version,
          subject: request.subject,
          orgId: request.app_organization_id,
          role: request.role,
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
    ...(row.exact === true ? { exact: true } : {}),
  };
}

export async function runAuthorityHold(
  deps: SubjectDeps,
  action: AuthorityHoldAction | 'cancel' | 'prepare-chunk',
  body: unknown,
  workload: string
): Promise<
  | AuthorityHoldAnswer
  | AuthorityHoldCancelAnswer
  | AuthorityHoldChunkAnswer
  | { outcome: 'invalid_request' }
  | { outcome: 'unavailable'; retryAfterSeconds: number }
> {
  const caller = { environment: deps.environment, workload };
  try {
    if (action === 'cancel') {
      const parsed = AuthorityHoldCancelRequestSchema.safeParse(body);
      if (!parsed.success) return { outcome: 'invalid_request' };
      return await deps.subjects(store =>
        store.authorityHold({ ...caller, action, request: parsed.data })
      );
    }
    if (action === 'prepare-chunk') {
      const parsed = AuthorityHoldChunkRequestSchema.safeParse(body);
      if (!parsed.success) return { outcome: 'invalid_request' };
      return await deps.subjects(store =>
        store.authorityHold({ ...caller, action, request: parsed.data })
      );
    }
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
