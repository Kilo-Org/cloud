import {
  type AccountImportContinuity,
  AccountImportRequestSchema,
  type AuthorityHoldAction,
  AuthorityHoldActionSchema,
  AuthorityHoldAnswerSchema,
  AuthorityHoldCancelAnswerSchema,
  AuthorityKindSchema,
  SelectedOrganizationMobileCurrentRequestSchema,
  type SelectedOrganizationMobileCurrentRequest,
  type SubjectOperation,
  type SubjectOperationAnswer,
  type SubjectOperationResult,
  SubjectOperationSchema,
  SelectedOrganizationMcpCurrentRequestSchema,
  type SelectedOrganizationMcpCurrentRequest,
  UTS_ACCOUNT_IMPORT_CONTINUITY_PATH,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_AUTHORITY_HOLD_PATH_PREFIX,
  UTS_AUTHORITY_PATH_PREFIX,
  UTS_AUTHORITY_SCOPE,
  UTS_INTERNAL_WORKLOADS,
  UTS_AUTHORITY_CONFLICT_RETRY_SECONDS,
  UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE,
  UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH,
  UTS_SUBJECT_OPERATIONS,
  UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH,
  UTS_SUBJECT_OPERATIONS_PATH_PREFIX,
  UTS_UNCONFIRMED_MAILBOX_PATH,
  WebAuthorityHeartbeatRequestSchema,
  WebMirrorImportRequestSchema,
} from '@kilocode/uts-contracts';
import {
  type AccountCanary,
  accountCanaryAdmits,
  accountCanaryRefused,
  logAccountCanaryRefused,
} from '../account/canary';
import { readBoundedJson } from '../request-body';
import { jsonResponse } from '../responses';
import {
  BULK_HEARTBEAT_PATH,
  BULK_READINESS_PATH,
  BulkReadinessRequestSchema,
  type BulkImportDeps,
} from './bulk-readiness';
import {
  type AuthorityResult,
  type AuthoritySyncKind,
  type ImportResult,
  SSO_SYNC_RETRY_SECONDS,
  type SubjectDeps,
  runAccountImport,
  runAuthorityHold,
  runAuthorityHoldCancel,
  runAuthoritySync,
  runSubjectOperation,
  runWebMirrorImport,
} from './operations';
import {
  NO_VERIFIER_RETRY_SECONDS,
  callerFailure,
  serviceTokenFailure,
  type ServiceTokenCheck,
  type ServiceTokenVerifier,
} from './service-tokens';

/**
 * The `/internal/` routes of the mint Worker, for the web app's outbox (README, "Subject
 * operations and identity import"). Every route takes `POST` with a JSON body and an STS token
 * for audience `uts` with the route's scope from a listed workload. While the STS check cannot
 * run (the STS key set does not answer), or the identity store is not bound, every route answers
 * `503 temporarily_unavailable` with `Retry-After`, never 500 and never a write.
 */
export type InternalDeps = {
  bulkRequested: boolean;
  selectedOrganizationMcpCurrent?: (
    request: SelectedOrganizationMcpCurrentRequest
  ) => Promise<{ current: boolean }>;
  selectedOrganizationMobileCurrent?: (
    request: SelectedOrganizationMobileCurrentRequest
  ) => Promise<{ current: boolean }>;
  bulk?: BulkImportDeps | null;
  importSsoPolicyEnabled?: boolean;
  serviceTokens: ServiceTokenVerifier;
  /** The production import pin when bulk imports are disabled. */
  canary: AccountCanary;
  /** Null until the environment binds its identity store. */
  subjects: SubjectDeps | null;
  importSubjects?: SubjectDeps | null;
  readImportContinuity?: () => Promise<AccountImportContinuity>;
};

type Route =
  | { kind: 'operation'; operation: SubjectOperation }
  | { kind: 'import' }
  | { kind: 'import_continuity' }
  | { kind: 'authority'; authority: AuthoritySyncKind }
  | { kind: 'hold'; action: AuthorityHoldAction }
  | { kind: 'hold_cancel' }
  | { kind: 'selected_org_mcp_current' }
  | { kind: 'selected_org_mobile_current' }
  | { kind: 'readiness'; heartbeat: boolean };

const AUTHORITY_SYNC_PAUSED_RETRY_SECONDS = 60;

