import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import {
  BundleRequestSchema,
  type BundleRequest,
  type BundleResult,
  type BundleSecret,
  type WorkloadName,
} from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { eq, lt, sql } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';
import migrations from '../../drizzle.bundle/migrations';
import { utcMinute } from '../audit/denials';
import { bundleDeliveredEvent } from '../audit/events';
import { AuditLog, scheduleAlarmAt, type DeliveryTail } from '../audit/log';
import { computeBundleEtag } from '../bundle/etag';
import {
  AUDIT_RETRY_AFTER_SECONDS,
  BUNDLE_OBJECT_DEADLINE_MS,
  COLD_FILL_RETRY_AFTER_SECONDS,
  DELIVERY_COUNTER_RETENTION_MS,
  MANAGER_RETRY_AFTER_SECONDS,
  STALE_AFTER_MS,
  REFRESHER_CHECK_INTERVAL_MS,
  RELAY_DELAY_MS,
  RELAY_RETRY_MS,
} from '../constants';
import { createEncryptionKey, openJson, sealJson } from '../crypto/aes';
import { loadOrCreateKey } from '../crypto/key-store';
import * as schema from '../db/bundle-schema';
import { readConfig, type Env, type StsConfig } from '../env';
import { GithubRunSchema, type GithubRun } from '../identity/verify';
import { policyIndex } from '../policy';
import { bundlePolicyHashPrefix, type PolicyIndex } from '../policy/load';
import type { Policy } from '../policy/schema';
import { plainCopy } from '../rpc';
import {
  BundleSecretsSchema,
  BundleTargetSchema,
  VersionedWorkloadBundleSchema,
  type BundleSecrets,
  type PutBundleResult,
  type VersionedWorkloadBundle,
} from '../types';
import { errorName } from './common';
import { getBundleId, getRefresherStub } from './stubs';

type BundleDatabase = DrizzleSqliteDODatabase<typeof schema>;
type BundleRow = typeof schema.bundle.$inferSelect;
type BundleFill = BundleRow | 'retry_soon' | null;
type BundleKeys = { sealKey: string; etagKey: string };

/** KV storage key of the seal and ETag keys (see `crypto/key-store.ts`). */
const BUNDLE_KEYS_NAME = 'bundle-keys';
const FILL_ID_KEY = 'bundle-fill-id';
const BUNDLE_GENERATION_KEY = 'bundle-generation';
/**
 * Most often a conditional (304) revalidation may add a `bundle.delivered` audit row per
 * ETag: a long-lived client that only ever revalidates stays visible to the secret-CRUD
 * delete gate's 720 h zero-read proof (which reads those rows) at near-zero audit volume,
 * instead of leaving only a per-minute counter no gate can see.
 */
export const REVALIDATION_AUDIT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REVALIDATION_AUDIT_KEY_PREFIX = 'revalidation-audit:';
/**
 * Bounded delivered-key backfill: one small slice on startup, one bounded slice per alarm.
 * Bounding each alarm by both row count and projected index keys keeps SQLite work well below
 * Cloudflare's 30s Durable Object CPU limit without relying on `Date.now()` advancing during
 * synchronous `workerd` execution, and yields between 1s alarm ticks so live `/v1/bundle` RPCs
 * are not starved.
 */
const DELIVERED_KEY_BACKFILL_ROWS = 500;
const DELIVERED_KEY_BACKFILL_KEYS_PER_STARTUP = 1_000;
const DELIVERED_KEY_BACKFILL_KEYS_PER_ALARM = 5_000;
const DELIVERED_KEY_BACKFILL_RETRY_MS = 1_000;
const DELIVERED_KEY_BACKFILL_ERROR_RETRY_MS = RELAY_RETRY_MS;
const RELAY_NEXT_AT_KEY = 'audit-relay-next-at';
const BACKFILL_PENDING_KEY = 'delivered-key-backfill-pending';
/** One alarm reports a stage that ran this long, at most once a minute per object. */
const ALARM_STAGE_WARN_MS = 2_000;
const ALARM_STAGE_LOG_INTERVAL_MS = 60_000;

const BundleKeysSchema = z.strictObject({
  sealKey: z.string().min(1),
  etagKey: z.string().min(1),
});

/** A stored bundle, or the copy projected to a different policy. */
type ServedBundle =
  | { kind: 'stored'; etag: string }
  | { kind: 'narrowed'; etag: string; secrets: BundleSecrets; missing: string[] };

