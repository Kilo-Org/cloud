import {
  hostedDeleteRequestSchema,
  hostedLeaseAdvanceRequestSchema,
  hostedMetadataRequestSchema,
  hostedPrecreateRequestSchema,
  type HostedLeaseAdvanceResponse,
  type HostedPrecreateResponse,
  type HostedSessionResponse,
} from '@kilocode/worker-utils/session-sync-internal-contract';
import {
  hostedProducerSchema,
  type HostedProducer,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { boundedSessionTitle } from '@kilocode/session-ingest-contracts';
import { sha256Hex } from '@kilocode/worker-utils';
import { DurableObject } from 'cloudflare:workers';
import { getTableName, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';

import migrations from '../../drizzle/migrations';
import type { Env } from '../env';
import { DataRateLimit } from '../data-rate-limit';
import { blobs as blobRows, session as sessionTable } from '../db/sqlite-schema';
import { toHex } from '../hex';
import { isOverloaded, overloaded } from '../overload';
import {
  LIMITS,
  batchJsonWithinBudget,
  batchRequestSchema,
  blobRefSchema,
  cursorSchema,
  fail,
  hashSchema,
  isBoundedJson,
  ok,
  principalSchema,
  registerRequestSchema,
  sessionIDSchema,
  statusRequestSchema,
  utf8Bytes,
  type BlobAck,
  type ErrorCode,
  type Principal,
  type Receipt,
  type Result,
  type SessionState,
  type SyncError,
  type Tenant,
  type SessionStatus,
} from '../protocol';
import * as batches from './session-sync/batch';
import { getTenantStub } from './SessionSyncTenantDO';
import { getRelayStub } from './SessionRelayDO';
import * as blob from './session-sync/blob';
import * as erase from './session-sync/erase';
import * as hosted from './session-sync/hosted';
import * as page from './session-sync/page';
import * as session from './session-sync/session';
import { initialSummaryFields, type SessionSummaryFields } from './session-sync/summary';
import { leaseBytes } from './session-sync/lease';
import { migrationsCurrent } from '@kilocode/worker-utils';
import { diagnostic, metricsEnabled, phase, syncPhase, type DiagnosticOperation } from '../metrics';
import * as notifications from './session-sync/notifications';
import { publishNotification } from '../notifications/publish';
import { tracedRpc, type RpcTraceMetadata } from '../trace';
import type { SessionNotification } from '../notifications/protocol';

const PURGE_RETRY_MS = 60_000;
/** At most one activity summary per session object within this window. */
export const SUMMARY_ACTIVITY_MS = 30_000;
/** A failed or deferred summary delivery retries through the alarm after this delay. */
export const SUMMARY_RETRY_MS = 60_000;
const LATEST_MIGRATION_MILLIS = migrations.journal.entries.at(-1)?.when ?? 0;
export const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
class LeaseRequired extends Error {
  constructor(readonly bytes: number) {
    super('A larger tenant lease is required');
  }
}

const target = { principal: principalSchema, sessionID: sessionIDSchema };
const stateInput = z.strictObject(target);
const registerInput = z.strictObject({ ...target, request: registerRequestSchema });
const statusInput = z.strictObject({ ...target, request: statusRequestSchema });
const batchInput = z.strictObject({ ...target, body: z.string() });
const pageInput = z.strictObject({
  ...target,
  cursor: cursorSchema.optional(),
  limit: z.number().int().min(1).max(LIMITS.pageItems),
  revision: z.number().int().min(0).optional(),
});
const blobInput = z.strictObject({ ...target, blob: blobRefSchema });
const attemptInput = z.strictObject({ ...target, blob: blobRefSchema, attempt: z.uuid() });
const uploadedBlobSchema = z.strictObject({
  key: z.string(),
  size: z.number().int().min(0),
  sha256: hashSchema.optional(),
});
const locateInput = z.strictObject({ ...target, hash: hashSchema });
const precreateInput = z.strictObject({
  sessionID: sessionIDSchema,
  request: hostedPrecreateRequestSchema,
});
const advanceLeaseInput = z.strictObject({
  sessionID: sessionIDSchema,
  request: hostedLeaseAdvanceRequestSchema,
});
const metadataInput = z.strictObject({
  sessionID: sessionIDSchema,
  request: hostedMetadataRequestSchema,
});
const deleteHostedInput = z.strictObject({
  sessionID: sessionIDSchema,
  request: hostedDeleteRequestSchema,
});

/**
 * The producer identity the Worker authenticated before this call. It is never part of the client
 * body; a malformed value fails closed instead of falling back to the logged-in principal.
 */
function parseProducer(input: unknown): Result<HostedProducer | undefined> {
  if (input === undefined) return ok(undefined);
  const parsed = hostedProducerSchema.safeParse(input);
  return parsed.success
    ? ok(parsed.data)
    : fail('invalid_request', 'Invalid hosted producer identity');
}

function parse<T>(schema: z.ZodType<T>, input: unknown): Result<T> {
  const parsed = schema.safeParse(input);
  if (parsed.success) return ok(parsed.data);
  return fail('invalid_request', z.prettifyError(parsed.error).slice(0, 2000));
}

/** Parses and validates the exact batch body that the digest covers. */
function parseBatch(body: string) {
  if (!batchJsonWithinBudget(body)) {
    return fail('json_budget_exceeded', 'The batch exceeds the JSON depth or node budget', {
      depth: LIMITS.jsonBatchDepth,
      nodes: LIMITS.jsonBatchNodes,
    });
  }
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return fail('invalid_request', 'The body is not valid JSON');
  }
  if (
    value !== null &&
    typeof value === 'object' &&
    'changes' in value &&
    Array.isArray(value.changes)
  ) {
    const changes: unknown[] = value.changes;
    for (const change of changes) {
      const budget = { nodes: 0, exceeded: false };
      if (
        change !== null &&
        typeof change === 'object' &&
        'value' in change &&
        !isBoundedJson(change.value, 0, budget) &&
        budget.exceeded
      ) {
        return fail(
          'json_budget_exceeded',
          'An inline value exceeds the JSON depth or node budget',
          {
            depth: LIMITS.jsonDepth,
            nodes: LIMITS.jsonValueNodes,
          }
        );
      }
    }
  }
  return parse(batchRequestSchema, value);
}

/**
 * One native session of one tenant. SQLite holds the producer binding, current
 * entities, receipts, and blob acknowledgements; R2 holds blob bytes. Each
 * method validates its input and returns a typed result instead of throwing
 * client errors across RPC.
 */
export class SessionSyncDO extends DurableObject<Env> {
  private db: session.Db;
  private quotaGate: Promise<void> = Promise.resolve();
  private admissionQueueDepth = 0;
  private pendingBatchBytes = 0;
  private pendingBatches = 0;
  private purgeRetryAt = 0;
  private relayUsed = false;
  private relayPurged = false;
  private relayPurgeRetryAt = 0;
  private leaseReconcilePending = false;
  private pendingRegistration:
    | { tenant: Tenant; sessionID: string; creatorID?: string }
    | undefined;
  private dataRateLimit = new DataRateLimit();
  private blobCount = new blob.BlobCountCache();
  private titleCache = new session.TitleCache();
  private initialized: Promise<void> | undefined;
  private schemaReady = false;
  private pendingNotifications = 0;
  /** Coalesces summary activity writes: at most one per 30 seconds of wall time. */
  private summaryActivityAt = 0;
  /** When the alarm must deliver a coalesced or failed summary, persisted across hibernation. */
  private summaryDueAt: number | undefined;
  /** Counts recorded intents, so an in-flight delivery clears only the intent it covers. */
  private summaryIntent = 0;
  /** Serializes summary index writes so a background activity summary cannot overtake a forced one. */
  private summaryChain: Promise<unknown> = Promise.resolve();
  /** Serializes alarm reads and writes so a stale sweep cannot overwrite a newer earlier deadline. */
  private alarmChain: Promise<void> = Promise.resolve();
  /** `undefined` until the stored alarm is read, then its deadline or `null` when none is armed. */
  private alarmScheduledAt: number | null | undefined = undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { logger: false });
    // Migrate before the first handler only when the object already holds data,
    // so a request that needs no stored session resolves without schema work.
    void ctx.blockConcurrencyWhile(async () => {
      if (this.hasStoredSchema()) await this.initialize();
    });
  }

  /**
   * Whether this object already holds the session schema. `initialize()` marks
   * the answer ready, so a migrated object answers without another probe.
   */
  private hasStoredSchema(): boolean {
    if (this.schemaReady) return true;
    const name = getTableName(sessionTable);
    return (
      this.db.all(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${name}`)
        .length > 0
    );
  }

  /** Migrates once per instance and restores the durable values that methods read. */
  private async initialize(): Promise<void> {
    this.initialized ??= phase(this.env, 'syncInitialize', 'initialize', async () => {
      // A hibernation wake of an up-to-date object runs zero migrator work; a newly added
      // journal entry makes the next wake run it.
      if (!migrationsCurrent(this.db, LATEST_MIGRATION_MILLIS)) await migrate(this.db, migrations);
      this.schemaReady = true;
      this.purgeRetryAt = (await this.ctx.storage.get<number>('purgeRetryAt')) ?? 0;
      this.relayUsed = (await this.ctx.storage.get<boolean>('relayUsed')) ?? false;
      this.relayPurged = (await this.ctx.storage.get<boolean>('relayPurged')) ?? false;
      this.relayPurgeRetryAt = (await this.ctx.storage.get<number>('relayPurgeRetryAt')) ?? 0;
      this.leaseReconcilePending =
        (await this.ctx.storage.get<boolean>('leaseReconcilePending')) ?? false;
      this.pendingRegistration = await this.ctx.storage.get('pendingRegistration');
      this.summaryDueAt = (await this.ctx.storage.get<number>('summaryDueAt')) ?? undefined;
      await this.scheduleSweep();
    }).catch((error: unknown) => {
      this.initialized = undefined;
      throw error;
    });
    await this.initialized;
  }

  /**
   * The typed result for a request that needs a session this object does not
   * hold. It runs before any schema work, so the answer needs no stored data.
   */
  private missingSession(): { ok: false; error: SyncError } | undefined {
    if (this.hasStoredSchema()) return undefined;
    return fail('session_not_found', 'The session is not registered');
  }

  /** Runs `fn` in one storage transaction; a `SyncFailure` rolls it back. */
  private tx<T>(fn: () => T): Result<T> {
    try {
      return ok(this.ctx.storage.transactionSync(fn));
    } catch (error) {
      if (error instanceof session.SyncFailure) return { ok: false, error: error.error };
      throw error;
    }
  }

  private notify(userID: string, event: SessionNotification | undefined): void {
    if (!event) return;
    if (this.pendingNotifications >= 64 && event.type !== 'session.deleted') {
      console.error('Session sync notification queue is full');
      return;
    }
    this.pendingNotifications++;
    this.ctx.waitUntil(
      publishNotification(this.env, userID, event).finally(() => {
        this.pendingNotifications--;
      })
    );
  }

  /** Serializes admission changes without blocking reads during tenant RPCs. */
  private async serial<T>(fn: () => Promise<T>): Promise<T> {
    const prior = this.quotaGate;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.quotaGate = promise;
    this.admissionQueueDepth++;
    const queuedAt = metricsEnabled(this.env) ? performance.now() : 0;
    await prior;
    diagnostic(this.env, {
      operation: 'tenantAdmission',
      stage: 'queue_wait',
      durationMs: queuedAt ? performance.now() - queuedAt : 0,
      queueDepth: this.admissionQueueDepth,
      retainedBytes: this.pendingBatchBytes,
    });
    try {
      return await fn();
    } finally {
      this.admissionQueueDepth--;
      resolve();
    }
  }

  private async tenantCall<T>(fn: () => Promise<Result<T>>): Promise<Result<T>> {
    try {
      return await phase(this.env, 'tenantAdmission', 'tenant_rpc', fn);
    } catch (error) {
      if (isOverloaded(error)) return overloaded();
      console.error('session-sync tenant admission failed', {
        error: error instanceof Error ? error.name : typeof error,
      });
      return fail('tenant_unavailable', 'Tenant admission is temporarily unavailable', {
        retryAt: Date.now() + PURGE_RETRY_MS,
      });
    }
  }

  private async markLeaseReconcile(): Promise<void> {
    await this.ctx.storage.put('leaseReconcilePending', true);
    this.leaseReconcilePending = true;
    await this.scheduleSweep();
  }

  private async clearLeaseReconcile(): Promise<void> {
    await this.ctx.storage.delete('leaseReconcilePending');
    this.leaseReconcilePending = false;
  }

  /** Rolls back an over-lease mutation before obtaining capacity outside SQLite. */
  private async leased<T>(
    principal: z.infer<typeof principalSchema>,
    sessionID: string,
    operation: DiagnosticOperation,
    fn: () => T,
    onRollback?: (error?: unknown) => void
  ): Promise<Result<T>> {
    return this.serial(async () => {
      let reapplying = false;
      for (;;) {
        const started = metricsEnabled(this.env) ? performance.now() : 0;
        try {
          const result = this.tx(() => {
            const value = fn();
            const meta = session.load(this.db);
            if (meta && meta.blob_bytes + meta.inline_bytes > meta.tenant_lease) {
              throw new LeaseRequired(meta.blob_bytes + meta.inline_bytes);
            }
            return value;
          });
          if (!result.ok) onRollback?.();
          diagnostic(this.env, {
            operation,
            stage: reapplying ? 'lease_reapply' : 'sql_transaction',
            tenant: principal.tenant.type,
            durationMs: started ? performance.now() - started : 0,
            outcome: result.ok ? 'ok' : result.error.code,
            cause: result.ok ? 'none' : 'typed_result',
          });
          return result;
        } catch (error) {
          onRollback?.(error);
          diagnostic(this.env, {
            operation,
            stage: 'sql_transaction',
            tenant: principal.tenant.type,
            durationMs: started ? performance.now() - started : 0,
            outcome: error instanceof LeaseRequired ? 'lease_required' : 'error',
            cause: error instanceof LeaseRequired ? 'none' : undefined,
            error: error instanceof LeaseRequired ? undefined : error,
          });
          if (!(error instanceof LeaseRequired)) throw error;
          reapplying = true;
          const bytes = leaseBytes(error.bytes);
          await this.markLeaseReconcile();
          const lease = await phase(
            this.env,
            operation,
            'lease_reserve',
            () =>
              this.tenantCall(() =>
                getTenantStub(this.env, principal.tenant).reserve({
                  tenant: principal.tenant,
                  sessionID,
                  bytes,
                })
              ),
            principal.tenant.type
          );
          if (!lease.ok) return lease;
          session.update(this.db, { tenant_lease: lease.value.bytes });
          await this.clearLeaseReconcile();
        }
      }
    });
  }

  private async reconcileLease(): Promise<Result<null>> {
    return this.serial(async () => {
      const meta = session.load(this.db);
      if (this.pendingRegistration) {
        if (!meta) {
          const abandoned = this.pendingRegistration;
          const released = await this.tenantCall(() =>
            getTenantStub(this.env, abandoned.tenant).release({
              tenant: abandoned.tenant,
              sessionID: abandoned.sessionID,
              bytes: 0,
            })
          );
          if (!released.ok) return released;
          if (abandoned.creatorID) {
            const forgotten = await this.tenantCall(() =>
              getTenantStub(this.env, {
                type: 'user',
                id: abandoned.creatorID ?? '',
              }).forgetCreatedSession({
                tenant: abandoned.tenant,
                sessionID: abandoned.sessionID,
                bytes: 0,
              })
            );
            if (!forgotten.ok) return forgotten;
          }
        }
        // A successful registration may have adopted the reservation before
        // its intent was cleared. Never release an admission with a session row.
        await this.ctx.storage.delete('pendingRegistration');
        this.pendingRegistration = undefined;
      }
      if (!meta) return ok(null);
      const tenant = { type: meta.tenant_type, id: meta.tenant_id };
      const input = { tenant, sessionID: meta.session_id, bytes: 0 };
      if (meta.deleted_at !== null && (meta.tenant_lease >= 0 || this.leaseReconcilePending)) {
        // The creator index must hide the session before its admission is released, so the
        // title-free tombstone is a required step rather than a best-effort push. The SQLite
        // tombstone is already committed, so a crash before this write is repaired here by the
        // next delete retry or alarm; a failed write keeps the lease for that retry.
        const indexed = await this.tombstoneCreatorIndex(meta);
        if (!indexed.ok) return indexed;
        const released = await this.tenantCall(() =>
          getTenantStub(this.env, tenant).release(input)
        );
        if (!released.ok) return released;
        session.update(this.db, { tenant_lease: -1 });
        await this.clearLeaseReconcile();
      } else if (
        this.leaseReconcilePending ||
        meta.tenant_lease - meta.blob_bytes - meta.inline_bytes >= 2 * LIMITS.tenantLeaseBytes
      ) {
        const bytes = leaseBytes(meta.blob_bytes + meta.inline_bytes);
        // Fence writes before capacity can be released by a tenant RPC whose
        // successful response may be lost. Persist the intent so an eviction
        // cannot strand the tenant's old, larger reservation either.
        await this.markLeaseReconcile();
        session.update(this.db, { tenant_lease: Math.min(meta.tenant_lease, bytes) });
        const shrunk = await this.tenantCall(() =>
          getTenantStub(this.env, tenant).reserve({ ...input, bytes })
        );
        if (!shrunk.ok) return shrunk;
        session.update(this.db, { tenant_lease: bytes });
        await this.clearLeaseReconcile();
      }
      return ok(null);
    });
  }

  /**
   * Removes the traces of a registration the tenant refused. The intent stays
   * when the creator index cannot be cleared, so its alarm retries the removal.
   */
  private async discardRegistration(
    principal: z.infer<typeof principalSchema>,
    sessionID: string
  ): Promise<void> {
    const forgotten = await this.tenantCall(() =>
      getTenantStub(this.env, { type: 'user', id: principal.userID }).forgetCreatedSession({
        tenant: principal.tenant,
        sessionID,
        bytes: 0,
      })
    );
    if (!forgotten.ok) return;
    await this.ctx.storage.delete('pendingRegistration');
    this.pendingRegistration = undefined;
    // The sweep only adds deadlines, so clear this intent's wakeup and let the
    // recomputation restore any deadline other state still requires.
    await this.clearAlarm();
    await this.scheduleSweep();
  }

  private async registerImpl(
    input: unknown,
    producerInput?: unknown
  ): Promise<Result<{ created: boolean; state: SessionState }>> {
    const parsed = parse(registerInput, input);
    if (!parsed.ok) return parsed;
    const producer = parseProducer(producerInput);
    if (!producer.ok) return producer;
    const { principal, sessionID, request } = parsed.value;
    // `initialize()` is single-flight (`this.initialized`), so concurrent registers share one
    // migration promise; no request-path `blockConcurrencyWhile` is needed.
    await this.initialize();
    return this.serial(async () => {
      const now = Date.now();
      const existing = session.load(this.db);
      const bindsSource = existing !== undefined && existing.source_id === null;
      const prior = existing
        ? this.tx(() =>
            session.register(this.db, principal, sessionID, request.sourceID, now, producer.value)
          )
        : null;
      if (prior && !prior.ok) return prior;
      if (bindsSource) {
        // Publish the binding refresh as soon as the source change commits, so a later tenant
        // failure cannot leave the creator index with the stale pre-bind activity.
        const meta = session.load(this.db);
        if (meta && meta.deleted_at === null) {
          await this.throttleActivitySummary(meta, session.readStatus(this.db));
        }
      }
      if (!existing) {
        const pending = { tenant: principal.tenant, sessionID, creatorID: principal.userID };
        await this.ctx.storage.put('pendingRegistration', pending);
        this.pendingRegistration = pending;
        await this.scheduleSweep();
      }
      const initialSummary: SessionSummaryFields | undefined = existing
        ? undefined
        : initialSummaryFields(now);
      const indexed = await this.tenantCall(() =>
        getTenantStub(this.env, { type: 'user', id: principal.userID }).trackCreatedSession({
          principal,
          sessionID,
          ...(initialSummary === undefined ? {} : { summary: initialSummary }),
        })
      );
      if (!indexed.ok) return indexed;
      if (existing && prior?.ok) {
        const registered = prior;
        const bytes = Math.max(
          existing.tenant_lease,
          leaseBytes(existing.blob_bytes + existing.inline_bytes)
        );
        await this.markLeaseReconcile();
        const admitted = await this.tenantCall(() =>
          getTenantStub(this.env, principal.tenant).reserve({
            tenant: principal.tenant,
            sessionID,
            bytes,
          })
        );
        if (!admitted.ok) return admitted;
        session.update(this.db, { tenant_lease: bytes });
        await this.clearLeaseReconcile();
        return registered;
      }
      const admitted = await this.tenantCall(() =>
        getTenantStub(this.env, principal.tenant).reserve({
          tenant: principal.tenant,
          sessionID,
          bytes: 0,
        })
      );
      if (!admitted.ok) {
        // Only a decision from the tenant settles this registration. Any other
        // failure may hide a committed reservation, so its intent and sweep stay.
        if (admitted.error.code === 'tenant_budget_exceeded') {
          await this.discardRegistration(principal, sessionID);
        }
        return admitted;
      }
      const registered = this.tx(() =>
        session.register(this.db, principal, sessionID, request.sourceID, now, producer.value)
      );
      if (registered.ok) {
        if (registered.value.created)
          this.notify(principal.userID, notifications.snapshot(this.db, 'session.created', now));
        await this.ctx.storage.delete('pendingRegistration');
        this.pendingRegistration = undefined;
        await this.scheduleSweep();
      }
      return registered;
    });
  }

  async register(
    input: unknown,
    producerInput?: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<{ created: boolean; state: SessionState }>> {
    return tracedRpc('register', rpcMetadata, () => this.registerImpl(input, producerInput));
  }

  /** Live tickets can only be minted for a non-deleted, owner-authorized session. */
  async authorizeLive(
    input: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<{ role: 'owner' }>> {
    return tracedRpc('authorizeLive', rpcMetadata, () => this.authorizeLiveImpl(input));
  }

  /**
   * Read-only liveness recheck for an already authorized live lease. It skips the admission
   * queue, write transaction, and durable relay activation that `authorizeLive` requires.
   */
  async revalidateLive(
    input: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<{ role: 'owner' }>> {
    return tracedRpc('revalidateLive', rpcMetadata, async () => this.revalidateLiveImpl(input));
  }

  private revalidateLiveImpl(input: unknown): Result<{ role: 'owner' }> {
    const parsed = parse(stateInput, input);
    if (!parsed.ok) return parsed;
    const { principal, sessionID } = parsed.value;
    const missing = this.missingSession();
    if (missing) return missing;
    try {
      session.live(this.db, principal, sessionID);
      return ok({ role: 'owner' as const });
    } catch (error) {
      if (error instanceof session.SyncFailure) return { ok: false, error: error.error };
      throw error;
    }
  }

  private async authorizeLiveImpl(input: unknown): Promise<Result<{ role: 'owner' }>> {
    const parsed = parse(stateInput, input);
    if (!parsed.ok) return parsed;
    const { principal, sessionID } = parsed.value;
    const missing = this.missingSession();
    if (missing) return missing;
    return this.serial(async () => {
      const authorized = this.tx(() => {
        session.live(this.db, principal, sessionID);
        return { role: 'owner' as const };
      });
      if (!authorized.ok || this.relayUsed) return authorized;
      // Share the deletion gate while persisting activation: a successful ticket
      // authorization must never race past a tombstone without a durable purge intent.
      await this.ctx.storage.put('relayUsed', true);
      this.relayUsed = true;
      return authorized;
    });
  }

  private async getStateImpl(input: unknown): Promise<Result<SessionState>> {
    const parsed = parse(stateInput, input);
    if (!parsed.ok) return parsed;
    const { principal, sessionID } = parsed.value;
    const admitted = await phase(
      this.env,
      'getState',
      'rate_credit',
      () => this.dataRateLimit.admit(this.env.USER_DATA_BLOCK_LIMITER, principal.userID),
      principal.tenant.type
    );
    if (!admitted.ok) return admitted;
    const missing = this.missingSession();
    if (missing) return missing;
    return syncPhase(
      this.env,
      'getState',
      'sql_transaction',
      () => this.tx(() => session.toState(this.db, session.visible(this.db, principal, sessionID))),
      principal.tenant.type
    );
  }

  async getState(input: unknown, rpcMetadata?: RpcTraceMetadata): Promise<Result<SessionState>> {
    return tracedRpc('getState', rpcMetadata, () => this.getStateImpl(input));
  }

  async setStatus(
    input: unknown,
    producerInput?: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<SessionStatus>> {
    return tracedRpc('setStatus', rpcMetadata, () => this.setStatusImpl(input, producerInput));
  }

  private async setStatusImpl(
    input: unknown,
    producerInput?: unknown
  ): Promise<Result<SessionStatus>> {
    const parsed = parse(statusInput, input);
    if (!parsed.ok) return parsed;
    const producer = parseProducer(producerInput);
    if (!producer.ok) return producer;
    const { principal, sessionID, request } = parsed.value;
    const missing = this.missingSession();
    if (missing) return missing;
    return this.serial(async () => {
      const now = Date.now();
      const result = this.tx(() =>
        notifications.setStatus(this.db, principal, sessionID, request, now, producer.value)
      );
      if (!result.ok) return result;
      this.notify(principal.userID, result.value.notification);
      const meta = session.load(this.db);
      if (meta) await this.pushSummary(meta, result.value.status);
      await this.scheduleSweep();
      return ok(result.value.status);
    });
  }

  async applyBatch(
    input: unknown,
    producerInput?: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<Receipt>> {
    return tracedRpc('applyBatch', rpcMetadata, () => this.applyBatchImpl(input, producerInput));
  }

  /** Applies the batch in `body`, the exact UTF-8 request text. */
  private async applyBatchImpl(input: unknown, producerInput?: unknown): Promise<Result<Receipt>> {
    const parsed = parse(batchInput, input);
    if (!parsed.ok) return parsed;
    const producer = parseProducer(producerInput);
    if (!producer.ok) return producer;
    const { principal, sessionID, body } = parsed.value;
    if (body.length > LIMITS.batchBytes || utf8Bytes(body) > LIMITS.batchBytes) {
      return fail('request_too_large', `The body exceeds ${LIMITS.batchBytes} bytes`);
    }
    // Reserve conservative UTF-16 storage before the first await, including the
    // active write. Count also caps tiny/empty calls and their pending promises.
    const retainedBytes = body.length * 2;
    if (
      this.pendingBatchBytes + retainedBytes > LIMITS.batchQueueBytes ||
      this.pendingBatches >= LIMITS.batchQueueRequests
    ) {
      diagnostic(this.env, {
        operation: 'applyBatch',
        stage: 'queue_admission',
        tenant: principal.tenant.type,
        outcome: 'service_overloaded',
        cause: 'application_queue',
        queueDepth: this.pendingBatches,
        retainedBytes: this.pendingBatchBytes,
      });
      return overloaded();
    }
    this.pendingBatchBytes += retainedBytes;
    this.pendingBatches++;
    const work:
      | {
          pruneMs: number;
          pruneAttempts: number;
          pruneError?: unknown;
          validationMs: number;
          validationAttempts: number;
          validationCode?: ErrorCode;
        }
      | undefined = metricsEnabled(this.env)
      ? { pruneMs: 0, pruneAttempts: 0, validationMs: 0, validationAttempts: 0 }
      : undefined;
    try {
      const admitted = await phase(
        this.env,
        'applyBatch',
        'rate_credit',
        () => this.dataRateLimit.admit(this.env.USER_DATA_BLOCK_LIMITER, principal.userID),
        principal.tenant.type
      );
      if (!admitted.ok) return admitted;
      const missing = this.missingSession();
      if (missing) return missing;
      // Hash before the transaction: checks and writes below run synchronously.
      const digest = await phase(
        this.env,
        'applyBatch',
        'hash',
        () => sha256Hex(body),
        principal.tenant.type
      );
      const applied = await this.leased(
        principal,
        sessionID,
        'applyBatch',
        () => {
          // Queued writes never retain parsed trees across tenant RPC I/O.
          const validationStarted = work ? performance.now() : 0;
          const batch = parseBatch(body);
          if (work) {
            work.validationMs += performance.now() - validationStarted;
            work.validationAttempts++;
            if (!batch.ok) work.validationCode = batch.error.code;
          }
          if (!batch.ok) throw new session.SyncFailure(batch.error);
          const touchesSession = batch.value.changes.some(change => change.kind === 'session');
          if (touchesSession) this.titleCache.invalidate();
          const { receipt, meta } = batches.apply(
            this.db,
            principal,
            sessionID,
            batch.value,
            digest,
            Date.now(),
            work,
            producer.value
          );
          return {
            receipt,
            meta,
            // A native session entity carries the title, so its change must publish immediately
            // even when the activity coalescing window would suppress the summary.
            touchesSession,
            notification: meta
              ? notifications.snapshot(
                  this.db,
                  'session.updated',
                  receipt.committedAt,
                  meta,
                  undefined,
                  this.titleCache
                )
              : undefined,
          };
        },
        () => this.titleCache.invalidate()
      );
      if (!applied.ok) return applied;
      this.notify(principal.userID, applied.value.notification);
      let scheduled = false;
      if (applied.value.meta) {
        scheduled = await this.throttleActivitySummary(
          applied.value.meta,
          applied.value.notification?.session.status ?? null,
          applied.value.touchesSession
        );
      }
      if (!scheduled) {
        await phase(
          this.env,
          'applyBatch',
          'schedule',
          () => this.scheduleSweep(),
          principal.tenant.type
        );
      }
      return ok(applied.value.receipt);
    } finally {
      if (work) {
        if (work.validationAttempts > 0)
          diagnostic(this.env, {
            operation: 'applyBatch',
            stage: 'validate',
            tenant: principal.tenant.type,
            durationMs: work.validationMs,
            outcome: work.validationCode ?? 'ok',
            cause: work.validationCode ? 'typed_result' : 'none',
          });
        if (work.pruneAttempts > 0)
          diagnostic(this.env, {
            operation: 'applyBatch',
            stage: 'receipt_prune',
            tenant: principal.tenant.type,
            durationMs: work.pruneMs,
            error: work.pruneError,
          });
      }
      this.pendingBatchBytes -= retainedBytes;
      this.pendingBatches--;
    }
  }

  async readEntities(
    input: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<ReadableStream<Uint8Array>>> {
    return tracedRpc('readEntities', rpcMetadata, () => this.readEntitiesImpl(input));
  }

  private async readEntitiesImpl(input: unknown): Promise<Result<ReadableStream<Uint8Array>>> {
    const parsed = parse(pageInput, input);
    if (!parsed.ok) return parsed;
    const { principal, sessionID, ...query } = parsed.value;
    const admitted = await phase(
      this.env,
      'readEntities',
      'rate_credit',
      () => this.dataRateLimit.admit(this.env.USER_DATA_BLOCK_LIMITER, principal.userID),
      principal.tenant.type
    );
    if (!admitted.ok) return admitted;
    const missing = this.missingSession();
    if (missing) return missing;
    return syncPhase(
      this.env,
      'readEntities',
      'sql_transaction',
      () => this.tx(() => page.read(this.db, principal, sessionID, query)),
      principal.tenant.type
    );
  }

  async beginBlob(
    input: unknown,
    producerInput?: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<blob.Begin>> {
    return tracedRpc('beginBlob', rpcMetadata, () => this.beginBlobImpl(input, producerInput));
  }

  private async beginBlobImpl(
    input: unknown,
    producerInput?: unknown
  ): Promise<Result<blob.Begin>> {
    const parsed = parse(blobInput, input);
    if (!parsed.ok) return parsed;
    const producer = parseProducer(producerInput);
    if (!producer.ok) return producer;
    const { principal, sessionID, blob: ref } = parsed.value;
    const missing = this.missingSession();
    if (missing) return missing;
    let inserted = false;
    let refreshedUnreferenced = false;
    const begun = await this.leased(
      principal,
      sessionID,
      'beginBlob',
      () => {
        inserted = false;
        refreshedUnreferenced = false;
        const value = blob.begin(
          this.db,
          principal,
          sessionID,
          ref,
          Date.now(),
          producer.value,
          this.blobCount
        );
        inserted = value.status === 'upload';
        if (value.status === 'ready') {
          refreshedUnreferenced = value.refreshed;
          return { status: 'ready' as const };
        }
        return value;
      },
      error => {
        if (error !== undefined && !(error instanceof LeaseRequired)) {
          this.blobCount.invalidate();
        } else if (inserted) {
          this.blobCount.onDelete(1);
        }
        inserted = false;
      }
    );
    if (
      !begun.ok &&
      begun.error.code === 'upload_in_progress' &&
      this.purgeRetryAt > Number(begun.error.details?.retryAt ?? 0)
    ) {
      begun.error.details = { ...begun.error.details, retryAt: this.purgeRetryAt };
    }
    if (begun.ok) {
      if (begun.value.status === 'upload' || refreshedUnreferenced) {
        this.scheduleSweepInBackground();
      }
    } else if (begun.error.code === 'upload_in_progress') {
      await this.scheduleSweep();
    }
    return begun;
  }

  async abortBlob(
    input: unknown,
    producerInput?: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<null>> {
    return tracedRpc('abortBlob', rpcMetadata, () => this.abortBlobImpl(input, producerInput));
  }

  private async abortBlobImpl(input: unknown, producerInput?: unknown): Promise<Result<null>> {
    const parsed = parse(attemptInput, input);
    if (!parsed.ok) return parsed;
    const producer = parseProducer(producerInput);
    if (!producer.ok) return producer;
    const { principal, sessionID, blob: ref, attempt } = parsed.value;
    const missing = this.missingSession();
    if (missing) return missing;
    const aborted = this.tx(() => {
      blob.abort(this.db, principal, sessionID, ref.hash, attempt, producer.value);
      return null;
    });
    if (aborted.ok) await this.scheduleSweep();
    return aborted;
  }

  async commitBlob(
    input: unknown,
    producerInput?: unknown,
    uploadedInput?: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<BlobAck>> {
    return tracedRpc('commitBlob', rpcMetadata, () =>
      this.commitBlobImpl(input, producerInput, uploadedInput)
    );
  }

  /**
   * Verifies this attempt's object before acknowledging it. The producer lease and
   * its epoch are checked again after R2 I/O, so a replacement transition fences
   * the commit and only this attempt's object is deleted.
   */
  private async commitBlobImpl(
    input: unknown,
    producerInput?: unknown,
    uploadedInput?: unknown
  ): Promise<Result<BlobAck>> {
    const parsed = parse(attemptInput, input);
    if (!parsed.ok) return parsed;
    const producer = parseProducer(producerInput);
    if (!producer.ok) return producer;
    const { principal, sessionID, blob: ref, attempt } = parsed.value;
    const missing = this.missingSession();
    if (missing) return missing;
    const located = this.tx(() => blob.target(this.db, principal, sessionID, ref.hash, attempt));
    if (!located.ok) return located;
    const { key, deleted } = located.value;
    const bucket = this.env.SESSION_SYNC_R2;
    let r2Ms = 0;
    if (deleted) {
      const started = performance.now();
      await bucket.delete(key);
      return {
        ...fail('session_deleted', 'The session was deleted from the cloud'),
        r2Ms: performance.now() - started,
      };
    }

    const rejectMissing = async (): Promise<Result<BlobAck>> => {
      const aborted = this.tx(() =>
        blob.abort(this.db, principal, sessionID, ref.hash, attempt, producer.value)
      );
      if (aborted.ok) await this.scheduleSweep();
      return {
        ...fail('blob_missing', 'The uploaded object is missing or does not match its hash', {
          hash: ref.hash,
        }),
        r2Ms,
      };
    };

    let verifiedByPut = false;
    if (uploadedInput !== undefined) {
      const uploaded = parse(uploadedBlobSchema, uploadedInput);
      if (!uploaded.ok) return { ...uploaded, r2Ms };
      if (uploaded.value.key !== key) {
        return {
          ...fail('invalid_request', 'The uploaded object does not match this upload attempt'),
          r2Ms,
        };
      }
      if (uploaded.value.sha256 !== undefined) {
        if (uploaded.value.size !== ref.bytes || uploaded.value.sha256 !== ref.hash) {
          return rejectMissing();
        }
        verifiedByPut = true;
      }
    }

    if (!verifiedByPut) {
      const started = performance.now();
      const object = await bucket.head(key);
      r2Ms += performance.now() - started;
      const checksum = object?.checksums.sha256;
      if (!object || object.size !== ref.bytes || (checksum && toHex(checksum) !== ref.hash)) {
        return rejectMissing();
      }
    }
    const committed = this.tx(() => {
      const ack = blob.commit(
        this.db,
        principal,
        sessionID,
        ref,
        attempt,
        Date.now(),
        producer.value
      );
      const meta = session.load(this.db);
      const status = meta && meta.deleted_at === null ? session.readStatus(this.db) : null;
      return { ack, meta, status };
    });
    if (committed.ok) {
      const { ack, meta, status } = committed.value;
      if (ack.created && meta && meta.deleted_at === null) {
        await this.throttleActivitySummary(meta, status);
      }
      this.scheduleSweepInBackground();
      return { ...ok(ack), r2Ms };
    }
    if (
      committed.error.code === 'session_deleted' ||
      committed.error.code === 'upload_timeout' ||
      committed.error.code === 'producer_fenced'
    ) {
      const started = performance.now();
      await bucket.delete(key);
      r2Ms += performance.now() - started;
    }
    return { ...committed, r2Ms };
  }

  async locateBlob(
    input: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<{ key: string; bytes: number }>> {
    return tracedRpc('locateBlob', rpcMetadata, () => this.locateBlobImpl(input));
  }

  private async locateBlobImpl(input: unknown): Promise<Result<{ key: string; bytes: number }>> {
    const parsed = parse(locateInput, input);
    if (!parsed.ok) return parsed;
    const { principal, sessionID, hash } = parsed.value;
    const admitted = await this.dataRateLimit.admit(
      this.env.USER_DATA_BLOCK_LIMITER,
      principal.userID
    );
    if (!admitted.ok) return admitted;
    const missing = this.missingSession();
    if (missing) return missing;
    return this.tx(() => blob.locate(this.db, principal, sessionID, hash));
  }

  async deleteSession(
    input: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<SessionState>> {
    return tracedRpc('deleteSession', rpcMetadata, () => this.deleteSessionImpl(input));
  }

  /**
   * Tombstones before cleanup and schedules the alarm before any R2 I/O.
   * Unfinished attempts retain their cleanup deadline through deletion.
   */
  private async deleteSessionImpl(input: unknown): Promise<Result<SessionState>> {
    const parsed = parse(stateInput, input);
    if (!parsed.ok) return parsed;
    const { principal, sessionID } = parsed.value;
    const missing = this.missingSession();
    if (missing) return missing;
    const erased = await this.tombstone(principal, sessionID, 'local');
    if (!erased.ok) return erased;
    if (erased.value.created) await this.pushSummaryNow(erased.value.meta);
    const finished = await this.finishDeletion();
    if (!finished.ok) return finished;
    return { ...ok(erased.value.state), r2Ms: finished.value };
  }

  /** Internal erasure must never delete another member's session in a shared tenant. */
  async eraseForUser(input: unknown): Promise<Result<null>> {
    const parsed = parse(stateInput, input);
    if (!parsed.ok) return parsed;
    const { principal, sessionID } = parsed.value;
    // A session this object does not hold has nothing to erase.
    if (!this.hasStoredSchema()) return ok(null);
    let tombstoned: session.Meta | undefined;
    const erased = await this.serial(async () => {
      this.titleCache.invalidate();
      const meta = session.load(this.db);
      if (!meta) {
        return this.tenantCall(() =>
          getTenantStub(this.env, principal.tenant).release({
            tenant: principal.tenant,
            sessionID,
            bytes: 0,
          })
        );
      }
      if (meta.creator_id !== principal.userID) return ok(null);
      if (meta.deleted_at === null) {
        // A new tombstone needs the wakeup before it commits, so a stop in between still finishes
        // the deletion. Prove the same ownership the tombstone applies first.
        const authorized = this.tx(() => {
          session.visible(this.db, principal, sessionID);
          return true;
        });
        if (!authorized.ok) return authorized;
        await this.armDeletionRecovery();
      }
      const result = this.tx(() => erase.tombstone(this.db, principal, sessionID, Date.now()));
      if (result.ok) {
        tombstoned = result.value.meta;
        this.notify(principal.userID, result.value.notification);
      }
      return result.ok ? ok(null) : result;
    });
    if (!erased.ok) return erased;
    // The creator index must hide the session before its admission is released. A personal
    // tenant that is already erasing refuses the write, which needs no retry.
    if (tombstoned !== undefined) await this.pushSummaryNow(tombstoned);
    const finished = await this.finishDeletion();
    if (!finished.ok) return finished;
    return ok(null);
  }

  /**
   * Creates the hosted session before any sandbox exists. Quota admission and the creator index
   * happen before the row, so a session that boots later is always accounted for. An identical
   * binding replays as a no-op; anything else fails closed.
   */
  async precreateHostedSession(
    input: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<HostedPrecreateResponse>> {
    return tracedRpc('precreateHostedSession', rpcMetadata, () =>
      this.precreateHostedSessionImpl(input)
    );
  }

  private async precreateHostedSessionImpl(
    input: unknown
  ): Promise<Result<HostedPrecreateResponse>> {
    const parsed = parse(precreateInput, input);
    if (!parsed.ok) return parsed;
    const { sessionID, request } = parsed.value;
    const principal = request.principal;
    await this.initialize();
    return this.serial(async () => {
      const now = Date.now();
      const existing = session.load(this.db);
      if (existing) {
        this.titleCache.invalidate();
        const verified = this.tx(() => {
          const meta = session.visible(this.db, principal, sessionID);
          if (meta.deleted_at !== null) {
            session.raise('session_deleted', 'A deleted session cannot be created again');
          }
          if (hosted.samePrecreate(meta, principal, request)) {
            return { meta, adopted: false };
          }
          if (request.adoptExisting === true && hosted.adoptable(meta, principal)) {
            return { meta: hosted.adopt(this.db, meta, request, now), adopted: true };
          }
          session.logHostedRefusal('precreate', 'binding_conflict');
          session.raise('source_conflict', 'The session is bound to another hosted binding');
        });
        if (!verified.ok) return verified;
        await this.pushSummary(verified.value.meta, session.readStatus(this.db));
        return ok({
          created: false,
          adopted: verified.value.adopted,
          session: session.binding(this.db, verified.value.meta),
        });
      }

      const pending = { tenant: principal.tenant, sessionID, creatorID: principal.userID };
      await this.ctx.storage.put('pendingRegistration', pending);
      this.pendingRegistration = pending;
      await this.scheduleSweep();

      const initialSummary: SessionSummaryFields = initialSummaryFields(now, {
        title: request.title === undefined ? null : boundedSessionTitle(request.title),
        lastActivityAt: request.lastActivityAt ?? now,
        cloudAgentSessionId: request.cloudAgentSessionId ?? null,
        createdOnPlatform: request.createdOnPlatform ?? null,
      });
      const indexed = await this.tenantCall(() =>
        getTenantStub(this.env, { type: 'user', id: principal.userID }).trackCreatedSession({
          principal,
          sessionID,
          summary: initialSummary,
        })
      );
      if (!indexed.ok) return indexed;
      const admitted = await this.tenantCall(() =>
        getTenantStub(this.env, principal.tenant).reserve({
          tenant: principal.tenant,
          sessionID,
          bytes: 0,
        })
      );
      if (!admitted.ok) {
        if (admitted.error.code === 'tenant_budget_exceeded') {
          await this.discardRegistration(principal, sessionID);
        }
        return admitted;
      }
      const created = this.tx(() => hosted.precreate(this.db, principal, sessionID, request, now));
      if (!created.ok) return created;
      this.notify(principal.userID, notifications.snapshot(this.db, 'session.created', now));
      await this.ctx.storage.delete('pendingRegistration');
      this.pendingRegistration = undefined;
      await this.scheduleSweep();
      return ok({
        created: true,
        adopted: false,
        session: session.binding(this.db, created.value),
      });
    });
  }

  /**
   * Compare-and-set producer replacement. The returned epoch authorizes the next allocation; the
   * persisted transition id makes a lost reply replayable without a second increment.
   */
  async advanceProducerLease(
    input: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<HostedLeaseAdvanceResponse>> {
    return tracedRpc('advanceProducerLease', rpcMetadata, () =>
      this.advanceProducerLeaseImpl(input)
    );
  }

  private async advanceProducerLeaseImpl(
    input: unknown
  ): Promise<Result<HostedLeaseAdvanceResponse>> {
    const parsed = parse(advanceLeaseInput, input);
    if (!parsed.ok) return parsed;
    const { sessionID, request } = parsed.value;
    const missing = this.missingSession();
    if (missing) return missing;
    return this.serial(async () => {
      const advanced = this.tx(() =>
        hosted.advanceLease(this.db, request.principal, sessionID, request, Date.now())
      );
      if (!advanced.ok) return advanced;
      if (advanced.value.changed) {
        const meta = session.load(this.db);
        if (meta && meta.deleted_at === null) {
          await this.throttleActivitySummary(meta, session.readStatus(this.db));
        }
        await this.scheduleSweep();
      }
      return ok({
        producerEpoch: advanced.value.epoch,
        allocationID: advanced.value.allocationID,
      });
    });
  }

  /** Hosted rename, status and activity authority; each change is the caller's decision. */
  async updateHostedMetadata(
    input: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<HostedSessionResponse>> {
    return tracedRpc('updateHostedMetadata', rpcMetadata, () =>
      this.updateHostedMetadataImpl(input)
    );
  }

  private async updateHostedMetadataImpl(input: unknown): Promise<Result<HostedSessionResponse>> {
    const parsed = parse(metadataInput, input);
    if (!parsed.ok) return parsed;
    const { sessionID, request } = parsed.value;
    const missing = this.missingSession();
    if (missing) return missing;
    return this.serial(async () => {
      this.titleCache.invalidate();
      const updated = this.tx(() =>
        hosted.updateMetadata(this.db, request.principal, sessionID, request, Date.now())
      );
      if (!updated.ok) return updated;
      if (updated.value.notification !== undefined) {
        this.notify(request.principal.userID, updated.value.notification);
      }
      if (updated.value.titleChanged || updated.value.statusChanged) {
        await this.pushSummary(
          updated.value.meta,
          updated.value.notification?.session.status ?? session.readStatus(this.db)
        );
      } else if (updated.value.activityChanged) {
        await this.throttleActivitySummary(
          updated.value.meta,
          updated.value.notification?.session.status ?? session.readStatus(this.db)
        );
      }
      if (updated.value.changed) await this.scheduleSweep();
      return ok({ session: session.binding(this.db, updated.value.meta) });
    });
  }

  /**
   * Brokered hosted deletion. It tombstones and fences the lease, emits the deletion, then releases
   * the relay, tenant admission and R2 content. A repeated call reports the existing tombstone.
   * An authorized journal entry must still match the session's exact Cloud Agent binding.
   */
  async deleteHostedSession(
    input: unknown,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Result<HostedSessionResponse>> {
    return tracedRpc('deleteHostedSession', rpcMetadata, () => this.deleteHostedSessionImpl(input));
  }

  private async deleteHostedSessionImpl(input: unknown): Promise<Result<HostedSessionResponse>> {
    const parsed = parse(deleteHostedInput, input);
    if (!parsed.ok) return parsed;
    const { sessionID, request } = parsed.value;
    const principal = request.principal;
    const journal = request.cleanup?.mode === 'authorized_journal' ? request.cleanup : undefined;
    // A journal deletion can arrive before the control plane's delayed precreate. Fence the exact
    // binding now, so the later create fails closed instead of resurrecting a deleted session.
    const fenced = await this.fenceJournalBeforePrecreate(principal, sessionID, journal);
    if (!fenced.ok) return fenced;
    const missing = this.missingSession();
    if (missing) return missing;
    const erased = await this.tombstone(principal, sessionID, 'hosted', journal);
    if (!erased.ok) return erased;
    if (erased.value.created) await this.pushSummaryNow(erased.value.meta);
    const finished = await this.finishDeletion();
    if (!finished.ok) return finished;
    const meta = session.load(this.db);
    if (!meta) return fail('session_not_found', 'The session is not registered');
    return { ...ok({ session: session.binding(this.db, meta) }), r2Ms: finished.value };
  }

  /**
   * A journal deletion that arrives before its session row gets an exact-binding tombstone fence
   * instead of a `session_not_found` answer, so a delayed precreate cannot create an immortal
   * hosted object for a deleted workspace. An abandoned precreate intent is reconciled first, so
   * its creator-index row and tenant reservation are released before the fence is written.
   */
  private async fenceJournalBeforePrecreate(
    principal: Principal,
    sessionID: string,
    journal: { cloudAgentSessionId: string } | undefined
  ): Promise<Result<null>> {
    if (journal === undefined) return ok(null);
    if (this.hasStoredSchema() && session.load(this.db) !== undefined) return ok(null);
    return this.serial(async () => {
      await this.initialize();
      if (session.load(this.db) !== undefined) return ok(null);
      const pending = this.pendingRegistration;
      if (pending !== undefined) {
        const released = await this.tenantCall(() =>
          getTenantStub(this.env, pending.tenant).release({
            tenant: pending.tenant,
            sessionID: pending.sessionID,
            bytes: 0,
          })
        );
        if (!released.ok) return released;
        const creatorID = pending.creatorID;
        if (creatorID !== undefined) {
          const forgotten = await this.tenantCall(() =>
            getTenantStub(this.env, { type: 'user', id: creatorID }).forgetCreatedSession({
              tenant: pending.tenant,
              sessionID: pending.sessionID,
              bytes: 0,
            })
          );
          if (!forgotten.ok) return forgotten;
        }
        await this.ctx.storage.delete('pendingRegistration');
        this.pendingRegistration = undefined;
      }
      this.titleCache.invalidate();
      const fenced = this.tx(() =>
        hosted.fenceMissingHostedSession(
          this.db,
          principal,
          sessionID,
          journal.cloudAgentSessionId,
          Date.now()
        )
      );
      return fenced.ok ? ok(null) : fenced;
    });
  }

  override async alarm(): Promise<void> {
    this.alarmScheduledAt = undefined;
    if (!this.hasStoredSchema()) return;
    try {
      await this.serial(async () => {
        const meta = session.load(this.db);
        const deadline = meta && meta.deleted_at === null ? this.retentionDeadline(meta) : null;
        if (meta && deadline !== null && Date.now() >= deadline) {
          this.titleCache.invalidate();
          const tenant = { type: meta.tenant_type, id: meta.tenant_id };
          const erased = this.tx(() =>
            erase.tombstone(
              this.db,
              { userID: meta.creator_id, tenant },
              meta.session_id,
              Date.now()
            )
          );
          if (!erased.ok) throw new Error(erased.error.message);
          this.notify(meta.creator_id, erased.value.notification);
          await this.pushSummaryNow(erased.value.meta);
        }
        await this.deliverPendingSummary();
      });
      const purged = await this.purgeRelay();
      await this.cleanup();
      if (!purged.ok) return;
      const reconciled = await this.reconcileLease();
      if (!reconciled.ok) await this.setAlarm(Date.now() + PURGE_RETRY_MS);
    } catch (error) {
      await this.setAlarm(Date.now() + PURGE_RETRY_MS);
      throw error;
    }
  }

  /**
   * Arms the alarm that finishes a deletion whose tombstone is about to commit. A quiet
   * hosted_explicit session has no retention deadline, so without this alarm a stop between the
   * tombstone commit and the first sweep would leave its creator-index row and tenant admission
   * behind. An earlier alarm is never delayed.
   */
  private armDeletionRecovery(): Promise<void> {
    return this.alarmSerial(async () => {
      const now = Date.now();
      const due = now + PURGE_RETRY_MS;
      const current = await this.ctx.storage.getAlarm();
      if (current === null || current <= now || current > due) {
        this.alarmScheduledAt = undefined;
        await this.ctx.storage.setAlarm(due);
        this.alarmScheduledAt = due;
      } else {
        this.alarmScheduledAt = current;
      }
    });
  }

  /** Records the tombstone and announces it once; a repeated call reports the same state. */
  private async tombstone(
    principal: Principal,
    sessionID: string,
    kind: erase.TombstoneKind,
    journal?: { cloudAgentSessionId: string }
  ): Promise<Result<erase.Tombstone>> {
    const erased = await this.serial(async () => {
      // Arm the recovery before the tombstone commits. An early alarm with no tombstone to clean
      // is a no-op, while a crash after the commit must still find the alarm. Authority is checked
      // first so a refused caller never arms work.
      const precheck = this.tx(() => {
        const meta = session.load(this.db);
        if (meta === undefined) return { live: false };
        session.visible(this.db, principal, sessionID);
        if (journal !== undefined) {
          if (session.isHosted(meta)) {
            session.requireHosted(meta);
            hosted.requireJournalBinding(meta, journal.cloudAgentSessionId);
          } else {
            session.requireLocal(meta);
            if (
              meta.cloud_agent_session_id !== null &&
              meta.cloud_agent_session_id !== journal.cloudAgentSessionId
            ) {
              session.raise(
                'source_conflict',
                'The authorized deletion does not match this session'
              );
            }
          }
        } else if (kind === 'local') session.requireLocal(meta);
        else session.requireHosted(meta);
        return { live: meta.deleted_at === null };
      });
      if (!precheck.ok) return precheck;
      if (precheck.value.live) await this.armDeletionRecovery();
      // Every call, including a replay after the tombstone, must prove the same authority; only
      // the recovery alarm depends on a new tombstone. A refused replay never reaches cleanup.
      // The binding and the tombstone share one transaction, so a native row can never be bound
      // without also being deleted, or deleted without the exact id an adoption would check.
      this.titleCache.invalidate();
      const authorized = this.tx(() => {
        const meta = session.load(this.db);
        let resolvedKind = kind;
        if (meta !== undefined) {
          session.visible(this.db, principal, sessionID);
          if (journal !== undefined) {
            // An authorized PostgreSQL deletion may name a native row. A hosted row must match
            // its committed binding; an unbound native row binds this exact id first.
            if (session.isHosted(meta)) {
              session.requireHosted(meta);
              hosted.requireJournalBinding(meta, journal.cloudAgentSessionId);
              resolvedKind = 'hosted';
            } else {
              session.requireLocal(meta);
              hosted.bindNativeJournal(this.db, meta, journal.cloudAgentSessionId);
              resolvedKind = 'local';
            }
          } else if (kind === 'local') session.requireLocal(meta);
          else session.requireHosted(meta);
        }
        return erase.tombstone(this.db, principal, sessionID, Date.now(), resolvedKind);
      });
      return authorized;
    });
    if (erased.ok) this.notify(principal.userID, erased.value.notification);
    return erased;
  }

  /** Relay purge, tenant release and the bounded R2 sweep shared by every deletion path. */
  private async finishDeletion(): Promise<Result<number>> {
    let r2Ms = 0;
    try {
      await this.scheduleSweep();
      const purged = await this.purgeRelay();
      if (!purged.ok) return purged;
      const reconciled = await this.reconcileLease();
      if (!reconciled.ok) return reconciled;
    } finally {
      r2Ms = await this.cleanup();
    }
    return ok(r2Ms);
  }

  /** The compact summary of one session; only these values ever reach the tenant index. */
  private summaryFields(meta: session.Meta, status: SessionStatus | null): SessionSummaryFields {
    return {
      title: session.effectiveTitle(this.db, meta),
      status: status?.value ?? null,
      statusUpdatedAt: status?.updatedAt ?? null,
      updatedAt: meta.updated_at,
      lastActivityAt: meta.last_activity_at ?? meta.updated_at,
      cloudAgentSessionId: meta.cloud_agent_session_id,
      createdOnPlatform: meta.created_on_platform,
    };
  }

  private summaryPayload(
    meta: session.Meta,
    status: SessionStatus | null,
    deletedAt: number | null
  ) {
    return {
      principal: {
        userID: meta.creator_id,
        tenant: { type: meta.tenant_type, id: meta.tenant_id },
      },
      sessionID: meta.session_id,
      summary: { ...this.summaryFields(meta, status), deletedAt },
    };
  }

  private logSummaryFailure(reason: string): void {
    console.warn(
      JSON.stringify({
        event: 'session_sync_summary_upsert_failed',
        reason: reason.slice(0, 32),
      })
    );
  }

  /** Runs summary index work in call order; the stored chain never stays rejected. */
  private summarySerial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.summaryChain.then(task);
    this.summaryChain = run.catch(() => undefined);
    return run;
  }

  /** Records that the index is behind, with the earliest time a retry may run. */
  private async deferSummary(at: number): Promise<boolean> {
    // Every recorded intent counts, even when an earlier due time already covers it: a delivery
    // that is already waiting on the tenant cannot clear a mutation that arrived after it.
    this.summaryIntent++;
    if (this.summaryDueAt !== undefined && this.summaryDueAt <= at) return false;
    this.summaryDueAt = at;
    await this.ctx.storage.put('summaryDueAt', at);
    await this.scheduleSweep();
    return true;
  }

  /**
   * Moves the wakeup to a future retry. A failed alarm delivery must never keep its expired
   * deadline, or the sweep schedules the next alarm almost immediately.
   */
  private async retrySummary(at: number): Promise<void> {
    this.summaryIntent++;
    this.summaryDueAt = at;
    await this.ctx.storage.put('summaryDueAt', at);
    await this.scheduleSweep();
  }

  /** Clears the due time only when no newer intent was recorded during the delivery. */
  private async clearSummaryDue(intent: number): Promise<void> {
    if (this.summaryDueAt === undefined || this.summaryIntent !== intent) return;
    this.summaryDueAt = undefined;
    await this.ctx.storage.delete('summaryDueAt');
  }

  /**
   * Delivers one summary and never throws: a tenant outage cannot reject a committed session
   * write. The caller awaits it so a later summary cannot overtake an earlier one. A refused
   * write for an erased account is final: the index no longer exists, so nothing retries it.
   */
  private async deliverSummary(
    meta: session.Meta,
    status: SessionStatus | null,
    deletedAt: number | null
  ): Promise<boolean> {
    try {
      const result = await getTenantStub(this.env, {
        type: 'user',
        id: meta.creator_id,
      }).upsertSessionSummary(this.summaryPayload(meta, status, deletedAt));
      if (result.ok) return true;
      if (result.error.code === 'session_deleted') return true;
      this.logSummaryFailure(result.error.code);
      return false;
    } catch {
      this.logSummaryFailure('unavailable');
      return false;
    }
  }

  /**
   * Writes the title-free creator-index tombstone a deletion must acknowledge before it releases
   * admission. `session_deleted` is settled: the personal tenant already erased the account and
   * keeps no index. Any other failure is retryable and keeps the lease, so the next delete retry
   * or alarm repeats this step.
   */
  private async tombstoneCreatorIndex(meta: session.Meta): Promise<Result<null>> {
    if (meta.deleted_at === null) return ok(null);
    return this.summarySerial(async () => {
      const result = await this.tenantCall(() =>
        getTenantStub(this.env, { type: 'user', id: meta.creator_id }).upsertSessionSummary(
          this.summaryPayload(meta, null, meta.deleted_at)
        )
      );
      if (result.ok || result.error.code === 'session_deleted') return ok(null);
      this.logSummaryFailure(result.error.code);
      return result;
    });
  }

  /** Delivers one summary snapshot and records its outcome; returns whether a retry was armed. */
  private async recordSummaryDelivery(
    meta: session.Meta,
    status: SessionStatus | null,
    deletedAt: number | null,
    intent: number
  ): Promise<boolean> {
    const delivered = await this.deliverSummary(meta, status, deletedAt);
    if (delivered) {
      await this.clearSummaryDue(intent);
      return false;
    }
    await this.retrySummary(Date.now() + SUMMARY_RETRY_MS);
    return true;
  }

  /**
   * Publishes the compact summary. A forced publish covers a title or status change and is never
   * throttled; an activity-only publish is coalesced, and the persisted due time makes the alarm
   * deliver the final state without another mutation. A failed delivery is retried by the alarm.
   * Returns whether it already scheduled the sweep on this turn.
   */
  private async publishSummary(
    meta: session.Meta,
    status: SessionStatus | null,
    options: { force?: boolean; deletedAt?: number | null } = {}
  ): Promise<boolean> {
    const now = Date.now();
    if (options.force !== true && now - this.summaryActivityAt < SUMMARY_ACTIVITY_MS) {
      return this.deferSummary(now + SUMMARY_ACTIVITY_MS);
    }
    this.summaryActivityAt = now;
    const deletedAt = options.deletedAt ?? null;
    if (options.force !== true) {
      // Persist the retry deadline and arm the wakeup before returning, so an eviction after the
      // success response cannot strand the background delivery without a stored due time.
      // Start deferral and enqueue on summarySerial synchronously so a later forced summary cannot
      // overtake this snapshot or steal its intent while storage writes are in flight.
      const deferred = this.deferSummary(now + SUMMARY_RETRY_MS);
      const intent = this.summaryIntent;
      const delivery = this.summarySerial(async () => {
        await deferred;
        await this.recordSummaryDelivery(meta, status, deletedAt, intent);
      });
      this.ctx.waitUntil(delivery.catch(() => undefined));
      return deferred;
    }
    // Only an intent recorded before this delivery started is covered by its snapshot.
    const intent = this.summaryIntent;
    return this.summarySerial(() => this.recordSummaryDelivery(meta, status, deletedAt, intent));
  }

  private async pushSummary(meta: session.Meta, status: SessionStatus | null): Promise<void> {
    await this.publishSummary(meta, status, { force: true });
  }

  /**
   * Deletion writes its summary before the index row is released, so a concurrent list sees a
   * deleted session rather than an active one, and a failed release leaves no active-looking row.
   */
  private async pushSummaryNow(meta: session.Meta): Promise<void> {
    await this.publishSummary(meta, null, {
      force: true,
      deletedAt: meta.deleted_at ?? Date.now(),
    });
  }

  /** Streamed batches update activity; the summary follows at most once per coalescing window. */
  private async throttleActivitySummary(
    meta: session.Meta,
    status: SessionStatus | null,
    force = false
  ): Promise<boolean> {
    return this.publishSummary(meta, status, { force });
  }

  /** Delivers a summary the throttle or a failed call deferred, without a new mutation. */
  private async deliverPendingSummary(): Promise<void> {
    await this.summarySerial(async () => {
      if (this.summaryDueAt === undefined || Date.now() < this.summaryDueAt) return;
      const intent = this.summaryIntent;
      const meta = session.load(this.db);
      if (!meta) {
        await this.clearSummaryDue(intent);
        return;
      }
      const delivered = await this.deliverSummary(
        meta,
        meta.deleted_at === null ? session.readStatus(this.db) : null,
        meta.deleted_at
      );
      if (delivered) await this.clearSummaryDue(intent);
      else await this.retrySummary(Date.now() + SUMMARY_RETRY_MS);
    });
  }

  /** A used relay's sync tombstone is its purge intent; persist acknowledgement after cleanup. */
  private async purgeRelay(): Promise<Result<null>> {
    return this.serial(async () => {
      const meta = session.load(this.db);
      if (!meta || meta.deleted_at === null || !this.relayUsed || this.relayPurged) return ok(null);
      if (Date.now() >= this.relayPurgeRetryAt) {
        try {
          const tenant = { type: meta.tenant_type, id: meta.tenant_id };
          await getRelayStub(this.env, tenant, meta.session_id).purge();
          await this.ctx.storage.put({ relayPurged: true, relayPurgeRetryAt: 0 });
          this.relayPurged = true;
          this.relayPurgeRetryAt = 0;
          return ok(null);
        } catch (error) {
          console.error('session-sync relay purge failed', {
            error: error instanceof Error ? error.name : typeof error,
          });
          this.relayPurgeRetryAt = Date.now() + PURGE_RETRY_MS;
          await this.ctx.storage.put('relayPurgeRetryAt', this.relayPurgeRetryAt);
        }
      }
      await this.scheduleSweep();
      return fail('tenant_unavailable', 'Live relay cleanup is temporarily unavailable', {
        retryAt: this.relayPurgeRetryAt,
      });
    });
  }

  /** Claims at most one bounded page before yielding, then finalizes those exact attempts. */
  private async cleanup(): Promise<number> {
    if (Date.now() < this.purgeRetryAt) {
      await this.scheduleSweep();
      return 0;
    }
    const meta = session.load(this.db);
    if (!meta) return 0;
    const claimed = this.tx(() => blob.claim(this.db, meta, Date.now()));
    if (!claimed.ok) throw new Error(claimed.error.message);
    let r2Ms = 0;
    let sweepTruncated = false;
    if (claimed.value.length > 0) {
      const started = performance.now();
      try {
        await this.env.SESSION_SYNC_R2.delete(claimed.value.map(item => item.key));
        r2Ms = performance.now() - started;
      } catch (error) {
        this.logPurgeFailure(error);
        this.purgeRetryAt = Date.now() + PURGE_RETRY_MS;
        await this.ctx.storage.put('purgeRetryAt', this.purgeRetryAt);
        await this.setAlarm(this.purgeRetryAt);
        return performance.now() - started;
      }
      if (this.purgeRetryAt !== 0) {
        this.purgeRetryAt = 0;
        await this.ctx.storage.delete('purgeRetryAt');
      }
      let finished: Result<void>;
      try {
        finished = this.tx(() => blob.finish(this.db, claimed.value, Date.now(), this.blobCount));
      } catch (error) {
        this.blobCount.invalidate();
        throw error;
      }
      if (!finished.ok) {
        this.blobCount.invalidate();
        throw new Error(finished.error.message);
      }
    }
    if (meta.deleted_at !== null) {
      const tracked = this.db.select({ hash: blobRows.hash }).from(blobRows).limit(1).get();
      if (tracked === undefined) {
        const started = performance.now();
        try {
          sweepTruncated = await this.sweepDeletedPrefix(meta);
          r2Ms += performance.now() - started;
          if (this.purgeRetryAt !== 0) {
            this.purgeRetryAt = 0;
            await this.ctx.storage.delete('purgeRetryAt');
          }
        } catch (error) {
          r2Ms += performance.now() - started;
          this.logPurgeFailure(error);
          this.purgeRetryAt = Date.now() + PURGE_RETRY_MS;
          await this.ctx.storage.put('purgeRetryAt', this.purgeRetryAt);
          await this.setAlarm(this.purgeRetryAt);
          return r2Ms;
        }
      }
    }
    await this.scheduleSweep();
    if (sweepTruncated) await this.setAlarm(Date.now() + 1);
    return r2Ms;
  }

  /** Lists and deletes at most one bounded page of objects under a deleted session's prefix. */
  private async sweepDeletedPrefix(meta: session.Meta): Promise<boolean> {
    const listed = await this.env.SESSION_SYNC_R2.list({
      prefix: blob.prefix(meta),
      limit: blob.CLEANUP_ITEMS,
    });
    if (listed.objects.length > 0) {
      await this.env.SESSION_SYNC_R2.delete(listed.objects.map(object => object.key));
    }
    return listed.truncated;
  }

  /**
   * A hosted session has no automatic idle expiry: it waits for explicit hosted deletion or account
   * erasure. A local idle session keeps the exact 90-day deadline.
   */
  private retentionDeadline(meta: session.Meta): number | null {
    if (meta.retention_policy === 'hosted_explicit') return null;
    return (meta.last_write_at || meta.updated_at) + RETENTION_MS;
  }

  private scheduleSweep(): Promise<void> {
    return this.alarmSerial(async () => {
      const now = Date.now();
      const meta = session.load(this.db);
      const leaseDue =
        this.pendingRegistration ||
        (meta &&
          (this.leaseReconcilePending ||
            (meta.deleted_at !== null && meta.tenant_lease >= 0) ||
            meta.tenant_lease - meta.blob_bytes - meta.inline_bytes >= 2 * LIMITS.tenantLeaseBytes))
          ? now + PURGE_RETRY_MS
          : null;
      const nextBlobSweep = blob.nextSweep(this.db);
      const blobDue =
        nextBlobSweep === null
          ? this.purgeRetryAt || null
          : Math.max(nextBlobSweep, this.purgeRetryAt);
      const relayDue =
        meta && meta.deleted_at !== null && this.relayUsed && !this.relayPurged
          ? Math.max(now + 1, this.relayPurgeRetryAt)
          : null;
      const retentionDue = meta && meta.deleted_at === null ? this.retentionDeadline(meta) : null;
      const summaryDue =
        this.summaryDueAt === undefined ? null : Math.max(now + 1, this.summaryDueAt);
      const deadlines = [blobDue, leaseDue, retentionDue, relayDue, summaryDue].filter(
        value => value !== null
      );
      if (deadlines.length === 0) return;
      const due = Math.min(...deadlines);
      const scheduled = Math.max(now + 1, due);
      const current = await this.currentAlarm();
      if (current === null || current <= now || current > scheduled) {
        await this.ctx.storage.setAlarm(scheduled);
        this.alarmScheduledAt = scheduled;
      }
    });
  }

  private scheduleSweepInBackground(): void {
    this.ctx.waitUntil(
      this.scheduleSweep().catch(error => {
        console.error('session-sync sweep scheduling failed', {
          error: error instanceof Error ? error.name : typeof error,
        });
      })
    );
  }

  /** Serializes alarm reads and writes; the stored chain never stays rejected. */
  private alarmSerial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.alarmChain.then(task);
    this.alarmChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async currentAlarm(): Promise<number | null> {
    if (this.alarmScheduledAt === undefined) {
      this.alarmScheduledAt = await this.ctx.storage.getAlarm();
    }
    return this.alarmScheduledAt;
  }

  private setAlarm(at: number): Promise<void> {
    return this.alarmSerial(async () => {
      this.alarmScheduledAt = undefined;
      await this.ctx.storage.setAlarm(at);
      this.alarmScheduledAt = at;
    });
  }

  private clearAlarm(): Promise<void> {
    return this.alarmSerial(async () => {
      this.alarmScheduledAt = undefined;
      await this.ctx.storage.deleteAlarm();
      this.alarmScheduledAt = null;
    });
  }

  private logPurgeFailure(error: unknown): void {
    console.error('session-sync purge failed', {
      error: error instanceof Error ? error.name : typeof error,
    });
  }
}

export function getSessionSyncDOStub(
  env: Pick<Env, 'SESSION_SYNC_DO'>,
  params: { tenant: Tenant; sessionID: string }
) {
  const name = JSON.stringify([params.tenant.type, params.tenant.id, params.sessionID]);
  return env.SESSION_SYNC_DO.get(env.SESSION_SYNC_DO.idFromName(name));
}