/**
 * The largest `/internal/` body: a whole-account import (32 identities, 16 passkeys) stays well
 * under it, and no caller pushes more than this into the isolate.
 */
const MAX_INTERNAL_BODY_BYTES = 256 * 1024;

function routeOf(pathname: string): Route | null {
  if (pathname === BULK_HEARTBEAT_PATH || pathname === BULK_READINESS_PATH) {
    return { kind: 'readiness', heartbeat: pathname === BULK_HEARTBEAT_PATH };
  }
  if (pathname === UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH) {
    return { kind: 'selected_org_mcp_current' };
  }
  if (pathname === UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH) {
    return { kind: 'selected_org_mobile_current' };
  }
  if (pathname === `${UTS_AUTHORITY_HOLD_PATH_PREFIX}cancel`) return { kind: 'hold_cancel' };
  if (pathname.startsWith(UTS_AUTHORITY_HOLD_PATH_PREFIX)) {
    const action = AuthorityHoldActionSchema.safeParse(
      pathname.slice(UTS_AUTHORITY_HOLD_PATH_PREFIX.length)
    );
    return action.success ? { kind: 'hold', action: action.data } : null;
  }
  if (pathname.startsWith(UTS_SUBJECT_OPERATIONS_PATH_PREFIX)) {
    const name = pathname.slice(UTS_SUBJECT_OPERATIONS_PATH_PREFIX.length);
    const operation = SubjectOperationSchema.safeParse(name);
    return operation.success ? { kind: 'operation', operation: operation.data } : null;
  }
  if (pathname === UTS_UNCONFIRMED_MAILBOX_PATH) {
    return { kind: 'authority', authority: 'email-unconfirmed' };
  }
  if (pathname.startsWith(UTS_AUTHORITY_PATH_PREFIX)) {
    const name = pathname.slice(UTS_AUTHORITY_PATH_PREFIX.length);
    const authority = AuthorityKindSchema.safeParse(name);
    return authority.success ? { kind: 'authority', authority: authority.data } : null;
  }
  if (pathname === UTS_ACCOUNT_IMPORT_PATH) return { kind: 'import' };
  if (pathname === UTS_ACCOUNT_IMPORT_CONTINUITY_PATH) return { kind: 'import_continuity' };
  return null;
}

function scopeOf(route: Route): string {
  switch (route.kind) {
    case 'operation':
      return UTS_SUBJECT_OPERATIONS[route.operation].scope;
    case 'import':
    case 'import_continuity':
      return UTS_ACCOUNT_IMPORT_SCOPE;
    case 'authority':
    case 'hold':
    case 'hold_cancel':
    case 'readiness':
      return UTS_AUTHORITY_SCOPE;
    case 'selected_org_mcp_current':
    case 'selected_org_mobile_current':
      return UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE;
  }
}

function unavailable(retryAfterSeconds: number): Response {
  return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
    'Retry-After': String(retryAfterSeconds),
  });
}

const invalidRequest = () => jsonResponse({ error: 'invalid_request' }, 400);

function bulkNotReady(): Response {
  return jsonResponse({ error: 'bulk_import_not_ready' }, 503, {
    'Retry-After': String(AUTHORITY_SYNC_PAUSED_RETRY_SECONDS),
  });
}

function operationResponse(result: SubjectOperationResult): Response {
  switch (result.outcome) {
    case 'applied':
    case 'already_applied':
    case 'no_subject': {
      const body: SubjectOperationAnswer = {
        outcome: result.outcome,
        operation_id: result.operationId,
      };
      return jsonResponse(body, 200);
    }
    case 'retry_later': {
      const body: SubjectOperationAnswer = {
        outcome: 'retry_later',
        error: result.error,
        operation_id: result.operationId,
      };
      return jsonResponse(body, 409, { 'Retry-After': String(result.retryAfterSeconds) });
    }
    case 'refused': {
      const body: SubjectOperationAnswer = { outcome: 'refused', error: result.error };
      return jsonResponse(body, 409);
    }
    case 'invalid_request':
      return invalidRequest();
    case 'unavailable':
      return unavailable(result.retryAfterSeconds);
  }
}

