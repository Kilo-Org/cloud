import { AwsScmContainmentError } from '../../scm-broker/aws-policy.js';
import { WorkspaceScmUnavailableError } from './workspace-scm-grant.js';
import {
  environmentReferenceSchema,
  type SessionEnvironmentReference,
} from '../../environment-build/reference.js';
import { readCustomerBillingFailure } from '../../persistence/customer-billing-failure.js';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { type CustomerBillingFailure } from '@kilocode/session-ingest-contracts';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { z } from 'zod';
import {
  controlPlaneCredentialSourceSchema,
  controlPlaneFailureReasonSchema,
  controlPlaneRouteSpecSchema,
  controlPlaneWorkspaceFailureSubtypeSchema,
  type ControlPlaneCredentialSource,
  type ControlPlaneFailureReason,
  type ControlPlaneGitFailure,
  type ControlPlanePreparationStep,
  type ControlPlaneReviewCheckoutDiagnostics,
  type ControlPlaneRouteSpec,
  type ControlPlaneRouteNotification,
  type ControlPlaneRouteView,
  type ControlPlaneWorkspaceFailureSubtype,
} from '../../shared/control-plane-protocol.js';
import { projectStoredRouteSpec } from '../../shared/runtime-profile.js';
import { sandboxIdlePolicyForOrigins } from '../../shared/control-plane-timers.js';
import { isInteractiveSessionOrigin } from '../../shared/control-plane-permission.js';
import {
  SessionCredentialUpgradeRequiredError,
  type SessionCredentialGrant,
} from '../../sandbox-control/session-credentials.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import {
  EnvironmentMemberCredentialError,
  memberCredentialFailureStage,
} from '../../sandbox-control/session-credential-members.js';
import {
  createGrantDiagnostic,
  pickGrantDiagnosticFields,
  type GrantDiagnostic,
  type GrantDiagnosticSnapshot,
} from '../../sandbox-control/grant-diagnostic.js';
import { routes as routesTable } from './sqlite-schema.js';
import type { SyncAcceptedHandleStorage } from './accepted-handles.js';
import { forgetCommandFailureNoteSync } from './command-failure-note.js';
import { lastSentHandleKey } from './scope-handle-delivery.js';
import {
  readScopeGrant,
  readScopeGrantsByIds,
  removeScopeMembers,
  scopeGrantId,
} from './scope-grants.js';
import { admissionFailureStage } from './scope-handle-adoption.js';
import {
  OrganizationAccessRevokedError,
  OrganizationMembershipUnavailableError,
} from './organization-membership.js';
import {
  isGitHubRepositoryAccessDenialReason,
  ScmCapabilityIssueError,
  type GitHubCapabilityDenialReason,
} from '../../scm-broker/failure.js';
import { NetworkSecretConfigurationError } from '../../network-secrets/errors.js';

export type RouteDatabase = ReturnType<typeof drizzle>;

export const ROUTE_STATES = ['preparing', 'ready', 'failed'] as const;
export type RouteState = (typeof ROUTE_STATES)[number];

export type RouteGrant = SessionCredentialGrant;

/**
 * One session on one sandbox (spec §6 "Route state"). `state` is the single
 * state value; `attemptId`/`attemptDeadlineAt` belong to the current
 * preparation attempt and are replaced only when a new attempt starts.
 * `credentialSource` is the DO-only issue-time snapshot; it is never sent to
 * the wrapper.
 */
export type RouteRecord = {
  sessionId: string;
  spec: ControlPlaneRouteSpec;
  grant: RouteGrant | null;
  credentialSource: ControlPlaneCredentialSource | null;
  /**
   * The repository environment the session admitted, for environment snapshot
   * selection. DO-private like the credential source; kept across attempts.
   */
  environment: SessionEnvironmentReference | null;
  state: RouteState;
  attemptId: string;
  attemptDeadlineAt: number;
  reason: ControlPlaneFailureReason | null;
  /**
   * The bounded workspace failure subtype of a failed route. Kept with the
   * outcome so a recovery path that reads the passive view still sees the
   * specific cause; cleared by the next attempt.
   */
  failureSubtype?: ControlPlaneWorkspaceFailureSubtype;
  billingFailure?: CustomerBillingFailure;
};

/** One preparation step and an optional live detail line within it. */
export type RoutePreparationProgress = {
  step: ControlPlanePreparationStep;
  detail?: string;
  snapshotCapturedAt?: number;
};

/** Closed diagnostics a wrapper puts on its own failure frame. */
export type RouteWrapperFailure = {
  step?: ControlPlanePreparationStep;
  gitFailure?: ControlPlaneGitFailure;
};

/** The grant outcome for a route attempt: a re-projected spec plus the grant. */
export type RouteGrantIssue = {
  spec: ControlPlaneRouteSpec;
  grant: RouteGrant;
};

/**
 * What the route transitions need from the DO: storage, the attempt length, the
 * bound wrapper socket, the bounded session notification, and grant issuance.
 * Keeping them here keeps this the one module that starts an attempt and moves
 * route state.
 */
export type RouteContext = {
  db: RouteDatabase;
  /** The Sandbox DO's synchronous KV view for accepted-handle retirement. */
  acceptedHandles: SyncAcceptedHandleStorage;
  now: () => number;
  routePreparationMs: number;
  /** Sends `session.prepare` when a wrapper socket is bound; a no-op otherwise. */
  sendPrepare: (route: RouteRecord) => void;
  releasePreparation: (sessionId: string) => void;
  /** Short bounded notification to the session's V2 DO; dropped on failure. */
  notify: (sessionId: string, update: ControlPlaneRouteNotification) => Promise<void>;
  /** Records an interactive origin for the release grace before a route is retired. */
  markInteractive: () => void;
  /**
   * Mints the route grant and returns the wrapper-safe spec. Only called when a
   * credential source is present; a null source means the route has no grant.
   */
  issueGrant: (
    spec: ControlPlaneRouteSpec,
    source: ControlPlaneCredentialSource,
    environment: SessionEnvironmentReference | null,
    diagnostic?: GrantDiagnostic
  ) => Promise<RouteGrantIssue>;
  publishGrant: (route: RouteRecord) => void;
  /**
   * Starts making a restarted route's new attempt current in its Session DO, replacing
   * `lostAttemptId`. It returns at once; every handle mint for that attempt waits for it.
   */
  announceRestart: (route: RouteRecord, lostAttemptId: string) => void;
};

