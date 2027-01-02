import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import { resolveSandboxIdClass } from '../../sandbox-placement.js';
import type {
  ControlPlaneCredentialSource,
  ControlPlaneRouteSpec,
} from '../../shared/control-plane-protocol.js';
import type { ProviderAdapter } from '../../sandbox-control/provider.js';
import {
  snapshotProviderSchema,
  workspaceSnapshotIdentitySchema,
  type SnapshotCaptureResult,
  type SnapshotProvider,
  type WorkspaceSnapshotIdentity,
} from '../../sandbox-control/snapshots.js';
export { workspaceSnapshotIdentitySchema, type WorkspaceSnapshotIdentity };
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import { runtimeImageSchema, startupModeSchema } from '../../sandbox-control/startup-selection.js';
import {
  CONTROL_PLANE_TIMERS,
  sandboxIdlePolicyForOrigins,
} from '../../shared/control-plane-timers.js';
import { SandboxWorkspaceSnapshotSchema } from '../../shared/sandbox-status.js';
import type { AllocationState } from './allocation.js';
import type { Platform } from './platform.js';
import type { StoredProviderPin } from './provider-adapters.js';
import { listRoutes, type RouteDatabase, type RouteRecord } from './routes.js';
import { workspaceDiskAllocation, workspaceDiskSnapshots } from './sqlite-schema.js';
import {
  readWorkspaceSpec,
  readWorkspaceSpecPolicy,
  type WorkspaceSpecDatabase,
  type WorkspaceSpecPolicy,
  type WorkspaceSpecRecord,
} from './workspace-spec.js';

export const WORKSPACE_SNAPSHOT_IDLE_MS = 60_000;
/** A captured workspace is restorable for 30 days. After that the descriptor is kept but unusable. */
export const WORKSPACE_SNAPSHOT_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
/** How long snapshot metadata stays in the in-memory cache before SQLite is read again. */
export const WORKSPACE_SNAPSHOT_CACHE_TTL_MS = 60_000;
/** Maximum number of workspace descriptor entries cached per DO storage. */
export const WORKSPACE_SNAPSHOT_CACHE_MAX_ENTRIES = 64;
const descriptorSchema = workspaceSnapshotIdentitySchema.extend({
  provider: snapshotProviderSchema.default('cloudflare-containers'),
  captureId: z.string().uuid().optional(),
  sourceAllocationId: z.string().min(1),
  snapshotId: z.string().min(1),
  baseImage: z.string().min(1),
  runtimeIdentity: z.string().min(1),
  capturedAt: SandboxWorkspaceSnapshotSchema.shape.capturedAt,
});
const allocationSchema = z.object({
  allocationId: z.string().min(1),
  runtimeIdentity: z.string().min(1),
  owner: workspaceSnapshotIdentitySchema,
  invalidationGeneration: z.number().int().nonnegative().default(0),
  idleConnectionId: z.string().optional(),
  attemptedIdleAt: z.number().optional(),
  captureId: z.uuid().optional(),
  lastMutationAt: z.number().nonnegative().default(0),
  /**
   * A route for the owner directory reached ready on this allocation. The
   * wrapper stamps the workspace with its allocation before it reports ready,
   * so only a prepared allocation can become the next retained restore source.
   */
  prepared: z.literal(true).optional(),
  /** Verified retained root whose previous preparation did not report success. */
  retainedAllocationId: z.string().min(1).optional(),
  restore: z
    .object({
      sourceAllocationId: z.string().min(1),
      confirmed: z.boolean(),
      confirmation: z.literal('hello').optional(),
      attempt: z.union([z.literal(1), z.literal(2)]).optional(),
      selected: descriptorSchema.optional(),
      retryAfterStop: z.literal(true).optional(),
      /**
       * The source is the provider's retained disk, not a captured descriptor,
       * so a failed restore has no capture time to offer.
       */
      retained: z.literal(true).optional(),
    })
    .optional(),
  /**
   * The most recent tail startup this allocation failed, so the recovery query
   * can offer "Start fresh" only on that failure. A new preparation allocates a
   * fresh record and clears it.
   */
  recovery: z
    .object({
      allocationId: z.string().min(1),
      reason: z.string().min(1),
      failedAt: z.number().nonnegative(),
    })
    .optional(),
});
const runtimeIdentitySchema = z.object({ mode: startupModeSchema, image: runtimeImageSchema });
export type WorkspaceSnapshotDescriptor = z.infer<typeof descriptorSchema>;
export type WorkspaceSnapshotAllocation = z.infer<typeof allocationSchema>;

type WorkspaceSnapshotAllocationCacheEntry = {
  value: WorkspaceSnapshotAllocation;
  serialized: string;
  expiresAt: number;
};
type WorkspaceSnapshotDescriptorCacheEntry = {
  value: WorkspaceSnapshotDescriptor;
  serialized: string;
  expiresAt: number;
};
type WorkspaceSnapshotCache = {
  allocation?: WorkspaceSnapshotAllocationCacheEntry;
  descriptors: Map<string, WorkspaceSnapshotDescriptorCacheEntry>;
};
/** Snapshot metadata is scoped to one DO storage so all RouteDatabase wrappers share rows. */
const workspaceSnapshotCaches = new WeakMap<object, WorkspaceSnapshotCache>();

function workspaceSnapshotCacheKey(db: RouteDatabase): object {
  return db.$client;
}

function cachedWorkspaceSnapshotCache(db: RouteDatabase): WorkspaceSnapshotCache | undefined {
  return workspaceSnapshotCaches.get(workspaceSnapshotCacheKey(db));
}

function workspaceSnapshotCache(db: RouteDatabase): WorkspaceSnapshotCache {
  const key = workspaceSnapshotCacheKey(db);
  let cache = workspaceSnapshotCaches.get(key);
  if (cache === undefined) {
    cache = { descriptors: new Map() };
    workspaceSnapshotCaches.set(key, cache);
  }
  return cache;
}

function cacheEntryFresh(expiresAt: number, now: number): boolean {
  return expiresAt > now;
}

