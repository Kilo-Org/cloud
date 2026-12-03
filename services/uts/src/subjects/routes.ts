import {
  type AccountImportContinuity,
  AccountImportRequestSchema,
  AppEventsAckRequestSchema,
  AppEventsReadRequestSchema,
  type AuthorityHoldAction,
  AuthorityHoldActionSchema,
  AuthorityKindSchema,
  GuidedAccountImportRequestSchema,
  SelectedOrganizationMobileCurrentRequestSchema,
  type SelectedOrganizationMobileCurrentRequest,
  GuidedImportStatusRequestSchema,
  type SubjectOperation,
  type SubjectOperationAnswer,
  type SubjectOperationResult,
  SubjectOperationSchema,
  OrganizationAuthorityHoldRequestSchema,
  type OrganizationAuthorityHoldAnswer,
  SelectedOrganizationMcpCurrentRequestSchema,
  type SelectedOrganizationMcpCurrentRequest,
  type OrganizationAuthorityHoldRequest,
  UTS_ACCOUNT_IMPORT_CONTINUITY_PATH,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_APP_EVENTS_ACK_PATH,
  UTS_APP_EVENTS_READ_PATH,
  UTS_APP_EVENTS_SCOPE,
  UTS_AUTHORITY_HOLD_PATH_PREFIX,
  UTS_AUTHORITY_PATH_PREFIX,
  UTS_AUTHORITY_SCOPE,
  UTS_INTERNAL_WORKLOADS,
  UTS_AUTHORITY_CONFLICT_RETRY_SECONDS,
  UTS_ORGANIZATION_AUTHORITY_HOLD_PATH,
  UTS_EXACT_IMPORT_REPLAY,
  UTS_EXACT_MAILBOX_REPLAY,
  UTS_EXACT_PORTABLE_REPLAY,
  UTS_GUIDED_IMPORT_STATUS_PATH,
  canAttestPortableImport,
  type ImportReplayMode,
  UTS_IMPORT_REPLAY_HEADER,
  UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE,
  UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH,
  UTS_SUBJECT_OPERATIONS,
  UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH,
  UTS_SUBJECT_OPERATIONS_PATH_PREFIX,
  UTS_UNCONFIRMED_MAILBOX_PATH,
  WebAuthorityHeartbeatRequestSchema,
} from '@kilocode/uts-contracts';
import {
  type AccountCanary,
  accountCanaryAdmits,
  accountCanaryRefused,
  logAccountCanaryRefused,
} from '../account/canary';
import { jsonResponse } from '../responses';
import {
  BULK_HEARTBEAT_PATH,
  BULK_READINESS_PATH,
  BulkReadinessRequestSchema,
  type BulkImportDeps,
} from './bulk-readiness';
import {
  type AppEventsResult,
  type AuthorityResult,
  type AuthoritySyncKind,
  type ImportResult,
  SSO_SYNC_RETRY_SECONDS,
  type SubjectDeps,
  ackAppEvents,
  readAppEvents,
  runAccountImport,
  runAuthorityHold,
  runAuthoritySync,
  runSubjectOperation,
} from './operations';
import { NO_VERIFIER_RETRY_SECONDS, type ServiceTokenVerifier } from './service-tokens';

/**
 * The `/internal/` routes of the mint Worker, for the web app's outbox (README, "Subject
 * operations and identity import"). Every route takes `POST` with a JSON body and an STS token
 * for audience `uts` with the route's scope from a listed workload. While the STS check cannot
 * run (the STS key set does not answer), or the identity store is not bound, every route answers
 * `503 temporarily_unavailable` with `Retry-After`, never 500 and never a write.
 */