type RouteRow = typeof routesTable.$inferSelect;

function parseRouteState(value: string): RouteState {
  const found = ROUTE_STATES.find(state => state === value);
  if (found === undefined) throw new Error(`Unknown route state: ${value}`);
  return found;
}

/**
 * A stored subtype this version does not recognise is dropped, never thrown:
 * the failed route still carries its reason, and a value written by a newer
 * release must not break the read of an older one.
 */
function parseFailureSubtype(
  value: string | null | undefined
): ControlPlaneWorkspaceFailureSubtype | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = controlPlaneWorkspaceFailureSubtypeSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function parseStoredRouteSpec(raw: unknown): ControlPlaneRouteSpec {
  const parsed = controlPlaneRouteSpecSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  return controlPlaneRouteSpecSchema.parse(projectStoredRouteSpec(raw));
}

export function routeFromRow(
  db: RouteDatabase,
  row: RouteRow,
  grantsById?: ReadonlyMap<string, SessionCredentialGrant>
): RouteRecord {
  const failureSubtype = parseFailureSubtype(row.failure_subtype);
  return {
    sessionId: row.session_id,
    spec: parseStoredRouteSpec(JSON.parse(row.spec)),
    grant:
      row.grant === null
        ? null
        : grantsById === undefined
          ? readScopeGrant(db, row.grant)
          : (grantsById.get(row.grant) ?? null),
    credentialSource:
      row.credential_source === null || row.credential_source === undefined
        ? null
        : controlPlaneCredentialSourceSchema.parse(JSON.parse(row.credential_source)),
    environment:
      row.environment === null || row.environment === undefined
        ? null
        : environmentReferenceSchema.parse(JSON.parse(row.environment)),
    state: parseRouteState(row.state),
    attemptId: row.attempt_id,
    attemptDeadlineAt: row.attempt_deadline_at ?? 0,
    reason: row.reason === null ? null : controlPlaneFailureReasonSchema.parse(row.reason),
    ...(failureSubtype === undefined ? {} : { failureSubtype }),
    ...(row.billing_failure == null
      ? {}
      : { billingFailure: readCustomerBillingFailure(row.billing_failure) }),
  };
}

function routeToRow(route: RouteRecord): typeof routesTable.$inferInsert {
  return {
    session_id: route.sessionId,
    spec: JSON.stringify(route.spec),
    grant: route.grant === null ? null : scopeGrantId(route.grant),
    credential_source:
      route.credentialSource === null ? null : JSON.stringify(route.credentialSource),
    environment: route.environment === null ? null : JSON.stringify(route.environment),
    state: route.state,
    attempt_id: route.attemptId,
    attempt_deadline_at: route.attemptDeadlineAt,
    reason: route.reason,
    failure_subtype: route.failureSubtype ?? null,
    billing_failure:
      route.billingFailure === undefined ? null : JSON.stringify(route.billingFailure),
    updated_at: Date.now(),
  };
}

export function newPreparingRoute(
  spec: ControlPlaneRouteSpec,
  attemptId: string,
  attemptDeadlineAt: number,
  grant: RouteGrant | null,
  credentialSource: ControlPlaneCredentialSource | null,
  environment: SessionEnvironmentReference | null
): RouteRecord {
  return {
    sessionId: spec.sessionId,
    spec,
    grant,
    credentialSource,
    environment,
    state: 'preparing',
    attemptId,
    attemptDeadlineAt,
    reason: null,
  };
}

/**
 * The view the Sandbox DO notifies and `prepare` returns (spec §6). It is the
 * route state, except that a `ready` route with no live socket is
 * `reconnecting` and a missing route is `unknown`. A preparing route carries
 * the sandbox step when the allocation, not the wrapper, is the one progressing.
 */
export function routeView(
  route: RouteRecord | null,
  connected: boolean,
  sandboxProgress?: RoutePreparationProgress
): ControlPlaneRouteView {
  if (route === null) return { state: 'unknown' };
  if (route.state === 'ready') {
    return connected
      ? { state: 'ready', attemptId: route.attemptId }
      : { state: 'reconnecting', attemptId: route.attemptId };
  }
  if (route.state === 'failed') {
    return {
      state: 'failed',
      attemptId: route.attemptId,
      reason: route.reason ?? 'preparation_timeout',
      ...(route.failureSubtype === undefined ? {} : { subtype: route.failureSubtype }),
      ...(route.billingFailure === undefined ? {} : { billingFailure: route.billingFailure }),
    };
  }
  return { state: 'preparing', attemptId: route.attemptId, ...sandboxProgress };
}

export async function readRoute(db: RouteDatabase, sessionId: string): Promise<RouteRecord | null> {
  const rows = await db.select().from(routesTable).where(eq(routesTable.session_id, sessionId));
  const row = rows[0];
  return row === undefined ? null : routeFromRow(db, row);
}

export function hasRoute(db: RouteDatabase, sessionId: string): boolean {
  return (
    db
      .select({ sessionId: routesTable.session_id })
      .from(routesTable)
      .where(eq(routesTable.session_id, sessionId))
      .get() !== undefined
  );
}

/** True when any route exists, selected without reading route blobs or grants. */
export function hasAnyRoute(db: RouteDatabase): boolean {
  return (
    db.select({ sessionId: routesTable.session_id }).from(routesTable).limit(1).get() !== undefined
  );
}

/** True when any route is preparing, selected without reading route blobs or grants. */
export function hasPreparingRoute(db: RouteDatabase): boolean {
  return (
    db
      .select({ sessionId: routesTable.session_id })
      .from(routesTable)
      .where(eq(routesTable.state, 'preparing'))
      .limit(1)
      .get() !== undefined
  );
}