function setDescriptorCacheEntry(
  db: RouteDatabase,
  workspaceId: string,
  value: WorkspaceSnapshotDescriptor,
  serialized: string,
  now: number
): void {
  const cache = workspaceSnapshotCache(db);
  cache.descriptors.delete(workspaceId);
  while (cache.descriptors.size >= WORKSPACE_SNAPSHOT_CACHE_MAX_ENTRIES) {
    const oldest = cache.descriptors.keys().next().value;
    if (oldest === undefined) break;
    cache.descriptors.delete(oldest);
  }
  cache.descriptors.set(workspaceId, {
    value,
    serialized,
    expiresAt: now + WORKSPACE_SNAPSHOT_CACHE_TTL_MS,
  });
}

function cacheDescriptor(
  db: RouteDatabase,
  workspaceId: string,
  raw: unknown,
  now: number
): WorkspaceSnapshotDescriptor | null {
  const parsed = descriptorSchema.safeParse(raw);
  if (!parsed.success) {
    cachedWorkspaceSnapshotCache(db)?.descriptors.delete(workspaceId);
    return null;
  }
  setDescriptorCacheEntry(db, workspaceId, parsed.data, JSON.stringify(parsed.data), now);
  return parsed.data;
}

function readWorkspaceSnapshotData(db: RouteDatabase, workspaceId: string): unknown {
  return db
    .select()
    .from(workspaceDiskSnapshots)
    .where(eq(workspaceDiskSnapshots.workspace_id, workspaceId))
    .get()?.data;
}

function readFreshWorkspaceSnapshot(
  db: RouteDatabase,
  workspaceId: string
): { raw: unknown; descriptor: WorkspaceSnapshotDescriptor | null } {
  const raw = readWorkspaceSnapshotData(db, workspaceId);
  const descriptor = cacheDescriptor(db, workspaceId, raw, Date.now());
  return { raw, descriptor };
}

export function invalidateWorkspaceSnapshotCache(db: RouteDatabase, workspaceId?: string): void {
  const cache = cachedWorkspaceSnapshotCache(db);
  if (cache === undefined) return;
  if (workspaceId !== undefined) {
    cache.descriptors.delete(workspaceId);
    return;
  }
  cache.allocation = undefined;
  cache.descriptors.clear();
}
export type WorkspaceSnapshotSelectionReason =
  | 'missing'
  | 'invalid_descriptor'
  | 'ownership_mismatch'
  | 'runtime_mismatch'
  | 'expired'
  | 'provider_mismatch'
  | 'image_unavailable'
  | 'image_mismatch'
  | 'selected';
export type WorkspaceSnapshotSelection =
  | { kind: 'selected'; descriptor: WorkspaceSnapshotDescriptor }
  | { kind: 'missing' }
  | {
      kind: 'unusable';
      reason: Exclude<WorkspaceSnapshotSelectionReason, 'missing' | 'selected'>;
    };

export function workspaceSnapshotIdentity(
  sandboxId: string,
  directory: string,
  source: Pick<ControlPlaneCredentialSource, 'userId' | 'orgId' | 'workspaceId' | 'scopeId'>
): WorkspaceSnapshotIdentity | null {
  if (source.workspaceId === undefined || source.scopeId !== source.workspaceId) return null;
  return {
    sandboxId,
    directory,
    workspaceId: source.workspaceId,
    userId: source.userId,
    orgId: source.orgId,
  };
}

export function sameWorkspaceSnapshotIdentity(
  left: WorkspaceSnapshotIdentity,
  right: WorkspaceSnapshotIdentity | null
): boolean {
  return (
    right !== null &&
    (['sandboxId', 'workspaceId', 'directory', 'userId', 'orgId'] as const).every(
      key => left[key] === right[key]
    )
  );
}

export function readWorkspaceSnapshotAllocation(
  db: RouteDatabase
): WorkspaceSnapshotAllocation | undefined {
  const now = Date.now();
  const cache = cachedWorkspaceSnapshotCache(db);
  const cached = cache?.allocation;
  if (cached !== undefined) {
    if (cacheEntryFresh(cached.expiresAt, now)) return cached.value;
    if (cache !== undefined) cache.allocation = undefined;
  }
  const parsed = allocationSchema.safeParse(db.select().from(workspaceDiskAllocation).get()?.data);
  if (!parsed.success) return undefined;
  const serialized = JSON.stringify(parsed.data);
  workspaceSnapshotCache(db).allocation = {
    value: parsed.data,
    serialized,
    expiresAt: now + WORKSPACE_SNAPSHOT_CACHE_TTL_MS,
  };
  return parsed.data;
}

export function writeWorkspaceSnapshotAllocation(db: RouteDatabase, value: unknown): void {
  const data = allocationSchema.parse(value);
  const serialized = JSON.stringify(data);
  const now = Date.now();
  const cache = workspaceSnapshotCache(db);
  const cached = cache.allocation;
  if (
    cached !== undefined &&
    cacheEntryFresh(cached.expiresAt, now) &&
    cached.serialized === serialized
  )
    return;
  db.insert(workspaceDiskAllocation)
    .values({ id: 'current', data })
    .onConflictDoUpdate({ target: workspaceDiskAllocation.id, set: { data } })
    .run();
  cache.allocation = {
    value: JSON.parse(serialized) as WorkspaceSnapshotAllocation,
    serialized,
    expiresAt: now + WORKSPACE_SNAPSHOT_CACHE_TTL_MS,
  };
}

/**
 * The restore a new allocation inherits from a retained disk. The wrapper
 * accepts it only when the workspace stamp names the source allocation. A
 * prepared allocation restamped the workspace, so it is the source if it went
 * idle. An allocation that never prepared left the stamp unchanged, so its own
 * confirmed source carries forward.
 */
export function retainedWorkspaceRestore(
  previous: WorkspaceSnapshotAllocation | undefined,
  owner: WorkspaceSnapshotIdentity,
  verifiedAllocationId?: string
): { sourceAllocationId: string; confirmed: true } | undefined {
  if (previous === undefined || !sameWorkspaceSnapshotIdentity(previous.owner, owner))
    return undefined;
  const verified = previous.allocationId === verifiedAllocationId;
  if (previous.prepared === true && (verified || previous.idleConnectionId !== undefined)) {
    return { sourceAllocationId: previous.allocationId, confirmed: true };
  }
  if (previous.prepared !== true && previous.restore?.confirmed === true) {
    return { sourceAllocationId: previous.restore.sourceAllocationId, confirmed: true };
  }
  return undefined;
}