export type InternalDeps = {
  authoritySyncEnabled: boolean;
  credentialRemovalEnabled?: boolean;
  authorityHoldEnabled?: boolean;
  bulkRequested: boolean;
  readinessRequested?: boolean;
  selectedOrganizationMcpCurrent?: (
    request: SelectedOrganizationMcpCurrentRequest
  ) => Promise<{ current: boolean }>;
  selectedOrganizationMobileCurrent?: (
    request: SelectedOrganizationMobileCurrentRequest
  ) => Promise<{ current: boolean }>;
  organizationHold?: (
    request: OrganizationAuthorityHoldRequest,
    workload: string
  ) => Promise<OrganizationAuthorityHoldAnswer>;
  bulk?: BulkImportDeps | null;
  importSsoPolicyEnabled?: boolean;
  guidedReplayEnabled?: boolean;
  serviceTokens: ServiceTokenVerifier;
  /** The production import pin when bulk imports are disabled. */
  canary: AccountCanary;
  /** Null until the environment binds its identity store. */
  subjects: SubjectDeps | null;
  readImportContinuity?: () => Promise<AccountImportContinuity>;
};

type Route =
  | { kind: 'operation'; operation: SubjectOperation }
  | { kind: 'import' }
  | { kind: 'import_status' }
  | { kind: 'import_continuity' }
  | { kind: 'authority'; authority: AuthoritySyncKind }
  | { kind: 'hold'; action: AuthorityHoldAction }
  | { kind: 'organization_hold' }
  | { kind: 'selected_org_mcp_current' }
  | { kind: 'selected_org_mobile_current' }
  | { kind: 'readiness'; heartbeat: boolean }
  | { kind: 'events_read' }
  | { kind: 'events_ack' };

const AUTHORITY_SYNC_PAUSED_RETRY_SECONDS = 60;

function routeOf(pathname: string): Route | null {
  if (pathname === BULK_HEARTBEAT_PATH || pathname === BULK_READINESS_PATH) {
    return { kind: 'readiness', heartbeat: pathname === BULK_HEARTBEAT_PATH };
  }
  if (pathname === UTS_ORGANIZATION_AUTHORITY_HOLD_PATH) return { kind: 'organization_hold' };
  if (pathname === UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH) {
    return { kind: 'selected_org_mcp_current' };
  }
  if (pathname === UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH) {
    return { kind: 'selected_org_mobile_current' };
  }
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
  if (pathname === UTS_GUIDED_IMPORT_STATUS_PATH) return { kind: 'import_status' };
  if (pathname === UTS_ACCOUNT_IMPORT_CONTINUITY_PATH) return { kind: 'import_continuity' };
  if (pathname === UTS_APP_EVENTS_READ_PATH) return { kind: 'events_read' };
  if (pathname === UTS_APP_EVENTS_ACK_PATH) return { kind: 'events_ack' };
  return null;
}

