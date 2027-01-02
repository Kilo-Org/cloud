import { SHARED_SECRET_FOLDER_PATH } from '@kilocode/sts-contracts';
import { plainRpcResult } from '@kilocode/uts-contracts';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import { DurableObject } from 'cloudflare:workers';
import { eq, inArray } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';
import migrations from '../../drizzle.refresher/migrations';
import {
  managerDuplicateValuesEvent,
  managerReferenceRefusedEvent,
  policyChangedEvent,
} from '../audit/events';
import { AuditLog, scheduleAlarmAt } from '../audit/log';
import { scanDuplicateValues } from '../bundle/duplicate-values';
import {
  acceptFolderRead,
  resolveWorkloadSecrets,
  sharedReferenceTargets,
  viewIndexer,
  type FolderCopy,
  type FolderIndex,
  type RefusedReference,
} from '../bundle/resolve';
import {
  BACKOFF_BASE_MS,
  BACKOFF_CAP_MS,
  BUNDLE_OBJECT_DEADLINE_MS,
  POLICY_CHANGE_REFRESH_DELAY_MS,
  REFRESH_INTERVAL_MS,
  SNAPSHOT_FILL_MAX_AGE_MS,
  STALE_AFTER_MS,
  WEBHOOK_MERGE_WINDOW_MS,
} from '../constants';
import { createEncryptionKey, importSealKey } from '../crypto/aes';
import { loadOrCreateKey } from '../crypto/key-store';
import * as schema from '../db/refresher-schema';
import { readConfig, type Env, type StsConfig } from '../env';
import { InfisicalClient, type ManagerEntry, type ManagerFolder } from '../infisical/client';
import { signManagerAssertion } from '../infisical/sign-manager-assertion';
import { policyIndex } from '../policy';
import { runWithRpcTraceContext, type RpcTraceContext } from '../trace';
import {
  PolicySnapshotSchema,
  bundleFolder,
  type Policy,
  type PolicySnapshotEntry,
  type SecretAliases,
} from '../policy/schema';
import { taggedGroupBundlePolicyHash, type PolicyIndex } from '../policy/load';
import {
  BuildBundleRequestSchema,
  type BuildBundleRequest,
  type RetainedSinceMap,
  type VersionedFillResult,
  type VersionedWorkloadBundle,
} from '../types';
import { doCapabilityRefused, mintDoCapability } from './capability-auth';
import { AlarmRuns, ensureSchemaVersion, errorName } from './common';
import * as snapshots from './refresher/snapshots';
import { bundleObjectName, getBundleStub } from './stubs';

type RefresherDatabase = DrizzleSqliteDODatabase<typeof schema>;

/** KV storage key of the folder seal key (see `crypto/key-store.ts`). */
const SEAL_KEY_NAME = 'refresher-seal-key';
const MANAGER_GENERATION_KEY = 'manager-generation';
const FILL_ID_PREFIX = 'manager-fill:';
/** Historical workload index: one key per workload ever built or pushed a bundle for. */
const KNOWN_WORKLOAD_PREFIX = 'manager-known-workload:';
/** Page size for paginated KV scans over the historical workload index. */
const KNOWN_WORKLOADS_PAGE_SIZE = 1000;
/** Policy hash of the empty bundle last pushed for a workload, one key per workload. */
const EMPTY_BUNDLE_PUSHED_PREFIX = 'manager-empty-bundle-pushed:';
/** First moment the historical workload index started being written (its warm-up floor). */
const KNOWN_WORKLOADS_SINCE_KEY = 'manager-known-workloads-since';
const POLICY_ALIASES_KEY = 'policy-aliases-v1';
const PolicyAliasesSchema = z.strictObject({ hash: z.string(), aliases: z.array(z.string()) });
type RefresherState = typeof schema.refresherState.$inferSelect;

/** How long a cached bundle push may skip full resolution before it is revalidated. */
const PUSH_CACHE_TTL_MS = 3 * REFRESH_INTERVAL_MS;
/** Maximum number of workloads whose push metadata stays cached. */
const MAX_PUSH_CACHE_ENTRIES = 512;

type PushedBundleCacheEntry = {
  policyHash: string;
  etag: string;
  /** Per-secret retention stamps the last full push sent. */
  retainedSince: RetainedSinceMap;
  /** The folder retention sidecar the last full push was resolved against. */
  folderRetainedSince: RetainedSinceMap;
  folderContentGeneration: number;
  ownCopyId: number;
  sharedCopyId: number;
  policyId: number;
  storedAt: number;
};

const folderCopyIds = new WeakMap<FolderCopy, number>();
let nextFolderCopyId = 1;
const policyIds = new WeakMap<Policy, number>();
let nextPolicyId = 1;

function folderCopyId(copy: FolderCopy): number {
  let id = folderCopyIds.get(copy);
  if (id === undefined) {
    id = nextFolderCopyId++;
    folderCopyIds.set(copy, id);
  }
  return id;
}

function policyObjectId(policy: Policy): number {
  let id = policyIds.get(policy);
  if (id === undefined) {
    id = nextPolicyId++;
    policyIds.set(policy, id);
  }
  return id;
}

function sameRetainedSince(left: RetainedSinceMap, right: RetainedSinceMap): boolean {
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(right, key) || left[key] !== right[key]) return false;
  }
  return true;
}

/**
 * A folder copy with its own age, and whether its last read failed (it is then served stale).
 * `retainedSince` merges the own and shared copies' sidecar stamps (keyed by `path\nname`).
 */
type DatedCopy = {
  copy: FolderCopy;
  shared: FolderCopy;
  fetchedAt: number;
  stale: boolean;
  retainedSince: RetainedSinceMap;
};

/**
 * The folder copies of one successful `/workloads` and `/shared` read. `ci` keeps the paired
 * `/ci` and `/shared` snapshots of its own last successful read, even when the other bundles
 * advance. It is null before a successful CI generation or when no policy uses `/ci`.
 */
type ManagerView = {
  workloads: FolderCopy;
  shared: FolderCopy;
  fetchedAt: number;
  generation: number;
  stale: boolean;
  /** Merged `/workloads` and `/shared` sidecar stamps, keyed by `path\nname`. */
  retainedSince: RetainedSinceMap;
  ci: DatedCopy | null;
};

const EMPTY_FOLDER: FolderCopy = { entries: [], refused: [] };

/** The copy a policy's own folder resolves from; null for a CI policy without a `/ci` copy. */
function ownFolder(policy: Policy, view: ManagerView): DatedCopy | null {
  if (bundleFolder(policy).root === '/workloads') {
    return {
      copy: view.workloads,
      shared: view.shared,
      fetchedAt: view.fetchedAt,
      stale: false,
      retainedSince: view.retainedSince,
    };
  }
  return view.ci;
}

type FolderRead = Exclude<FolderOutcome, { status: 'unreachable' }>;

type ReadOutcome =
  | { status: 'ok'; view: ManagerView }
  | { status: 'unreachable'; detail: string; retryAfterMs: number | null };

type FolderOutcome =
  | { status: 'unchanged'; copy: FolderCopy }
  | {
      status: 'changed';
      entries: ManagerEntry[];
      etag: string | null;
      hidden: number;
    }
  | { status: 'unreachable'; detail: string; retryAfterMs: number | null };

