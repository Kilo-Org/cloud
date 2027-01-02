import { billingSubjectSchema } from '@kilocode/container-usage';
import { ENVIRONMENT_LIMITS } from '@kilocode/cloud-agent-profile';
import { egressModeSchema, MAX_GIT_BRANCH_LENGTH } from '@kilocode/session-ingest-contracts';
import { and, eq, ne, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { z } from 'zod';
import { environmentReferenceSchema } from '../../environment-build/reference.js';
import { sandboxKindSchema } from '../../sandbox-placement.js';
import { STORED_SANDBOX_PROVIDERS } from '../../sandbox-v1-catalog.js';
import { SANDBOX_WORKSPACE_MODES } from '../../shared/control-plane-protocol.js';
import {
  isolatedReadOnlyRepositorySchema,
  isolatedRepositoryPolicy,
} from '../../shared/isolated-repository.js';
import {
  WORKSPACE_IDLE_TIMEOUT_MAX_MS,
  WORKSPACE_IDLE_TIMEOUT_MIN_MS,
} from '../../shared/sandbox-idle-timeout.js';
import { environmentSetupCommandCountSchema } from '../../shared/setup-script.js';
import { workspaceSpec as workspaceSpecTable } from './sqlite-schema.js';

export { WORKSPACE_IDLE_TIMEOUT_MAX_MS, WORKSPACE_IDLE_TIMEOUT_MIN_MS };

export type WorkspaceSpecDatabase = ReturnType<typeof drizzle>;

/** The one row id: one sandbox serves exactly one workspace. */
export const WORKSPACE_SPEC_ROW_ID = 'current';

export const WORKSPACE_CONTRACTS = ['sandbox_v1', 'legacy_chat_workspace'] as const;
export type WorkspaceContract = (typeof WORKSPACE_CONTRACTS)[number];

export const WORKSPACE_DESIRED_STATES = ['stopped', 'preparing', 'ready', 'deleted'] as const;
export type WorkspaceDesiredState = (typeof WORKSPACE_DESIRED_STATES)[number];

export { SANDBOX_WORKSPACE_MODES as WORKSPACE_MODES };

/** The runtime harness a workspace is pinned to. Kilo v2 is the only harness. */
export const WORKSPACE_HARNESS_KILO2 = 'kilo2';

/**
 * The workspace environment identifier. The pinned environment reference is
 * authoritative; the legacy mirrored field is only a fallback for older rows.
 */
type WorkspaceEnvironmentIdentity = {
  environment?: { environmentId: string } | null;
  environmentId?: string | null;
};

export function workspaceEnvironmentId(
  spec: WorkspaceEnvironmentIdentity | null | undefined
): string | null {
  return spec?.environment?.environmentId ?? spec?.environmentId ?? null;
}

const workspaceOwnerSchema = z
  .object({
    userId: z.string().min(1).max(128),
    orgId: z.string().min(1).max(128).nullable(),
  })
  .strict();

const workspacePlacementSchema = z
  .object({
    provider: z.enum(STORED_SANDBOX_PROVIDERS).optional(),
    allocationName: z.string().min(1).max(128).optional(),
    sandboxKind: sandboxKindSchema.optional(),
    byoc: z.unknown().optional(),
    configuration: z.unknown().optional(),
    locator: z.unknown().optional(),
    egressMode: egressModeSchema.optional(),
    egressAllowlist: z.array(z.string().min(1).max(512)).max(100).optional(),
    egressAudit: z.boolean().optional(),
  })
  .strict()
  .default({});

const workspaceRepositorySchema = z
  .object({
    fullName: z.string().min(1).max(500),
    branch: z.string().min(1).max(MAX_GIT_BRANCH_LENGTH).optional(),
  })
  .strict();

const repositoryAuthoritySchema = z.strictObject({
  integrationId: z.uuid(),
  repositoryId: z.number().int().positive().safe(),
});
export type IsolatedRepositoryAuthority = z.infer<typeof repositoryAuthoritySchema>;

/**
 * The admitted workspace placement and identity. It is written once when the
 * workspace is created (or adopted by its first chat) and never derived from a
 * chat afterwards, so a zero-chat workspace still has payer, provider binding
 * and mode.
 */
export const workspaceSpecPayloadSchema = z
  .object({
    mode: z.enum(SANDBOX_WORKSPACE_MODES),
    directory: z.string().min(1).max(1024),
    owner: workspaceOwnerSchema,
    factoryGrantId: z.uuid().optional(),
    /** Public provider; the internal binding stays opaque to this table. */
    provider: z.enum(STORED_SANDBOX_PROVIDERS),
    providerBinding: z.unknown(),
    allocation: z.string().min(1).max(128),
    payer: billingSubjectSchema,
    /** The exact input that establishes the provider pin on first launch. */
    placement: workspacePlacementSchema,
    repositories: z
      .array(workspaceRepositorySchema)
      .max(ENVIRONMENT_LIMITS.MAX_REPOSITORIES)
      .default([]),
    repositoryPolicy: isolatedRepositoryPolicy.optional(),
    repositoryAuthority: repositoryAuthoritySchema.optional(),
    environment: environmentReferenceSchema.nullable().default(null),
    environmentSetupCommandCount: environmentSetupCommandCountSchema.default(0),
    environmentId: z.string().min(1).max(128).nullable().default(null),
    profileId: z.string().min(1).max(128).nullable().default(null),
    label: z.string().max(200).nullable().default(null),
    idleTimeoutMs: z
      .number()
      .int()
      .min(WORKSPACE_IDLE_TIMEOUT_MIN_MS)
      .max(WORKSPACE_IDLE_TIMEOUT_MAX_MS)
      .nullable()
      .default(null),
  })
  .strict()
  .refine(spec => {
    if (spec.repositoryPolicy === undefined) return spec.repositoryAuthority === undefined;
    return (
      spec.repositoryAuthority !== undefined &&
      spec.provider === 'kilo-managed' &&
      spec.mode === 'repository' &&
      workspaceEnvironmentId(spec) === null &&
      spec.profileId === null &&
      spec.environmentSetupCommandCount === 0 &&
      spec.owner.orgId !== null &&
      spec.payer.type === 'org' &&
      spec.payer.id === spec.owner.orgId &&
      spec.placement.egressMode === undefined &&
      spec.placement.egressAllowlist === undefined &&
      spec.placement.egressAudit === undefined &&
      spec.repositories.length === 1 &&
      isolatedReadOnlyRepositorySchema.safeParse(spec.repositories[0]?.fullName).success
    );
  }, 'Invalid isolated repository workspace');
export type WorkspaceSpecPayload = z.infer<typeof workspaceSpecPayloadSchema>;

/**
 * A workspace whose preparation needs environment or profile layers. Those
 * layers supply variables, decrypted secrets and the credential of every root,
 * which the persisted preparation deliberately omits; a layered workspace
 * therefore cannot prepare a fresh disk from the persisted preparation alone.
 */
export function hasWorkspaceLayers(
  spec: Pick<WorkspaceSpecPayload, 'environment' | 'environmentId' | 'profileId'>
): boolean {
  return workspaceEnvironmentId(spec) !== null || spec.profileId !== null;
}

export type WorkspaceSpecRecord = {
  workspaceId: string;
  contract: WorkspaceContract;
  harness: string;
  origin: string | null;
  idleTimeoutMs: number | null;
  spec: WorkspaceSpecPayload;
  /** Serialized first preparation input, without env or credentials. */
  prepareSpecJson: string | null;
  specRevision: number;
  desiredState: WorkspaceDesiredState;
  allocationGeneration: string | null;
  prepareAttempt: number;
  prepareDeadlineAt: number | null;
  readyGeneration: string | null;
  setupExecutedGeneration: string | null;
  lastError: string | null;
  updatedAt: number;
};

type WorkspaceSpecRow = typeof workspaceSpecTable.$inferSelect;

export class WorkspaceSpecUnreadableError extends Error {
  constructor() {
    super('The workspace specification is unreadable');
    this.name = 'WorkspaceSpecUnreadableError';
  }
}

function toRecord(row: WorkspaceSpecRow): WorkspaceSpecRecord {
  let json: unknown;
  try {
    json = JSON.parse(row.spec_json);
  } catch {
    throw new WorkspaceSpecUnreadableError();
  }
  const parsed = workspaceSpecPayloadSchema.safeParse(json);
  if (!parsed.success) throw new WorkspaceSpecUnreadableError();
  return {
    workspaceId: row.workspace_id,
    contract: row.contract as WorkspaceContract,
    harness: row.harness,
    origin: row.origin,
    idleTimeoutMs: row.idle_timeout_ms,
    spec: parsed.data,
    prepareSpecJson: row.prepare_spec_json,
    specRevision: row.spec_revision,
    desiredState: row.desired_state as WorkspaceDesiredState,
    allocationGeneration: row.allocation_generation,
    prepareAttempt: row.prepare_attempt,
    prepareDeadlineAt: row.prepare_deadline_at,
    readyGeneration: row.ready_generation,
    setupExecutedGeneration: row.setup_executed_generation,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

export function readWorkspaceSpec(db: WorkspaceSpecDatabase): WorkspaceSpecRecord | null {
  const row = db
    .select()
    .from(workspaceSpecTable)
    .where(eq(workspaceSpecTable.id, WORKSPACE_SPEC_ROW_ID))
    .get();
  return row === undefined ? null : toRecord(row);
}

export type LaunchWorkspaceSpecRead =
  | { kind: 'absent' }
  | { kind: 'deleted' }
  | { kind: 'present'; record: () => WorkspaceSpecRecord };

/**
 * Reads the single workspace row once for a queued launch phase, leaving spec decoding until the
 * phase reaches the point where it previously validated the record. Deleted rows short-circuit
 * without decoding their payload.
 */
export function readWorkspaceSpecForLaunch(db: WorkspaceSpecDatabase): LaunchWorkspaceSpecRead {
  const row = db
    .select()
    .from(workspaceSpecTable)
    .where(eq(workspaceSpecTable.id, WORKSPACE_SPEC_ROW_ID))
    .get();
  if (row === undefined) return { kind: 'absent' };
  if (row.desired_state === 'deleted') return { kind: 'deleted' };
  return { kind: 'present', record: () => toRecord(row) };
}

/** How long the narrow workspace policy projection stays cached per DO client. */
export const WORKSPACE_SPEC_CACHE_TTL_MS = 60_000;

export type WorkspaceSpecRepositoryPolicy = WorkspaceSpecPayload['repositoryPolicy'];

/** The workspace policy fields hot paths gate on without reading or validating `spec_json`. */
export type WorkspaceSpecPolicy = {
  idleTimeoutMs: number | null;
  repositoryPolicy: WorkspaceSpecRepositoryPolicy;
};

type WorkspaceSpecPolicyCacheEntry = {
  value: WorkspaceSpecPolicy | null;
  expiresAt: number;
};

/** The narrow policy projection is scoped to one DO storage, so all database wrappers share it. */
const workspaceSpecPolicyCache = new WeakMap<object, WorkspaceSpecPolicyCacheEntry>();

export function invalidateWorkspaceSpecCache(db: WorkspaceSpecDatabase): void {
  workspaceSpecPolicyCache.delete(db.$client);
}

/**
 * Reads only the workspace policy fields used by status broadcasts and idle timing. It projects
 * them in SQLite instead of selecting and parsing the whole `spec_json`, and caches the single
 * `current` row per DO client for a bounded TTL. An unreadable specification still throws and is
 * never cached.
 */
export function readWorkspaceSpecPolicy(db: WorkspaceSpecDatabase): WorkspaceSpecPolicy | null {
  const key = db.$client;
  const now = Date.now();
  const cached = workspaceSpecPolicyCache.get(key);
  if (cached !== undefined && cached.expiresAt > now) return cached.value;

  const specJson = workspaceSpecTable.spec_json;
  const validJson = sql<number>`json_valid(${specJson})`;
  const row = db
    .select({
      idleTimeoutMs: workspaceSpecTable.idle_timeout_ms,
      specIdleTimeoutMs: sql<unknown>`case when ${validJson} then json_extract(${specJson}, '$.idleTimeoutMs') end`,
      repositoryPolicy: sql<unknown>`case when ${validJson} then json_extract(${specJson}, '$.repositoryPolicy') end`,
      specType: sql<unknown>`case when ${validJson} then json_type(${specJson}) end`,
      specValid: validJson,
    })
    .from(workspaceSpecTable)
    .where(eq(workspaceSpecTable.id, WORKSPACE_SPEC_ROW_ID))
    .get();

  const cacheValue = (value: WorkspaceSpecPolicy | null) =>
    workspaceSpecPolicyCache.set(key, {
      value,
      expiresAt: now + WORKSPACE_SPEC_CACHE_TTL_MS,
    });

  if (row === undefined) {
    cacheValue(null);
    return null;
  }
  if (row.specValid !== 1 || row.specType !== 'object') {
    invalidateWorkspaceSpecCache(db);
    throw new WorkspaceSpecUnreadableError();
  }
  const rawSpecIdleTimeoutMs = row.specIdleTimeoutMs;
  if (
    rawSpecIdleTimeoutMs != null &&
    (typeof rawSpecIdleTimeoutMs !== 'number' || !Number.isInteger(rawSpecIdleTimeoutMs))
  ) {
    invalidateWorkspaceSpecCache(db);
    throw new WorkspaceSpecUnreadableError();
  }
  const rawRepositoryPolicy = row.repositoryPolicy;
  if (rawRepositoryPolicy != null && rawRepositoryPolicy !== 'isolated-read-only') {
    invalidateWorkspaceSpecCache(db);
    throw new WorkspaceSpecUnreadableError();
  }
  const value: WorkspaceSpecPolicy = {
    idleTimeoutMs: row.idleTimeoutMs ?? rawSpecIdleTimeoutMs ?? null,
    repositoryPolicy:
      rawRepositoryPolicy === 'isolated-read-only' ? rawRepositoryPolicy : undefined,
  };
  cacheValue(value);
  return value;
}

export type WorkspaceSpecState = Pick<
  WorkspaceSpecRecord,
  'contract' | 'harness' | 'desiredState' | 'allocationGeneration'
>;

/**
 * The scalar workspace columns hot paths gate on. It deliberately does not select, parse or
 * validate `spec_json`.
 */
export function readWorkspaceSpecState(db: WorkspaceSpecDatabase): WorkspaceSpecState | null {
  const row = db
    .select({
      contract: workspaceSpecTable.contract,
      harness: workspaceSpecTable.harness,
      desiredState: workspaceSpecTable.desired_state,
      allocationGeneration: workspaceSpecTable.allocation_generation,
    })
    .from(workspaceSpecTable)
    .where(eq(workspaceSpecTable.id, WORKSPACE_SPEC_ROW_ID))
    .get();
  if (row === undefined) return null;
  return {
    contract: row.contract as WorkspaceContract,
    harness: row.harness,
    desiredState: row.desiredState as WorkspaceDesiredState,
    allocationGeneration: row.allocationGeneration,
  };
}

export type WorkspaceSpecIdentity = {
  workspaceId: string;
  contract: WorkspaceContract;
  desiredState: WorkspaceDesiredState;
};

/**
 * The workspace identity and lifecycle state, read without selecting or parsing `spec_json`.
 */
export function readWorkspaceSpecIdentity(db: WorkspaceSpecDatabase): WorkspaceSpecIdentity | null {
  const row = db
    .select({
      workspaceId: workspaceSpecTable.workspace_id,
      contract: workspaceSpecTable.contract,
      desiredState: workspaceSpecTable.desired_state,
    })
    .from(workspaceSpecTable)
    .where(eq(workspaceSpecTable.id, WORKSPACE_SPEC_ROW_ID))
    .get();
  if (row === undefined) return null;
  return {
    workspaceId: row.workspaceId,
    contract: row.contract as WorkspaceContract,
    desiredState: row.desiredState as WorkspaceDesiredState,
  };
}

export type WorkspaceSpecStopPolicy = {
  workspaceId: string;
  contract: WorkspaceContract;
  desiredState: WorkspaceDesiredState;
  factoryGrantId: string | undefined;
  requiresExactStop: boolean;
};

/**
 * The workspace identity and policy fields that decide exact-stop handling and Factory fencing,
 * projected in SQLite without decoding the whole `spec_json`. Invalid projected fields fail closed.
 */
export function readWorkspaceSpecStopPolicy(
  db: WorkspaceSpecDatabase
): WorkspaceSpecStopPolicy | null {
  const specJson = workspaceSpecTable.spec_json;
  const validJson = sql<number>`json_valid(${specJson})`;
  const row = db
    .select({
      workspaceId: workspaceSpecTable.workspace_id,
      contract: workspaceSpecTable.contract,
      desiredState: workspaceSpecTable.desired_state,
      specValid: validJson,
      specType: sql<unknown>`case when ${validJson} then json_type(${specJson}) end`,
      factoryGrantIdType: sql<unknown>`case when ${validJson} then json_type(${specJson}, '$.factoryGrantId') end`,
      factoryGrantId: sql<unknown>`case when ${validJson} then json_extract(${specJson}, '$.factoryGrantId') end`,
      repositoryPolicyType: sql<unknown>`case when ${validJson} then json_type(${specJson}, '$.repositoryPolicy') end`,
      repositoryPolicy: sql<unknown>`case when ${validJson} then json_extract(${specJson}, '$.repositoryPolicy') end`,
    })
    .from(workspaceSpecTable)
    .where(eq(workspaceSpecTable.id, WORKSPACE_SPEC_ROW_ID))
    .get();
  if (row === undefined) return null;
  if (row.specValid !== 1 || row.specType !== 'object') {
    throw new WorkspaceSpecUnreadableError();
  }
  let factoryGrantId: string | undefined;
  if (row.factoryGrantIdType !== null) {
    if (
      row.factoryGrantIdType !== 'text' ||
      typeof row.factoryGrantId !== 'string' ||
      !z.uuid().safeParse(row.factoryGrantId).success
    ) {
      throw new WorkspaceSpecUnreadableError();
    }
    factoryGrantId = row.factoryGrantId;
  }
  let repositoryPolicy: WorkspaceSpecRepositoryPolicy = undefined;
  if (row.repositoryPolicyType !== null) {
    if (row.repositoryPolicyType !== 'text' || row.repositoryPolicy !== 'isolated-read-only') {
      throw new WorkspaceSpecUnreadableError();
    }
    repositoryPolicy = 'isolated-read-only';
  }
  const contract = row.contract as WorkspaceContract;
  return {
    workspaceId: row.workspaceId,
    contract,
    desiredState: row.desiredState as WorkspaceDesiredState,
    factoryGrantId,
    requiresExactStop:
      contract === 'sandbox_v1' &&
      (factoryGrantId !== undefined || repositoryPolicy === 'isolated-read-only'),
  };
}

export type WorkspaceSpecReleasePolicy = {
  contract: WorkspaceContract;
  desiredState: WorkspaceDesiredState;
  idleTimeoutMs: number | null;
};

/**
 * The workspace state and effective idle timeout used by retained-disk release gates, without
 * decoding the whole `spec_json`. The column wins over the legacy spec field, and unreadable
 * values relevant to the decision fail closed.
 */
export function readWorkspaceSpecReleasePolicy(
  db: WorkspaceSpecDatabase
): WorkspaceSpecReleasePolicy | null {
  const specJson = workspaceSpecTable.spec_json;
  const validJson = sql<number>`json_valid(${specJson})`;
  const row = db
    .select({
      contract: workspaceSpecTable.contract,
      desiredState: workspaceSpecTable.desired_state,
      idleTimeoutMs: workspaceSpecTable.idle_timeout_ms,
      specValid: validJson,
      specType: sql<unknown>`case when ${validJson} then json_type(${specJson}) end`,
      specIdleTimeoutMs: sql<unknown>`case when ${validJson} then json_extract(${specJson}, '$.idleTimeoutMs') end`,
    })
    .from(workspaceSpecTable)
    .where(eq(workspaceSpecTable.id, WORKSPACE_SPEC_ROW_ID))
    .get();
  if (row === undefined) return null;
  if (row.specValid !== 1 || row.specType !== 'object') {
    throw new WorkspaceSpecUnreadableError();
  }
  const rawSpecIdleTimeoutMs = row.specIdleTimeoutMs;
  if (rawSpecIdleTimeoutMs !== null && rawSpecIdleTimeoutMs !== undefined) {
    if (
      typeof rawSpecIdleTimeoutMs !== 'number' ||
      !Number.isInteger(rawSpecIdleTimeoutMs) ||
      rawSpecIdleTimeoutMs < WORKSPACE_IDLE_TIMEOUT_MIN_MS ||
      rawSpecIdleTimeoutMs > WORKSPACE_IDLE_TIMEOUT_MAX_MS
    ) {
      throw new WorkspaceSpecUnreadableError();
    }
  }
  return {
    contract: row.contract as WorkspaceContract,
    desiredState: row.desiredState as WorkspaceDesiredState,
    idleTimeoutMs:
      row.idleTimeoutMs ?? (typeof rawSpecIdleTimeoutMs === 'number' ? rawSpecIdleTimeoutMs : null),
  };
}

export type AdoptWorkspaceInput = {
  workspaceId: string;
  contract: WorkspaceContract;
  origin: string | null;
  spec: WorkspaceSpecPayload;
  /** First preparation generation, when the caller already knows it. */
  allocationGeneration?: string | null;
};

export class WorkspaceSpecConflictError extends Error {
  constructor(readonly existingWorkspaceId: string) {
    super('The sandbox already serves another workspace');
    this.name = 'WorkspaceSpecConflictError';
  }
}

/**
 * New rows persist idle timeout in its column and placement provider/BYOC in
 * their canonical top-level/binding fields, so `spec_json` omits the copies.
 */
function serializeWorkspaceSpec(spec: WorkspaceSpecPayload): string {
  const { idleTimeoutMs: _idleTimeoutMs, ...canonical } = spec;
  const { provider: _provider, byoc: _byoc, ...placement } = spec.placement;
  return JSON.stringify({ ...canonical, placement });
}

/**
 * Writes the workspace row once. Replaying adoption preserves the stored spec
 * and preparation state. A sandbox cannot adopt a different workspace.
 */
export function adoptWorkspaceSpec(
  db: WorkspaceSpecDatabase,
  input: AdoptWorkspaceInput
): WorkspaceSpecRecord {
  const existing = readWorkspaceSpec(db);
  if (existing !== null) {
    if (existing.workspaceId !== input.workspaceId) {
      throw new WorkspaceSpecConflictError(existing.workspaceId);
    }
    return existing;
  }
  const row: WorkspaceSpecRow = {
    id: WORKSPACE_SPEC_ROW_ID,
    workspace_id: input.workspaceId,
    contract: input.contract,
    harness: WORKSPACE_HARNESS_KILO2,
    origin: input.origin,
    idle_timeout_ms: input.spec.idleTimeoutMs,
    spec_json: serializeWorkspaceSpec(input.spec),
    prepare_spec_json: null,
    spec_revision: 1,
    desired_state: 'stopped',
    allocation_generation: input.allocationGeneration ?? null,
    prepare_attempt: 0,
    prepare_deadline_at: null,
    ready_generation: null,
    setup_executed_generation: null,
    last_error: null,
    updated_at: Date.now(),
  };
  const record = toRecord(row);
  db.insert(workspaceSpecTable).values(row).run();
  invalidateWorkspaceSpecCache(db);
  return record;
}

function update(
  db: WorkspaceSpecDatabase,
  set: Partial<WorkspaceSpecRow>
): WorkspaceSpecRecord | null {
  db.update(workspaceSpecTable)
    .set({ ...set, updated_at: Date.now() })
    .where(
      and(
        eq(workspaceSpecTable.id, WORKSPACE_SPEC_ROW_ID),
        ne(workspaceSpecTable.desired_state, 'deleted')
      )
    )
    .run();
  invalidateWorkspaceSpecCache(db);
  return readWorkspaceSpec(db);
}

export function patchWorkspaceLabel(db: WorkspaceSpecDatabase, label: string | null): boolean {
  const record = readWorkspaceSpec(db);
  if (!isSandboxV1Workspace(record) || record === null || record.desiredState === 'deleted') {
    return false;
  }
  const updated = workspaceSpecPayloadSchema.parse({ ...record.spec, label });
  update(db, { spec_json: JSON.stringify(updated) });
  return true;
}

/** Starts one preparation attempt and returns its journal. */
export function beginWorkspacePrepare(
  db: WorkspaceSpecDatabase,
  input: { allocationGeneration: string; deadlineAt: number }
): WorkspaceSpecRecord | null {
  const existing = readWorkspaceSpec(db);
  if (existing === null || existing.desiredState === 'deleted') return null;
  return update(db, {
    desired_state: 'preparing',
    allocation_generation: input.allocationGeneration,
    prepare_attempt: existing.prepareAttempt + 1,
    prepare_deadline_at: input.deadlineAt,
    last_error: null,
  });
}

/** Stores the non-secret first preparation input used to re-prepare on wake. */
export function recordWorkspacePrepareSpec(
  db: WorkspaceSpecDatabase,
  specJson: string
): WorkspaceSpecRecord | null {
  return update(db, { prepare_spec_json: specJson });
}

export function workspacePrepareDeadlineAt(record: WorkspaceSpecRecord | null): number | null {
  if (record === null || record.desiredState !== 'preparing') return null;
  return record.prepareDeadlineAt;
}

/**
 * Completes exactly the attempt that is still current. A late reply from a
 * superseded attempt, a Stop or a Delete never overwrites the newer state.
 */
export function completeWorkspacePrepare(
  db: WorkspaceSpecDatabase,
  input: { attempt: number; allocationGeneration: string; setupExecuted: boolean }
): WorkspaceSpecRecord | null {
  const existing = readWorkspaceSpec(db);
  if (
    existing === null ||
    existing.desiredState !== 'preparing' ||
    existing.prepareAttempt !== input.attempt ||
    existing.allocationGeneration !== input.allocationGeneration
  )
    return null;
  return markWorkspacePrepared(db, {
    allocationGeneration: input.allocationGeneration,
    setupExecuted: input.setupExecuted,
  });
}

export function failWorkspacePrepare(
  db: WorkspaceSpecDatabase,
  input: { attempt: number; allocationGeneration: string; error: string }
): WorkspaceSpecRecord | null {
  const existing = readWorkspaceSpec(db);
  if (
    existing === null ||
    existing.desiredState !== 'preparing' ||
    existing.prepareAttempt !== input.attempt ||
    existing.allocationGeneration !== input.allocationGeneration
  )
    return null;
  return markWorkspacePrepareFailed(db, { error: input.error });
}

export function markWorkspacePrepared(
  db: WorkspaceSpecDatabase,
  input: { allocationGeneration: string; setupExecuted: boolean }
): WorkspaceSpecRecord | null {
  return update(db, {
    desired_state: 'ready',
    ready_generation: input.allocationGeneration,
    setup_executed_generation: input.setupExecuted
      ? input.allocationGeneration
      : (readWorkspaceSpec(db)?.setupExecutedGeneration ?? null),
    prepare_deadline_at: null,
    last_error: null,
  });
}

export function markWorkspacePrepareFailed(
  db: WorkspaceSpecDatabase,
  input: { error: string }
): WorkspaceSpecRecord | null {
  return update(db, {
    desired_state: 'stopped',
    prepare_deadline_at: null,
    last_error: input.error.slice(0, 1024),
  });
}

export function markWorkspaceStopped(db: WorkspaceSpecDatabase): WorkspaceSpecRecord | null {
  return update(db, {
    desired_state: 'stopped',
    prepare_deadline_at: null,
  });
}

export function markWorkspaceDeleted(db: WorkspaceSpecDatabase): WorkspaceSpecRecord | null {
  return update(db, { desired_state: 'deleted', prepare_deadline_at: null });
}

/**
 * The workspace idle timeout wins over every origin-derived default: a caller
 * that asked for 30 minutes must not be stopped after 60 seconds because the
 * workspace has not attached a chat yet.
 */
export function workspaceIdleTimeoutMs(record: WorkspaceSpecRecord | null): number | null {
  if (record === null) return null;
  return record.idleTimeoutMs ?? record.spec.idleTimeoutMs;
}

/** True when the workspace holds no chat route and must keep its own identity. */
export function isSandboxV1Workspace(
  record: Pick<WorkspaceSpecRecord, 'contract'> | null
): boolean {
  return record?.contract === 'sandbox_v1';
}

export function requiresExactWorkspaceStop(
  record: WorkspaceSpecRecord | null
): record is WorkspaceSpecRecord {
  return (
    record?.contract === 'sandbox_v1' &&
    (record.spec.factoryGrantId !== undefined ||
      record.spec.repositoryPolicy === 'isolated-read-only')
  );
}

/**
 * True when the stored workspace is a sandbox v1 workspace: this sandbox must refuse a wrapper
 * without the sandbox-v1 runtime.
 */
export function requiresSandboxV1(db: WorkspaceSpecDatabase): boolean {
  return readWorkspaceSpecState(db)?.contract === 'sandbox_v1';
}

/** False once the workspace is being deleted; a sandbox with no workspace spec is mutable. */
export function workspaceMutable(db: WorkspaceSpecDatabase): boolean {
  return readWorkspaceSpecState(db)?.desiredState !== 'deleted';
}

/** The workspace record, or a fault when there is none or it is being deleted. */
export function requireLiveWorkspace(record: WorkspaceSpecRecord | null): WorkspaceSpecRecord {
  if (record === null) throw new Error('The workspace has no persisted spec');
  if (record.desiredState === 'deleted') throw new Error('The workspace is deleted');
  return record;
}