export async function listRoutes(db: RouteDatabase): Promise<RouteRecord[]> {
  const rows = await db.select().from(routesTable);
  const grants = readScopeGrantsByIds(
    db,
    rows.flatMap(row => (row.grant === null ? [] : [row.grant]))
  );
  return rows.map(row => routeFromRow(db, row, grants));
}

export type PreparingRouteCohortHint = {
  orgId?: string;
  billingOrigin?: string;
};

const preparingRouteCredentialProjectionSchema = z
  .object({
    userId: z.string().min(1),
    kiloSessionId: z.string().min(1),
    runtimeCredentialKind: z.enum(['uts-inference', 'bot-runtime']).optional(),
    orgId: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
      .optional(),
    billingOrigin: z.string().max(100).optional(),
  })
  .strict();

/**
 * The org and billing origin of each preparing route. SQLite extracts only
 * these fields, leaving the rest of the credential source unread, while a
 * non-object source or invalid identity still throws instead of being skipped
 * or letting an unusable route influence launch selection.
 */
export function listPreparingRouteCohortHints(db: RouteDatabase): PreparingRouteCohortHint[] {
  const source = routesTable.credential_source;
  const rows = db
    .select({
      sourceType: sql<unknown>`json_type(${source})`,
      userIdType: sql<unknown>`json_type(${source}, '$.userId')`,
      userId: sql<unknown>`json_extract(${source}, '$.userId')`,
      kiloSessionIdType: sql<unknown>`json_type(${source}, '$.kiloSessionId')`,
      kiloSessionId: sql<unknown>`json_extract(${source}, '$.kiloSessionId')`,
      kiloTokenType: sql<unknown>`json_type(${source}, '$.kiloToken')`,
      runtimeCredentialKindType: sql<unknown>`json_type(${source}, '$.runtimeCredentialKind')`,
      runtimeCredentialKind: sql<unknown>`json_extract(${source}, '$.runtimeCredentialKind')`,
      orgIdType: sql<unknown>`json_type(${source}, '$.orgId')`,
      orgId: sql<unknown>`json_extract(${source}, '$.orgId')`,
      billingOriginType: sql<unknown>`json_type(${source}, '$.billingOrigin')`,
      billingOrigin: sql<unknown>`json_extract(${source}, '$.billingOrigin')`,
    })
    .from(routesTable)
    .where(eq(routesTable.state, 'preparing'))
    .all();
  return rows.map(row => {
    if (row.sourceType === null) return {};
    if (row.sourceType !== 'object') {
      throw new Error('Invalid route credential source');
    }
    const textField = (type: unknown, value: unknown, field: string): string | undefined => {
      if (type === null) return undefined;
      if (type !== 'text') throw new Error(`Invalid route credential source: ${field}`);
      return value as string;
    };
    const userId = textField(row.userIdType, row.userId, 'userId');
    const kiloSessionId = textField(row.kiloSessionIdType, row.kiloSessionId, 'kiloSessionId');
    const runtimeCredentialKind = textField(
      row.runtimeCredentialKindType,
      row.runtimeCredentialKind,
      'runtimeCredentialKind'
    );
    const orgId = textField(row.orgIdType, row.orgId, 'orgId');
    const billingOrigin = textField(row.billingOriginType, row.billingOrigin, 'billingOrigin');
    if (row.kiloTokenType !== null && row.kiloTokenType !== 'text') {
      throw new Error('Invalid route credential source: kiloToken');
    }
    const parsed = preparingRouteCredentialProjectionSchema.parse({
      ...(userId === undefined ? {} : { userId }),
      ...(kiloSessionId === undefined ? {} : { kiloSessionId }),
      ...(runtimeCredentialKind === undefined ? {} : { runtimeCredentialKind }),
      ...(orgId === undefined ? {} : { orgId }),
      ...(billingOrigin === undefined ? {} : { billingOrigin }),
    });
    const hasKiloToken = row.kiloTokenType !== null;
    if (hasKiloToken === (parsed.runtimeCredentialKind === 'uts-inference')) {
      throw new Error('Invalid route credential source: runtime credential kind');
    }
    return {
      ...(parsed.orgId === undefined ? {} : { orgId: parsed.orgId }),
      ...(parsed.billingOrigin === undefined ? {} : { billingOrigin: parsed.billingOrigin }),
    };
  });
}

/** The deadlines of preparing routes, read without parsing route payloads. */
export function listPreparingRouteAttemptDeadlines(db: RouteDatabase): {
  state: 'preparing';
  attemptId: string;
  attemptDeadlineAt: number;
}[] {
  return db
    .select({
      attemptId: routesTable.attempt_id,
      attemptDeadlineAt: routesTable.attempt_deadline_at,
    })
    .from(routesTable)
    .where(eq(routesTable.state, 'preparing'))
    .all()
    .map(row => ({
      state: 'preparing' as const,
      attemptId: row.attemptId,
      attemptDeadlineAt: row.attemptDeadlineAt ?? 0,
    }));
}

/** Routes still preparing, filtered in SQL before scope grants and specs are read. */
export function listPreparingRoutes(db: RouteDatabase): RouteRecord[] {
  const rows = db.select().from(routesTable).where(eq(routesTable.state, 'preparing')).all();
  const grants = readScopeGrantsByIds(
    db,
    rows.flatMap(row => (row.grant === null ? [] : [row.grant]))
  );
  return rows.map(row => routeFromRow(db, row, grants));
}

export async function listRouteSessionIds(db: RouteDatabase): Promise<string[]> {
  const rows = await db.select({ sessionId: routesTable.session_id }).from(routesTable);
  return rows.map(row => row.sessionId);
}

export function writeRoute(db: Pick<RouteDatabase, 'insert'>, route: RouteRecord): void {
  const row = routeToRow(route);
  db.insert(routesTable)
    .values(row)
    .onConflictDoUpdate({ target: routesTable.session_id, set: row })
    .run();
}

/** Durable Object SQLite allows at most 32 bound parameters per query. */
const ROUTE_SESSION_ID_BATCH_SIZE = 32;