type StoredFolder = {
  etag: string | null;
  fetchedAt: number;
  copy: FolderCopy | null;
  retainedSince: RetainedSinceMap;
};

function storedCi(
  stored: ReadonlyMap<schema.SnapshotFolder, StoredFolder>,
  stale: boolean
): DatedCopy | null {
  const ci = stored.get('/ci');
  const shared = stored.get(schema.CI_SHARED_SNAPSHOT);
  if (!ci?.copy || !shared?.copy || ci.fetchedAt !== shared.fetchedAt) return null;
  return {
    copy: ci.copy,
    shared: shared.copy,
    fetchedAt: ci.fetchedAt,
    stale,
    retainedSince: { ...ci.retainedSince, ...shared.retainedSince },
  };
}

/**
 * Delay before retry number `failures` after consecutive failed manager reads: exponential from
 * 15 seconds, capped at the 4-minute cadence, with jitter over the upper half. A 429's
 * `Retry-After` raises it, up to the same cap (design 4.2).
 */
export function backoffDelayMs(failures: number, retryAfterMs: number | null): number {
  const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1));
  const jittered = ceiling / 2 + Math.random() * (ceiling / 2);
  return Math.min(BACKOFF_CAP_MS, Math.max(jittered, retryAfterMs ?? 0));
}

function dueAt(state: RefresherState): number {
  return Math.min(state.nextRefreshAt, state.webhookRefreshAt ?? Number.POSITIVE_INFINITY);
}

/**
 * One object per environment. It reads the manager's `/workloads` and `/shared` folders, and `/ci`
 * when a GitHub policy here needs it, together every 4 minutes, sooner after a signed
 * `secrets.modified` webhook (merged per 30-second window) or a policy change, and with backoff
 * after a failure of `/workloads` or `/shared`. A failed `/ci` read leaves CI bundles on their last
 * copy, marked stale, and holds back nothing else. Only `#refreshAll` (called by the alarm and
 * `refreshAll`) rebuilds every workload's bundle via `#pushAll` and pushes it to that workload's
 * object; on-demand `buildBundleV2` fills build only the requested workload. Concurrent reads,
 * including the logins they need, merge into one. It also owns the policy-change, reference and
 * duplicate-value audit events. A stub can call every prototype method, so everything but
 * `ensureStarted`, `webhookSecret`, `requestWebhookRefresh`, `buildBundleV2`, `knownWorkloads`,
 * `refreshAll` and `alarm` is ECMAScript-private: no caller reaches the folder seal key or the
 * manager's folders.
 */
export class RefresherDO extends DurableObject<Env> {
  /** The policies this object serves; a test fixture's subclass sets its own. */
  static readonly policies: PolicyIndex = policyIndex;

  readonly #config: StsConfig;
  readonly #db: RefresherDatabase;
  readonly #audit: AuditLog;
  readonly #stream: string;
  readonly #client: InfisicalClient;
  readonly #policies: PolicyIndex;
  #aliasesByPath: Map<string, SecretAliases> | undefined;
  #pendingRead: Promise<ReadOutcome> | null = null;
  #sealKey: Promise<string> | null = null;
  /** The imported seal key for the raw key `#snapshotKey` resolved; plain data plus the key, never shared across requests. */
  #sealCryptoKey: { raw: string; key: CryptoKey } | null = null;
  /**
   * Decrypted folder copies keyed by folder, validated against the stored row tuple
   * `(iv, sidecarIv, etag, fetchedAt)`: a hit never re-opens the ciphertext.
   */
  readonly #cachedFolders = new Map<
    string,
    {
      iv: string;
      sidecarIv: string | null;
      etag: string | null;
      fetchedAt: number;
      copy: FolderCopy;
    }
  >();
  /** Bumped on every committed folder write so an in-flight decrypt never evicts a newer copy. */
  #folderCacheGeneration = 0;
  /** Bumped whenever a folder copy is resealed or normalized, invalidating cached pushes. */
  #folderContentGeneration = 0;
  #webhookInitialized = false;
  /** The policy hash this instance has reconciled (its audit row committed); null until it has. */
  #policyReconciledHash: string | null = null;
  #lastInventory: string | null = null;
  /** True only when `#lastInventory` and `#cachedDuplicateCount` cover the current folder copies and their audit row committed. */
  #inventoryCurrent = false;
  #cachedDuplicateCount: number | null = null;
  /**
   * The last successful push per workload: its policy hash, the ETag the bundle object
   * stored for it, and the folder/policy identities it was resolved from. An unchanged
   * next push touches the row instead of resolving secrets or transferring them again.
   */
  readonly #lastPushedBundle = new Map<string, PushedBundleCacheEntry>();
  /** The historical index's floor, read or stamped once per object lifetime. */
  #knownWorkloadsFloor: number | null = null;
  /** Workloads whose index marker this object lifetime has already seen or written. */
  readonly #recordedWorkloads = new Set<string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#config = readConfig(env);
    this.#policies = new.target.policies;
    this.#db = drizzle(ctx.storage, { schema });
    this.#stream = `sts:${this.#config.environment}:refresher`;
    this.#audit = new AuditLog(ctx.storage, env.AUDIT_QUEUE);
    this.#client = new InfisicalClient(this.#config.manager, () =>
      signManagerAssertion(this.env, this.#config)
    );
    void ctx.blockConcurrencyWhile(async () => {
      await ensureSchemaVersion(ctx.storage, migrations.journal.entries.length, () =>
        migrate(this.#db, migrations)
      );
    });
  }

  /** Counts in-flight refresher calls and alarms so test teardown can observe them. */
  activeWork = 0;