type BundleWrite =
  | { status: 'stored'; row: BundleRow; changed: boolean }
  | { status: 'superseded'; row: BundleRow };

/** The stages one bundle alarm runs; the slowest is the one a long alarm reports. */
export type BundleAlarmStage = 'audit-relay' | 'audit-prune' | 'delivered-key-backfill';

/** Where a synchronous stage was entered from: object startup or an alarm. */
type StageTrigger = 'startup' | 'alarm';

/**
 * The one stage that ran at least `warnAfterMs`, if any — the slowest, so one record names where
 * the alarm's time went instead of one line per stage.
 */
export function slowAlarmStage(
  stages: ReadonlyArray<{ stage: BundleAlarmStage; elapsedMs: number }>,
  warnAfterMs: number
): { stage: BundleAlarmStage; elapsedMs: number } | null {
  let slowest: { stage: BundleAlarmStage; elapsedMs: number } | null = null;
  for (const entry of stages) {
    if (entry.elapsedMs < warnAfterMs) continue;
    if (slowest === null || entry.elapsedMs > slowest.elapsedMs) slowest = entry;
  }
  return slowest;
}

/**
 * One object per environment and workload. It holds the workload's bundle sealed with a key it
 * generated itself, and it appends the delivery audit row in the same call that hands the bundle
 * out. Callers do not retry a delivery: a retry after a committed append would audit twice. A stub
 * can call every prototype method, so everything but `getBundle`, `putBundleV2` and `alarm` is
 * ECMAScript-private: no caller reaches the seal or ETag key.
 */
export class BundleDO extends DurableObject<Env> {
  /** The policies this object serves; a test fixture's subclass sets its own. */
  static readonly policies: PolicyIndex = policyIndex;