function importResponse(result: ImportResult): Response {
  switch (result.outcome) {
    case 'imported':
    case 'already_imported':
      return jsonResponse(result, 200);
    case 'retry_later':
      return jsonResponse(result, 409, { 'Retry-After': String(SSO_SYNC_RETRY_SECONDS) });
    case 'refused':
      return jsonResponse(result, 409);
    case 'not_ready':
      return bulkNotReady();
    case 'invalid_request':
      return invalidRequest();
    case 'unavailable':
      return unavailable(result.retryAfterSeconds);
  }
}

function authorityResponse(result: AuthorityResult): Response {
  switch (result.outcome) {
    case 'applied':
    case 'already_applied':
    case 'no_subject':
      return jsonResponse(result, 200);
    case 'retry_later':
      return jsonResponse(result, 409, {
        'Retry-After': String(UTS_AUTHORITY_CONFLICT_RETRY_SECONDS),
      });
    case 'refused':
      return jsonResponse(result, 409);
    case 'invalid_request':
      return invalidRequest();
    case 'unavailable':
      return unavailable(result.retryAfterSeconds);
  }
}

type RoutedRoute = Exclude<
  Route,
  {
    kind:
      | 'import'
      | 'import_continuity'
      | 'readiness'
      | 'selected_org_mcp_current'
      | 'selected_org_mobile_current';
  }
>;

async function routeResponse(
  route: RoutedRoute,
  body: unknown,
  deps: SubjectDeps,
  workload: string
): Promise<Response> {
  switch (route.kind) {
    case 'operation':
      return operationResponse(await runSubjectOperation(deps, route.operation, body, workload));
    case 'authority':
      return authorityResponse(await runAuthoritySync(deps, route.authority, body, workload));
    case 'hold': {
      const result = await runAuthorityHold(deps, route.action, body, workload);
      if (result.outcome === 'invalid_request') return invalidRequest();
      if (result.outcome === 'unavailable') return unavailable(result.retryAfterSeconds);
      // Web parses the answer strictly: an answer outside the contract is a bug, not a reply.
      return jsonResponse(
        AuthorityHoldAnswerSchema.parse(result),
        result.outcome === 'refused' ? 409 : 200
      );
    }
    case 'hold_cancel': {
      const result = await runAuthorityHoldCancel(deps, body, workload);
      if (result.outcome === 'invalid_request') return invalidRequest();
      if (result.outcome === 'unavailable') return unavailable(result.retryAfterSeconds);
      return jsonResponse(
        AuthorityHoldCancelAnswerSchema.parse(result),
        result.outcome === 'refused' ? 409 : 200
      );
    }
  }
}

/**
 * A valid token for the route's scope from a caller that may not call it: a bare 403, since the
 * scope is not what the caller lacks.
 */
function workloadRefused(
  scope: string,
  check: Extract<ServiceTokenCheck, { status: 'verified' | 'workload_refused' }>
): Response {
  console.warn(
    JSON.stringify({ event: 'uts.internal.workload_refused', scope, workload: check.workload })
  );
  return callerFailure(check);
}

function importCohort(deps: InternalDeps, subjects: SubjectDeps, appUserId: string) {
  const pinned = accountCanaryAdmits(deps.canary, appUserId);
  if (deps.bulkRequested && (!pinned || deps.canary.environment !== 'production')) {
    return deps.bulk?.subjects
      ? { subjects: deps.bulk.subjects, enforceSsoPolicy: undefined }
      : bulkNotReady();
  }
  if (!pinned) {
    logAccountCanaryRefused(UTS_ACCOUNT_IMPORT_SCOPE);
    return accountCanaryRefused();
  }
  return { subjects, enforceSsoPolicy: deps.importSsoPolicyEnabled };
}