/**
 * The disk record after "Start fresh": no restore source, no recovery offer,
 * and no prepared mark, so the next allocation inherits no restore.
 */
export function discardedWorkspaceDisk(
  disk: WorkspaceSnapshotAllocation
): WorkspaceSnapshotAllocation {
  return {
    ...disk,
    restore: undefined,
    recovery: undefined,
    prepared: undefined,
    retainedAllocationId: undefined,
  };
}

/** Record that a ready route on this allocation stamped the owner workspace. */
export function markWorkspaceSnapshotPrepared(
  db: RouteDatabase,
  allocationId: string | null,
  route: RouteRecord | null
): void {
  const disk = readWorkspaceSnapshotAllocation(db);
  if (
    disk === undefined ||
    disk.prepared === true ||
    disk.allocationId !== allocationId ||
    route === null ||
    route.credentialSource === null ||
    !sameWorkspaceSnapshotIdentity(
      disk.owner,
      workspaceSnapshotIdentity(disk.owner.sandboxId, route.spec.directory, route.credentialSource)
    )
  )
    return;
  writeWorkspaceSnapshotAllocation(db, { ...disk, prepared: true });
}

export function clearWorkspaceSnapshotAllocation(db: RouteDatabase): void {
  db.delete(workspaceDiskAllocation).where(eq(workspaceDiskAllocation.id, 'current')).run();
  const cache = cachedWorkspaceSnapshotCache(db);
  if (cache !== undefined) cache.allocation = undefined;
}

export function readWorkspaceSnapshot(db: RouteDatabase, workspaceId: string) {
  const now = Date.now();
  const cache = cachedWorkspaceSnapshotCache(db);
  const cached = cache?.descriptors.get(workspaceId);
  if (cached !== undefined) {
    if (cacheEntryFresh(cached.expiresAt, now)) return cached.value;
    cache?.descriptors.delete(workspaceId);
  }
  const raw = readWorkspaceSnapshotData(db, workspaceId);
  return cacheDescriptor(db, workspaceId, raw, now);
}

export function writeWorkspaceSnapshot(db: RouteDatabase, descriptor: WorkspaceSnapshotDescriptor) {
  const data = descriptorSchema.parse(descriptor);
  const serialized = JSON.stringify(data);
  const now = Date.now();
  const cache = workspaceSnapshotCache(db);
  const cached = cache.descriptors.get(data.workspaceId);
  if (
    cached !== undefined &&
    cacheEntryFresh(cached.expiresAt, now) &&
    cached.serialized === serialized
  )
    return;
  db.insert(workspaceDiskSnapshots)
    .values({ workspace_id: data.workspaceId, data })
    .onConflictDoUpdate({ target: workspaceDiskSnapshots.workspace_id, set: { data } })
    .run();
  setDescriptorCacheEntry(
    db,
    data.workspaceId,
    JSON.parse(serialized) as WorkspaceSnapshotDescriptor,
    serialized,
    now
  );
}

/**
 * The stored descriptor payload without validation, so a malformed descriptor is
 * still distinguishable from an absent one. A malformed descriptor is retained
 * and fails selection; it never silently falls through to another startup source.
 */
export function readWorkspaceSnapshotRaw(db: RouteDatabase, workspaceId: string): unknown {
  return readFreshWorkspaceSnapshot(db, workspaceId).raw;
}

/** The snapshot fields a status projection adds for one workspace identity. */
export type WorkspaceSnapshotStatus = { workspaceSnapshot?: { capturedAt: number } };

export function workspaceSnapshotStatus(
  db: WorkspaceSpecDatabase,
  identity: WorkspaceSnapshotIdentity | null,
  workspaceSpec?: WorkspaceSpecRecord | WorkspaceSpecPolicy | null
): WorkspaceSnapshotStatus {
  if (identity === null) return {};
  const spec = workspaceSpec === undefined ? readWorkspaceSpecPolicy(db) : workspaceSpec;
  const repositoryPolicy =
    spec === null ? undefined : 'spec' in spec ? spec.spec.repositoryPolicy : spec.repositoryPolicy;
  if (repositoryPolicy === 'isolated-read-only') return {};
  const descriptor = readWorkspaceSnapshot(db, identity.workspaceId);
  return descriptor !== null && sameWorkspaceSnapshotIdentity(descriptor, identity)
    ? { workspaceSnapshot: { capturedAt: descriptor.capturedAt } }
    : {};
}

export function deleteWorkspaceSnapshot(
  db: RouteDatabase,
  workspaceId?: string,
  reason = 'invalidated',
  sessionId?: string
): boolean {
  const disk = readWorkspaceSnapshotAllocation(db);
  const currentWorkspaceId = workspaceId ?? disk?.owner.workspaceId;
  if (currentWorkspaceId === undefined) return false;
  const { descriptor } = readFreshWorkspaceSnapshot(db, currentWorkspaceId);
  db.delete(workspaceDiskSnapshots)
    .where(eq(workspaceDiskSnapshots.workspace_id, currentWorkspaceId))
    .run();
  invalidateWorkspaceSnapshotCache(db, currentWorkspaceId);
  if (descriptor !== null)
    logControlDiagnostic('workspace_snapshot_descriptor_removed', {
      sandboxId: descriptor.sandboxId,
      workspaceId: currentWorkspaceId,
      sessionId,
      allocationId: disk?.allocationId,
      sourceAllocationId: descriptor.sourceAllocationId,
      reason,
    });
  return descriptor !== null;
}