function scopeOf(route: Route): string {
  switch (route.kind) {
    case 'operation':
      return UTS_SUBJECT_OPERATIONS[route.operation].scope;
    case 'import':
    case 'import_status':
    case 'import_continuity':
      return UTS_ACCOUNT_IMPORT_SCOPE;
    case 'authority':
    case 'hold':
    case 'organization_hold':
    case 'readiness':
      return UTS_AUTHORITY_SCOPE;
    case 'selected_org_mcp_current':
    case 'selected_org_mobile_current':
      return UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE;
    case 'events_read':
    case 'events_ack':
      return UTS_APP_EVENTS_SCOPE;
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

function eventsResponse(result: AppEventsResult): Response {
  switch (result.outcome) {
    case 'read':
      return jsonResponse({ events: result.events }, 200);
    case 'acknowledged':
      return jsonResponse({ acknowledged: result.acknowledged }, 200);
    case 'unavailable':
      return unavailable(result.retryAfterSeconds);
  }
}

type RoutedRoute = Exclude<
  Route,
  {
    kind:
      | 'import'
      | 'import_status'
      | 'import_continuity'
      | 'readiness'
      | 'organization_hold'
      | 'selected_org_mcp_current'
      | 'selected_org_mobile_current';
  }
>;

async function routeResponse(
  route: RoutedRoute,
  body: unknown,
  deps: SubjectDeps,
  workload: string,
  revokeEmailAccess: boolean
): Promise<Response> {
  switch (route.kind) {
    case 'operation':
      return operationResponse(await runSubjectOperation(deps, route.operation, body, workload));
    case 'authority':
      return authorityResponse(
        await runAuthoritySync(deps, route.authority, body, workload, revokeEmailAccess)
      );
    case 'hold': {
      const result = await runAuthorityHold(deps, route.action, body, workload);
      if (result.outcome === 'invalid_request') return invalidRequest();
      if (result.outcome === 'unavailable') return unavailable(result.retryAfterSeconds);
      return jsonResponse(result, result.outcome === 'refused' ? 409 : 200);
    }
    case 'events_read': {
      const parsed = AppEventsReadRequestSchema.safeParse(body);
      if (!parsed.success) return invalidRequest();
      return eventsResponse(await readAppEvents(deps, parsed.data.limit));
    }
    case 'events_ack': {
      const parsed = AppEventsAckRequestSchema.safeParse(body);
      if (!parsed.success) return invalidRequest();
      return eventsResponse(await ackAppEvents(deps, parsed.data.event_ids));
    }
  }
}

/**
 * A valid token for the route's scope from a caller that may not call it: a bare 403, since the
 * scope is not what the caller lacks.
 */
function workloadRefused(scope: string, workload: string | null): Response {
  console.warn(JSON.stringify({ event: 'uts.internal.workload_refused', scope, workload }));
  return jsonResponse({ error: 'insufficient_scope' }, 403);
}

function importCohort(deps: InternalDeps, subjects: SubjectDeps, appUserId: string) {
  const pinned = accountCanaryAdmits(deps.canary, appUserId);
  if (deps.bulkRequested && (!pinned || deps.canary.environment !== 'production')) {
    return deps.bulk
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
  if (
    route === null ||
    (route.kind === 'readiness' && !(deps.readinessRequested ?? deps.bulkRequested))
  )
    return null;
  if (route.kind === 'organization_hold' && !deps.organizationHold) return null;
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  if (
    (route.kind === 'import' || route.kind === 'import_status' || route.kind === 'authority') &&
    !deps.authoritySyncEnabled
  ) {
    return unavailable(AUTHORITY_SYNC_PAUSED_RETRY_SECONDS);
  }
  if (route.kind === 'hold' && (!deps.authoritySyncEnabled || !deps.authorityHoldEnabled)) {
    return unavailable(AUTHORITY_SYNC_PAUSED_RETRY_SECONDS);
  }
  if (
    route.kind === 'authority' &&
    route.authority === 'credential-removal' &&
    !deps.credentialRemovalEnabled
  ) {
    return unavailable(AUTHORITY_SYNC_PAUSED_RETRY_SECONDS);
  }
  const scope = scopeOf(route);
  const check = await deps.serviceTokens(request.headers.get('Authorization'), scope);
  switch (check.status) {
    case 'missing':
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, {
        'WWW-Authenticate': 'Bearer error="invalid_token"',
      });
    case 'insufficient_scope':
      return jsonResponse({ error: 'insufficient_scope' }, 403, {
        'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${scope}"`,
      });
    case 'unavailable':
      return unavailable(check.retryAfterSeconds);
    case 'workload_refused':
      return workloadRefused(scope, check.workload);
    case 'verified':
      break;
  }
  const workloads: readonly string[] = UTS_INTERNAL_WORKLOADS;
  if (!workloads.includes(check.workload)) return workloadRefused(scope, check.workload);
  const body: unknown = await request.json().catch(() => undefined);
  if (route.kind === 'selected_org_mcp_current') {
    if (check.workload !== 'web') return workloadRefused(scope, check.workload);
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
    if (check.workload !== 'web') return workloadRefused(scope, check.workload);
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
  if (route.kind === 'organization_hold') {
    const parsed = OrganizationAuthorityHoldRequestSchema.safeParse(body);
    if (!parsed.success) return invalidRequest();
    if (!deps.organizationHold) return unavailable(AUTHORITY_SYNC_PAUSED_RETRY_SECONDS);
    try {
      const result = await deps.organizationHold(parsed.data, check.workload);
      return jsonResponse(result, result.outcome === 'refused' ? 409 : 200, {
        'Cache-Control': 'no-store',
      });
    } catch {
      return unavailable(AUTHORITY_SYNC_PAUSED_RETRY_SECONDS);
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
  if (deps.subjects === null) return unavailable(NO_VERIFIER_RETRY_SECONDS);
  if (route.kind === 'import_status') {
    if (check.workload !== 'web') return workloadRefused(scope, check.workload);
    if (!deps.guidedReplayEnabled) return unavailable(AUTHORITY_SYNC_PAUSED_RETRY_SECONDS);
    const status = GuidedImportStatusRequestSchema.safeParse(body);
    if (!status.success) return invalidRequest();
    const appUserId = status.data.app_user_id;
    const cohort = importCohort(deps, deps.subjects, appUserId);
    if (cohort instanceof Response) return cohort;
    const { subjects, environment } = cohort.subjects;
    try {
      const imported = await subjects(store =>
        store.readGuidedImportStatus(appUserId, environment)
      );
      return imported === null
        ? bulkNotReady()
        : jsonResponse({ imported }, 200, { 'Cache-Control': 'no-store' });
    } catch {
      return unavailable(NO_VERIFIER_RETRY_SECONDS);
    }
  }
  if (route.kind === 'import') {
    const requestedMode = request.headers.get(UTS_IMPORT_REPLAY_HEADER);
    const ordinary = AccountImportRequestSchema.safeParse(body).data;
    const guided =
      ordinary === undefined && requestedMode !== null
        ? GuidedAccountImportRequestSchema.safeParse(body).data
        : undefined;
    const snapshot = ordinary ?? guided;
    if (snapshot === undefined) return invalidRequest();
    let replayMode: ImportReplayMode | undefined;
    if (requestedMode !== null) {
      if (requestedMode === UTS_EXACT_IMPORT_REPLAY) {
        if (
          !snapshot.verified_identities.some(
            identity => identity.legacy_provider_subject !== undefined
          )
        )
          return invalidRequest();
        replayMode = requestedMode;
      } else if (requestedMode === UTS_EXACT_MAILBOX_REPLAY) {
        if (
          snapshot.passkeys.length === 0 &&
          !snapshot.verified_identities.some(
            identity => identity.provider !== 'email' && identity.provider !== 'workos'
          )
        )
          return invalidRequest();
        replayMode = requestedMode;
      } else if (requestedMode === UTS_EXACT_PORTABLE_REPLAY) {
        if (check.workload !== 'web') return workloadRefused(scope, check.workload);
        if (!ordinary || !canAttestPortableImport(ordinary)) return invalidRequest();
        replayMode = requestedMode;
      } else {
        return invalidRequest();
      }
      if (!deps.guidedReplayEnabled) return unavailable(AUTHORITY_SYNC_PAUSED_RETRY_SECONDS);
    }
    const guidedImport = guided?.guided_import;
    const cohort = importCohort(deps, deps.subjects, snapshot.app_user_id);
    if (cohort instanceof Response) return cohort;
    return importResponse(
      await runAccountImport(cohort.subjects, snapshot, check.workload, {
        enforceSsoPolicy: cohort.enforceSsoPolicy,
        replayMode,
        guidedImport,
      })
    );
  }
  return await routeResponse(
    route,
    body,
    deps.subjects,
    check.workload,
    deps.credentialRemovalEnabled === true
  );
}