export async function deleteRoutes(
  db: RouteDatabase,
  acceptedHandles: SyncAcceptedHandleStorage,
  sessionIds: readonly string[]
): Promise<void> {
  const uniqueSessionIds = [...new Set(sessionIds)];
  if (uniqueSessionIds.length === 0) return;
  db.transaction(tx => {
    removeScopeMembers(tx, acceptedHandles, uniqueSessionIds);
    for (const sessionId of uniqueSessionIds) {
      // The per-route credentials marker shares this lifecycle; deleting it here
      // keeps every removal path (release, wipe, failed admission) from leaking it.
      acceptedHandles.delete(lastSentHandleKey(sessionId));
      // The startup failure note belongs to this route too; its key stays owned
      // by command-failure-note so every removal path drops it with the row.
      forgetCommandFailureNoteSync(acceptedHandles, sessionId);
    }
    for (let start = 0; start < uniqueSessionIds.length; start += ROUTE_SESSION_ID_BATCH_SIZE) {
      const batch = uniqueSessionIds.slice(start, start + ROUTE_SESSION_ID_BATCH_SIZE);
      tx.delete(routesTable).where(inArray(routesTable.session_id, batch)).run();
    }
  });
}

export async function deleteRoute(
  db: RouteDatabase,
  acceptedHandles: SyncAcceptedHandleStorage,
  sessionId: string
): Promise<void> {
  await deleteRoutes(db, acceptedHandles, [sessionId]);
}

/** Latest attempt deadline among preparing routes, or null when there is none. */
export async function pendingRouteDeadlineAt(db: RouteDatabase): Promise<number | null> {
  const rows = await db
    .select({ at: routesTable.attempt_deadline_at })
    .from(routesTable)
    .where(eq(routesTable.state, 'preparing'));
  const values = rows
    .map(row => row.at)
    .filter((value): value is number => typeof value === 'number');
  return values.length === 0 ? null : Math.max(...values);
}

/** Earliest attempt deadline among preparing routes in a loaded snapshot, or null. */
export function earliestPreparingRouteDeadlineAt(
  routes: readonly Pick<RouteRecord, 'state' | 'attemptDeadlineAt'>[]
): number | null {
  let earliest: number | null = null;
  for (const route of routes) {
    if (route.state !== 'preparing') continue;
    if (earliest === null || route.attemptDeadlineAt < earliest) earliest = route.attemptDeadlineAt;
  }
  return earliest;
}

export type StoredRouteRow = Pick<RouteRow, 'session_id' | 'state' | 'attempt_id' | 'grant'> & {
  /** `credential_source IS NOT NULL`, projected without reading the JSON blob. */
  credential_source: number;
};

/**
 * The rows as stored, unparsed and projected to the fields cold-start
 * inspection, restart cleanup, and session notifications need. The cold start
 * must see a grant written before scope grants existed, which `routeFromRow`
 * cannot read.
 */
export function readStoredRoutes(db: RouteDatabase): StoredRouteRow[] {
  return db
    .select({
      session_id: routesTable.session_id,
      state: routesTable.state,
      attempt_id: routesTable.attempt_id,
      grant: routesTable.grant,
      credential_source: sql<number>`(${routesTable.credential_source} is not null)`,
    })
    .from(routesTable)
    .all();
}

/**
 * True when a route needs retirement without consulting scope grants: a
 * per-route grant written before scope grants existed, or a ready
 * credential-bearing route with no scope grant reference.
 */
export function storedRouteRequiresRetirementWithoutGrants(route: StoredRouteRow): boolean {
  return (
    route.grant?.trimStart().startsWith('{') === true ||
    (route.state === 'ready' && Boolean(route.credential_source) && route.grant === null)
  );
}

/**
 * Drops every stored route's grant and fails each one not already failed with `agent_restarted`.
 * Runs inside the caller's transaction, which retires the scope grants and stops the allocation.
 */
export function failStoredRoutesOnRestart(
  tx: Pick<RouteDatabase, 'update'>,
  routes: readonly StoredRouteRow[],
  now: number
): void {
  for (const route of routes) {
    tx.update(routesTable)
      .set({
        grant: null,
        ...(route.state === 'failed' ? {} : { state: 'failed', reason: 'agent_restarted' }),
        updated_at: now,
      })
      .where(eq(routesTable.session_id, route.session_id))
      .run();
  }
}

/**
 * True when the routes keep the interactive idle window: one is still preparing, one's credential
 * source is unreadable, or their origins ask for it. Read from the table on every call, so no
 * route write can leave it stale; SQLite extracts only the origin.
 */
export function routesKeepInteractiveIdle(db: RouteDatabase): boolean {
  const source = routesTable.credential_source;
  const routes = db
    .select({
      state: routesTable.state,
      readable: sql<number>`coalesce(json_valid(${source}), 1)`,
      origin: sql<unknown>`case when json_valid(${source}) then json_extract(${source}, '$.createdOnPlatform') end`,
    })
    .from(routesTable)
    .all();
  return (
    routes.some(route => route.state === 'preparing' || route.readable === 0) ||
    sandboxIdlePolicyForOrigins(routes.map(route => route.origin)) === 'interactive'
  );
}

/**
 * The state and the two identifying spec fields of the named routes, unparsed: a scope grant's
 * members are authorized from these alone.
 */
export function readRouteIdentities(db: RouteDatabase, sessionIds: string[]) {
  return db
    .select({
      sessionId: routesTable.session_id,
      state: routesTable.state,
      spec: {
        kiloSessionId: sql<unknown>`json_extract(${routesTable.spec}, '$.kiloSessionId')`,
        directory: sql<unknown>`json_extract(${routesTable.spec}, '$.directory')`,
      },
    })
    .from(routesTable)
    .where(inArray(routesTable.session_id, sessionIds))
    .all();
}

/**
 * A route spec with no issuer material, used only when issuance fails. It is
 * never sent to a wrapper (the route is `failed`), and it keeps native tokens
 * and env out of the routes table. The deprecated `runtimeIsolation` field is
 * dropped: a route keys its runtime by directory.
 */
