import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import {
  AUDIT_BATCH_MAX_EVENTS,
  BundleRequestSchema,
  WorkloadNameSchema,
  type BundleRequest,
  type BundleResult,
  type BundleSecret,
  type WorkloadName,
} from '@kilocode/sts-contracts';
import { plainRpcResult } from '@kilocode/uts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { eq } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';
import migrations from '../../drizzle.bundle/migrations';
import { bundleDeliveredEvent } from '../audit/events';
import {
  AlarmTracker,
  AuditLog,
  BUNDLE_DELIVERED_KEY_CHECKPOINT,
  bundleDeliveredKeyValuesJson,
  type BundleDeliveredKeyProjection,
  type DeliveryTail,
} from '../audit/log';
import { computeBundleEtagWithKey, importEtagKey } from '../bundle/etag';
import { isSecretEligible } from '../bundle/resolve';
import {
  AUDIT_RETRY_AFTER_SECONDS,
  BUNDLE_OBJECT_DEADLINE_MS,
  COLD_FILL_RETRY_AFTER_SECONDS,
  MANAGER_RETRY_AFTER_SECONDS,
  REFRESH_INTERVAL_MS,
  RETAINED_LAST_GOOD_MAX_MS,
  STALE_AFTER_MS,
  REFRESHER_CHECK_INTERVAL_MS,
  RELAY_DELAY_MS,
  RELAY_RETRY_MS,
} from '../constants';
import {
  createEncryptionKey,
  importSealKey,
  openJsonWithKey,
  sealJsonWithKey,
} from '../crypto/aes';
import { loadOrCreateKey } from '../crypto/key-store';
import * as schema from '../db/bundle-schema';
import { readConfig, type Env, type StsConfig } from '../env';
import { GithubRunSchema, type GithubRun } from '../identity/verify';
import { policyIndex } from '../policy';
import {
  groupedBundlePolicyHashPrefix,
  hasBundlePolicyPrefix,
  mintPolicyIdentityDigest,
  taggedGroupBundlePolicyHash,
  type PolicyIndex,
} from '../policy/load';
import type { Policy } from '../policy/schema';
import {
  BundleSecretsSchema,
  BundleTargetSchema,
  RetainedSinceMapSchema,
  VersionedWorkloadBundleSchema,
  type BundleSecrets,
  type PutBundleResult,
  type RetainedSinceMap,
  type VersionedWorkloadBundle,
} from '../types';
import { doCapabilityRefused, mintDoCapability } from './capability-auth';
import { AlarmRuns, ensureSchemaVersion, errorName, retryAfterSeconds } from './common';
import { bundleObjectName, getBundleId, getRefresherStub } from './stubs';

type BundleDatabase = DrizzleSqliteDODatabase<typeof schema>;
type BundleRow = typeof schema.bundle.$inferSelect;
type BundleFill = BundleRow | 'retry_soon' | null;
type BundleKeys = {
  sealKey: string;
  etagKey: string;
  sealCryptoKey: CryptoKey;
  etagCryptoKey: CryptoKey;
};

/** One secret as the delivery audit row names it: name and version, never the value. */
type AuditSecret = {
  name: string;
  version: number;
  source?: 'own' | 'shared' | 'group';
  sharedTarget?: string;
};

/**
 * A decrypted bundle with everything a delivery needs precomputed, so a repeat read returns the
 * delivered copy and audit projection without decrypting or re-deriving them.
 */
type CachedOpened = {
  iv: string;
  etag: string;
  policyHash: string;
  secrets: BundleSecrets;
  missing: string[];
  delivered: Readonly<Record<string, BundleSecret>>;
  auditSecrets: AuditSecret[];
  /**
   * `bundleDeliveredKeyValuesJson(projectedKeysOf(auditSecrets))`, serialized once beside the
   * opened bundle and reused by every delivery of it. The cache key (`iv`/`etag`/`policyHash`,
   * cleared on every content-changing write) is its invalidation: a new row generation, ETag or
   * policy hash opens a fresh copy. Event id, time, stale flag and run stay dynamic per delivery.
   */
  deliveredKeyValuesJson: string;
};

/** The audit naming of `secrets`, in bundle order. */
function auditSecretsOf(secrets: BundleSecrets): AuditSecret[] {
  return Object.entries(secrets).map(([name, secret]) => ({
    name,
    version: secret.version,
    source: secret.source,
    sharedTarget: secret.sharedTarget,
  }));
}

/**
 * The delivered-key projection for `auditSecrets`, mirroring `projectBundleDeliveredKeys` on the
 * event `bundleDeliveredEvent` builds from them: a direct shared fallback or a group entry is
 * not own-folder, a `sharedTarget` reference contributes its target as not own-folder, and
 * duplicate keys merge with own-folder winning.
 */
function projectedKeysOf(auditSecrets: readonly AuditSecret[]): BundleDeliveredKeyProjection[] {
  const merged = new Map<string, 0 | 1>();
  const add = (key: string, ownFolder: 0 | 1): void => {
    merged.set(key, merged.get(key) === 1 || ownFolder === 1 ? 1 : 0);
  };
  for (const secret of auditSecrets) {
    add(
      secret.name,
      secret.sharedTarget === undefined && (secret.source === 'shared' || secret.source === 'group')
        ? 0
        : 1
    );
    if (secret.sharedTarget !== undefined) add(secret.sharedTarget, 0);
  }
  return [...merged].map(([key, ownFolder]) => ({ key, ownFolder }));
}

/** The caller-facing copy of `secrets`: values and versions only. */
function deliveredOf(secrets: BundleSecrets): Record<string, BundleSecret> {
  const delivered: Record<string, BundleSecret> = {};
  for (const [name, secret] of Object.entries(secrets)) {
    delivered[name] = { value: secret.value, version: secret.version };
  }
  return delivered;
}

const NO_RETAINED_NAMES: ReadonlySet<string> = new Set();

/**
 * True when any retained stamp is past `STALE_AFTER_MS`. Iterates only the own keys of
 * `retainedSince` (which is normally empty or tiny), so a bundle with no stale stamp can
 * skip opening and scanning its secrets.
 */
function hasStaleRetainedStamp(
  retainedSince: RetainedSinceMap | undefined,
  nowMs: number
): boolean {
  if (retainedSince === undefined) return false;
  for (const name in retainedSince) {
    if (!Object.hasOwn(retainedSince, name)) continue;
    const retainedAt = retainedSince[name];
    if (retainedAt !== undefined && nowMs - retainedAt > STALE_AFTER_MS) return true;
  }
  return false;
}

/**
 * True when a served secret has been a retained last-good copy past `STALE_AFTER_MS`: its
 * canonical source vanished that long ago, so the (still served, advisory-only) value is
 * marked stale even though its bundle `fetchedAt` keeps advancing on each manager read.
 * Stamps live in the `retained_since` KV sidecar beside the sealed bundle, never inside it,
 * so the sealed secrets stay byte-compatible with a binary that predates retention
 * tracking when this one rolls back. A secret with no stamp was never retained, or
 * predates retention tracking. Iterates only the stamped names rather than the bundle's
 * secrets; `Object.hasOwn` keeps prototype keys (e.g. `toString`) from matching.
 */