  #track<T>(work: () => Promise<T>): Promise<T> {
    this.activeWork += 1;
    return work().finally(() => {
      this.activeWork -= 1;
    });
  }

  /**
   * Makes sure the alarm loop runs and records a policy change the last deploy introduced. Bundle
   * objects call it in the background at most once per `REFRESHER_CHECK_INTERVAL_MS` (5 minutes:
   * the 4-minute refresh interval plus 1 minute), and pushes or touches from the refresher suppress
   * that check; it never sits on a read.
   */
  ensureStarted(capability?: string): Promise<void> {
    return this.#track(() => this.#ensureStarted(capability));
  }

  async #ensureStarted(capability?: string): Promise<void> {
    if (
      await doCapabilityRefused(
        this.env,
        'RefresherDO',
        'ensureStarted',
        this.#config.environment,
        capability
      )
    ) {
      return;
    }
    if (!this.#webhookInitialized) {
      this.#webhookSecretValue();
      this.#webhookInitialized = true;
    }
    const now = Date.now();
    this.#state(now);
    if (this.#policyReconciledHash === null) {
      try {
        await this.#applyPolicyChange(now);
      } catch (error) {
        console.error('sts: policy-change audit append failed', { reason: errorName(error) });
      }
    }
    await this.#scheduleAlarm(now, false);
  }

  /**
   * The secret Infisical signs this environment's webhook with. The STS Worker verifies webhooks
   * itself with it, so only a verified `secrets.modified` reaches this object.
   */
  async webhookSecret(capability?: string): Promise<string> {
    if (
      await doCapabilityRefused(
        this.env,
        'RefresherDO',
        'webhookSecret',
        this.#config.environment,
        capability
      )
    ) {
      throw new Error('sts do capability refused');
    }
    return this.#webhookSecretValue();
  }

  /** Called by the Worker after it verified a `secrets.modified` webhook for this environment. */
  requestWebhookRefresh(capability?: string): Promise<void> {
    return this.#track(() => this.#requestWebhookRefresh(capability));
  }

  async #requestWebhookRefresh(capability?: string): Promise<void> {
    if (
      await doCapabilityRefused(
        this.env,
        'RefresherDO',
        'requestWebhookRefresh',
        this.#config.environment,
        capability
      )
    ) {
      return;
    }
    const now = Date.now();
    this.#requestEarlyRefresh(now, WEBHOOK_MERGE_WINDOW_MS);
    await this.#scheduleAlarm(now, false);
  }

  buildBundleV2(
    raw: BuildBundleRequest,
    capability?: string,
    traceContext?: RpcTraceContext
  ): Promise<VersionedFillResult> {
    return this.#track(() => this.#buildBundleV2(raw, capability, traceContext));
  }

  async #buildBundleV2(
    raw: BuildBundleRequest,
    capability?: string,
    traceContext?: RpcTraceContext
  ): Promise<VersionedFillResult> {
    if (
      await doCapabilityRefused(
        this.env,
        'RefresherDO',
        'buildBundleV2',
        this.#config.environment,
        capability
      )
    ) {
      return { status: 'unavailable' };
    }
    return await runWithRpcTraceContext(traceContext, async () => {
      const { workload, fillId } = BuildBundleRequestSchema.parse(raw);
      return await this.#buildBundle(workload, fillId);
    });
  }

  /**
   * Every workload in the historical workload index the secret-CRUD `/shared` delete gate
   * scans: the union of `manager-fill:` keys and pushed-workload `manager-known-workload:` keys
   * (including pushed workloads and removed policies, since keys are never deleted). Also returns
   * the persisted warm-up floor as `indexedSinceMs`.
   */
  async knownWorkloads(
    capability?: string
  ): Promise<{ workloads: string[]; indexedSinceMs: number }> {
    if (
      await doCapabilityRefused(
        this.env,
        'RefresherDO',
        'knownWorkloads',
        this.#config.environment,
        capability
      )
    ) {
      throw new Error('sts do capability refused');
    }
    const workloads = new Set<string>();
    for (const prefix of [FILL_ID_PREFIX, KNOWN_WORKLOAD_PREFIX]) {
      let startAfter: string | undefined;
      for (;;) {
        const page = [
          ...this.ctx.storage.kv.list<string>({
            prefix,
            limit: KNOWN_WORKLOADS_PAGE_SIZE,
            ...(startAfter === undefined ? {} : { startAfter }),
          }),
        ];
        for (const [key] of page) {
          startAfter = key;
          workloads.add(key.slice(prefix.length));
        }
        if (page.length < KNOWN_WORKLOADS_PAGE_SIZE) break;
      }
    }
    return { workloads: [...workloads], indexedSinceMs: this.#knownWorkloadsSince() };
  }

  /**
   * When the historical index started: stamped once, the first time any workload is
   * noted (or the index is first read on an object that predates it). A `/shared` delete
   * trusts the index only once this floor is a full local-tail window old.
   */
  #knownWorkloadsSince(): number {
    if (this.#knownWorkloadsFloor === null) {
      const kv = this.ctx.storage.kv;
      let floor = kv.get<number>(KNOWN_WORKLOADS_SINCE_KEY);
      if (floor === undefined) {
        floor = Date.now();
        kv.put(KNOWN_WORKLOADS_SINCE_KEY, floor);
      }
      this.#knownWorkloadsFloor = floor;
    }
    return this.#knownWorkloadsFloor;
  }

  /** Whether `workload` is already in the historical index (a fill claim or a noted push). */
  #isKnownWorkload(workload: string): boolean {
    if (this.#recordedWorkloads.has(workload)) return true;
    const kv = this.ctx.storage.kv;
    return (
      kv.get(`${FILL_ID_PREFIX}${workload}`) !== undefined ||
      kv.get(`${KNOWN_WORKLOAD_PREFIX}${workload}`) !== undefined
    );
  }

  /** Records `workload` in the historical index; the key is never deleted, so it is written once. */
  #noteKnownWorkload(workload: string): void {
    if (this.#recordedWorkloads.has(workload)) return;
    this.#knownWorkloadsSince();
    const key = `${KNOWN_WORKLOAD_PREFIX}${workload}`;
    if (this.ctx.storage.kv.get(key) === undefined) this.ctx.storage.kv.put(key, 1);
    this.#recordedWorkloads.add(workload);
  }

  /**
   * Builds one bundle for an empty bundle object. A manager copy from the current cadence is used
   * as is; otherwise this reads the manager, unless a backoff is running or, for a CI bundle, the
   * other folders are current and `/ci` failed within the last refresh interval: a refused `/ci`
   * must not cost a manager read per CI request. With no new read, the last copy is served stale.
   */
  async #buildBundle(workload: string, fillId: number): Promise<VersionedFillResult> {
    const policy = this.#policies.get(this.#config.environment, workload);
    if (policy === null) return { status: 'no_policy' };
    this.#noteKnownWorkload(workload);
    const now = Date.now();
    const folder = bundleFolder(policy);
    const stored = await this.#storedView(folder.root === '/ci');
    const state = this.#state(now);
    const current = stored !== null && now - stored.fetchedAt <= SNAPSHOT_FILL_MAX_AGE_MS;
    if (stored !== null && state.failures === 0) {
      const own = ownFolder(policy, stored);
      if (own !== null && now - own.fetchedAt <= SNAPSHOT_FILL_MAX_AGE_MS) {
        return await this.#fillResult(policy, stored, false);
      }
    }

    const ciHeldBack =
      folder.root === '/ci' &&
      current &&
      state.ciFailedAt !== null &&
      now - state.ciFailedAt < REFRESH_INTERVAL_MS;
    if (!ciHeldBack && (state.failures === 0 || now >= state.nextRefreshAt)) {
      const claim = this.#claimFill(workload, fillId);
      const pending = claim === 'claimed' ? this.#readManager() : this.#pendingRead;
      if (pending !== null) {
        const read = await pending;
        if (read.status === 'ok') return await this.#fillResult(policy, read.view, false);
        await this.#scheduleAlarm(Date.now(), false);
      }
    }
    if (stored === null) return { status: 'unavailable' };
    return await this.#fillResult(policy, stored, true);
  }

  #claimFill(workload: string, fillId: number): 'claimed' | 'superseded' {
    const key = `${FILL_ID_PREFIX}${workload}`;
    const kv = this.ctx.storage.kv;
    const previous = kv.get<number>(key) ?? 0;
    if (fillId <= previous) return 'superseded';
    // This stays put if login or a read is interrupted. A retry can join the running read or
    // use the committed snapshot, but cannot start a second manager operation for the same fill.
    kv.put(key, fillId);
    return 'claimed';
  }

  /** One refresh now, regardless of the schedule. The alarm calls `#refreshAll` when due. */
  refreshAll(capability?: string): Promise<void> {
    return this.#track(() => this.#refreshAllCalls(capability));
  }

  async #refreshAllCalls(capability?: string): Promise<void> {
    if (
      await doCapabilityRefused(
        this.env,
        'RefresherDO',
        'refreshAll',
        this.#config.environment,
        capability
      )
    ) {
      return;
    }
    await this.#refreshAll();
  }

  async #refreshAll(): Promise<void> {
    const now = Date.now();
    this.#state(now);
    this.#db
      .update(schema.refresherState)
      .set({ webhookRefreshAt: null, lastRefreshAt: now })
      .where(eq(schema.refresherState.id, 1))
      .run();
    try {
      await this.#applyPolicyChange();
    } catch (error) {
      // The policy is already deployed; refusing to refresh would not undo it, only stop
      // rotations reaching workloads. The event is retried on the next refresh.
      console.error('sts: policy-change audit append failed', { reason: errorName(error) });
    }
    const read = await this.#readManager();
    if (read.status === 'ok') {
      await this.#pushAll(read.view);
      return;
    }
    const stored = await this.#storedView();
    if (stored !== null) await this.#pushAll(stored);
  }

  readonly #alarmRuns = new AlarmRuns();

  alarm(): Promise<void> {
    return this.#track(() => this.#alarmRuns.run(() => this.#runAlarm()));
  }

  async #runAlarm(): Promise<void> {
    let relayFailed = false;
    try {
      await this.#audit.relay(this.#stream);
    } catch (error) {
      relayFailed = true;
      console.warn('sts: refresher audit relay failed; rows stay for the next alarm', {
        reason: errorName(error),
      });
    }
    const now = Date.now();
    this.#audit.pruneIfDue(now);
    if (dueAt(this.#state(now)) <= now) await this.#refreshAll();
    await this.#scheduleAlarm(Date.now(), relayFailed);
  }

  #readManager(): Promise<ReadOutcome> {
    if (this.#pendingRead !== null) return this.#pendingRead;
    const pending = this.#performRead().finally(() => {
      this.#pendingRead = null;
    });
    this.#pendingRead = pending;
    return pending;
  }

  /** `/ci` holds the bundles of GitHub policies only, so it is read where one of them applies. */
  #managerFolders(): ManagerFolder[] {
    const readsCi = this.#policies
      .forEnvironment(this.#config.environment)
      .some(policy => bundleFolder(policy).root === '/ci');
    return readsCi
      ? [SHARED_SECRET_FOLDER_PATH, '/workloads', '/ci']
      : [SHARED_SECRET_FOLDER_PATH, '/workloads'];
  }

  #aliasGrants(): Map<string, SecretAliases> {
    if (this.#aliasesByPath === undefined) {
      const paths = new Map<string, SecretAliases>();
      for (const policy of this.#policies.forEnvironment(this.#config.environment)) {
        if (policy.aliases !== undefined) paths.set(bundleFolder(policy).path, policy.aliases);
      }
      this.#aliasesByPath = paths;
    }
    return this.#aliasesByPath;
  }

  async #performRead(): Promise<ReadOutcome> {
    // Make an accepted fill's replay fence durable before any manager login or folder reads.
    await this.ctx.storage.sync();
    const startedAt = Date.now();
    const stored = await this.#storedFolders();
    const outcomes = await Promise.all(
      this.#managerFolders().map(
        async folder =>
          [folder, await this.#readFolder(folder, stored.get(folder) ?? null)] as const
      )
    );
    const reads: Array<readonly [ManagerFolder, FolderRead]> = [];
    let ciFailure: string | null = null;
    for (const [folder, outcome] of outcomes) {
      if (outcome.status !== 'unreachable') reads.push([folder, outcome]);
      else if (folder === '/ci') ciFailure = outcome.detail;
      else return this.#failedRead(startedAt, outcome);
    }

    const key = await this.#snapshotKey();
    const cryptoKey = await this.#snapshotCryptoKey(key);
    const copies = new Map<ManagerFolder, FolderCopy>();
    let targets: ReadonlyMap<string, ManagerEntry> | undefined;
    const refusals: Array<RefusedReference & { keptLastGood: boolean }> = [];
    const pendingWrites: {
      folder: ManagerFolder;
      etag: string | null;
      copy: FolderCopy;
      needsSeal: boolean;
      retainedSince: RetainedSinceMap;
    }[] = [];
    for (const [folder, outcome] of reads) {
      const previous = stored.get(folder) ?? null;
      const { copy, newlyRefused, retainedSince } = acceptFolderRead(
        outcome.status === 'changed' ? outcome.entries : outcome.copy,
        previous?.copy ?? null,
        this.#config.manager.environmentSlug,
        targets,
        this.#aliasGrants(),
        startedAt,
        previous?.retainedSince ?? {}
      );
      copies.set(folder, copy);
      if (folder === SHARED_SECRET_FOLDER_PATH) targets = sharedReferenceTargets(copy);
      for (const reference of newlyRefused) refusals.push(reference);
      pendingWrites.push({
        folder,
        etag: outcome.status === 'changed' ? outcome.etag : (previous?.etag ?? null),
        copy,
        needsSeal: !(outcome.status === 'unchanged' && copy === outcome.copy),
        retainedSince,
      });
    }
    const retainedOf = (folder: ManagerFolder): RetainedSinceMap =>
      pendingWrites.find(write => write.folder === folder)?.retainedSince ?? {};
    const writes = await Promise.all(
      pendingWrites.map(async write => ({
        ...write,
        sealed: write.needsSeal ? await snapshots.sealCopy(key, write.copy, cryptoKey) : null,
      }))
    );
    const environment = this.#config.environment;
    const appendRefusals =
      refusals.length === 0
        ? undefined
        : await this.#audit.prepareAppend(
            this.#stream,
            refusals.map(reference => managerReferenceRefusedEvent({ environment, ...reference }))
          );
    const shared = copies.get(SHARED_SECRET_FOLDER_PATH) ?? EMPTY_FOLDER;
    const ciCopy = copies.get('/ci');
    // A fill opening stored copies must see the canonical and dependent rows from the same pass.
    const generation = this.ctx.storage.transactionSync(() => {
      // On upgrade, save a coherent older CI snapshot before overwriting `/shared`.
      if (ciFailure !== null) this.#saveCiShared(false);
      this.#folderCacheGeneration += 1;
      for (const { folder, etag, sealed, copy, retainedSince } of writes) {
        if (
          sealed !== null ||
          !sameRetainedSince(retainedSince, stored.get(folder)?.retainedSince ?? {})
        ) {
          this.#invalidatePushedBundles();
        }
        if (sealed === null) {
          // The copy needed no reseal, but its retention sidecar can still have changed
          // (a first stamp on a pre-tracking snapshot): persist it either way.
          snapshots.writeRetainedSince(this.ctx.storage.kv, folder, retainedSince);
          this.#db
            .update(schema.managerFolder)
            .set({ fetchedAt: startedAt })
            .where(eq(schema.managerFolder.folder, folder))
            .run();
          const cached = this.#cachedFolders.get(folder);
          if (cached !== undefined && cached.copy === copy) {
            this.#cachedFolders.set(folder, { ...cached, fetchedAt: startedAt });
          } else {
            this.#cachedFolders.delete(folder);
          }
        } else {
          this.#db
            .insert(schema.managerFolder)
            .values({ folder, etag, fetchedAt: startedAt, ...sealed.canonical })
            .onConflictDoUpdate({
              target: schema.managerFolder.folder,
              set: { etag, fetchedAt: startedAt, ...sealed.canonical },
            })
            .run();
          snapshots.writeSidecar(this.ctx.storage.kv, folder, sealed.sidecar);
          snapshots.writeRetainedSince(this.ctx.storage.kv, folder, retainedSince);
          this.#cachedFolders.set(folder, {
            iv: sealed.canonical.iv,
            sidecarIv: sealed.sidecar.iv,
            etag,
            fetchedAt: startedAt,
            copy,
          });
        }
      }
      if (ciCopy !== undefined) this.#saveCiShared(true);
      this.#db
        .update(schema.refresherState)
        .set({
          failures: 0,
          nextRefreshAt: startedAt + REFRESH_INTERVAL_MS,
          ...(ciFailure !== null || ciCopy !== undefined
            ? { ciFailedAt: ciFailure === null ? null : startedAt }
            : {}),
        })
        .where(eq(schema.refresherState.id, 1))
        .run();
      const committedGeneration = this.#advanceGeneration();
      appendRefusals?.();
      return committedGeneration;
    });

    for (const [folder, outcome] of reads) {
      if (outcome.status === 'changed' && outcome.hidden > 0) {
        console.warn('sts: manager hid secret values from the STS identity', {
          environment,
          folder,
          hidden: outcome.hidden,
        });
      }
    }
    for (const reference of refusals) {
      console.error('sts: manager value refused: secret reference syntax', {
        environment,
        path: reference.path,
        name: reference.name,
        version: reference.version,
        keptLastGood: reference.keptLastGood,
      });
    }

    let ci: DatedCopy | null =
      ciCopy === undefined
        ? null
        : {
            copy: ciCopy,
            shared,
            fetchedAt: startedAt,
            stale: false,
            retainedSince: {
              ...retainedOf('/ci'),
              ...retainedOf(SHARED_SECRET_FOLDER_PATH),
            },
          };
    if (ciFailure !== null) {
      // The next regular refresh retries it; a backoff would also hold back the other folders.
      console.warn('sts: /ci read failed; CI bundles keep their last copy, marked stale', {
        environment: this.#config.environment,
        detail: ciFailure,
      });
      ci = storedCi(stored, true);
    }
    // An all-unchanged complete read cannot change the duplicate inventory once the current
    // copies have been scanned and audited: emit the cached count log for the 15-minute
    // alert without rescanning every secret. Any folder change, `/ci` failure, or failed
    // audit append clears `#inventoryCurrent` so the next complete read scans and retries.
    const allUnchanged = reads.every(([, outcome]) => outcome.status === 'unchanged');
    if (!allUnchanged || ciFailure !== null) {
      this.#inventoryCurrent = false;
    }
    if (ciFailure === null) {
      if (allUnchanged && this.#inventoryCurrent && this.#cachedDuplicateCount !== null) {
        console.info('sts: manager duplicate values', {
          environment: this.#config.environment,
          count: this.#cachedDuplicateCount,
        });
      } else {
        await this.#reportDuplicateValues(copies.values());
      }
    }
    return {
      status: 'ok',
      view: {
        workloads: copies.get('/workloads') ?? EMPTY_FOLDER,
        shared,
        fetchedAt: startedAt,
        generation,
        stale: false,
        retainedSince: {
          ...retainedOf('/workloads'),
          ...retainedOf(SHARED_SECRET_FOLDER_PATH),
        },
        ci,
      },
    };
  }

  #saveCiShared(replace: boolean): void {
    // Copy both pieces of the existing snapshot, rather than resealing the folder.
    const saved = this.ctx.storage.sql
      .exec(
        `INSERT INTO manager_folder (folder, etag, fetched_at, iv, ciphertext)
         SELECT ?, NULL, fetched_at, iv, ciphertext FROM manager_folder
         WHERE folder = ? AND fetched_at = (SELECT fetched_at FROM manager_folder WHERE folder = '/ci')
         ON CONFLICT (folder) DO UPDATE SET fetched_at = excluded.fetched_at,
           iv = excluded.iv, ciphertext = excluded.ciphertext WHERE ? RETURNING folder`,
        schema.CI_SHARED_SNAPSHOT,
        SHARED_SECRET_FOLDER_PATH,
        replace ? 1 : 0
      )
      .toArray();
    if (saved.length > 0) {
      snapshots.pairSharedSidecar(this.ctx.storage.kv, schema.CI_SHARED_SNAPSHOT);
      snapshots.pairSharedRetainedSince(this.ctx.storage.kv, schema.CI_SHARED_SNAPSHOT);
      this.#folderCacheGeneration += 1;
      this.#cachedFolders.delete(schema.CI_SHARED_SNAPSHOT);
    }
  }

  #failedRead(
    startedAt: number,
    outcome: Extract<FolderOutcome, { status: 'unreachable' }>
  ): ReadOutcome {
    this.#recordFailure(startedAt, outcome.detail, outcome.retryAfterMs);
    return outcome;
  }

  async #readFolder(folder: ManagerFolder, stored: StoredFolder | null): Promise<FolderOutcome> {
    const previous = stored?.copy ?? null;
    const etag = previous?.references === undefined ? null : (stored?.etag ?? null);
    const read = await this.#client.readFolder(folder, etag);
    if (read.status !== 'not_modified') {
      return read.status === 'fresh' ? { ...read, status: 'changed' } : read;
    }
    if (etag !== null && previous !== null) return { status: 'unchanged', copy: previous };
    return {
      status: 'unreachable',
      detail: 'manager answered 304 to an unconditional read',
      retryAfterMs: null,
    };
  }

  async #reportDuplicateValues(copies: Iterable<FolderCopy>): Promise<void> {
    const inventory = scanDuplicateValues(copies);
    const environment = this.#config.environment;
    console.info('sts: manager duplicate values', { environment, count: inventory.groups.length });
    const signature = JSON.stringify(inventory);
    if (signature === this.#lastInventory) {
      this.#cachedDuplicateCount = inventory.groups.length;
      this.#inventoryCurrent = true;
      return;
    }
    try {
      await this.#audit.append(
        this.#stream,
        managerDuplicateValuesEvent({ environment, ...inventory })
      );
      this.#lastInventory = signature;
      this.#cachedDuplicateCount = inventory.groups.length;
      this.#inventoryCurrent = true;
    } catch (error) {
      this.#inventoryCurrent = false;
      console.error('sts: duplicate-value audit append failed', { reason: errorName(error) });
    }
  }

  #recordFailure(startedAt: number, detail: string, retryAfterMs: number | null): void {
    const failures = this.#state(startedAt).failures + 1;
    const delay = backoffDelayMs(failures, retryAfterMs);
    // From the receipt of the failure: a slow read must not shorten the backoff that follows it.
    const nextRefreshAt = Date.now() + delay;
    this.ctx.storage.transactionSync(() => {
      this.#db
        .update(schema.refresherState)
        // A webhook window queued before this failure must not fire inside the backoff.
        .set({ failures, nextRefreshAt, webhookRefreshAt: null })
        .where(eq(schema.refresherState.id, 1))
        .run();
      this.#advanceGeneration();
    });
    console.warn('sts: manager read failed; bundle objects keep their copies, marked stale', {
      environment: this.#config.environment,
      detail,
      failures,
      retryInMs: Math.round(delay),
    });
  }

  #advanceGeneration(): number {
    const kv = this.ctx.storage.kv;
    const generation = Math.max(Date.now(), (kv.get<number>(MANAGER_GENERATION_KEY) ?? 0) + 1);
    kv.put(MANAGER_GENERATION_KEY, generation);
    return generation;
  }

  /**
   * Opens a merge window ending `delay` from now, unless one is open, a backoff deadline governs,
   * or the regular refresh comes first. Never less than 30 seconds after the last refresh.
   */
  #requestEarlyRefresh(now: number, delay: number): void {
    const state = this.#state(now);
    if (state.failures > 0 || state.webhookRefreshAt !== null) return;
    const at = Math.max(now + delay, (state.lastRefreshAt ?? 0) + WEBHOOK_MERGE_WINDOW_MS);
    if (at >= state.nextRefreshAt) return;
    this.#db
      .update(schema.refresherState)
      .set({ webhookRefreshAt: at })
      .where(eq(schema.refresherState.id, 1))
      .run();
  }

  async #pushAll(view: ManagerView): Promise<void> {
    const deadlineAt = Date.now() + BUNDLE_OBJECT_DEADLINE_MS;
    const index = viewIndexer();
    const folderContentGeneration = this.#folderContentGeneration;
    await Promise.all(
      this.#policies.forEnvironment(this.#config.environment).map(async policy => {
        // A policy that never held secrets and was never pushed to has no bundle object worth
        // waking every refresh; one that shrank to no secrets is known and still gets its
        // empty overwrite.
        if (policy.secrets.length === 0 && !this.#isKnownWorkload(policy.workload)) return;
        this.#noteKnownWorkload(policy.workload);
        const own = ownFolder(policy, view);
        // A CI policy before the first `/ci` read that succeeded: its object keeps what it has.
        if (own === null) return;
        const emptyPushedKey = `${EMPTY_BUNDLE_PUSHED_PREFIX}${policy.workload}`;
        const bundleObject = bundleObjectName(this.#config.environment, policy.workload);
        try {
          const stub = getBundleStub(this.env, this.#config, policy.workload, {
            retry: stubRetryForDeadline(deadlineAt),
          });
          const nowMs = Date.now();
          const cached = this.#cachedPush(policy, own, nowMs, folderContentGeneration);
          let touchFailed = false;
          if (cached !== undefined) {
            if (policy.secrets.length === 0) {
              if (this.ctx.storage.kv.get<string>(emptyPushedKey) === cached.policyHash) return;
            } else if (this.ctx.storage.kv.get(emptyPushedKey) !== undefined) {
              this.ctx.storage.kv.delete(emptyPushedKey);
            }
            // Recompute advisory staleness from the current clock even when secret resolution
            // is skipped: a retained last-good entry ages past the stale window without any
            // folder or policy change.
            const retainedStale = Object.values(cached.retainedSince).some(
              retainedAt => nowMs - retainedAt > STALE_AFTER_MS
            );
            try {
              const touch = await withCallScope({ deadlineAt }, async () =>
                plainRpcResult(
                  stub.touchBundleV2(
                    {
                      workload: policy.workload,
                      expectedPolicyHash: cached.policyHash,
                      expectedEtag: cached.etag,
                      generation: view.generation,
                      fetchedAt: new Date(own.fetchedAt).toISOString(),
                      stale: view.stale || own.stale || retainedStale,
                    },
                    cached.retainedSince,
                    await mintDoCapability(this.env, 'BundleDO', 'touchBundleV2', bundleObject)
                  )
                )
              );
              if (touch.status === 'ok') return;
            } catch {
              // Older bundle object or a failed touch RPC: recreate the stub (per Cloudflare's
              // DO stub contract) before falling back to the full push.
              touchFailed = true;
            }
          }
          // Any folder change, retention-sidecar change, TTL expiry, or touch miss/error falls
          // back to resolving the bundle and pushing its content in full.
          const built = await this.#bundleFor(policy, view, false, index);
          if (built === null) return;
          const bundle = built.bundle;
          if (policy.secrets.length === 0) {
            if (this.ctx.storage.kv.get<string>(emptyPushedKey) === bundle.policyHash) return;
          } else if (this.ctx.storage.kv.get(emptyPushedKey) !== undefined) {
            // A policy that grew secrets must push its empty bundle again if it later shrinks to none.
            this.ctx.storage.kv.delete(emptyPushedKey);
          }
          const pushStub = touchFailed
            ? getBundleStub(this.env, this.#config, policy.workload, {
                retry: stubRetryForDeadline(deadlineAt),
              })
            : stub;
          const pushed = await withCallScope({ deadlineAt }, async () =>
            plainRpcResult(
              pushStub.putBundleV2(
                bundle,
                built.retainedSince,
                await mintDoCapability(this.env, 'BundleDO', 'putBundleV2', bundleObject)
              )
            )
          );
          if (pushed.status === 'stored') {
            this.#setLastPushedBundle(policy.workload, {
              policyHash: bundle.policyHash,
              etag: pushed.etag,
              retainedSince: { ...built.retainedSince },
              folderRetainedSince: { ...own.retainedSince },
              folderContentGeneration,
              ownCopyId: folderCopyId(own.copy),
              sharedCopyId: folderCopyId(own.shared),
              policyId: policyObjectId(policy),
              storedAt: Date.now(),
            });
            if (policy.secrets.length === 0) {
              this.ctx.storage.kv.put(emptyPushedKey, bundle.policyHash);
            }
          }
          if (pushed.status === 'mismatch') {
            console.error('sts: bundle push addressed the wrong object', {
              workload: policy.workload,
            });
          }
        } catch (error) {
          console.warn('sts: bundle push failed; the object keeps its last copy', {
            workload: policy.workload,
            reason: errorName(error),
          });
        }
      })
    );
  }

  #invalidatePushedBundles(): void {
    this.#folderContentGeneration += 1;
    this.#lastPushedBundle.clear();
  }

  #setLastPushedBundle(workload: string, entry: PushedBundleCacheEntry): void {
    this.#lastPushedBundle.delete(workload);
    while (this.#lastPushedBundle.size >= MAX_PUSH_CACHE_ENTRIES) {
      const oldest = this.#lastPushedBundle.keys().next().value;
      if (oldest === undefined) break;
      this.#lastPushedBundle.delete(oldest);
    }
    this.#lastPushedBundle.set(workload, entry);
  }

  #cachedPush(
    policy: Policy,
    own: DatedCopy,
    nowMs: number,
    folderContentGeneration: number
  ): PushedBundleCacheEntry | undefined {
    const entry = this.#lastPushedBundle.get(policy.workload);
    if (entry === undefined) return undefined;
    if (
      nowMs - entry.storedAt > PUSH_CACHE_TTL_MS ||
      entry.folderContentGeneration !== folderContentGeneration ||
      entry.policyId !== policyObjectId(policy) ||
      entry.ownCopyId !== folderCopyId(own.copy) ||
      entry.sharedCopyId !== folderCopyId(own.shared) ||
      !sameRetainedSince(entry.folderRetainedSince, own.retainedSince)
    ) {
      this.#lastPushedBundle.delete(policy.workload);
      return undefined;
    }
    return entry;
  }

  async #fillResult(
    policy: Policy,
    view: ManagerView,
    stale: boolean
  ): Promise<VersionedFillResult> {
    const built = await this.#bundleFor(policy, view, stale);
    return built === null
      ? { status: 'unavailable' }
      : { status: 'built', bundle: built.bundle, retainedSince: built.retainedSince };
  }

  /**
   * The built bundle plus its per-secret-name retention stamps for the bundle object's
   * sidecar. Null for a CI policy while no `/ci` copy exists.
   */
  async #bundleFor(
    policy: Policy,
    view: ManagerView,
    stale: boolean,
    index?: (copy: FolderCopy) => FolderIndex
  ): Promise<{ bundle: VersionedWorkloadBundle; retainedSince: RetainedSinceMap } | null> {
    const own = ownFolder(policy, view);
    if (own === null) return null;
    const { secrets, missing, retainedSince } = resolveWorkloadSecrets(
      bundleFolder(policy).path,
      policy.secrets,
      own.copy,
      own.shared,
      policy.aliases,
      policy.localOnlySecrets,
      index,
      policy.sharedFolder,
      own.retainedSince
    );
    const untaggedHash = await this.#policies.workloadHash(
      this.#config.environment,
      policy.workload
    );
    const grouped = Object.values(secrets).some(secret => secret.source === 'group');
    // A secret served as a retained last-good copy past the stale window makes the built
    // bundle stale (advisory only: the value still serves), however fresh this read is.
    const nowMs = Date.now();
    const retainedStale = Object.values(retainedSince).some(
      retainedAt => nowMs - retainedAt > STALE_AFTER_MS
    );
    return {
      bundle: {
        workload: policy.workload,
        secrets,
        missing,
        fetchedAt: new Date(own.fetchedAt).toISOString(),
        generation: view.generation,
        policyHash: grouped ? taggedGroupBundlePolicyHash(policy, untaggedHash) : untaggedHash,
        stale: stale || view.stale || own.stale || retainedStale,
      },
      retainedSince,
    };
  }

  #policyAliases(hash: string | undefined): string[] | null {
    const baseline = PolicyAliasesSchema.safeParse(this.ctx.storage.kv.get(POLICY_ALIASES_KEY));
    return baseline.success && baseline.data.hash === hash ? baseline.data.aliases : null;
  }

  async #applyPolicyChange(earlyRefreshFrom?: number): Promise<void> {
    const hash = await this.#policies.hash(this.#config.environment);
    const state = this.#db
      .select()
      .from(schema.policyState)
      .where(eq(schema.policyState.id, 1))
      .get();
    const previousAliases = this.#policyAliases(state?.hash);
    if (state?.hash === hash && previousAliases !== null) {
      this.#policyReconciledHash = hash;
      return;
    }

    const previous: PolicySnapshotEntry[] = state ? PolicySnapshotSchema.parse(state.snapshot) : [];
    const current = this.#policies.snapshot(this.#config.environment);
    const aliases = this.#policies.aliasApprovals(this.#config.environment);
    const append = await this.#audit.prepareAppend(this.#stream, [
      policyChangedEvent({
        environment: this.#config.environment,
        policyHash: hash,
        previousPolicyHash: state?.hash ?? null,
        previous,
        current,
        previousAliases,
        currentAliases: aliases,
        attribution: this.#config.buildAttribution,
      }),
    ]);
    this.ctx.storage.transactionSync(() => {
      const row = this.#db
        .select({ hash: schema.policyState.hash })
        .from(schema.policyState)
        .where(eq(schema.policyState.id, 1))
        .get();
      if (row?.hash === hash && this.#policyAliases(hash) !== null) return;
      append();
      this.#db
        .insert(schema.policyState)
        .values({ id: 1, hash, snapshot: current })
        .onConflictDoUpdate({ target: schema.policyState.id, set: { hash, snapshot: current } })
        .run();
      this.ctx.storage.kv.put(POLICY_ALIASES_KEY, { hash, aliases });
      if (earlyRefreshFrom !== undefined) {
        this.#requestEarlyRefresh(earlyRefreshFrom, POLICY_CHANGE_REFRESH_DELAY_MS);
      }
    });
    this.#policyReconciledHash = hash;
  }

  async #storedFolders(): Promise<Map<schema.SnapshotFolder, StoredFolder>> {
    const kv = this.ctx.storage.kv;
    // Capture SQL and KV before decryption yields to a concurrent refresh. Metadata is narrow
    // so warm cache hits never materialize sealed ciphertext blobs.
    const rows = this.#db
      .select({
        folder: schema.managerFolder.folder,
        etag: schema.managerFolder.etag,
        fetchedAt: schema.managerFolder.fetchedAt,
        iv: schema.managerFolder.iv,
      })
      .from(schema.managerFolder)
      .all()
      .map(row => ({
        ...row,
        sidecar: snapshots.readSidecar(kv, row.folder),
        retainedSince: snapshots.readRetainedSince(kv, row.folder),
      }));
    const folders = new Map<schema.SnapshotFolder, StoredFolder>();
    if (rows.length === 0) return folders;

    const sharedRow = rows.find(row => row.folder === SHARED_SECRET_FOLDER_PATH);
    const sharedPair = rows.find(
      row =>
        row.folder === schema.CI_SHARED_SNAPSHOT &&
        sharedRow !== undefined &&
        row.fetchedAt === sharedRow.fetchedAt &&
        row.iv === sharedRow.iv &&
        snapshots.sameSidecar(row.sidecar, sharedRow.sidecar)
    );
    const missedRows = rows.filter(row => {
      if (row === sharedPair) return false;
      const cached = this.#cachedFolders.get(row.folder);
      if (
        cached !== undefined &&
        cached.iv === row.iv &&
        cached.sidecarIv === (row.sidecar?.iv ?? null) &&
        cached.etag === row.etag &&
        cached.fetchedAt === row.fetchedAt
      ) {
        folders.set(row.folder, {
          etag: row.etag,
          fetchedAt: row.fetchedAt,
          copy: cached.copy,
          retainedSince: row.retainedSince,
        });
        return false;
      }
      return true;
    });
    // Read ciphertext only for misses, still synchronously with the metadata and KV capture.
    const misses: Array<(typeof missedRows)[number] & { ciphertext: string }> = [];
    if (missedRows.length > 0) {
      const ciphertexts = new Map(
        this.#db
          .select({
            folder: schema.managerFolder.folder,
            ciphertext: schema.managerFolder.ciphertext,
          })
          .from(schema.managerFolder)
          .where(
            inArray(
              schema.managerFolder.folder,
              missedRows.map(row => row.folder)
            )
          )
          .all()
          .map(row => [row.folder, row.ciphertext] as const)
      );
      for (const row of missedRows) {
        const ciphertext = ciphertexts.get(row.folder);
        if (ciphertext !== undefined) misses.push({ ...row, ciphertext });
      }
    }
    const inlineSources: {
      folder: schema.SnapshotFolder;
      iv: string;
      etag: string | null;
      fetchedAt: number;
      copy: FolderCopy;
    }[] = [];
    if (misses.length > 0) {
      const cacheGeneration = this.#folderCacheGeneration;
      const key = await this.#snapshotKey();
      const cryptoKey = await this.#snapshotCryptoKey(key);
      const openedMisses = await Promise.all(
        misses.map(async row => ({
          row,
          opened: await snapshots.openCopy(key, row, row.sidecar, cryptoKey),
        }))
      );
      for (const { row, opened } of openedMisses) {
        folders.set(row.folder, {
          etag: row.etag,
          fetchedAt: row.fetchedAt,
          copy: opened?.copy ?? null,
          retainedSince: row.retainedSince,
        });
        if (this.#folderCacheGeneration === cacheGeneration) {
          if (opened !== null && !opened.inline) {
            this.#cachedFolders.set(row.folder, {
              iv: row.iv,
              sidecarIv: row.sidecar?.iv ?? null,
              etag: row.etag,
              fetchedAt: row.fetchedAt,
              copy: opened.copy,
            });
          } else {
            this.#cachedFolders.delete(row.folder);
          }
        }
        if (opened?.inline) {
          inlineSources.push({
            folder: row.folder,
            iv: row.iv,
            etag: row.etag,
            fetchedAt: row.fetchedAt,
            copy: opened.copy,
          });
          if (row.folder === sharedRow?.folder && sharedPair !== undefined) {
            inlineSources.push({
              folder: sharedPair.folder,
              iv: sharedPair.iv,
              etag: sharedPair.etag,
              fetchedAt: sharedPair.fetchedAt,
              copy: opened.copy,
            });
          }
        }
      }
    }
    if (inlineSources.length > 0) {
      const key = await this.#snapshotKey();
      const cryptoKey = await this.#snapshotCryptoKey(key);
      const inline = await Promise.all(
        inlineSources.map(async source => ({
          ...source,
          sealed: await snapshots.sealCopy(key, source.copy, cryptoKey),
        }))
      );
      this.#normalizeInlineSnapshots(inline);
    }

    // Reuse the current decrypted copy, including for a coherent pre-upgrade CI generation.
    const shared = folders.get(SHARED_SECRET_FOLDER_PATH);
    if (shared !== undefined && !folders.has(schema.CI_SHARED_SNAPSHOT)) {
      folders.set(schema.CI_SHARED_SNAPSHOT, shared);
    }
    return folders;
  }

  #normalizeInlineSnapshots(
    inline: {
      folder: schema.SnapshotFolder;
      iv: string;
      etag: string | null;
      fetchedAt: number;
      copy: FolderCopy;
      sealed: snapshots.SealedCopy;
    }[]
  ): void {
    // Normalize deployed inline snapshots even if the manager is down. A refresh that won
    // while decryption was in flight owns the slot; never overwrite its newer ciphertext.
    let normalized = false;
    this.ctx.storage.transactionSync(() => {
      for (const { folder, iv, etag, fetchedAt, copy, sealed } of inline) {
        const updated = this.ctx.storage.sql
          .exec(
            'UPDATE manager_folder SET iv = ?, ciphertext = ? WHERE folder = ? AND iv = ? RETURNING folder',
            sealed.canonical.iv,
            sealed.canonical.ciphertext,
            folder,
            iv
          )
          .toArray();
        if (updated.length > 0) {
          snapshots.writeSidecar(this.ctx.storage.kv, folder, sealed.sidecar);
          this.#folderCacheGeneration += 1;
          this.#cachedFolders.set(folder, {
            iv: sealed.canonical.iv,
            sidecarIv: sealed.sidecar.iv,
            etag,
            fetchedAt,
            copy,
          });
          normalized = true;
        } else if (this.#cachedFolders.get(folder)?.iv === iv) {
          this.#folderCacheGeneration += 1;
          this.#cachedFolders.delete(folder);
          normalized = true;
        }
      }
      if (normalized) this.#invalidatePushedBundles();
    });
  }

  /**
   * The last successful read of `/workloads` and `/shared`, or null without one, plus the last `/ci`
   * copy where a policy here reads it.
   */
  async #storedView(
    includeCi: boolean = this.#managerFolders().includes('/ci')
  ): Promise<ManagerView | null> {
    const generation = this.ctx.storage.kv.get<number>(MANAGER_GENERATION_KEY) ?? 0;
    // Capture refresh status with the generation and folder rows, before decryption yields.
    const state = this.#state(Date.now());
    const stored = await this.#storedFolders();
    const workloads = stored.get('/workloads');
    const shared = stored.get(SHARED_SECRET_FOLDER_PATH);
    if (!workloads?.copy || !shared?.copy) return null;
    const ci = includeCi ? storedCi(stored, state.ciFailedAt !== null) : null;
    return {
      workloads: workloads.copy,
      shared: shared.copy,
      fetchedAt: Math.min(workloads.fetchedAt, shared.fetchedAt),
      generation,
      stale: state.failures > 0,
      retainedSince: { ...workloads.retainedSince, ...shared.retainedSince },
      ci,
    };
  }

  /** The imported form of the raw seal key, cached against that raw key text. */
  async #snapshotCryptoKey(raw: string): Promise<CryptoKey> {
    if (this.#sealCryptoKey?.raw === raw) return this.#sealCryptoKey.key;
    const key = await importSealKey(raw);
    this.#sealCryptoKey = { raw, key };
    return key;
  }

  #snapshotKey(): Promise<string> {
    if (this.#sealKey === null) {
      const pending = loadOrCreateKey({
        storage: this.ctx.storage,
        name: SEAL_KEY_NAME,
        schema: z.string().min(1),
        create: createEncryptionKey,
      });
      this.#sealKey = pending;
      pending.catch(() => {
        if (this.#sealKey === pending) this.#sealKey = null;
      });
    }
    return this.#sealKey;
  }

  /**
   * The webhook secret stays in a SQL row, written once: the break-glass owner copies it from Data
   * Studio, which reads SQL data only (README). Its single insert is the one statement that binds
   * it; traces are off (wrangler.jsonc), and a leaked copy could only trigger early refreshes.
   */
  #webhookSecretValue(): string {
    this.#webhookInitialized = true;
    const existing = this.#db
      .select()
      .from(schema.webhookKey)
      .where(eq(schema.webhookKey.id, 1))
      .get();
    if (existing !== undefined) return existing.key;
    const key = createEncryptionKey();
    this.#db.insert(schema.webhookKey).values({ id: 1, key, createdAt: Date.now() }).run();
    return key;
  }

  /** The schedule row; a new object's first refresh is due at once. */
  #state(now: number): RefresherState {
    const row = this.#db
      .select()
      .from(schema.refresherState)
      .where(eq(schema.refresherState.id, 1))
      .get();
    if (row !== undefined) return row;
    const initial: RefresherState = {
      id: 1,
      nextRefreshAt: now,
      failures: 0,
      webhookRefreshAt: null,
      lastRefreshAt: null,
      ciFailedAt: null,
    };
    this.#db.insert(schema.refresherState).values(initial).run();
    return initial;
  }

  /** Sets the alarm to the earliest of the refresh and the audit work, unless it is already earlier. */
  async #scheduleAlarm(now: number, relayFailed: boolean): Promise<void> {
    const auditAt = this.#audit.nextAlarmAt(now, relayFailed);
    const due = dueAt(this.#state(now));
    const target = auditAt === null ? due : Math.min(due, auditAt);
    await scheduleAlarmAt(this.ctx.storage, Math.max(target, now));
  }
}