/** Answers an `/internal/` route, or null for any other path. */
export async function handleInternalRequest(
  request: Request,
  pathname: string,
  deps: InternalDeps
): Promise<Response | null> {
  const route = routeOf(pathname);
  if (route === null) return null;
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const scope = scopeOf(route);
  const check = await deps.serviceTokens(request.headers.get('Authorization'), scope);
  if (check.status !== 'verified' && check.status !== 'workload_refused') {
    return serviceTokenFailure(check, scope);
  }
  const workloads: readonly string[] = UTS_INTERNAL_WORKLOADS;
  if (check.status !== 'verified' || !workloads.includes(check.workload)) {
    return workloadRefused(scope, check);
  }
  const body = await readBoundedJson(request, MAX_INTERNAL_BODY_BYTES);
  if (route.kind === 'selected_org_mcp_current') {
    if (check.workload !== 'web') return workloadRefused(scope, check);
    const parsed = SelectedOrganizationMcpCurrentRequestSchema.safeParse(body);
    if (!parsed.success) return invalidRequest();
    if (deps.selectedOrganizationMcpCurrent === undefined) {
      return unavailable(NO_VERIFIER_RETRY_SECONDS);
    }
    try {
      return jsonResponse(await deps.selectedOrganizationMcpCurrent(parsed.data), 200, {
        'Cache-Control': 'no-store',
      });
    } catch {
      return unavailable(NO_VERIFIER_RETRY_SECONDS);
    }
  }
  if (route.kind === 'selected_org_mobile_current') {
    if (check.workload !== 'web') return workloadRefused(scope, check);
    const parsed = SelectedOrganizationMobileCurrentRequestSchema.safeParse(body);
    if (!parsed.success) return invalidRequest();
    if (deps.selectedOrganizationMobileCurrent === undefined)
      return unavailable(NO_VERIFIER_RETRY_SECONDS);
    try {
      return jsonResponse(await deps.selectedOrganizationMobileCurrent(parsed.data), 200, {
        'Cache-Control': 'no-store',
      });
    } catch {
      return unavailable(NO_VERIFIER_RETRY_SECONDS);
    }
  }
  if (route.kind === 'import_continuity') {
    if (
      typeof body !== 'object' ||
      body === null ||
      Array.isArray(body) ||
      Object.keys(body).length !== 0
    ) {
      return invalidRequest();
    }
    if (deps.readImportContinuity === undefined) return unavailable(NO_VERIFIER_RETRY_SECONDS);
    return jsonResponse(await deps.readImportContinuity(), 200, { 'Cache-Control': 'no-store' });
  }
  if (route.kind === 'readiness') {
    if (route.heartbeat) {
      // The receiver decides by its own committed row, not by this Worker's
      // clock: an unreadable renewal is retryable, a refusal is definitive.
      const parsed = WebAuthorityHeartbeatRequestSchema.safeParse(body);
      if (!parsed.success) return invalidRequest();
      if (!deps.bulk) return bulkNotReady();
      const renewed = await deps.bulk.renew(parsed.data);
      if (renewed === null) return unavailable(AUTHORITY_SYNC_PAUSED_RETRY_SECONDS);
      const headers = { 'Cache-Control': 'no-store' };
      return renewed === 'accepted'
        ? jsonResponse({ ready: true, ...parsed.data }, 200, headers)
        : jsonResponse({ ready: false }, 409, headers);
    }
    if (!BulkReadinessRequestSchema.safeParse(body).success) return invalidRequest();
    return (await deps.bulk?.ready())
      ? jsonResponse({ outcome: 'ready' }, 200, { 'Cache-Control': 'no-store' })
      : bulkNotReady();
  }
  if (route.kind === 'import') {
    const importSubjects = deps.importSubjects;
    if (importSubjects == null) return unavailable(NO_VERIFIER_RETRY_SECONDS);
    if (typeof body === 'object' && body !== null && 'mode' in body) {
      if (check.workload !== 'web') return workloadRefused(scope, check);
      const writer = deps.bulkRequested ? deps.bulk?.subjects : importSubjects;
      if (!writer) return bulkNotReady();
      const mirror = WebMirrorImportRequestSchema.safeParse(body);
      if (!mirror.success) return invalidRequest();
      return importResponse(await runWebMirrorImport(writer, mirror.data));
    }
    const snapshot = AccountImportRequestSchema.safeParse(body).data;
    if (snapshot === undefined) return invalidRequest();
    const cohort = importCohort(deps, importSubjects, snapshot.app_user_id);
    if (cohort instanceof Response) return cohort;
    return importResponse(
      await runAccountImport(cohort.subjects, snapshot, check.workload, {
        enforceSsoPolicy: cohort.enforceSsoPolicy,
      })
    );
  }
  if (deps.subjects === null) return unavailable(NO_VERIFIER_RETRY_SECONDS);
  return await routeResponse(route, body, deps.subjects, check.workload);
}