function redactRouteSpec(spec: ControlPlaneRouteSpec): ControlPlaneRouteSpec {
  return {
    sessionId: spec.sessionId,
    kiloSessionId: spec.kiloSessionId,
    directory: spec.directory,
    ...(spec.branch === undefined ? {} : { branch: spec.branch }),
    ...(spec.branchMode === undefined ? {} : { branchMode: spec.branchMode }),
    ...(spec.setupCommands === undefined ? {} : { setupCommands: spec.setupCommands }),
    ...(spec.startCommands === undefined ? {} : { startCommands: spec.startCommands }),
    ...(spec.environmentSetupCommandCount === undefined
      ? {}
      : { environmentSetupCommandCount: spec.environmentSetupCommandCount }),
    attemptId: spec.attemptId,
  };
}

export async function failRoute(
  ctx: RouteContext,
  spec: ControlPlaneRouteSpec,
  attemptId: string,
  reason: ControlPlaneFailureReason,
  stage = 'route',
  diagnostic?: GrantDiagnosticSnapshot,
  subtype?: ControlPlaneWorkspaceFailureSubtype,
  billingFailure?: CustomerBillingFailure
): Promise<RouteRecord> {
  const existing = await readRoute(ctx.db, spec.sessionId);
  const route: RouteRecord = {
    sessionId: spec.sessionId,
    spec: redactRouteSpec(spec),
    grant: existing?.grant ?? null,
    credentialSource: existing?.credentialSource ?? null,
    environment: existing?.environment ?? null,
    state: 'failed',
    attemptId,
    attemptDeadlineAt: 0,
    reason,
    ...(subtype === undefined ? {} : { failureSubtype: subtype }),
    ...(billingFailure === undefined ? {} : { billingFailure }),
  };
  writeRoute(ctx.db, route);
  logControlDiagnostic('route_failed', {
    sessionId: spec.sessionId,
    attemptId,
    reason,
    stage,
    subtype,
    ...(diagnostic === undefined ? {} : pickGrantDiagnosticFields(diagnostic)),
  });
  if (subtype === 'git_ip_allow_list_blocked') {
    logGitHubIpAllowListBlocked(spec.sessionId, attemptId, reason, stage);
  }
  await ctx.notify(spec.sessionId, {
    state: 'failed',
    attemptId,
    reason,
    ...(subtype === undefined ? {} : { subtype }),
    ...(billingFailure === undefined ? {} : { billingFailure }),
  });
  if (existing?.state === 'preparing') await notifyWorkspacePreparationSettled(ctx);
  return route;
}

/**
 * Whether `route` is still the fenced preparation attempt a late async task
 * belongs to. Shared so every late-mint/route-failure path fences identically.
 */
export function isCurrentPreparingAttempt(
  route: RouteRecord | null,
  attemptId: string
): route is RouteRecord {
  return route !== null && route.state === 'preparing' && route.attemptId === attemptId;
}

/**
 * Fails one specific preparation attempt, fenced by its attempt id. Used by the
 * R1 runtime credential proxy mint: a mint/bind failure that settles after the
 * attempt moved on must not fail a newer attempt.
 */
export async function failCurrentAttempt(
  ctx: RouteContext,
  sessionId: string,
  attemptId: string,
  reason: ControlPlaneFailureReason,
  stage = 'attempt',
  subtype?: ControlPlaneWorkspaceFailureSubtype,
  billingFailure?: CustomerBillingFailure
): Promise<void> {
  const route = await readRoute(ctx.db, sessionId);
  if (!isCurrentPreparingAttempt(route, attemptId)) return;
  await failRoute(ctx, route.spec, attemptId, reason, stage, undefined, subtype, billingFailure);
}

/**
 * The route reason for a GitHub denial. `integration_mismatch` fires when the
 * session's pinned GitHub connection is no longer valid for the repository (for
 * example after reinstalling the app or removing the repository from the
 * installation), so it gets its own reason with guidance for both cases; the
 * other installation-lookup denials share the repository-access reason, and
 * capability denials keep their own reasons.
 */
function githubDenialFailureReason(
  reason: GitHubCapabilityDenialReason
): ControlPlaneFailureReason {
  if (reason === 'integration_mismatch') return 'github_integration_mismatch';
  return isGitHubRepositoryAccessDenialReason(reason) ? 'github_repository_access_denied' : reason;
}

/**
 * The failure reason and diagnostic stage for an error that grant issuance
 * threw. A repository of the environment that cannot be accessed has its own
 * reason, and its stage names the repository; an organization membership that
 * refused or could not answer the read has its own stage; the other errors keep
 * the generic workspace failure with the caller's stage.
 */
export function grantIssueFailure(
  error: unknown,
  fallbackStage: string
): { reason: ControlPlaneFailureReason; stage: string } {
  if (
    error instanceof ScmCapabilityIssueError &&
    error.githubCapabilityDenialReason !== undefined
  ) {
    // GitHub answered and refused repository access. The attempt fails and
    // a later attempt may succeed once the account's access policy changes.
    return {
      reason: githubDenialFailureReason(error.githubCapabilityDenialReason),
      stage: fallbackStage,
    };
  }
  if (error instanceof NetworkSecretConfigurationError) {
    return {
      reason: 'network_secret_configuration_invalid',
      stage: 'network_secret_configuration_invalid',
    };
  }
  if (error instanceof OrganizationAccessRevokedError) {
    // The owner left the organization the session belongs to: the route cannot
    // run on organization authority, and no retry of the same attempt mints it.
    return { reason: 'workspace_setup_failed', stage: 'organization_access_revoked' };
  }
  if (error instanceof OrganizationMembershipUnavailableError) {
    // The read that would prove membership did not answer. The grant is denied,
    // and its own stage keeps that deny distinguishable from a grant-mint fault.
    return { reason: 'workspace_setup_failed', stage: 'organization_membership_unavailable' };
  }
  if (error instanceof SessionCredentialUpgradeRequiredError) {
    return { reason: 'credential_upgrade_required', stage: 'credential_upgrade_required' };
  }
  if (error instanceof EnvironmentMemberCredentialError) {
    // A member's bounded capability denial or integration mismatch keeps the
    // member stage and its own reason. Other lookup denials name a repository
    // of the environment rather than the route's repository, so they keep the
    // existing repository-access reason.
    const deniedReason =
      error.cause instanceof ScmCapabilityIssueError
        ? error.cause.githubCapabilityDenialReason
        : undefined;
    return {
      reason:
        deniedReason === 'integration_mismatch'
          ? 'github_integration_mismatch'
          : deniedReason === undefined || isGitHubRepositoryAccessDenialReason(deniedReason)
            ? 'repository_access_failed'
            : deniedReason,
      stage: memberCredentialFailureStage(error),
    };
  }
  if (error instanceof AwsScmContainmentError) {
    return { reason: error.reason, stage: admissionFailureStage(error, fallbackStage) };
  }
  if (error instanceof WorkspaceScmUnavailableError) {
    // A chat on a sandbox v1 workspace uses only the workspace grant, and none serves it now.
    return { reason: 'repository_access_failed', stage: 'workspace_scm_grant_unavailable' };
  }
  return { reason: 'workspace_setup_failed', stage: admissionFailureStage(error, fallbackStage) };
}