  readonly #config: StsConfig;
  readonly #db: BundleDatabase;
  readonly #audit: AuditLog;
  readonly #policies: PolicyIndex;
  #keys: Promise<BundleKeys> | null = null;
  #pendingFill: Promise<BundleFill> | null = null;
  #refresherCheckedAt = 0;
  #alarmSlowLoggedAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#config = readConfig(env);
    this.#policies = new.target.policies;
    this.#db = drizzle(ctx.storage, { schema });
    this.#audit = new AuditLog(ctx.storage, env.AUDIT_QUEUE);
    void ctx.blockConcurrencyWhile(async () => {
      await migrate(this.#db, migrations);
      const workload = this.#readBundle()?.workload ?? null;
      try {
        // Logged before the synchronous slice: a CPU reset during startup leaves the stage
        // name in the log even though the progress record below is never reached.
        this.#logStageStart(workload, 'delivered-key-backfill', 'startup');
        const { done, indexedKeys, rowsRead } = this.#audit.backfillDeliveredKeys(
          this.ctx.storage.kv,
          DELIVERED_KEY_BACKFILL_ROWS,
          DELIVERED_KEY_BACKFILL_KEYS_PER_STARTUP
        );
        if (rowsRead > 0 || !done) {
          this.#logBackfillProgress(workload, 'startup', done, rowsRead, indexedKeys);
        }
        if (!done) {
          this.ctx.storage.kv.put(BACKFILL_PENDING_KEY, true);
          const now = Date.now();
          if (
            this.#audit.unrelayedCount() > 0 &&
            this.ctx.storage.kv.get<number>(RELAY_NEXT_AT_KEY) === undefined
          ) {
            this.ctx.storage.kv.put(RELAY_NEXT_AT_KEY, now + RELAY_DELAY_MS);
          }
          await scheduleAlarmAt(this.ctx.storage, now + DELIVERED_KEY_BACKFILL_RETRY_MS);
        } else {
          this.ctx.storage.kv.delete(BACKFILL_PENDING_KEY);
        }
      } catch (error) {
        console.warn('sts: delivered-key backfill failed; the alarm retries it', {
          reason: errorName(error),
        });
        try {
          await scheduleAlarmAt(
            this.ctx.storage,
            Date.now() + DELIVERED_KEY_BACKFILL_ERROR_RETRY_MS
          );
        } catch {
          // The next delivery or alarm still runs the backfill again.
        }
      }
    });
  }

  /** The secret-CRUD delete gate's local tail for this workload's delivery stream. */
  secretCrudDeliveryTail(
    key: string,
    sinceMs: number,
    ownFolderOnly = false
  ): DeliveryTail & { producerLastEventAt: number | null } {
    const kv = this.ctx.storage.kv;
    const tail = this.#audit.deliveryTailIndexed(kv, key, sinceMs, ownFolderOnly);
    // Stamped on every delivery append and never pruned with the audit rows, so an
    // idle workload can prove its own silence across the whole 720 h proof window.
    let producerLastEventAt = kv.get<number>('producer_last_event_at') ?? null;
    if (tail.producerHighSeq > 0 && producerLastEventAt === null) {
      // Pre-rollout producer with no stamp yet: a retained audit row still carries the
      // authoritative last-delivery time, so backfill the stamp from it. With no row
      // left the stamp stays null and the gate falls back to the one shared
      // deploy-time silence clock (the refresher's workload-index floor).
      const lastEventAt = this.#audit.lastEventAt();
      if (lastEventAt !== null) {
        kv.put('producer_last_event_at', lastEventAt);
        producerLastEventAt = lastEventAt;
      }
    }
    return { ...tail, producerLastEventAt };
  }

  async getBundle(
    workload: string,
    environment: string,
    request: BundleRequest,
    run: GithubRun | null = null
  ): Promise<BundleResult> {
    const target = BundleTargetSchema.parse({ workload, environment });
    const ifNoneMatch = BundleRequestSchema.parse(request).ifNoneMatch;
    // RPC hands over whatever the caller sent; the broker sends a verified token's run, so
    // anything else is a bug, refused before it can reach the delivery row.
    const parsedRun = GithubRunSchema.nullable().safeParse(run);
    if (!parsedRun.success) {
      console.error('sts: malformed GitHub run at the bundle boundary; the read is refused', {
        workload: target.workload,
      });
      return {
        status: 'unavailable',
        reason: 'internal',
        retryAfterSeconds: AUDIT_RETRY_AFTER_SECONDS,
      };
    }

    if (target.environment !== this.#config.environment) {
      return { status: 'denied', reason: 'environment_mismatch' };
    }
    if (!this.ctx.id.equals(getBundleId(this.env, this.#config, target.workload))) {
      // Addressed by a name that is not this workload's: refuse rather than serve another bundle.
      return {
        status: 'unavailable',
        reason: 'internal',
        retryAfterSeconds: AUDIT_RETRY_AFTER_SECONDS,
      };
    }
    const policy = this.#policies.get(this.#config.environment, target.workload);
    if (policy === null) {
      return {
        status: 'denied',
        reason: this.#policies.has(target.workload) ? 'environment_mismatch' : 'unknown_workload',
      };
    }
    this.#checkRefresher();

    // Capture the row before yielding. A copy with no source folder or a different folder
    // cannot be projected onto this policy, even when its secret names are unchanged.
    const policyPrefix = bundlePolicyHashPrefix(policy);
    let row = this.#readBundle();
    if (row === null || !row.policyHash.startsWith(policyPrefix)) {
      const filled = await this.#fill(target.workload, policyPrefix);
      row = this.#readBundle() ?? (filled === 'retry_soon' ? null : filled);
      if (row === null || !row.policyHash.startsWith(policyPrefix)) {
        return {
          status: 'unavailable',
          reason: 'manager_unreachable_no_copy',
          retryAfterSeconds:
            filled === 'retry_soon' ? COLD_FILL_RETRY_AFTER_SECONDS : MANAGER_RETRY_AFTER_SECONDS,
        };
      }
    }

    const served = await this.#serve(row, policy);
    if (served === null) {
      return {
        status: 'unavailable',
        reason: 'internal',
        retryAfterSeconds: MANAGER_RETRY_AFTER_SECONDS,
      };
    }
    const { etag } = served;
    // A copy whose pushes keep failing is stale even though no failed read marked it.
    const stale = row.stale || Date.now() - Date.parse(row.fetchedAt) > STALE_AFTER_MS;
    if (ifNoneMatch === etag) {
      await this.#recordNotModified();
      const revalidation = await this.#auditRevalidation(
        row,
        served,
        etag,
        stale,
        target.workload,
        parsedRun.data
      );
      if (revalidation === 'failed') {
        // A due revalidation sample that could not be written must not answer a quiet 304:
        // the delete gate would lose this reader. Refuse retryably, like a full delivery
        // whose audit append failed; the client keeps its held bundle and retries.
        return {
          status: 'unavailable',
          reason: 'audit_write_failed',
          retryAfterSeconds: AUDIT_RETRY_AFTER_SECONDS,
        };
      }
      return { status: 'not_modified', etag, stale, fetchedAt: row.fetchedAt };
    }

    const contents = served.kind === 'stored' ? await this.#open(row) : served;
    if (contents === null) {
      return {
        status: 'unavailable',
        reason: 'internal',
        retryAfterSeconds: MANAGER_RETRY_AFTER_SECONDS,
      };
    }
    const { secrets, missing } = contents;
    try {
      await this.#audit.appendBundleDelivery(
        this.#stream(target.workload),
        bundleDeliveredEvent({
          environment: this.#config.environment,
          workload: target.workload,
          etag,
          stale,
          secrets: Object.entries(secrets).map(([name, secret]) => ({
            name,
            version: secret.version,
            sharedTarget: secret.sharedTarget,
            source: secret.source,
          })),
          missing,
          run: parsedRun.data,
        }),
        this.ctx.storage.kv
      );
      this.ctx.storage.kv.put('producer_last_event_at', Date.now());
      this.ctx.storage.kv.put(`${REVALIDATION_AUDIT_KEY_PREFIX}${etag}`, Date.now());
    } catch (error) {
      console.error('sts: delivery audit append failed; the read is refused', {
        workload: target.workload,
        reason: errorName(error),
      });
      return {
        status: 'unavailable',
        reason: 'audit_write_failed',
        retryAfterSeconds: AUDIT_RETRY_AFTER_SECONDS,
      };
    }
    await this.#scheduleRelay();

    const delivered: Record<string, BundleSecret> = {};
    for (const [name, secret] of Object.entries(secrets)) {
      delivered[name] = { value: secret.value, version: secret.version };
    }
    return {
      status: 'ok',
      workload: target.workload,
      environment: this.#config.environment,
      etag,
      stale,
      fetchedAt: row.fetchedAt,
      secrets: delivered,
      missing,
    };
  }

  /** Called by the refresher with the next generation of the workload's bundle. */
  async putBundleV2(raw: VersionedWorkloadBundle): Promise<PutBundleResult> {
    const bundle = VersionedWorkloadBundleSchema.parse(raw);
    return await this.#putBundle(bundle);
  }

  async #putBundle(bundle: VersionedWorkloadBundle): Promise<PutBundleResult> {
    if (!this.ctx.id.equals(getBundleId(this.env, this.#config, bundle.workload))) {
      // Addressed by a name that is not this workload's: refuse rather than store another bundle.
      return { status: 'mismatch' };
    }
    const result = await this.#writeBundle(bundle);
    if (result.status === 'superseded') return { status: 'superseded' };
    return { status: 'stored', changed: result.changed, etag: result.row.etag };
  }

  async alarm(): Promise<void> {
    const row = this.#readBundle();
    const startNow = Date.now();
    const nextRelayAt = this.ctx.storage.kv.get<number>(RELAY_NEXT_AT_KEY);
    let relayFailed = false;
    let relaySkippedUntil: number | null = null;
    const relayStartedAt = performance.now();
    if (row !== null) {
      if (nextRelayAt !== undefined && startNow < nextRelayAt) {
        relaySkippedUntil = nextRelayAt;
      } else {
        try {
          await this.#audit.relay(this.#stream(row.workload));
          if (nextRelayAt !== undefined) this.ctx.storage.kv.delete(RELAY_NEXT_AT_KEY);
        } catch (error) {
          relayFailed = true;
          this.ctx.storage.kv.put(RELAY_NEXT_AT_KEY, Date.now() + RELAY_RETRY_MS);
          console.warn('sts: bundle audit relay failed; rows stay for the next alarm', {
            workload: row.workload,
            reason: errorName(error),
          });
        }
      }
    }
    const relayElapsedMs = performance.now() - relayStartedAt;
    const now = Date.now();
    const pruneStartedAt = performance.now();
    const pruneDue = now >= this.#audit.nextPruneAt();
    if (pruneDue) {
      this.#logStageStart(row?.workload ?? null, 'audit-prune', 'alarm');
      this.#db
        .delete(schema.deliveryCounter)
        .where(lt(schema.deliveryCounter.minute, utcMinute(now - DELIVERY_COUNTER_RETENTION_MS)))
        .run();
    }
    this.#audit.pruneIfDue(now);
    const pruneElapsedMs = performance.now() - pruneStartedAt;
    let backfillState: 'done' | 'more' | 'failed' = 'done';
    let backfillRowsRead = 0;
    let backfillIndexedKeys = 0;
    const backfillStartedAt = performance.now();
    const backfillPending = this.ctx.storage.kv.get<boolean>(BACKFILL_PENDING_KEY) === true;
    try {
      if (backfillPending) {
        this.#logStageStart(row?.workload ?? null, 'delivered-key-backfill', 'alarm');
      }
      const result = this.#audit.backfillDeliveredKeys(
        this.ctx.storage.kv,
        DELIVERED_KEY_BACKFILL_ROWS,
        DELIVERED_KEY_BACKFILL_KEYS_PER_ALARM
      );
      backfillRowsRead = result.rowsRead;
      backfillIndexedKeys = result.indexedKeys;
      backfillState = result.done ? 'done' : 'more';
      if (result.rowsRead > 0 || !result.done) {
        this.#logBackfillProgress(
          row?.workload ?? null,
          'alarm',
          result.done,
          result.rowsRead,
          result.indexedKeys
        );
      }
      if (backfillState === 'done') this.ctx.storage.kv.delete(BACKFILL_PENDING_KEY);
      else this.ctx.storage.kv.put(BACKFILL_PENDING_KEY, true);
    } catch (error) {
      backfillState = 'failed';
      console.warn('sts: delivered-key backfill failed; the alarm retries it', {
        reason: errorName(error),
      });
    }
    this.#recordSlowAlarmStage(
      row?.workload ?? null,
      [
        { stage: 'audit-relay', elapsedMs: relayElapsedMs },
        { stage: 'audit-prune', elapsedMs: pruneElapsedMs },
        { stage: 'delivered-key-backfill', elapsedMs: performance.now() - backfillStartedAt },
      ],
      backfillState,
      { rowsRead: backfillRowsRead, indexedKeys: backfillIndexedKeys }
    );
    await this.#scheduleNextAlarm(Date.now(), relayFailed, backfillState, relaySkippedUntil);
  }

  /**
   * One structured marker before a synchronous stage. A CPU reset or deadline can stop the
   * stage before any completion record, so this line names the stage that was running. Its
   * fields are bounded and carry no secret names or values.
   */
  #logStageStart(workload: string | null, stage: BundleAlarmStage, trigger: StageTrigger): void {
    console.log('sts: bundle sync stage starting', { workload, stage, trigger });
  }

  /**
   * Backfill progress for one slice, recorded whether or not the clock advanced. It reports the
   * audit rows read and index entries written, not elapsed time, so a synchronous slice that
   * fills its key cap shows its work even when `performance.now()` stays frozen. Bounded fields,
   * no secret names or values.
   */
  #logBackfillProgress(
    workload: string | null,
    trigger: StageTrigger,
    done: boolean,
    rowsRead: number,
    indexedKeys: number
  ): void {
    console.log('sts: bundle backfill progress', {
      workload,
      trigger,
      done,
      rowsRead,
      indexedKeys,
    });
  }

  /**
   * One bounded record when an alarm stage overran its share, at most once a minute per object.
   * It names the stage that used the time: per-call error records show that bundle reads failed,
   * not what in the object made them fail. Elapsed time comes from `performance.now()`, which
   * the Workers runtime advances only around I/O, so a synchronous SQLite stage can report less
   * time than its CPU cost; the backfill start marker and progress record report its work
   * independently of elapsed time. It carries no secret names or values.
   */
  #recordSlowAlarmStage(
    workload: string | null,
    stages: ReadonlyArray<{ stage: BundleAlarmStage; elapsedMs: number }>,
    backfillState: 'done' | 'more' | 'failed',
    backfillWork: { rowsRead: number; indexedKeys: number }
  ): void {
    const slowest = slowAlarmStage(stages, ALARM_STAGE_WARN_MS);
    if (slowest === null) return;
    const now = Date.now();
    if (now - this.#alarmSlowLoggedAt < ALARM_STAGE_LOG_INTERVAL_MS) return;
    this.#alarmSlowLoggedAt = now;
    console.warn('sts: bundle alarm stage ran long', {
      workload,
      stage: slowest.stage,
      elapsedMs: Math.round(slowest.elapsedMs),
      backfill: backfillState,
      backfillRowsRead: backfillWork.rowsRead,
      backfillIndexedKeys: backfillWork.indexedKeys,
    });
  }

  /**
   * Asks the refresher to confirm its alarm loop, at most once a minute and off the read path, so
   * a refresher that lost its alarm restarts within a minute of the next read.
   */
  #checkRefresher(): void {
    const now = Date.now();
    if (now - this.#refresherCheckedAt < REFRESHER_CHECK_INTERVAL_MS) return;
    this.#refresherCheckedAt = now;
    this.ctx.waitUntil(
      getRefresherStub(this.env, this.#config)
        .ensureStarted()
        .catch((error: unknown) => {
          console.warn('sts: refresher check failed', { reason: errorName(error) });
        })
    );
  }

  /** Concurrent reads without a usable copy share one fill. */
  #fill(workload: string, policyPrefix: string): Promise<BundleFill> {
    if (this.#pendingFill !== null) return this.#pendingFill;
    const pending = this.#performFill(workload, policyPrefix).finally(() => {
      this.#pendingFill = null;
    });
    this.#pendingFill = pending;
    return pending;
  }

  async #performFill(workload: string, policyPrefix: string): Promise<BundleFill> {
    try {
      const now = Date.now();
      const kv = this.ctx.storage.kv;
      const fillId = Math.max(now, (kv.get<number>(FILL_ID_KEY) ?? 0) + 1);
      kv.put(FILL_ID_KEY, fillId);
      const request = { workload, fillId };
      const deadlineAt = now + BUNDLE_OBJECT_DEADLINE_MS;
      const fill = await withCallScope({ deadlineAt }, async () => {
        const result = plainCopy(
          await getRefresherStub(this.env, this.#config, {
            retry: stubRetryForDeadline(deadlineAt),
          }).buildBundleV2(request)
        );
        return result.status === 'built' ? result.bundle : null;
      });
      if (fill === null) return this.#readBundle();
      const bundle = VersionedWorkloadBundleSchema.parse(fill);
      return (await this.#writeBundle(bundle)).row;
    } catch (error) {
      console.warn('sts: bundle fill failed', { workload, reason: errorName(error) });
      // An interrupted fill is not a manager outage: tell the client to retry the cold fill soon.
      const row = this.#readBundle();
      return row?.policyHash.startsWith(policyPrefix) ? row : 'retry_soon';
    }
  }

  /**
   * The current policy and resolver version serve as is. Older copies are projected onto current
   * grants and cannot deliver literal interpolation syntax accepted by an earlier resolver.
   */
  async #serve(row: BundleRow, policy: Policy): Promise<ServedBundle | null> {
    const policyHash = await this.#policies.workloadHash(this.#config.environment, policy.workload);
    if (row.policyHash === policyHash) return { kind: 'stored', etag: row.etag };
    const stored = await this.#open(row);
    if (stored === null) return null;
    const secrets: BundleSecrets = {};
    const missing: string[] = [];
    for (const name of policy.secrets) {
      const secret = stored.secrets[name];
      const required = secret?.aliasTarget ?? secret?.sharedTarget;
      const approved = policy.aliases?.[name];
      if (
        secret === undefined ||
        secret.value.includes('${') ||
        (policy.localOnlySecrets?.includes(name) &&
          (secret.source !== 'own' || secret.sharedTarget !== approved)) ||
        (approved !== undefined && secret.source !== 'own') ||
        (required !== undefined && approved !== required)
      ) {
        missing.push(name);
      } else {
        secrets[name] = secret;
      }
    }
    const etag = await computeBundleEtag(
      (await this.#bundleKeys()).etagKey,
      policyHash,
      secrets,
      missing
    );
    return { kind: 'narrowed', etag, secrets, missing };
  }

  #readBundle(): BundleRow | null {
    return this.#db.select().from(schema.bundle).where(eq(schema.bundle.id, 1)).get() ?? null;
  }

  #isSuperseded(row: BundleRow, fence: number | undefined, bundle: VersionedWorkloadBundle) {
    if (fence === undefined || bundle.generation > fence) return false;
    if (bundle.generation < fence) return true;

    // The refresher can rebuild under the current policy from the same cached snapshot.
    const policy = this.#policies.get(this.#config.environment, bundle.workload);
    if (policy === null) return true;
    const prefix = bundlePolicyHashPrefix(policy);
    return row.policyHash.startsWith(prefix) || !bundle.policyHash.startsWith(prefix);
  }

  async #writeBundle(bundle: VersionedWorkloadBundle): Promise<BundleWrite> {
    const keys = await this.#bundleKeys();
    const etag = await computeBundleEtag(
      keys.etagKey,
      bundle.policyHash,
      bundle.secrets,
      bundle.missing
    );
    const beforeSeal = this.#readBundle();
    const fence = this.ctx.storage.kv.get<number>(BUNDLE_GENERATION_KEY);
    if (beforeSeal !== null && this.#isSuperseded(beforeSeal, fence, bundle)) {
      return { status: 'superseded', row: beforeSeal };
    }
    // Sealing yields, so fence the generation again once the row is ready to commit. A row whose
    // etag matches but whose missing names differ was sealed from another payload (an alias
    // secret that has since left the missing list): reseal it.
    const beforeSealMissingMatches =
      beforeSeal !== null &&
      beforeSeal.missing.length === bundle.missing.length &&
      beforeSeal.missing.every(name => bundle.missing.includes(name));
    const sealed =
      beforeSeal?.etag === etag && beforeSealMissingMatches
        ? null
        : await sealJson(keys.sealKey, bundle.secrets);

    return this.ctx.storage.transactionSync(() => {
      const existing = sealed === null ? beforeSeal : this.#readBundle();
      const currentFence = this.ctx.storage.kv.get<number>(BUNDLE_GENERATION_KEY);
      if (existing !== null && this.#isSuperseded(existing, currentFence, bundle)) {
        return { status: 'superseded', row: existing };
      }
      this.ctx.storage.kv.put(BUNDLE_GENERATION_KEY, bundle.generation);

      if (
        existing !== null &&
        existing.etag === etag &&
        existing.missing.length === bundle.missing.length &&
        existing.missing.every(name => bundle.missing.includes(name))
      ) {
        this.#db
          .update(schema.bundle)
          .set({ fetchedAt: bundle.fetchedAt, stale: bundle.stale })
          .where(eq(schema.bundle.id, 1))
          .run();
        return {
          status: 'stored',
          row: { ...existing, fetchedAt: bundle.fetchedAt, stale: bundle.stale },
          changed: false,
        };
      }

      if (sealed === null) throw new Error('a changed bundle must be sealed');
      const row: BundleRow = {
        id: 1,
        workload: bundle.workload,
        environment: this.#config.environment,
        etag,
        policyHash: bundle.policyHash,
        fetchedAt: bundle.fetchedAt,
        stale: bundle.stale,
        missing: bundle.missing,
        ...sealed,
      };
      this.#db
        .insert(schema.bundle)
        .values(row)
        .onConflictDoUpdate({ target: schema.bundle.id, set: row })
        .run();
      // One throttle marker per ETag ever served would accumulate without bound: a new
      // bundle version retires every earlier version's marker in the same commit.
      for (const [oldKey] of this.ctx.storage.kv.list({
        prefix: REVALIDATION_AUDIT_KEY_PREFIX,
      })) {
        if (oldKey !== `${REVALIDATION_AUDIT_KEY_PREFIX}${etag}`) {
          this.ctx.storage.kv.delete(oldKey);
        }
      }
      return { status: 'stored', row, changed: existing?.etag !== etag };
    });
  }

  async #open(
    row: BundleRow
  ): Promise<{ secrets: BundleSecrets; missing: BundleRow['missing'] } | null> {
    try {
      const { sealKey } = await this.#bundleKeys();
      const secrets = BundleSecretsSchema.parse(await openJson(sealKey, row));
      return { secrets, missing: row.missing };
    } catch {
      // Reported below; the cause can carry no secret material.
    }
    console.error('sts: stored bundle could not be opened', { workload: row.workload });
    return null;
  }

  #bundleKeys(): Promise<BundleKeys> {
    if (this.#keys === null) {
      const pending = loadOrCreateKey({
        storage: this.ctx.storage,
        name: BUNDLE_KEYS_NAME,
        schema: BundleKeysSchema,
        create: () => ({ sealKey: createEncryptionKey(), etagKey: createEncryptionKey() }),
      });
      this.#keys = pending;
      pending.catch(() => {
        if (this.#keys === pending) this.#keys = null;
      });
    }
    return this.#keys;
  }

  #stream(workload: string): string {
    return `sts:${this.#config.environment}:bundle:${workload}`;
  }

  async #recordNotModified(): Promise<void> {
    const now = Date.now();
    const result = this.#db
      .insert(schema.deliveryCounter)
      .values({ minute: utcMinute(now), count: 1 })
      .onConflictDoUpdate({
        target: schema.deliveryCounter.minute,
        set: { count: sql`${schema.deliveryCounter.count} + 1` },
      })
      .returning({ count: schema.deliveryCounter.count })
      .get();
    if (result?.count === 1) {
      // A bundle that serves only 304s still needs an alarm to prune its counters.
      try {
        await scheduleAlarmAt(this.ctx.storage, Math.max(now + 1_000, this.#audit.nextPruneAt()));
      } catch (error) {
        console.warn('sts: delivery counter prune alarm could not be set', {
          reason: errorName(error),
        });
      }
    }
  }

  /**
   * The delete gate's visibility into a client that only revalidates: at most once per
   * `REVALIDATION_AUDIT_INTERVAL_MS` per ETag, a 304 appends the same `bundle.delivered`
   * row a full delivery writes (secret names and versions, never values). When a sample is
   * due but cannot be written, the caller refuses the 304 retryably instead of answering
   * quietly — an unrecorded reader is exactly what the gate must never see. The throttle
   * marker advances only on a confirmed append, so the next revalidation retries the row.
   */
  async #auditRevalidation(
    row: BundleRow,
    served: ServedBundle,
    etag: string,
    stale: boolean,
    workload: WorkloadName,
    run: GithubRun | null
  ): Promise<'recorded' | 'throttled' | 'failed'> {
    const kv = this.ctx.storage.kv;
    const key = `${REVALIDATION_AUDIT_KEY_PREFIX}${etag}`;
    const now = Date.now();
    if (now - (kv.get<number>(key) ?? 0) < REVALIDATION_AUDIT_INTERVAL_MS) return 'throttled';
    const contents = served.kind === 'narrowed' ? served : await this.#open(row);
    if (contents === null) return 'failed';
    try {
      await this.#audit.appendBundleDelivery(
        this.#stream(workload),
        bundleDeliveredEvent({
          environment: this.#config.environment,
          workload,
          etag,
          stale,
          secrets: Object.entries(contents.secrets).map(([name, secret]) => ({
            name,
            version: secret.version,
            sharedTarget: secret.sharedTarget,
            source: secret.source,
          })),
          missing: contents.missing,
          run,
        }),
        kv
      );
    } catch (error) {
      console.warn('sts: revalidation audit append failed; the 304 is refused', {
        workload,
        reason: errorName(error),
      });
      return 'failed';
    }
    kv.put(key, now);
    kv.put('producer_last_event_at', now);
    await this.#scheduleRelay();
    return 'recorded';
  }

  async #scheduleRelay(): Promise<void> {
    try {
      const now = Date.now();
      if (
        this.ctx.storage.kv.get<boolean>(BACKFILL_PENDING_KEY) === true &&
        this.ctx.storage.kv.get<number>(RELAY_NEXT_AT_KEY) === undefined
      ) {
        this.ctx.storage.kv.put(RELAY_NEXT_AT_KEY, now + RELAY_DELAY_MS);
      }
      await scheduleAlarmAt(this.ctx.storage, now + RELAY_DELAY_MS);
    } catch (error) {
      // The row is committed; the next delivery or alarm relays it.
      console.warn('sts: relay alarm could not be set', { reason: errorName(error) });
    }
  }

  async #scheduleNextAlarm(
    now: number,
    relayFailed: boolean,
    backfillState: 'done' | 'more' | 'failed' = 'done',
    relaySkippedUntil: number | null = null
  ): Promise<void> {
    const counters =
      this.#db
        .select({ minute: schema.deliveryCounter.minute })
        .from(schema.deliveryCounter)
        .limit(1)
        .get() !== undefined;
    const backfillAt =
      backfillState === 'more'
        ? now + DELIVERED_KEY_BACKFILL_RETRY_MS
        : backfillState === 'failed'
          ? now + DELIVERED_KEY_BACKFILL_ERROR_RETRY_MS
          : null;
    const hasUnrelayed = this.#audit.unrelayedCount() > 0;
    // Never store the 6-hour audit prune deadline in RELAY_NEXT_AT_KEY: only an active relay
    // delay/backoff fence should defer future relay attempts.
    const relayAt =
      relaySkippedUntil ??
      (hasUnrelayed ? now + (relayFailed ? RELAY_RETRY_MS : RELAY_DELAY_MS) : null);
    const auditPruneAt = !hasUnrelayed ? this.#audit.nextAlarmAt(now, relayFailed) : null;
    const counterPruneAt = counters ? Math.max(now + 1_000, this.#audit.nextPruneAt()) : null;
    if (backfillAt !== null && relayAt !== null && backfillAt < relayAt) {
      this.ctx.storage.kv.put(RELAY_NEXT_AT_KEY, relayAt);
    }
    const candidates = [backfillAt, relayAt, auditPruneAt, counterPruneAt].filter(
      (at): at is number => at !== null
    );
    await scheduleAlarmAt(this.ctx.storage, candidates.length > 0 ? Math.min(...candidates) : null);
  }
}