function retainedStale(
  retainedSince: RetainedSinceMap | undefined,
  secrets: Readonly<Record<string, unknown>>,
  missing?: readonly string[]
): boolean {
  if (retainedSince === undefined) return false;
  const now = Date.now();
  let missingSet: Set<string> | undefined;
  for (const name in retainedSince) {
    if (!Object.hasOwn(retainedSince, name)) continue;
    const retainedAt = retainedSince[name];
    if (retainedAt === undefined || now - retainedAt <= STALE_AFTER_MS) continue;
    if (Object.hasOwn(secrets, name)) return true;
    if (missing !== undefined) {
      missingSet ??= new Set(missing);
      if (missingSet.has(name)) return true;
    }
  }
  return false;
}

/**
 * Names whose retained last-good stamp is past the hard cap: they stop serving and are
 * served missing instead. A name with no stamp was never retained (or the sidecar was
 * absent or malformed), so it never expires here and live canonical secrets are safe.
 * Returns a shared empty set when there is nothing to expire.
 */
function expiredRetainedNames(
  retainedSince: RetainedSinceMap | undefined,
  nowMs: number
): ReadonlySet<string> {
  if (retainedSince === undefined) return NO_RETAINED_NAMES;
  let expired: Set<string> | undefined;
  for (const name in retainedSince) {
    if (!Object.hasOwn(retainedSince, name)) continue;
    const retainedAt = retainedSince[name];
    if (retainedAt !== undefined && nowMs - retainedAt > RETAINED_LAST_GOOD_MAX_MS) {
      (expired ??= new Set()).add(name);
    }
  }
  return expired ?? NO_RETAINED_NAMES;
}