/**
 * Starts and persists a new preparation attempt: the one place an attempt is
 * created (spec §6). The stored spec carries the attempt id the wrapper sees.
 * When a credential source is present the DO mints a fresh grant and the stored
 * spec is the wrapper-safe projection of it. Issuance failure fails the route
 * closed at once (permanent validation errors and hung issuers must not be
 * retried). The failure does not throw, so a sibling route still gets its attempt.
 */
export async function startAttempt(
  ctx: RouteContext,
  spec: ControlPlaneRouteSpec,
  source: ControlPlaneCredentialSource | null,
  environment: SessionEnvironmentReference | null,
  /** The ready attempt a wrapper restart replaces; its Session DO learns the new one first. */
  restartOf?: string
): Promise<RouteRecord> {
  const attemptId = crypto.randomUUID();
  const attemptSpec: ControlPlaneRouteSpec = { ...spec, attemptId };
  logControlDiagnostic('route_attempt', {
    sessionId: spec.sessionId,
    attemptId,
    credentialSource: source !== null,
  });
  if (source === null) {
    return failRoute(
      ctx,
      attemptSpec,
      attemptId,
      'workspace_setup_failed',
      'credential_source_missing'
    );
  }
  const diagnostic = createGrantDiagnostic();
  let issued: RouteGrantIssue;
  try {
    issued = await ctx.issueGrant(attemptSpec, source, environment, diagnostic);
  } catch (error) {
    const failure = grantIssueFailure(error, 'credential_grant_failed');
    return failRoute(
      ctx,
      attemptSpec,
      attemptId,
      failure.reason,
      failure.stage,
      diagnostic.snapshot()
    );
  }
  const route = newPreparingRoute(
    issued.spec,
    attemptId,
    ctx.now() + ctx.routePreparationMs,
    issued.grant,
    source,
    environment
  );
  if (restartOf !== undefined) ctx.announceRestart(route, restartOf);
  ctx.publishGrant(route);
  ctx.sendPrepare(route);
  return route;
}

function sameWorktreeRecovery(
  current: ControlPlaneRouteSpec['worktreeRecovery'],
  incoming: ControlPlaneRouteSpec['worktreeRecovery']
): boolean {
  return JSON.stringify(current) === JSON.stringify(incoming);
}

/**
 * Adopts the newest saved worktree recovery on an existing route, so a later
 * attempt (a wrapper restart) prepares from it. A frame that has not been sent
 * yet reads the refreshed row in `sendPreparedRouteFrame`; an attempt that
 * already received its frame is unaffected by the newer value.
 *
 * The update is a fenced column write, not a row upsert: a concurrent route
 * transition (a new attempt, a failure, a deletion) must win over a stale read.
 * Returns the updated record, or null when the route moved on first.
 */
function refreshRouteRecovery(
  db: RouteDatabase,
  existing: RouteRecord,
  worktreeRecovery: ControlPlaneRouteSpec['worktreeRecovery']
): RouteRecord | null {
  if (sameWorktreeRecovery(existing.spec.worktreeRecovery, worktreeRecovery)) return existing;
  const spec: ControlPlaneRouteSpec = { ...existing.spec, worktreeRecovery };
  let applied = false;
  db.transaction(tx => {
    const row = tx
      .select()
      .from(routesTable)
      .where(eq(routesTable.session_id, existing.sessionId))
      .get();
    if (row === undefined || row.state === 'failed' || row.attempt_id !== existing.attemptId) {
      return;
    }
    tx.update(routesTable)
      .set({ spec: JSON.stringify(spec), updated_at: Date.now() })
      .where(
        and(
          eq(routesTable.session_id, existing.sessionId),
          eq(routesTable.attempt_id, existing.attemptId),
          eq(routesTable.state, row.state)
        )
      )
      .run();
    applied = true;
  });
  return applied ? { ...existing, spec } : null;
}

/**
 * The `prepare` route effect. Starts an attempt when the route is absent or
 * `failed`; any other route keeps its attempt deadline. `started` tells the
 * caller whether it must re-arm for the new deadline.
 */
export async function ensureRoute(
  ctx: RouteContext,
  spec: ControlPlaneRouteSpec,
  source: ControlPlaneCredentialSource | null,
  environment: SessionEnvironmentReference | null
): Promise<{ route: RouteRecord; started: boolean }> {
  const existing = await readRoute(ctx.db, spec.sessionId);
  if (existing !== null && existing.state !== 'failed') {
    const route = refreshRouteRecovery(ctx.db, existing, spec.worktreeRecovery);
    if (route !== null) return { route, started: false };
    const current = await readRoute(ctx.db, spec.sessionId);
    if (current !== null && current.state !== 'failed') {
      return { route: current, started: false };
    }
    return { route: await startAttempt(ctx, spec, source, environment), started: true };
  }
  return { route: await startAttempt(ctx, spec, source, environment), started: true };
}