function runtimeIdentitySummary(raw: string) {
  try {
    return runtimeIdentitySchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

function compatibleRuntimeIdentity(captured: string, selected: string): boolean {
  const left = runtimeIdentitySummary(captured);
  const right = runtimeIdentitySummary(selected);
  return left !== null && right !== null && left.mode === right.mode && left.image === right.image;
}

/**
 * Select the owner's workspace tail. A descriptor that exists but cannot be used
 * is reported as `unusable` with its reason; the caller must fail the start and
 * keep the descriptor instead of falling through to another startup source.
 */
export function selectWorkspaceSnapshotResult(
  db: RouteDatabase,
  identity: WorkspaceSnapshotIdentity,
  runtimeIdentity: string,
  provider: SnapshotProvider,
  sessionId?: string
): WorkspaceSnapshotSelection {
  const raw = readWorkspaceSnapshotRaw(db, identity.workspaceId);
  const parsed = descriptorSchema.safeParse(raw);
  const descriptor = parsed.success ? parsed.data : null;
  const expectedRuntime = runtimeIdentitySummary(runtimeIdentity);
  const capturedRuntime =
    descriptor === null ? null : runtimeIdentitySummary(descriptor.runtimeIdentity);
  const reason: WorkspaceSnapshotSelectionReason =
    descriptor === null
      ? raw === undefined
        ? 'missing'
        : 'invalid_descriptor'
      : !sameWorkspaceSnapshotIdentity(descriptor, identity)
        ? 'ownership_mismatch'
        : !compatibleRuntimeIdentity(descriptor.runtimeIdentity, runtimeIdentity)
          ? 'runtime_mismatch'
          : descriptor.capturedAt < Date.now() - WORKSPACE_SNAPSHOT_TTL_MS
            ? 'expired'
            : descriptor.provider !== provider
              ? 'provider_mismatch'
              : 'selected';
  logControlDiagnostic('workspace_snapshot_selection', {
    sandboxId: identity.sandboxId,
    workspaceId: identity.workspaceId,
    capturedWorkspaceId: descriptor?.workspaceId,
    capturedSandboxId: descriptor?.sandboxId,
    sessionId,
    allocationId: descriptor?.sourceAllocationId,
    sourceAllocationId: descriptor?.sourceAllocationId,
    capturedAt: descriptor?.capturedAt,
    source: reason === 'selected' ? 'workspace_tail' : 'fallback',
    identityMatch:
      descriptor === null ? undefined : sameWorkspaceSnapshotIdentity(descriptor, identity),
    runtimeMatch:
      descriptor === null
        ? undefined
        : compatibleRuntimeIdentity(descriptor.runtimeIdentity, runtimeIdentity),
    expectedMode: expectedRuntime?.mode,
    expectedImage: expectedRuntime?.image,
    capturedMode: capturedRuntime?.mode,
    capturedImage: capturedRuntime?.image,
    reason,
  });
  if (reason === 'selected') {
    return descriptor === null ? { kind: 'missing' } : { kind: 'selected', descriptor };
  }
  if (reason === 'missing') return { kind: 'missing' };
  return { kind: 'unusable', reason };
}

export function selectWorkspaceSnapshot(
  db: RouteDatabase,
  identity: WorkspaceSnapshotIdentity,
  runtimeIdentity: string,
  provider: SnapshotProvider,
  sessionId?: string
): WorkspaceSnapshotDescriptor | null {
  const selection = selectWorkspaceSnapshotResult(
    db,
    identity,
    runtimeIdentity,
    provider,
    sessionId
  );
  return selection.kind === 'selected' ? selection.descriptor : null;
}

export function snapshotRestorePending(db: RouteDatabase, allocationId: string | null): boolean {
  const disk = readWorkspaceSnapshotAllocation(db);
  return disk?.allocationId === allocationId && disk.restore?.confirmed === false;
}

export function pendingWorkspaceRestore(db: RouteDatabase, allocationId: string | null) {
  const disk = readWorkspaceSnapshotAllocation(db);
  if (
    disk?.allocationId !== allocationId ||
    disk.restore?.confirmed !== false ||
    disk.restore.confirmation !== 'hello' ||
    disk.restore.selected === undefined
  )
    return undefined;
  return { ...disk, restore: { ...disk.restore, selected: disk.restore.selected } };
}

export function workspaceSnapshotFrame(
  db: RouteDatabase,
  route: RouteRecord,
  attachment: { allocationId?: string; workspaceSnapshots?: true } | null
): Pick<ControlPlaneRouteSpec, 'workspaceSnapshot'> {
  const disk = readWorkspaceSnapshotAllocation(db);
  if (disk?.allocationId !== attachment?.allocationId || disk?.restore === undefined) return {};
  if (
    !disk.restore.confirmed ||
    attachment?.workspaceSnapshots !== true ||
    route.credentialSource === null ||
    !sameWorkspaceSnapshotIdentity(
      disk.owner,
      workspaceSnapshotIdentity(disk.owner.sandboxId, route.spec.directory, route.credentialSource)
    )
  )
    throw new Error('Workspace snapshot provenance mismatch');
  return {
    workspaceSnapshot: {
      workspaceId: disk.owner.workspaceId,
      directory: disk.owner.directory,
      sourceAllocationId: disk.restore.sourceAllocationId,
    },
  };
}

/**
 * Fence an outstanding capture attempt without removing the descriptor. Admitted
 * work only prevents a capture that overlapped it from being published; it never
 * discards the last consistent snapshot. The descriptor is removed only by
 * workspace deletion, an explicit user "Start fresh", or a newer capture.
 */
export function fenceWorkspaceSnapshot(
  db: RouteDatabase,
  reason = 'mutation',
  sessionId?: string
): void {
  const disk = readWorkspaceSnapshotAllocation(db);
  if (!disk) return;
  const generation = disk.invalidationGeneration + 1;
  writeWorkspaceSnapshotAllocation(db, {
    ...disk,
    invalidationGeneration: generation,
    captureId: undefined,
    idleConnectionId: undefined,
    attemptedIdleAt: undefined,
    lastMutationAt: Date.now(),
  });
  logControlDiagnostic('workspace_snapshot_fenced', {
    sandboxId: disk.owner.sandboxId,
    workspaceId: disk.owner.workspaceId,
    sessionId,
    allocationId: disk.allocationId,
    reason,
    previousGeneration: disk.invalidationGeneration,
    generation,
  });
}

/**
 * Routes that still serve this sandbox. A `failed` route row persists until its
 * session releases, but the session cannot use the disk, so it must not block
 * capture or restore for the sessions that can.
 */
export function liveWorkspaceRoutes(routes: RouteRecord[]): RouteRecord[] {
  return routes.filter(route => route.state !== 'failed');
}

/** Whether every live route may use the workspace tail. One owner for every gate. */
export function workspaceSnapshotRoutesEligible(
  routes: RouteRecord[],
  eligible: (route: RouteRecord) => boolean
): boolean {
  return liveWorkspaceRoutes(routes).every(route => eligible(route));
}

/** The workspace a launch for these routes restores: the first live route's identity. */
export function workspaceSnapshotOwner(
  sandboxId: string,
  routes: RouteRecord[]
): WorkspaceSnapshotIdentity | null {
  const route = liveWorkspaceRoutes(routes).find(candidate => candidate.credentialSource !== null);
  if (route === undefined || route.credentialSource === null) return null;
  return workspaceSnapshotIdentity(sandboxId, route.spec.directory, route.credentialSource);
}

/**
 * The workspace snapshot identity. A zero-chat workspace has no route, so the
 * persisted workspace spec owns the identity; routes remain the fallback for a
 * legacy workspace written before the spec table existed.
 */
export function snapshotOwner(
  db: WorkspaceSpecDatabase,
  sandboxId: string,
  routes: RouteRecord[]
): WorkspaceSnapshotIdentity | null {
  return (
    workspaceSpecSnapshotOwner(sandboxId, readWorkspaceSpec(db)) ??
    workspaceSnapshotOwner(sandboxId, routes)
  );
}

/**
 * The snapshot owner a zero-chat workspace already has. Snapshot capture and
 * restore must not wait for `routes`: the workspace spec carries the identity.
 */
export function workspaceSpecSnapshotOwner(
  sandboxId: string,
  record: WorkspaceSpecRecord | null
): WorkspaceSnapshotIdentity | null {
  if (record === null) return null;
  return {
    sandboxId,
    directory: record.spec.directory,
    workspaceId: record.workspaceId as WorkspaceSnapshotIdentity['workspaceId'],
    userId: record.spec.owner.userId,
    ...(record.spec.owner.orgId === null ? {} : { orgId: record.spec.owner.orgId }),
  };
}

/**
 * Why a launch for these routes cannot restore the owner's tail, or undefined
 * when it can. The launch deadline and the restore selection share this rule.
 */
export function workspaceSnapshotRestoreSkip(
  db: RouteDatabase,
  owner: WorkspaceSnapshotIdentity,
  routes: RouteRecord[],
  eligible: (route: RouteRecord) => boolean
): string | undefined {
  const live = liveWorkspaceRoutes(routes);
  if (live.length === 0) return 'no_routes';
  if (!workspaceSnapshotRoutesEligible(routes, eligible)) return 'route_ineligible';
  if (!live.some(route => route.state === 'preparing')) return 'route_not_preparing';
  if (readWorkspaceSnapshot(db, owner.workspaceId) === null) return 'missing_descriptor';
  return undefined;
}

export function workspaceSnapshotIdleAt(
  state: AllocationState,
  disk: WorkspaceSnapshotAllocation
): number {
  return Math.max(state.lastActivityAt ?? 0, disk.lastMutationAt);
}

type CaptureContext = {
  state: AllocationState;
  routes: RouteRecord[] | (() => Promise<RouteRecord[]>);
  capable: boolean;
};
export async function captureIdleWorkspaceSnapshot(input: {
  db: RouteDatabase;
  sandboxId: string;
  provider: NonNullable<ProviderAdapter['workspaceSnapshots']>;
  signal?: AbortSignal;
  /**
   * Client-side bound on one provider capture. A stalled provider that ignores
   * the abort signal still fails the capture when this deadline passes. A
   * function is evaluated at admission and again right before the timer starts,
   * so a deadline clamped to an absolute time stays strict across queue delay.
   */
  timeoutMs?: number | (() => number);
  /**
   * Rechecked inside the queued fence before the attempt is recorded, so two
   * overlapping idle calls cannot both claim the in-flight capture.
   */
  canCapture?: () => boolean;
  /**
   * Runs inside the queued fence only after the capture is admitted, returning
   * the abort signal provider capture observes. Rejected captures never activate.
   */
  activate?: () => AbortSignal | Promise<AbortSignal>;
  idleMs: number | (() => number);
  read(): Promise<CaptureContext>;
  enqueue<T>(operation: () => Promise<T>): Promise<T>;
  eligible(route: RouteRecord): boolean;
  /**
   * A workspace-first sandbox has no chat route yet, and its persisted spec
   * owns the disk identity, so it is a capture candidate on its own.
   */
  allowNoRoutes?: boolean;
  /**
   * A stop capture ignores the idle clock and the idle-connection marker: the
   * caller is about to release compute and must know whether the disk is safe.
   */
  stopCapture?: boolean;
  stored(): Promise<void>;
}): Promise<'stored' | 'skipped' | 'failed'> {
  const providerCapture = input.provider.capture?.bind(input.provider);
  if (providerCapture === undefined) return 'skipped';
  const logCapture = (
    phase: string,
    fields: Record<string, string | number | boolean | null | undefined>
  ) =>
    logControlDiagnostic(
      'workspace_snapshot_capture',
      {
        sandboxId: input.sandboxId,
        phase,
        ...fields,
      },
      'info',
      phase === 'skipped'
        ? { coalesceIdentity: `workspace_snapshot_capture_skip:${input.sandboxId}` }
        : undefined
    );
  const readTimeoutMs = () =>
    typeof input.timeoutMs === 'function' ? input.timeoutMs() : input.timeoutMs;
  const invalidTimeoutReason = (timeoutMs: number): string | undefined => {
    if (!Number.isFinite(timeoutMs)) return 'invalid_timeout';
    return timeoutMs <= 0 ? 'deadline_expired' : undefined;
  };
  const initialTimeoutMs = readTimeoutMs();
  const initialTimeoutReason =
    initialTimeoutMs === undefined ? undefined : invalidTimeoutReason(initialTimeoutMs);
  if (initialTimeoutReason !== undefined) {
    logCapture('provider_result', { status: 'failed', reason: initialTimeoutReason });
    return 'failed';
  }
  const precheck = async () => {
    const { state, routes: pendingRoutes, capable } = await input.read();
    const disk = readWorkspaceSnapshotAllocation(input.db);
    const reject = (reason: string) => ({ ok: false as const, reason, state, disk });
    if (state.kind !== 'connected') return reject('not_connected');
    if (state.providerRef === null) return reject('no_provider_ref');
    if (state.connectionId === null) return reject('no_connection');
    if (state.lastActivityAt === null && input.stopCapture !== true) return reject('no_activity');
    if (disk === undefined) return reject('untracked');
    if (disk.allocationId !== state.allocationId) return reject('allocation_mismatch');
    if (input.stopCapture !== true && disk.idleConnectionId !== state.connectionId)
      return reject('idle_connection_mismatch');
    const idleMs = typeof input.idleMs === 'function' ? input.idleMs() : input.idleMs;
    if (input.stopCapture !== true && Date.now() < workspaceSnapshotIdleAt(state, disk) + idleMs)
      return reject('not_idle');
    if (!capable) return reject('not_capable');
    return {
      ok: true as const,
      state,
      disk,
      pendingRoutes,
      providerRef: state.providerRef,
      allocationId: state.allocationId,
      connectionId: state.connectionId,
    };
  };
  type AdmittedPrecheck = Extract<Awaited<ReturnType<typeof precheck>>, { ok: true }>;
  const admitRoutes = async (current: AdmittedPrecheck) => {
    const routes =
      typeof current.pendingRoutes === 'function'
        ? await current.pendingRoutes()
        : current.pendingRoutes;
    const live = liveWorkspaceRoutes(routes);
    const reject = (reason: string) => ({
      ok: false as const,
      reason,
      state: current.state,
      disk: current.disk,
    });
    if (live.length === 0 && input.allowNoRoutes !== true) return reject('no_routes');
    if (live.some(route => route.state !== 'ready')) return reject('route_not_ready');
    if (!workspaceSnapshotRoutesEligible(routes, route => input.eligible(route)))
      return reject('route_ineligible');
    return { ...current, routes, live };
  };
  const candidate = async () => {
    const current = await precheck();
    if (!current.ok) return current;
    return admitRoutes(current);
  };
  const captureId = crypto.randomUUID();
  let signal = input.signal ?? new AbortController().signal;
  const fence = await input.enqueue(async () => {
    const skip = (
      current: { state: AllocationState; disk: WorkspaceSnapshotAllocation | undefined },
      reason: string | undefined
    ) => {
      logCapture('skipped', {
        allocationId: current.state.allocationId,
        workspaceId: current.disk?.owner.workspaceId,
        reason,
      });
      return null;
    };
    const prechecked = await precheck();
    if (!prechecked.ok) return skip(prechecked, prechecked.reason);
    if (
      input.stopCapture !== true &&
      prechecked.disk.attemptedIdleAt === workspaceSnapshotIdleAt(prechecked.state, prechecked.disk)
    )
      return skip(prechecked, 'already_attempted');
    if (input.canCapture !== undefined && !input.canCapture())
      return skip(prechecked, 'capture_pending');
    const current = await admitRoutes(prechecked);
    if (!current.ok) return skip(current, current.reason);
    writeWorkspaceSnapshotAllocation(input.db, {
      ...current.disk,
      captureId,
      attemptedIdleAt: workspaceSnapshotIdleAt(current.state, current.disk),
    });
    if (input.activate !== undefined) signal = await input.activate();
    return current;
  });
  if (fence === null) return 'skipped';
  const timeoutMs = readTimeoutMs();
  const timeoutReason = timeoutMs === undefined ? undefined : invalidTimeoutReason(timeoutMs);
  if (timeoutReason !== undefined) {
    logCapture('provider_result', {
      status: 'failed',
      reason: timeoutReason,
      allocationId: fence.state.allocationId,
      workspaceId: fence.disk.owner.workspaceId,
    });
    return 'failed';
  }
  logCapture('started', {
    allocationId: fence.state.allocationId,
    connectionId: fence.state.connectionId,
    workspaceId: fence.disk.owner.workspaceId,
    sessionId: fence.live[0]?.sessionId,
  });
  const changed = (current: Awaited<ReturnType<typeof candidate>>): string | undefined => {
    if (!current.ok) return current.reason;
    if (current.allocationId !== fence.allocationId) return 'allocation_changed';
    if (current.connectionId !== fence.connectionId) return 'connection_changed';
    if (current.state.lastActivityAt !== fence.state.lastActivityAt) return 'activity_changed';
    if (current.disk.invalidationGeneration !== fence.disk.invalidationGeneration)
      return 'workspace_mutated';
    if (!sameWorkspaceSnapshotIdentity(fence.disk.owner, current.disk.owner))
      return 'ownership_changed';
    if (
      current.routes.length !== fence.routes.length ||
      current.routes.some(
        route =>
          !fence.routes.some(
            previous =>
              previous.sessionId === route.sessionId && previous.attemptId === route.attemptId
          )
      )
    )
      return 'preparation_or_membership_changed';
    if (signal.aborted || current.disk.captureId !== captureId) return 'capture_cancelled';
  };
  const captureBounded = async (
    boundedSignal: AbortSignal
  ): Promise<
    { kind: 'result'; result: SnapshotCaptureResult } | { kind: 'aborted'; reason: unknown }
  > => {
    if (boundedSignal.aborted) return { kind: 'aborted', reason: boundedSignal.reason };
    const pending = providerCapture(fence.providerRef, {
      captureId,
      workspace: fence.disk.owner,
      allocationId: fence.allocationId,
      connectionId: fence.connectionId,
      signal: boundedSignal,
      isCurrent: () => {
        if (boundedSignal.aborted) return Promise.resolve(false);
        return input.enqueue(async () => {
          if (boundedSignal.aborted) return false;
          const current = await candidate();
          if (boundedSignal.aborted) return false;
          return changed(current) === undefined;
        });
      },
    });
    // A stalled provider ignores its signal; race the abort as well and keep a
    // rejection handler on the abandoned promise so it cannot go unhandled.
    const settled = pending.then(
      result => ({ kind: 'result' as const, result }),
      (error: unknown) => ({ kind: 'error' as const, error })
    );
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<{ kind: 'aborted'; reason: unknown }>(resolve => {
      if (boundedSignal.aborted) {
        resolve({ kind: 'aborted', reason: boundedSignal.reason });
        return;
      }
      onAbort = () => resolve({ kind: 'aborted', reason: boundedSignal.reason });
      boundedSignal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const outcome = await Promise.race([settled, aborted]);
      if (outcome.kind === 'aborted') return outcome;
      if (outcome.kind === 'error') throw outcome.error;
      return { kind: 'result', result: outcome.result };
    } finally {
      if (onAbort !== undefined) boundedSignal.removeEventListener('abort', onAbort);
    }
  };
  const outcome =
    timeoutMs === undefined
      ? await captureBounded(signal)
      : await withTimeoutSignal(timeoutMs, captureBounded, signal);
  if (outcome.kind === 'aborted') {
    const timedOut = outcome.reason instanceof Error && outcome.reason.name === 'TimeoutError';
    logCapture('provider_result', {
      status: 'failed',
      reason: timedOut ? 'timeout' : 'aborted',
      allocationId: fence.state.allocationId,
      workspaceId: fence.disk.owner.workspaceId,
    });
    return 'failed';
  }
  const result = outcome.result;
  logCapture('provider_result', {
    status: result.status,
    reason: result.status === 'failed' ? result.reason : undefined,
    allocationId: fence.state.allocationId,
    workspaceId: fence.disk.owner.workspaceId,
  });
  if (result.status !== 'stored') return 'failed';
  return input.enqueue(async () => {
    const current = await candidate();
    const reason = changed(current);
    if (reason !== undefined) {
      logControlDiagnostic('workspace_snapshot_capture_skipped', {
        sandboxId: input.sandboxId,
        workspaceId: fence.disk.owner.workspaceId,
        allocationId: fence.state.allocationId,
        reason,
        expectedAllocationId: fence.state.allocationId,
        currentAllocationId: current.state.allocationId,
        expectedConnectionId: fence.state.connectionId,
        currentConnectionId: current.state.connectionId,
        expectedActivityAt: fence.state.lastActivityAt,
        currentActivityAt: current.state.lastActivityAt,
        expectedGeneration: fence.disk.invalidationGeneration,
        currentGeneration: current.disk?.invalidationGeneration,
      });
      return 'failed' as const;
    }
    const data = {
      ...fence.disk.owner,
      provider: input.provider.provider,
      captureId,
      sourceAllocationId: fence.allocationId,
      runtimeIdentity: fence.disk.runtimeIdentity,
      snapshotId: result.snapshotId,
      baseImage: result.baseImage,
      capturedAt: result.capturedAt,
    };
    writeWorkspaceSnapshot(input.db, data);
    // A recovery offer names the descriptor that failed; a newer one replaces it,
    // so a pending "Start fresh" can never discard this capture.
    if (current.disk?.recovery !== undefined)
      writeWorkspaceSnapshotAllocation(input.db, { ...current.disk, recovery: undefined });
    await input.stored();
    logControlDiagnostic('workspace_snapshot_captured', {
      sandboxId: input.sandboxId,
      workspaceId: data.workspaceId,
      allocationId: data.sourceAllocationId,
      capturedAt: data.capturedAt,
      sessionId: fence.live[0]?.sessionId,
    });
    return 'stored' as const;
  });
}

/**
 * The workspace disk snapshot's one idle capture in flight. A fence cancels it, so a capture that
 * overlapped admitted work is never published.
 */
export function createWorkspaceSnapshotState(db: RouteDatabase) {
  let capture: AbortController | null = null;
  return {
    capturing: (): boolean => capture !== null,
    /** Starts the capture flight, superseding and aborting any prior flight. */
    beginCapture(): AbortSignal {
      capture?.abort();
      capture = new AbortController();
      return capture.signal;
    },
    /** Clears the flight only when it still owns the active capture. */
    endCapture(signal?: AbortSignal): void {
      if (signal === undefined || capture?.signal === signal) capture = null;
    },
    abortCapture(): void {
      capture?.abort();
    },
    /** Cancels the capture in flight and fences the disk: the workspace is about to change. */
    fence(reason = 'mutation', sessionId?: string): void {
      capture?.abort();
      fenceWorkspaceSnapshot(db, reason, sessionId);
    },
  };
}

type WorkspaceSnapshotState = ReturnType<typeof createWorkspaceSnapshotState>;

/** The owners the idle capture asks. Each answer is read when it is used. */
export type CaptureOwners = {
  snapshots: WorkspaceSnapshotState;
  allocation: { read(): Promise<AllocationState> };
  wrapper: {
    bound(state: AllocationState): WebSocket | null;
    capturesWorkspace(socket: WebSocket): boolean;
  };
  pending: { requests(): number };
  stop: { inFlight(): boolean };
  provider: { adapter(): ProviderAdapter; pin(): StoredProviderPin | null };
  wakeup: {
    /** Whether a cloud wakeup asks for the disk to be captured before the usual idle time. */
    earlyCapture(): boolean;
    /** How long the workspace must be idle before a capture. */
    snapshotIdleMs(): number;
  };
  /** Sends the status snapshot to every status socket that may receive it. */
  status: { broadcast(state: AllocationState): void };
};

/** Workspace fields and provider support that stay constant across one eligibility pass. */
export type WorkspaceSnapshotRouteEligibilityContext = {
  freshAllocationOnly: boolean;
  requiresSandboxV1: boolean;
  providerSupported?: boolean;
};

/**
 * Build the per-route workspace-snapshot eligibility checker for one pass. The workspace spec and
 * provider support are resolved at most once per pass (lazily on the first route), so a pass over
 * many routes performs a constant number of reads. The context is discarded with the pass.
 */
export function createWorkspaceSnapshotRouteEligibility(
  platform: Platform,
  db: WorkspaceSpecDatabase,
  owners: Pick<CaptureOwners, 'provider'>,
  fixedContext?: WorkspaceSnapshotRouteEligibilityContext
): (route: RouteRecord) => boolean {
  let workspace: { freshAllocationOnly: boolean; requiresSandboxV1: boolean } | undefined =
    fixedContext === undefined
      ? undefined
      : {
          freshAllocationOnly: fixedContext.freshAllocationOnly,
          requiresSandboxV1: fixedContext.requiresSandboxV1,
        };
  let providerSupported: boolean | undefined = fixedContext?.providerSupported;
  const resolveWorkspace = () => {
    if (workspace === undefined) {
      const record = readWorkspaceSpec(db);
      workspace = {
        freshAllocationOnly: record?.spec.repositoryPolicy === 'isolated-read-only',
        requiresSandboxV1: record?.contract === 'sandbox_v1',
      };
    }
    return workspace;
  };
  const resolveProviderSupported = () => {
    if (providerSupported === undefined) {
      providerSupported = owners.provider.adapter().workspaceSnapshots !== undefined;
    }
    return providerSupported;
  };
  return route => {
    const result = (reason: string) => {
      logControlDiagnostic(
        'workspace_snapshot_eligibility',
        {
          sandboxId: platform.sandboxId,
          workspaceId: route.credentialSource?.workspaceId,
          sessionId: route.sessionId,
          reason,
        },
        'info',
        {
          coalesceIdentity: `workspace_snapshot_eligibility:${platform.sandboxId}:${route.sessionId}`,
        }
      );
      return reason === 'eligible';
    };
    const current = resolveWorkspace();
    if (current.freshAllocationOnly) return result('fresh_allocation_only');
    if (!resolveProviderSupported()) return result('unsupported_provider');
    // A sandbox_v1 workspace owns its snapshot identity through its persisted
    // spec, so eligibility does not depend on a chat route's credentials.
    if (current.requiresSandboxV1) return result('eligible');
    if (route.credentialSource === null) return result('missing_credentials');
    if (sandboxIdlePolicyForOrigins([route.credentialSource.createdOnPlatform]) !== 'interactive')
      return result('non_interactive');
    if (route.credentialSource.workspaceId === undefined) return result('unregistered_workspace');
    if (
      workspaceSnapshotIdentity(
        platform.sandboxId,
        route.spec.directory,
        route.credentialSource
      ) === null
    )
      return result('scope_mismatch');
    try {
      const kind = resolveSandboxIdClass({
        sandboxId: platform.sandboxId,
        sandboxKind: owners.provider.pin()?.sandboxKind,
      });
      return result(
        kind === 'isolated-small' || kind === 'isolated-standard' ? 'eligible' : 'unsupported_class'
      );
    } catch {
      return result('invalid_class');
    }
  };
}

/** Whether this route's sessions may use the workspace disk snapshot; logs why not. */
export function workspaceSnapshotRouteEligible(
  platform: Platform,
  db: WorkspaceSpecDatabase,
  owners: Pick<CaptureOwners, 'provider'>,
  route: RouteRecord
): boolean {
  return createWorkspaceSnapshotRouteEligibility(platform, db, owners)(route);
}

/**
 * Captures the workspace disk once it has been idle long enough, unless a capture or a stop is in
 * flight. Rearms the alarm when a capture actually activated, so an idle no-op leaves the alarm to
 * the caller.
 */
export async function runIdleSnapshotCapture(
  platform: Platform,
  db: RouteDatabase,
  owners: CaptureOwners
): Promise<void> {
  const workspace = readWorkspaceSpec(db);
  const freshAllocationOnly = workspace?.spec.repositoryPolicy === 'isolated-read-only';
  if (freshAllocationOnly) return;
  const provider = owners.provider.adapter().workspaceSnapshots;
  if (!provider?.capture || owners.snapshots.capturing() || owners.stop.inFlight()) return;
  const requiresSandboxV1Workspace = workspace?.contract === 'sandbox_v1';
  const context: WorkspaceSnapshotRouteEligibilityContext = {
    freshAllocationOnly,
    requiresSandboxV1: requiresSandboxV1Workspace,
    providerSupported: provider !== undefined,
  };
  const eligible = createWorkspaceSnapshotRouteEligibility(platform, db, owners, context);
  let captureSignal: AbortSignal | undefined;
  try {
    await captureIdleWorkspaceSnapshot({
      db,
      sandboxId: platform.sandboxId,
      provider,
      timeoutMs:
        platform.timers().snapshotCaptureMs ?? CONTROL_PLANE_TIMERS.sandbox.snapshotCaptureMs,
      canCapture: () => !owners.snapshots.capturing() && !owners.stop.inFlight(),
      activate: async () => {
        const signal = owners.snapshots.beginCapture();
        captureSignal = signal;
        await platform.reschedule();
        return signal;
      },
      idleMs: () => owners.wakeup.snapshotIdleMs(),
      enqueue: operation => platform.enqueue(operation),
      eligible,
      allowNoRoutes: requiresSandboxV1Workspace,
      stored: async () => {
        if (owners.wakeup.earlyCapture() && !requiresSandboxV1Workspace) {
          await platform.dispatch({
            type: 'stop-requested',
            at: Date.now(),
            reason: 'sandbox_stopped',
          });
        } else owners.status.broadcast(await owners.allocation.read());
      },
      read: async () => {
        const state = await owners.allocation.read();
        const socket = owners.wrapper.bound(state);
        return {
          state,
          routes: () => listRoutes(db),
          capable:
            owners.pending.requests() === 0 &&
            socket !== null &&
            owners.wrapper.capturesWorkspace(socket),
        };
      },
    });
  } catch (error) {
    logControlDiagnostic('workspace_snapshot_capture_failed', {
      sandboxId: platform.sandboxId,
      error: error instanceof Error ? error.name : 'unknown',
    });
  } finally {
    if (captureSignal !== undefined) {
      owners.snapshots.endCapture(captureSignal);
      await platform.enqueue(async () => platform.reschedule());
    }
  }
}