/** The pusher-supplied retention stamps, or undefined when absent or malformed. */
function retainedSinceOf(raw: unknown): RetainedSinceMap | undefined {
  if (raw === undefined) return undefined;
  const parsed = RetainedSinceMapSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** KV storage key of the seal and ETag keys (see `crypto/key-store.ts`). */
const BUNDLE_KEYS_NAME = 'bundle-keys';
const FILL_ID_KEY = 'bundle-fill-id';
const BUNDLE_GENERATION_KEY = 'bundle-generation';
/** KV sidecar of per-secret-name retention stamps, written beside the sealed bundle. */
const RETAINED_SINCE_KEY = 'retained_since';
/**
 * Most often a conditional (304) revalidation may add a `bundle.delivered` audit row per
 * ETag: a long-lived client that only ever revalidates stays visible to the secret-CRUD
 * delete gate's 720 h zero-read proof (which reads those rows) at near-zero audit volume,
 * instead of leaving only a per-minute counter no gate can see.
 */
export const REVALIDATION_AUDIT_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** How often a full delivery may rewrite the KV revalidation marker for an ETag. */
const REVALIDATION_STAMP_MIN_INTERVAL_MS = 60_000;
const REVALIDATION_AUDIT_KEY_PREFIX = 'revalidation-audit:';
/**
 * Bounded delivered-key backfill: one bounded slice per alarm, never on the cold-start
 * read path. Bounding each alarm by both row count and projected index keys keeps SQLite
 * work well below Cloudflare's 30s Durable Object CPU limit without relying on
 * `Date.now()` advancing during synchronous `workerd` execution, and yields between 1s
 * alarm ticks so live `/v1/bundle` RPCs are not starved.
 */
const DELIVERED_KEY_BACKFILL_ROWS = 500;
const DELIVERED_KEY_BACKFILL_KEYS_PER_ALARM = 5_000;
const DELIVERED_KEY_BACKFILL_RETRY_MS = 1_000;
const DELIVERED_KEY_BACKFILL_ERROR_RETRY_MS = RELAY_RETRY_MS;
/**
 * Bounds cold-backlog relay work per alarm for wide bundle payloads (up to 4 × 500 = 2,000 rows)
 * so draining a large backlog stays well below Cloudflare's 30 s DO CPU limit while still
 * clearing the ceiling on the first alarm.
 */
const BUNDLE_RELAY_MAX_BATCHES_PER_ALARM = 4;
/** Pacing between consecutive backlog drain alarms when unrelayed rows remain after a capped run. */
const BUNDLE_RELAY_DRAIN_DELAY_MS = 5_000;
const RELAY_NEXT_AT_KEY = 'audit-relay-next-at';
const BACKFILL_PENDING_KEY = 'delivered-key-backfill-pending';

const BundleKeysSchema = z.strictObject({
  sealKey: z.string().min(1),
  etagKey: z.string().min(1),
});

/**
 * What the refresher may touch instead of pushing: it names the stored row it already
 * pushed (policy hash, ETag, generation fence) plus the freshness fields to refresh.
 */
export const TouchBundleV2InputSchema = z.strictObject({
  workload: WorkloadNameSchema,
  expectedPolicyHash: z.string().min(1),
  expectedEtag: z.string().min(1),
  generation: z.int().nonnegative(),
  fetchedAt: z.iso.datetime(),
  stale: z.boolean(),
});
export type TouchBundleV2Input = z.infer<typeof TouchBundleV2InputSchema>;

/** `ok` when only the stored row's freshness fields were refreshed; `miss` to push in full. */
export type TouchBundleV2Result = { status: 'ok' } | { status: 'miss' };

/** A stored bundle, or the copy projected to a different policy. */
type ServedBundle =
  | { kind: 'stored'; etag: string }
  | { kind: 'narrowed'; etag: string; secrets: BundleSecrets; missing: string[] };

type BundleWrite =
  | { status: 'stored'; row: BundleRow; changed: boolean }
  | { status: 'superseded'; row: BundleRow };

/**
 * One object per environment and workload. It holds the workload's bundle sealed with a key it
 * generated itself, and it appends the delivery audit row in the same call that hands the bundle
 * out. Callers do not retry a delivery: a retry after a committed append would audit twice. A stub
 * can call every prototype method, so everything but `getBundle`, `putBundleV2`, `touchBundleV2`,
 * `secretCrudDeliveryTail` and `alarm` is ECMAScript-private: no caller reaches the seal or ETag
 * key.
 */
export class BundleDO extends DurableObject<Env> {
  /** The policies this object serves; a test fixture's subclass sets its own. */
  static readonly policies: PolicyIndex = policyIndex;

  /**
   * Backpressure cap on unrelayed audit rows before a full delivery is refused (mirrors the
   * token signer): a workload must not grow this object's storage without bound while the
   * relay is down, and a delivery STS cannot audit is never handed over.
   */
  static maxUnrelayedRows = 250_000;

  /**
   * Full deliveries one workload can audit per minute: the rate the relay drains (at most 2,000
   * rows every 5 s), so no caller can grow the backlog or crowd the shared audit queue past it.
   */
  static maxDeliveriesPerMinute = 24_000;

  readonly #config: StsConfig;
  readonly #alarmRuns = new AlarmRuns();
  #deliveryWindow = { minute: 0, count: 0 };
  readonly #alarm: AlarmTracker;
  readonly #db: BundleDatabase;
  readonly #audit: AuditLog;
  readonly #policies: PolicyIndex;
  #cachedKeys: Promise<BundleKeys> | null = null;
  #pendingFill: Promise<BundleFill> | null = null;
  #refresherCheckedAt = 0;
  /**
   * The stored row, loaded lazily on first read, replaced after committed writes and touches,
   * and cleared when a fill fails or returns null so the next read reloads.
   */
  #cachedRow: BundleRow | null | undefined = undefined;
  /**
   * The `retained_since` KV sidecar, loaded lazily on first read and updated after committed
   * writes: null when absent, empty, or malformed, and undefined before the first load.
   */
  #cachedRetainedSince: RetainedSinceMap | null | undefined = undefined;
  /** The decrypted row above, with its delivery precomputation; null until first opened. */
  #cachedOpened: CachedOpened | null = null;
  /** Bumped after `#writeBundle`'s transaction commits whenever the stored row's content changes. */
  #writeGeneration = 0;
  /** The workload this instance's id was proven to address, so repeat reads skip the id check. */
  #verifiedWorkload: string | null = null;
  /** The last workload's hashes; the policy object identity is part of the key. */
  #cachedPolicyHashes: {
    env: string;
    workload: string;
    policy: Policy;
    policyHash: string;
    groupedHash: string;
  } | null = null;
  /** Last `bundle.delivered` audit stamp per ETag, mirroring the KV revalidation markers. */
  #revalidationAuditedAt: Map<string, number> = new Map();
  /**
   * Last time the KV revalidation marker was actually written per ETag. Separate from
   * `#revalidationAuditedAt`, which every delivery refreshes: gating the KV write on the
   * audited stamp would let steady traffic under a minute apart starve the KV marker forever.
   */
  #revalidationStampWrittenAt: Map<string, number> = new Map();
  /** In-flight 304 revalidation audit per ETag so concurrent 304s coalesce to one audit row. */
  readonly #pendingRevalidation = new Map<string, Promise<'recorded' | 'throttled' | 'failed'>>();
  /** Last on-demand refresh attempt for an aged zero-secret bundle, bounding retries during outages. */
  #emptyRefreshAttemptedAt = 0;
  /** Whether the delivered-key backfill still has work this instance must drive from its alarm. */
  #backfillPending = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#alarm = new AlarmTracker(ctx.storage);
    this.#config = readConfig(env);
    this.#policies = new.target.policies;
    this.#db = drizzle(ctx.storage, { schema });
    this.#audit = new AuditLog(ctx.storage, env.AUDIT_QUEUE);
    void ctx.blockConcurrencyWhile(async () => {
      await ensureSchemaVersion(ctx.storage, migrations.journal.entries.length, () =>
        migrate(this.#db, migrations)
      );
      try {
        const kv = this.ctx.storage.kv;
        // No backfill slice runs inside `blockConcurrencyWhile`: a cold object detects
        // whether the checkpoint is behind (a pending marker from an interrupted run, or
        // a checkpoint below the highest emitted sequence) and defers the work to a 1s
        // alarm, which yields between slices. While behind, the delete gate's capped
        // scan already covers the unindexed rows, so reads never wait on the catch-up.
        // Once initialized, a completed backfill owes nothing and this instance writes no KV.
        const pendingKey = kv.get<boolean>(BACKFILL_PENDING_KEY) === true;
        const existingCheckpoint = kv.get<number>(BUNDLE_DELIVERED_KEY_CHECKPOINT);
        const rawCheckpoint = existingCheckpoint ?? 0;
        if (existingCheckpoint === undefined) {
          kv.put(BUNDLE_DELIVERED_KEY_CHECKPOINT, 0);
        }
        const unrelayed = this.#audit.unrelayedCount();
        if (pendingKey || rawCheckpoint < this.#producerHighSeq()) {
          this.#backfillPending = true;
          kv.put(BACKFILL_PENDING_KEY, true);
          const now = Date.now();
          if (unrelayed >= BundleDO.maxUnrelayedRows) {
            kv.delete(RELAY_NEXT_AT_KEY);
          } else if (unrelayed > 0 && kv.get<number>(RELAY_NEXT_AT_KEY) === undefined) {
            kv.put(RELAY_NEXT_AT_KEY, now + RELAY_DELAY_MS);
          }
          await this.#alarm.scheduleAt(now + DELIVERED_KEY_BACKFILL_RETRY_MS);
        } else {
          this.#backfillPending = false;
          if (unrelayed > 0) {
            const delay =
              unrelayed >= BundleDO.maxUnrelayedRows
                ? DELIVERED_KEY_BACKFILL_RETRY_MS
                : RELAY_DELAY_MS;
            await this.#alarm.scheduleAt(Date.now() + delay);
          }
        }
      } catch (error) {
        this.#backfillPending = true;
        console.warn('sts: delivered-key backfill failed; the alarm retries it', {
          reason: errorName(error),
        });
        try {
          await this.#alarm.scheduleAt(Date.now() + DELIVERED_KEY_BACKFILL_ERROR_RETRY_MS);
        } catch {
          // The next delivery or alarm still runs the backfill again.
        }
      }
    });
  }

  /** The secret-CRUD delete gate's local tail for this workload's delivery stream. */
  async secretCrudDeliveryTail(
    key: string,
    sinceMs: number,
    ownFolderOnly = false,
    capability?: string
  ): Promise<DeliveryTail & { producerLastEventAt: number | null }> {
    if (
      await doCapabilityRefused(
        this.env,
        'BundleDO',
        'secretCrudDeliveryTail',
        this.ctx.id.name ?? '',
        capability
      )
    ) {
      throw new Error('sts do capability refused');
    }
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
    run: GithubRun | null = null,
    identityDigest?: string,
    capability?: string
  ): Promise<BundleResult> {
    const target = BundleTargetSchema.parse({ workload, environment });
    const ownName = this.ctx.id.name ?? '';
    if (
      bundleObjectName(this.#config.environment, target.workload) !== ownName ||
      (await doCapabilityRefused(this.env, 'BundleDO', 'getBundle', ownName, capability))
    ) {
      return {
        status: 'unavailable',
        reason: 'internal',
        retryAfterSeconds: AUDIT_RETRY_AFTER_SECONDS,
      };
    }
    const ifNoneMatch = BundleRequestSchema.parse(request).ifNoneMatch;
    // RPC hands over whatever the caller sent; the broker sends a verified token's run, so
    // anything else is a bug, refused before it can reach the delivery row. The common null
    // run needs no schema parse.
    let parsedRun: GithubRun | null = null;
    if (run !== null) {
      const parsed = GithubRunSchema.safeParse(run);
      if (!parsed.success) {
        console.error('sts: malformed GitHub run at the bundle boundary; the read is refused', {
          workload: target.workload,
        });
        return {
          status: 'unavailable',
          reason: 'internal',
          retryAfterSeconds: AUDIT_RETRY_AFTER_SECONDS,
        };
      }
      parsedRun = parsed.data;
    }

    if (target.environment !== this.#config.environment) {
      return { status: 'denied', reason: 'environment_mismatch' };
    }
    if (!this.#addressed(target.workload)) {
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
    if (
      identityDigest !== undefined &&
      identityDigest !== (await mintPolicyIdentityDigest(policy))
    ) {
      return {
        status: 'unavailable',
        reason: 'internal',
        retryAfterSeconds: AUDIT_RETRY_AFTER_SECONDS,
      };
    }
    this.#checkRefresher();

    // Capture the row before yielding. A copy with no source folder or a different folder
    // cannot be projected onto this policy, even when its secret names are unchanged.
    // A zero-secret policy skips routine background pushes once its empty bundle is stored,
    // so an active reader refreshes its copy on demand once it ages past STALE_AFTER_MS,
    // throttled to at most once per REFRESH_INTERVAL_MS so degraded refreshes stay non-blocking.
    let row = this.#readBundle();
    const initialFetchedAtMs = row === null ? Number.NaN : Date.parse(row.fetchedAt);
    const initialAgedOut =
      !Number.isFinite(initialFetchedAtMs) || Date.now() - initialFetchedAtMs > STALE_AFTER_MS;
    const needsEmptyRefresh =
      row !== null &&
      hasBundlePolicyPrefix(policy, row.policyHash) &&
      policy.secrets.length === 0 &&
      initialAgedOut &&
      Date.now() - this.#emptyRefreshAttemptedAt >= REFRESH_INTERVAL_MS;
    if (row === null || !hasBundlePolicyPrefix(policy, row.policyHash) || needsEmptyRefresh) {
      if (needsEmptyRefresh) this.#emptyRefreshAttemptedAt = Date.now();
      const filled = await this.#fill(target.workload, policy);
      row = this.#readBundle() ?? (filled === 'retry_soon' ? null : filled);
      if (row === null || !hasBundlePolicyPrefix(policy, row.policyHash)) {
        return {
          status: 'unavailable',
          reason: 'manager_unreachable_no_copy',
          retryAfterSeconds:
            filled === 'retry_soon' ? COLD_FILL_RETRY_AFTER_SECONDS : MANAGER_RETRY_AFTER_SECONDS,
        };
      }
    }

    const retainedSince = this.#readRetainedSince();
    const served = await this.#serve(row, policy, retainedSince);
    if (served === null) {
      return {
        status: 'unavailable',
        reason: 'internal',
        retryAfterSeconds: MANAGER_RETRY_AFTER_SECONDS,
      };
    }
    const { etag } = served;
    // A copy whose pushes keep failing (or whose timestamp is unreadable) is stale.
    const fetchedAtMs = Date.parse(row.fetchedAt);
    let stale =
      row.stale || !Number.isFinite(fetchedAtMs) || Date.now() - fetchedAtMs > STALE_AFTER_MS;
    if (!stale) {
      // A secret retained as last-good past the stale window marks the response stale too
      // (advisory only: the value still serves), judged from the KV sidecar beside the
      // sealed bundle. A stored bundle opens here, cached for the delivery below; an
      // unopenable one falls through to the existing refusals.
      if (served.kind === 'narrowed') {
        // Missing names count too: an expired retained name was partitioned into
        // `missing` by `#serve`, and its stamp (past the cap, so past the stale
        // window) still marks this delivery stale.
        stale = retainedStale(retainedSince, served.secrets, served.missing);
      } else if (hasStaleRetainedStamp(retainedSince, Date.now())) {
        // Only open when some stamp is actually past the stale window: fresh retained
        // copies and bundles without stamps skip decryption on this check.
        const opened = await this.#open(row);
        if (opened !== null) stale = retainedStale(retainedSince, opened.secrets);
      }
    }
    if (ifNoneMatch === etag) {
      const revalidation = await this.#auditRevalidation(
        row,
        served,
        etag,
        stale,
        target.workload,
        parsedRun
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

    let auditSecrets: AuditSecret[];
    let deliveredKeyValuesJson: string;
    let missing: string[];
    let delivered: Readonly<Record<string, BundleSecret>>;
    if (served.kind === 'stored') {
      const opened = await this.#open(row);
      if (opened === null) {
        return {
          status: 'unavailable',
          reason: 'internal',
          retryAfterSeconds: MANAGER_RETRY_AFTER_SECONDS,
        };
      }
      auditSecrets = opened.auditSecrets;
      deliveredKeyValuesJson = opened.deliveredKeyValuesJson;
      missing = opened.missing;
      delivered = opened.delivered;
    } else {
      auditSecrets = auditSecretsOf(served.secrets);
      deliveredKeyValuesJson = bundleDeliveredKeyValuesJson(projectedKeysOf(auditSecrets));
      missing = served.missing;
      delivered = deliveredOf(served.secrets);
    }
    const kv = this.ctx.storage.kv;
    const revalidationKey = `${REVALIDATION_AUDIT_KEY_PREFIX}${etag}`;
    // The full delivery is itself the audit proof a revalidation would write, so it refreshes
    // the marker in memory on every delivery; the KV marker is written at most once a minute
    // per ETag, which keeps the 24 h revalidation throttle conservative by at most that minute.
    // The KV write gates on when the stamp was last written, not on the audited stamp above,
    // so steady traffic under a minute apart still refreshes the KV marker every minute.
    const writeRevalidationStamp =
      Date.now() - this.#lastRevalidationStampWrittenAt(etag) >= REVALIDATION_STAMP_MIN_INTERVAL_MS;
    if (this.#audit.unrelayedCount() >= BundleDO.maxUnrelayedRows) {
      console.error('sts: delivery refused; the audit backlog is at its ceiling', {
        workload: target.workload,
      });
      this.ctx.waitUntil(this.#scheduleRelay(true));
      return {
        status: 'unavailable',
        reason: 'audit_write_failed',
        retryAfterSeconds: AUDIT_RETRY_AFTER_SECONDS,
      };
    }
    const deliveryAt = Date.now();
    const minute = Math.floor(deliveryAt / 60_000);
    if (this.#deliveryWindow.minute !== minute) this.#deliveryWindow = { minute, count: 0 };
    this.#deliveryWindow.count += 1;
    if (this.#deliveryWindow.count > BundleDO.maxDeliveriesPerMinute) {
      // One log per window: the refusals themselves can arrive at any rate.
      if (this.#deliveryWindow.count === BundleDO.maxDeliveriesPerMinute + 1) {
        console.error('sts: delivery refused; the workload is past its per-minute budget', {
          workload: target.workload,
        });
      }
      return {
        status: 'unavailable',
        reason: 'internal',
        retryAfterSeconds: retryAfterSeconds((minute + 1) * 60_000 - deliveryAt),
      };
    }
    let committedAt: number | undefined;
    try {
      await this.#audit.appendBundleDelivery(
        this.#stream(target.workload),
        bundleDeliveredEvent({
          environment: this.#config.environment,
          workload: target.workload,
          etag,
          stale,
          secrets: auditSecrets,
          missing,
          run: parsedRun,
        }),
        kv,
        {
          precomputedKeyValuesJson: deliveredKeyValuesJson,
          onCommit: (_seq, now) => {
            kv.put('producer_last_event_at', now);
            committedAt = now;
            if (writeRevalidationStamp) kv.put(revalidationKey, now);
          },
        }
      );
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
    // Post-commit only: a rolled-back append must not advance either throttle marker.
    if (committedAt !== undefined) {
      this.#revalidationAuditedAt.set(etag, committedAt);
      if (writeRevalidationStamp) this.#revalidationStampWrittenAt.set(etag, committedAt);
    }
    // Off the hot return path: `#scheduleRelay` catches its own errors, so the
    // `waitUntil` promise never rejects unhandled and the caller does not wait on it.
    this.ctx.waitUntil(this.#scheduleRelay());

    return {
      status: 'ok',
      workload: target.workload,
      environment: this.#config.environment,
      etag,
      stale,
      fetchedAt: row.fetchedAt,
      // A shallow copy, so a caller mutating the result cannot corrupt the cached delivery.
      secrets: { ...delivered },
      missing,
    };
  }

  /**
   * Called by the refresher with the next generation of the workload's bundle. The optional
   * second argument carries the per-secret-name retention stamps for the KV sidecar; an
   * older pusher omits it and the existing sidecar stands.
   */
  async putBundleV2(
    raw: VersionedWorkloadBundle,
    retainedSinceRaw?: unknown,
    capability?: string
  ): Promise<PutBundleResult> {
    const bundle = VersionedWorkloadBundleSchema.parse(raw);
    const ownName = this.ctx.id.name ?? '';
    if (
      bundleObjectName(this.#config.environment, bundle.workload) !== ownName ||
      (await doCapabilityRefused(this.env, 'BundleDO', 'putBundleV2', ownName, capability))
    ) {
      return { status: 'mismatch' };
    }
    return await this.#putBundle(bundle, retainedSinceOf(retainedSinceRaw));
  }

  /**
   * Refreshes only the stored row's freshness fields when the refresher pushes content
   * identical to what this object already holds. Every fence `putBundleV2` applies is
   * re-checked here (addressed workload, stored policy hash, stored ETag, generation at
   * or past the stored fence); any mismatch answers `miss` and the refresher pushes the
   * full bundle instead. A hit transfers no secrets, canonicalizes nothing, and
   * recomputes no HMAC: the sealed content and the opened-delivery cache stay as they are.
   */
  async touchBundleV2(
    raw: TouchBundleV2Input,
    retainedSinceRaw?: unknown,
    capability?: string
  ): Promise<TouchBundleV2Result> {
    const input = TouchBundleV2InputSchema.parse(raw);
    const ownName = this.ctx.id.name ?? '';
    if (
      bundleObjectName(this.#config.environment, input.workload) !== ownName ||
      (await doCapabilityRefused(this.env, 'BundleDO', 'touchBundleV2', ownName, capability))
    ) {
      return { status: 'miss' };
    }
    const retainedSince = retainedSinceOf(retainedSinceRaw);
    // A touch is proof the refresher's alarm loop is pushing: it stamps the check the
    // same way a full push does, so the periodic `ensureStarted` RPC can stay rare.
    this.#refresherCheckedAt = Date.now();
    if (!this.#addressed(input.workload)) return { status: 'miss' };
    const row = this.#readBundle();
    if (row === null) return { status: 'miss' };
    if (row.policyHash !== input.expectedPolicyHash) return { status: 'miss' };
    if (row.etag !== input.expectedEtag) return { status: 'miss' };
    const refreshed: BundleRow = { ...row, fetchedAt: input.fetchedAt, stale: input.stale };
    // Check and advance the generation fence inside the transaction, matching `#writeBundle`:
    // a delayed older `putBundleV2` or fill must not overwrite a newer touch. Publish the
    // memory cache only after the transaction commits.
    let updated = false;
    this.ctx.storage.transactionSync(() => {
      const fence = this.ctx.storage.kv.get<number>(BUNDLE_GENERATION_KEY);
      if (fence !== undefined && input.generation < fence) return;
      if (fence === undefined || input.generation > fence) {
        this.ctx.storage.kv.put(BUNDLE_GENERATION_KEY, input.generation);
      }
      this.#db
        .update(schema.bundle)
        .set({ fetchedAt: input.fetchedAt, stale: input.stale })
        .where(eq(schema.bundle.id, 1))
        .run();
      this.#writeRetainedSince(retainedSince);
      updated = true;
    });
    if (!updated) return { status: 'miss' };
    this.#cachedRow = refreshed;
    this.#cacheRetainedSince(retainedSince);
    return { status: 'ok' };
  }

  /** Loads the retention sidecar once; a later read never touches KV. */
  #readRetainedSince(): RetainedSinceMap | undefined {
    if (this.#cachedRetainedSince !== undefined) return this.#cachedRetainedSince ?? undefined;
    const parsed = retainedSinceOf(this.ctx.storage.kv.get(RETAINED_SINCE_KEY));
    this.#cachedRetainedSince =
      parsed === undefined || Object.keys(parsed).length === 0 ? null : { ...parsed };
    return this.#cachedRetainedSince ?? undefined;
  }

  /** Mirrors a committed sidecar write; undefined leaves both KV and the cache unchanged. */
  #cacheRetainedSince(retainedSince: RetainedSinceMap | undefined): void {
    if (retainedSince === undefined) return;
    this.#cachedRetainedSince =
      Object.keys(retainedSince).length === 0 ? null : { ...retainedSince };
  }

  /** Replaces the retention sidecar when the pusher supplied stamps; a no-op otherwise. */
  #writeRetainedSince(retainedSince: RetainedSinceMap | undefined): void {
    if (retainedSince === undefined) return;
    const kv = this.ctx.storage.kv;
    if (Object.keys(retainedSince).length === 0) kv.delete(RETAINED_SINCE_KEY);
    else kv.put(RETAINED_SINCE_KEY, retainedSince);
  }

  async #putBundle(
    bundle: VersionedWorkloadBundle,
    retainedSince?: RetainedSinceMap
  ): Promise<PutBundleResult> {
    // A push proves the refresher is alive: stamp the periodic check so reads between
    // pushes do not each pay for an `ensureStarted` RPC.
    this.#refresherCheckedAt = Date.now();
    if (!this.#addressed(bundle.workload)) {
      // Addressed by a name that is not this workload's: refuse rather than store another bundle.
      return { status: 'mismatch' };
    }
    const policy = this.#policies.get(this.#config.environment, bundle.workload);
    if (policy !== null && this.#groupPayloadInvalid(policy, bundle)) {
      // A group-derived value must carry the group marker and no alias metadata: refuse it
      // rather than store a row an older reader could mistake for its own folder's copy.
      return { status: 'mismatch' };
    }
    const result = await this.#writeBundle(bundle, retainedSince);
    if (result.status === 'superseded') return { status: 'superseded' };
    return { status: 'stored', changed: result.changed, etag: result.row.etag };
  }

  async alarm(): Promise<void> {
    await this.#alarmRuns.run(async () => {
      // The runtime clears the stored alarm before it calls this handler. A future one means a
      // stub called early (or newer work re-armed it), and that alarm does this work when due.
      const armedAt = await this.ctx.storage.getAlarm();
      if (armedAt !== null && armedAt > Date.now()) return;
      await this.#runAlarm();
    });
  }

  async #runAlarm(): Promise<void> {
    this.#alarm.clear();
    const row = this.#readBundle();
    const startNow = Date.now();
    const rawNextRelayAt = this.ctx.storage.kv.get<number>(RELAY_NEXT_AT_KEY);
    const nextRelayAt =
      rawNextRelayAt !== undefined && rawNextRelayAt <= startNow + RELAY_RETRY_MS
        ? rawNextRelayAt
        : undefined;
    if (rawNextRelayAt !== undefined && nextRelayAt === undefined) {
      this.ctx.storage.kv.delete(RELAY_NEXT_AT_KEY);
    }
    let relayFailed = false;
    let relayCapped = false;
    let relaySkippedUntil: number | null = null;
    if (row !== null) {
      if (nextRelayAt !== undefined && startNow < nextRelayAt) {
        relaySkippedUntil = nextRelayAt;
      } else {
        try {
          const relayed = await this.#audit.relay(this.#stream(row.workload), {
            maxBatches: BUNDLE_RELAY_MAX_BATCHES_PER_ALARM,
          });
          relayCapped = relayed >= BUNDLE_RELAY_MAX_BATCHES_PER_ALARM * AUDIT_BATCH_MAX_EVENTS;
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
    const now = Date.now();
    const pruneDue = now >= this.#audit.nextPruneAt();
    // The bounded prune has no interval gate of its own, so the alarm keeps `pruneIfDue`'s
    // cadence here: at most once per prune interval, however often maintenance ticks fire.
    const prune = pruneDue
      ? this.#audit.pruneBundleDeliveredKeysIfDue(now)
      : { pruned: false, more: false };
    // The backfill slice runs only while this instance knows work is pending (set on
    // startup detection, cleared only by a completed slice): a steady-state relay alarm
    // owes no SQLite transaction for it at all.
    let backfillState: 'done' | 'more' | 'failed' = 'done';
    if (this.#backfillPending) {
      try {
        const result = this.#audit.backfillDeliveredKeys(
          this.ctx.storage.kv,
          DELIVERED_KEY_BACKFILL_ROWS,
          DELIVERED_KEY_BACKFILL_KEYS_PER_ALARM
        );
        backfillState = result.done ? 'done' : 'more';
        if (backfillState === 'done') {
          this.#backfillPending = false;
          if (this.ctx.storage.kv.get<boolean>(BACKFILL_PENDING_KEY) === true) {
            this.ctx.storage.kv.delete(BACKFILL_PENDING_KEY);
          }
        } else {
          this.#backfillPending = true;
          this.ctx.storage.kv.put(BACKFILL_PENDING_KEY, true);
        }
      } catch (error) {
        this.#backfillPending = true;
        backfillState = 'failed';
        console.warn('sts: delivered-key backfill failed; the alarm retries it', {
          reason: errorName(error),
        });
      }
    }
    await this.#scheduleNextAlarm(
      Date.now(),
      relayFailed,
      backfillState,
      relaySkippedUntil,
      prune.more,
      relayCapped
    );
  }

  /**
   * Asks the refresher to confirm its alarm loop at most once per
   * `REFRESHER_CHECK_INTERVAL_MS` and off the read path. A push or touch from the
   * refresher stamps the check (see `#putBundle`), so this RPC only fires when no push
   * has arrived for a full interval plus a minute.
   */
  #checkRefresher(): void {
    const now = Date.now();
    if (now - this.#refresherCheckedAt < REFRESHER_CHECK_INTERVAL_MS) return;
    this.#refresherCheckedAt = now;
    this.ctx.waitUntil(
      (async () => {
        const capability = await mintDoCapability(
          this.env,
          'RefresherDO',
          'ensureStarted',
          this.#config.environment
        );
        await getRefresherStub(this.env, this.#config).ensureStarted(capability);
      })().catch((error: unknown) => {
        console.warn('sts: refresher check failed', { reason: errorName(error) });
      })
    );
  }

  /** Concurrent reads without a usable copy share one fill. */
  #fill(workload: string, policy: Policy): Promise<BundleFill> {
    if (this.#pendingFill !== null) return this.#pendingFill;
    const pending = this.#performFill(workload, policy).finally(() => {
      this.#pendingFill = null;
    });
    this.#pendingFill = pending;
    return pending;
  }

  async #performFill(workload: string, policy: Policy): Promise<BundleFill> {
    try {
      const now = Date.now();
      const kv = this.ctx.storage.kv;
      const fillId = Math.max(now, (kv.get<number>(FILL_ID_KEY) ?? 0) + 1);
      kv.put(FILL_ID_KEY, fillId);
      const request = { workload, fillId };
      const deadlineAt = now + BUNDLE_OBJECT_DEADLINE_MS;
      const fill = await withCallScope({ deadlineAt }, async () => {
        const capability = await mintDoCapability(
          this.env,
          'RefresherDO',
          'buildBundleV2',
          this.#config.environment
        );
        const result = await plainRpcResult(
          getRefresherStub(this.env, this.#config, {
            retry: stubRetryForDeadline(deadlineAt),
          }).buildBundleV2(request, capability)
        );
        return result.status === 'built'
          ? { bundle: result.bundle, retainedSince: result.retainedSince }
          : null;
      });
      if (fill === null) {
        this.#cachedRow = undefined;
        this.#cachedRetainedSince = undefined;
        return this.#readBundle();
      }
      const bundle = VersionedWorkloadBundleSchema.parse(fill.bundle);
      if (this.#groupPayloadInvalid(policy, bundle)) {
        throw new Error('group bundle without its marker');
      }
      return (await this.#writeBundle(bundle, fill.retainedSince)).row;
    } catch (error) {
      console.warn('sts: bundle fill failed', { workload, reason: errorName(error) });
      // An interrupted fill is not a manager outage: tell the client to retry the cold fill soon.
      this.#cachedRow = undefined;
      this.#cachedRetainedSince = undefined;
      const row = this.#readBundle();
      return row !== null && hasBundlePolicyPrefix(policy, row.policyHash) ? row : 'retry_soon';
    }
  }

  /**
   * Whether a payload carrying a group-derived value lacks the group marker for this policy's
   * current group, or carries alias metadata on a group entry. Payloads without any group
   * value are always valid here.
   */
  #groupPayloadInvalid(policy: Policy, bundle: VersionedWorkloadBundle): boolean {
    const grouped = Object.values(bundle.secrets).filter(secret => secret.source === 'group');
    if (grouped.length === 0) return false;
    const prefix = groupedBundlePolicyHashPrefix(policy);
    if (prefix === null || !bundle.policyHash.startsWith(prefix)) return true;
    return grouped.some(
      secret => secret.sharedTarget !== undefined || secret.aliasTarget !== undefined
    );
  }

  /**
   * The current policy and resolver version serve as is. Older copies are projected onto current
   * grants and cannot deliver literal interpolation syntax accepted by an earlier resolver.
   */
  async #serve(
    row: BundleRow,
    policy: Policy,
    retainedSince: RetainedSinceMap | undefined
  ): Promise<ServedBundle | null> {
    const { policyHash, groupedHash } = await this.#policyHashes(policy);
    const expired = expiredRetainedNames(retainedSince, Date.now());
    const current = row.policyHash === policyHash || row.policyHash === groupedHash;
    if (current && expired.size === 0) {
      return { kind: 'stored', etag: row.etag };
    }
    const stored = await this.#open(row);
    if (stored === null) return null;
    if (current) {
      // Stored under the current policy, but a retained name is past the cap: partition
      // it out through the narrowed path. An expired stamp naming no served secret
      // (a leftover sidecar entry) leaves the stored bundle untouched.
      const secrets: BundleSecrets = {};
      const removed: string[] = [];
      for (const [name, secret] of Object.entries(stored.secrets)) {
        if (expired.has(name)) removed.push(name);
        else secrets[name] = secret;
      }
      if (removed.length === 0) return { kind: 'stored', etag: row.etag };
      const missing = [...new Set([...stored.missing, ...removed])].sort();
      const etag = await computeBundleEtagWithKey(
        (await this.#bundleKeys()).etagCryptoKey,
        policyHash,
        secrets,
        missing
      );
      return { kind: 'narrowed', etag, secrets, missing };
    }
    const secrets: BundleSecrets = {};
    const groupedPrefix = groupedBundlePolicyHashPrefix(policy);
    const groupedAllowed = groupedPrefix !== null && row.policyHash.startsWith(groupedPrefix);
    const missing: string[] = [];
    for (const name of policy.secrets) {
      const secret = stored.secrets[name];
      const approved = policy.aliases?.[name];
      if (
        expired.has(name) ||
        secret === undefined ||
        !isSecretEligible(secret, {
          localOnly: policy.localOnlySecrets?.includes(name) === true,
          approvedAlias: approved,
          groupAllowed: groupedAllowed,
        })
      ) {
        missing.push(name);
      } else {
        secrets[name] = secret;
      }
    }
    const etag = await computeBundleEtagWithKey(
      (await this.#bundleKeys()).etagCryptoKey,
      policyHash,
      secrets,
      missing
    );
    return { kind: 'narrowed', etag, secrets, missing };
  }

  /**
   * The workload's untagged policy hash and its group-tagged form, cached against the policy
   * object itself: a swapped policy object (a test subclass, a rebuilt index) recomputes, and
   * repeat reads never await a digest.
   */
  async #policyHashes(policy: Policy): Promise<{ policyHash: string; groupedHash: string }> {
    const env = this.#config.environment;
    const cached = this.#cachedPolicyHashes;
    if (
      cached !== null &&
      cached.env === env &&
      cached.workload === policy.workload &&
      cached.policy === policy
    ) {
      return cached;
    }
    const policyHash = await this.#policies.workloadHash(env, policy.workload);
    const hashes = {
      env,
      workload: policy.workload,
      policy,
      policyHash,
      groupedHash: taggedGroupBundlePolicyHash(policy, policyHash),
    };
    this.#cachedPolicyHashes = hashes;
    return hashes;
  }

  /**
   * Whether this instance is addressed as `workload`'s bundle object: the id equality once,
   * and the proven workload cached for every read after. A name match alone never proves
   * jurisdiction, so it must not bypass the id check.
   */
  #addressed(workload: string): boolean {
    if (this.#verifiedWorkload === workload) return true;
    if (this.ctx.id.equals(getBundleId(this.env, this.#config, workload))) {
      this.#verifiedWorkload = workload;
      return true;
    }
    return false;
  }

  /** The highest sequence this producer ever emitted, as `AuditLog` computes it. */
  #producerHighSeq(): number {
    const newest = this.ctx.storage.sql
      .exec<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM audit_event')
      .one().seq;
    const watermark =
      this.ctx.storage.sql
        .exec<{ relayed_seq: number }>('SELECT relayed_seq FROM audit_watermark WHERE id = 1')
        .toArray()[0]?.relayed_seq ?? 0;
    return Math.max(watermark, newest ?? 0);
  }

  /** The last stamp for `etag`: memory first, then the KV marker, which repopulates memory. */
  #lastRevalidationAuditedAt(etag: string): number {
    const inMemory = this.#revalidationAuditedAt.get(etag);
    if (inMemory !== undefined) return inMemory;
    const stored = this.ctx.storage.kv.get<number>(`${REVALIDATION_AUDIT_KEY_PREFIX}${etag}`) ?? 0;
    if (stored > 0) this.#revalidationAuditedAt.set(etag, stored);
    return stored;
  }

  /** When the KV marker for `etag` was last written: memory first, then KV, which reseeds memory. */
  #lastRevalidationStampWrittenAt(etag: string): number {
    const inMemory = this.#revalidationStampWrittenAt.get(etag);
    if (inMemory !== undefined) return inMemory;
    const stored = this.ctx.storage.kv.get<number>(`${REVALIDATION_AUDIT_KEY_PREFIX}${etag}`) ?? 0;
    if (stored > 0) this.#revalidationStampWrittenAt.set(etag, stored);
    return stored;
  }

  #readBundle(): BundleRow | null {
    if (this.#cachedRow !== undefined) return this.#cachedRow;
    const row = this.#db.select().from(schema.bundle).where(eq(schema.bundle.id, 1)).get() ?? null;
    this.#cachedRow = row;
    return row;
  }

  #isSuperseded(
    row: BundleRow,
    fence: number | undefined,
    bundle: VersionedWorkloadBundle,
    currentHashes: readonly string[]
  ) {
    if (fence === undefined || bundle.generation > fence) return false;
    if (bundle.generation < fence) return true;

    // Same generation: a rebuild under the current policy replaces a legacy or
    // superseded-policy row, but nothing replaces a row already at the current hash
    // (untagged, or tagged for the current group), and a non-current rebuild never lands.
    return currentHashes.includes(row.policyHash) || !currentHashes.includes(bundle.policyHash);
  }

  async #writeBundle(
    bundle: VersionedWorkloadBundle,
    retainedSince?: RetainedSinceMap
  ): Promise<BundleWrite> {
    const keys = await this.#bundleKeys();
    const etag = await computeBundleEtagWithKey(
      keys.etagCryptoKey,
      bundle.policyHash,
      bundle.secrets,
      bundle.missing
    );
    const currentPolicy = this.#policies.get(this.#config.environment, bundle.workload);
    const currentHashes =
      currentPolicy === null
        ? []
        : await this.#policyHashes(currentPolicy).then(({ policyHash, groupedHash }) => [
            policyHash,
            groupedHash,
          ]);
    const beforeSeal = this.#readBundle();
    const fence = this.ctx.storage.kv.get<number>(BUNDLE_GENERATION_KEY);
    if (beforeSeal !== null && this.#isSuperseded(beforeSeal, fence, bundle, currentHashes)) {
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
        : await sealJsonWithKey(keys.sealCryptoKey, bundle.secrets);

    // The transactionSync callback must not publish in-memory caches: it can still roll
    // back after any cache write. It returns the committed row plus whether the delivered
    // content changed, and the caches update only once transactionSync returns.
    const committed = this.ctx.storage.transactionSync(
      (): BundleWrite & { contentChanged: boolean } => {
        const existing =
          this.#db.select().from(schema.bundle).where(eq(schema.bundle.id, 1)).get() ?? null;
        const currentFence = this.ctx.storage.kv.get<number>(BUNDLE_GENERATION_KEY);
        if (
          existing !== null &&
          this.#isSuperseded(existing, currentFence, bundle, currentHashes)
        ) {
          return { status: 'superseded', row: existing, contentChanged: false };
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
          this.#writeRetainedSince(retainedSince);
          // An etag-identical refresh changes no delivered content, so the opened cache stays.
          const refreshed: BundleRow = {
            ...existing,
            fetchedAt: bundle.fetchedAt,
            stale: bundle.stale,
          };
          return {
            status: 'stored',
            row: refreshed,
            changed: false,
            contentChanged: false,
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
        this.#writeRetainedSince(retainedSince);
        // One throttle marker per ETag ever served would accumulate without bound: a new
        // bundle version retires every earlier version's marker in the same commit.
        for (const [oldKey] of this.ctx.storage.kv.list({
          prefix: REVALIDATION_AUDIT_KEY_PREFIX,
        })) {
          if (oldKey !== `${REVALIDATION_AUDIT_KEY_PREFIX}${etag}`) {
            this.ctx.storage.kv.delete(oldKey);
          }
        }
        return { status: 'stored', row, changed: existing?.etag !== etag, contentChanged: true };
      }
    );
    this.#cachedRow = committed.row;
    if (committed.status === 'stored') this.#cacheRetainedSince(retainedSince);
    if (committed.contentChanged) {
      // The new ciphertext retires every earlier opened copy and revalidation stamp.
      this.#cachedOpened = null;
      this.#writeGeneration += 1;
      this.#revalidationAuditedAt.clear();
      this.#revalidationStampWrittenAt.clear();
    }
    if (committed.status === 'superseded') return { status: 'superseded', row: committed.row };
    return { status: 'stored', row: committed.row, changed: committed.changed };
  }

  async #open(row: BundleRow): Promise<CachedOpened | null> {
    const cached = this.#cachedOpened;
    if (
      cached !== null &&
      cached.iv === row.iv &&
      cached.etag === row.etag &&
      cached.policyHash === row.policyHash
    ) {
      return cached;
    }
    const generation = this.#writeGeneration;
    try {
      const { sealCryptoKey } = await this.#bundleKeys();
      const secrets = BundleSecretsSchema.parse(await openJsonWithKey(sealCryptoKey, row));
      const auditSecrets = auditSecretsOf(secrets);
      const opened: CachedOpened = {
        iv: row.iv,
        etag: row.etag,
        policyHash: row.policyHash,
        secrets,
        missing: row.missing,
        delivered: deliveredOf(secrets),
        auditSecrets,
        deliveredKeyValuesJson: bundleDeliveredKeyValuesJson(projectedKeysOf(auditSecrets)),
      };
      // A write committed while the decrypt was in flight holds newer content: serve this
      // row's copy to this caller, but never let it replace the newer cache.
      if (this.#writeGeneration === generation) this.#cachedOpened = opened;
      return opened;
    } catch {
      // Reported below; the cause can carry no secret material.
    }
    console.error('sts: stored bundle could not be opened', { workload: row.workload });
    return null;
  }

  #bundleKeys(): Promise<BundleKeys> {
    if (this.#cachedKeys === null) {
      const pending = (async (): Promise<BundleKeys> => {
        const keys = await loadOrCreateKey({
          storage: this.ctx.storage,
          name: BUNDLE_KEYS_NAME,
          schema: BundleKeysSchema,
          create: () => ({ sealKey: createEncryptionKey(), etagKey: createEncryptionKey() }),
        });
        const [sealCryptoKey, etagCryptoKey] = await Promise.all([
          importSealKey(keys.sealKey),
          importEtagKey(keys.etagKey),
        ]);
        return { ...keys, sealCryptoKey, etagCryptoKey };
      })();
      this.#cachedKeys = pending;
      pending.catch(() => {
        if (this.#cachedKeys === pending) this.#cachedKeys = null;
      });
    }
    return this.#cachedKeys;
  }

  #stream(workload: string): string {
    return `sts:${this.#config.environment}:bundle:${workload}`;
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
    if (Date.now() - this.#lastRevalidationAuditedAt(etag) < REVALIDATION_AUDIT_INTERVAL_MS) {
      return 'throttled';
    }
    const existing = this.#pendingRevalidation.get(etag);
    if (existing !== undefined) return await existing;
    const pending = (async (): Promise<'recorded' | 'throttled' | 'failed'> => {
      let auditSecrets: AuditSecret[];
      let deliveredKeyValuesJson: string;
      let missing: string[];
      if (served.kind === 'stored') {
        const opened = await this.#open(row);
        if (opened === null) return 'failed';
        auditSecrets = opened.auditSecrets;
        deliveredKeyValuesJson = opened.deliveredKeyValuesJson;
        missing = opened.missing;
      } else {
        auditSecrets = auditSecretsOf(served.secrets);
        deliveredKeyValuesJson = bundleDeliveredKeyValuesJson(projectedKeysOf(auditSecrets));
        missing = served.missing;
      }
      if (Date.now() - this.#lastRevalidationAuditedAt(etag) < REVALIDATION_AUDIT_INTERVAL_MS) {
        return 'throttled';
      }
      let committedAt: number | undefined;
      try {
        await this.#audit.appendBundleDelivery(
          this.#stream(workload),
          bundleDeliveredEvent({
            environment: this.#config.environment,
            workload,
            etag,
            stale,
            secrets: auditSecrets,
            missing,
            run,
          }),
          kv,
          {
            precomputedKeyValuesJson: deliveredKeyValuesJson,
            onCommit: (_seq, commitNow) => {
              kv.put(key, commitNow);
              kv.put('producer_last_event_at', commitNow);
              committedAt = commitNow;
            },
          }
        );
      } catch (error) {
        console.warn('sts: revalidation audit append failed; the 304 is refused', {
          workload,
          reason: errorName(error),
        });
        return 'failed';
      }
      // Post-commit only: a rolled-back append must not advance either throttle marker.
      if (committedAt !== undefined) {
        this.#revalidationAuditedAt.set(etag, committedAt);
        this.#revalidationStampWrittenAt.set(etag, committedAt);
      }
      this.ctx.waitUntil(this.#scheduleRelay());
      return 'recorded';
    })().finally(() => {
      if (this.#pendingRevalidation.get(etag) === pending) {
        this.#pendingRevalidation.delete(etag);
      }
    });
    this.#pendingRevalidation.set(etag, pending);
    return await pending;
  }

  async #scheduleRelay(urgent = false): Promise<void> {
    try {
      const now = Date.now();
      const existingFence = this.ctx.storage.kv.get<number>(RELAY_NEXT_AT_KEY);
      const activeFence =
        existingFence !== undefined && existingFence > now && existingFence <= now + RELAY_RETRY_MS
          ? existingFence
          : undefined;
      if (!urgent && this.#backfillPending && activeFence === undefined) {
        this.ctx.storage.kv.put(RELAY_NEXT_AT_KEY, now + RELAY_DELAY_MS);
      }
      const target = now + (urgent ? DELIVERED_KEY_BACKFILL_RETRY_MS : RELAY_DELAY_MS);
      await this.#alarm.scheduleAt(
        activeFence !== undefined ? Math.max(target, activeFence) : target
      );
    } catch (error) {
      // The row is committed; the next delivery or alarm relays it.
      console.warn('sts: relay alarm could not be set', { reason: errorName(error) });
    }
  }

  async #scheduleNextAlarm(
    now: number,
    relayFailed: boolean,
    backfillState: 'done' | 'more' | 'failed' = 'done',
    relaySkippedUntil: number | null = null,
    pruneMore = false,
    relayCapped = false
  ): Promise<void> {
    const backfillAt =
      backfillState === 'more'
        ? now + DELIVERED_KEY_BACKFILL_RETRY_MS
        : backfillState === 'failed'
          ? now + DELIVERED_KEY_BACKFILL_ERROR_RETRY_MS
          : null;
    const hasUnrelayed = this.#audit.unrelayedCount() > 0;
    // Never store the 6-hour audit prune deadline in RELAY_NEXT_AT_KEY: only an active relay
    // delay/backoff fence should defer future relay attempts.
    const relayDelay = relayFailed
      ? RELAY_RETRY_MS
      : relayCapped
        ? BUNDLE_RELAY_DRAIN_DELAY_MS
        : RELAY_DELAY_MS;
    const relayAt = relaySkippedUntil ?? (hasUnrelayed ? now + relayDelay : null);
    const auditPruneAt = !hasUnrelayed ? this.#audit.nextAlarmAt(now, relayFailed) : null;
    // A bounded prune with work left ticks again in a second; that maintenance tick must never
    // pull a fenced relay earlier, so the relay deadline is fenced in KV whenever maintenance
    // would otherwise fire first.
    const pruneAt = pruneMore ? now + DELIVERED_KEY_BACKFILL_RETRY_MS : null;
    const maintenanceAt =
      backfillAt === null ? pruneAt : pruneAt === null ? backfillAt : Math.min(backfillAt, pruneAt);
    if (maintenanceAt !== null && relayAt !== null && maintenanceAt < relayAt) {
      this.ctx.storage.kv.put(RELAY_NEXT_AT_KEY, relayAt);
    }
    const candidates = [maintenanceAt, relayAt, auditPruneAt].filter(
      (at): at is number => at !== null
    );
    // No candidate: `#alarm.clear()` at the top of `alarm()` already forgot the firing alarm,
    // and setting none lets the runtime retire it instead of re-arming an immediate tick.
    if (candidates.length > 0) await this.#alarm.scheduleAt(Math.min(...candidates));
  }
}