/** Ready routes after `hello`: a restart starts a new attempt, else re-notify. */
export async function onWrapperConnected(ctx: RouteContext, restarted: boolean): Promise<void> {
  for (const route of await listRoutes(ctx.db)) {
    if (route.state === 'failed') {
      const current = await readRoute(ctx.db, route.sessionId);
      if (current?.state === 'failed') {
        ctx.releasePreparation(route.sessionId);
      }
      continue;
    }
    if (route.state === 'ready' && restarted) {
      // Kilo state died with the old wrapper (spec §6): a new attempt.
      await ctx.notify(route.sessionId, {
        state: 'lost',
        attemptId: route.attemptId,
        reason: 'agent_restarted',
      });
      await startAttempt(
        ctx,
        route.spec,
        route.credentialSource,
        route.environment,
        route.attemptId
      );
      continue;
    }
    if (route.state === 'ready') {
      await ctx.notify(route.sessionId, { state: 'ready', attemptId: route.attemptId });
      continue;
    }
    if (route.state === 'preparing') ctx.sendPrepare(route);
  }
}

/** Notify every ready route that its wrapper socket is reconnecting. */
export async function notifyReadyRoutes(ctx: RouteContext): Promise<void> {
  for (const route of await listRoutes(ctx.db)) {
    if (route.state === 'ready') {
      await ctx.notify(route.sessionId, {
        state: 'reconnecting',
        attemptId: route.attemptId,
      });
    }
  }
}

/**
 * Records an interactive origin before any route that carries one is retired.
 * The stop path deletes routes, so the workspace must keep the classification
 * for the release grace. Every retirement owner calls this first.
 */
export function rememberInteractiveOrigin(
  routes: readonly Pick<RouteRecord, 'credentialSource'>[],
  markInteractive: () => void
): void {
  if (routes.some(route => isInteractiveSessionOrigin(route.credentialSource?.createdOnPlatform)))
    markInteractive();
}

/** Settle routes when an allocation stops. Permanent launch failures also fail pending preparation. */
export async function stopAllocationRoutes(
  ctx: RouteContext,
  reason: ControlPlaneFailureReason,
  billingFailure?: CustomerBillingFailure
): Promise<void> {
  const routes = await listRoutes(ctx.db);
  // An automatic stop (idle or disconnect) retires ready routes too.
  rememberInteractiveOrigin(routes, ctx.markInteractive);
  for (const route of routes) {
    if (
      route.state === 'preparing' &&
      (reason === 'provider_identity_mismatch' ||
        reason === 'provider_lifetime_exhausted' ||
        reason === 'provider_cleanup_required')
    ) {
      await failCurrentAttempt(ctx, route.sessionId, route.attemptId, reason, 'provider_stop');
      continue;
    }
    if (route.state !== 'ready') continue;
    await deleteRoute(ctx.db, ctx.acceptedHandles, route.sessionId);
    await ctx.notify(route.sessionId, {
      state: 'lost',
      attemptId: route.attemptId,
      reason,
      ...(billingFailure === undefined ? {} : { billingFailure }),
    });
  }
}

/**
 * Fails every ready route in one scope with the existing `workspace_setup_failed`
 * mechanism. Used when an accepted scope handle can no longer be served by any
 * member: the route is already losing its credential, so it fails fast instead of
 * waiting out a preparation deadline. A route that is not `ready` (or belongs to
 * another scope) is untouched.
 */
export async function failReadyRoutesForScope(
  ctx: RouteContext,
  targetScopeGrantId: string,
  stage: string
): Promise<void> {
  for (const route of await listRoutes(ctx.db)) {
    if (route.state !== 'ready') continue;
    if (route.grant === null || scopeGrantId(route.grant) !== targetScopeGrantId) continue;
    await failRoute(ctx, route.spec, route.attemptId, 'workspace_setup_failed', stage);
  }
}

export type RouteNotificationOutcome = PromiseSettledResult<unknown>;

/** Serialized state changes for routes whose preparation attempt deadline has passed. */
export async function expireOverdueRoutes(ctx: RouteContext): Promise<RouteRecord[]> {
  const now = ctx.now();
  const expired: RouteRecord[] = [];
  for (const candidate of await listRoutes(ctx.db)) {
    if (candidate.state !== 'preparing' || candidate.attemptDeadlineAt > now) continue;
    const route = await readRoute(ctx.db, candidate.sessionId);
    if (route?.state !== 'preparing' || route.attemptDeadlineAt > now) continue;
    writeRoute(ctx.db, { ...route, state: 'failed', reason: 'preparation_timeout' });
    ctx.releasePreparation(route.sessionId);
    logControlDiagnostic('route_failed', {
      sessionId: route.sessionId,
      attemptId: route.attemptId,
      reason: 'preparation_timeout',
      stage: 'attempt_deadline',
      deadlineAt: route.attemptDeadlineAt,
      now,
    });
    expired.push(route);
  }
  return expired;
}

/** Notify expired routes concurrently and settle every notification. */
export async function notifyExpiredRoutes(
  ctx: Pick<RouteContext, 'notify'>,
  expired: readonly RouteRecord[]
): Promise<RouteNotificationOutcome[]> {
  return Promise.allSettled(
    expired.map(route =>
      ctx.notify(route.sessionId, {
        state: 'failed',
        attemptId: route.attemptId,
        reason: 'preparation_timeout',
      })
    )
  );
}

/** Routes to notify of settled preparation, or null while one is still preparing. */
export async function settledWorkspaceRoutes(
  ctx: Pick<RouteContext, 'db'>
): Promise<RouteRecord[] | null> {
  const routes = await listRoutes(ctx.db);
  return routes.some(route => route.state === 'preparing') ? null : routes;
}

/** Notify every route that workspace preparation settled, concurrently. */
export async function notifyWorkspacePreparationSettledRoutes(
  ctx: Pick<RouteContext, 'notify'>,
  routes: readonly RouteRecord[]
): Promise<RouteNotificationOutcome[]> {
  return Promise.allSettled(
    routes.map(route => ctx.notify(route.sessionId, { state: 'workspace-preparation-settled' }))
  );
}

/** Fail preparing routes whose preparation attempt deadline has passed. */
export async function failExpiredRoutes(ctx: RouteContext): Promise<void> {
  const expired = await expireOverdueRoutes(ctx);
  const outcomes = await notifyExpiredRoutes(ctx, expired);
  if (expired.length > 0) {
    try {
      await notifyWorkspacePreparationSettled(ctx);
      outcomes.push({ status: 'fulfilled', value: undefined });
    } catch (reason) {
      outcomes.push({ status: 'rejected', reason });
    }
  }
  throwNotificationFailures(outcomes);
}

/** Whether any preparing route still has attempt time, so a create may retry. */
export async function routeRetryAllowed(ctx: RouteContext): Promise<boolean> {
  const deadline = await pendingRouteDeadlineAt(ctx.db);
  return deadline !== null && deadline > ctx.now();
}

export async function onRouteProgress(
  ctx: RouteContext,
  sessionId: string,
  progress: RoutePreparationProgress,
  current: boolean
): Promise<void> {
  if (!current) return;
  const route = await readRoute(ctx.db, sessionId);
  if (route === null || route.state !== 'preparing') return;
  logControlDiagnostic('route_progress', {
    sessionId,
    attemptId: route.attemptId,
    step: progress.step,
  });
  await ctx.notify(sessionId, { state: 'preparing', attemptId: route.attemptId, ...progress });
}

/** Sandbox allocation progress (create, start) for every preparing route. */
export async function notifyPreparingRoutes(
  ctx: RouteContext,
  progress: RoutePreparationProgress
): Promise<void> {
  for (const route of await listRoutes(ctx.db)) {
    if (route.state !== 'preparing') continue;
    await ctx.notify(route.sessionId, {
      state: 'preparing',
      attemptId: route.attemptId,
      ...progress,
    });
  }
}

const GIT_IP_ALLOW_LIST_BLOCKED_EVENT = 'git_ip_allow_list_blocked';

/** One countable event when a clone is refused by the organization's GitHub IP allow list. */
function logGitHubIpAllowListBlocked(
  sessionId: string,
  attemptId: string,
  reason: ControlPlaneFailureReason,
  stage: string
): void {
  logControlDiagnostic(
    GIT_IP_ALLOW_LIST_BLOCKED_EVENT,
    { sessionId, attemptId, reason, stage, subtype: 'git_ip_allow_list_blocked' },
    'warn'
  );
}

export async function onRouteReady(
  ctx: RouteContext,
  sessionId: string,
  current: boolean,
  reviewCheckout?: ControlPlaneReviewCheckoutDiagnostics
): Promise<void> {
  if (!current) return;
  const route = await readRoute(ctx.db, sessionId);
  if (route === null || route.state === 'failed') return;
  writeRoute(ctx.db, { ...route, state: 'ready', reason: null });
  logControlDiagnostic('route_ready', {
    sessionId,
    attemptId: route.attemptId,
    ...(reviewCheckout ?? {}),
  });
  await ctx.notify(sessionId, { state: 'ready', attemptId: route.attemptId });
  if (route.state === 'preparing') await notifyWorkspacePreparationSettled(ctx);
}

export async function onRouteFailed(
  ctx: RouteContext,
  sessionId: string,
  reason: ControlPlaneFailureReason,
  subtype: ControlPlaneWorkspaceFailureSubtype | undefined,
  current: boolean,
  reviewCheckout?: ControlPlaneReviewCheckoutDiagnostics,
  remoteBranchRefCount?: number,
  wrapperFailure?: RouteWrapperFailure
): Promise<void> {
  if (!current) return;
  const route = await readRoute(ctx.db, sessionId);
  if (route === null || route.state === 'failed') return;
  writeRoute(ctx.db, { ...route, state: 'failed', reason, failureSubtype: subtype });
  logControlDiagnostic('route_failed', {
    sessionId,
    attemptId: route.attemptId,
    reason,
    stage: 'wrapper_reported',
    subtype,
    ...(wrapperFailure?.step === undefined ? {} : { step: wrapperFailure.step }),
    ...(wrapperFailure?.gitFailure === undefined
      ? {}
      : {
          gitMatcher: wrapperFailure.gitFailure.matcher,
          gitOperation: wrapperFailure.gitFailure.operation,
          gitRoute: wrapperFailure.gitFailure.route,
          gitTermination: wrapperFailure.gitFailure.termination,
          ...(wrapperFailure.gitFailure.errorClass === undefined
            ? {}
            : { gitErrorClass: wrapperFailure.gitFailure.errorClass }),
          ...(wrapperFailure.gitFailure.httpStatus === undefined
            ? {}
            : { httpStatus: wrapperFailure.gitFailure.httpStatus }),
        }),
    ...(reviewCheckout ?? {}),
    ...(remoteBranchRefCount === undefined ? {} : { remoteBranchRefCount }),
  });
  if (subtype === 'git_ip_allow_list_blocked') {
    logGitHubIpAllowListBlocked(sessionId, route.attemptId, reason, 'wrapper_reported');
  }
  await ctx.notify(sessionId, {
    state: 'failed',
    attemptId: route.attemptId,
    reason,
    ...(subtype === undefined ? {} : { subtype }),
  });
  if (route.state === 'preparing') await notifyWorkspacePreparationSettled(ctx);
}

export async function notifyWorkspacePreparationSettled(
  ctx: Pick<RouteContext, 'db' | 'notify'>
): Promise<void> {
  const routes = await settledWorkspaceRoutes(ctx);
  if (routes === null) return;
  throwNotificationFailures(await notifyWorkspacePreparationSettledRoutes(ctx, routes));
}

/** Waits for every notification to settle, then reports any failures. */
export function throwNotificationFailures(
  outcomes: readonly PromiseSettledResult<unknown>[]
): void {
  const failures: unknown[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') failures.push(outcome.reason as unknown);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Route notifications failed');
}
