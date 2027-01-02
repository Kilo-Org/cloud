/* eslint-disable max-lines -- the index plan, catalog publish, and clear-retry fences share one serialized run queue */
/**
 * One owner that keeps the phone's own search index equal to the documents the
 * app already holds.
 *
 * It is event-driven: `attach()` subscribes to the react-query cache, coalesces
 * a burst of cache writes behind a trailing debounce, and each run re-plans
 * from the cache. Nothing here fetches — `collect` reads what the app already
 * has — so an index refresh never starts network work.
 *
 * The shape follows `ActiveSessionsLiveSync`: `attach()` takes the
 * subscription and returns the detach, and every run is serialized so two runs
 * never race the native ledger.
 */
import { type QueryCacheNotifyEvent, type QueryClient } from '@tanstack/react-query';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { isSystemSearchAvailable } from '@/lib/native-system-search';
import { subscribeRecentPrsChanges } from '@/lib/pr-review/recent-prs';
import {
  DeniedFindingsSources,
  isSystemSearchQueryKey,
  type SessionCatalogEntry,
  type SystemSearchCollection,
} from '@/lib/system-search-collect';
import {
  documentsContainClosedOrganization,
  organizationIdsOfDocuments,
  planRemovesClosedOrganizationDocument,
  planSystemSearchUpdate,
  type SystemSearchDocument,
  systemSearchSourceKeysOfId,
} from '@/lib/system-search-entries';

/** How long a burst of cache writes coalesces before one sync runs. */
const SYSTEM_SEARCH_SYNC_COALESCE_MS = 750;

/**
 * The longest a burst may postpone a sync. A sustained stream of cache writes
 * faster than the coalesce window — the streaming transcript writing to the
 * same client through a long turn — would otherwise re-arm the trailing timer
 * forever and leave the index stale until the stream stopped.
 */
const SYSTEM_SEARCH_SYNC_MAX_WAIT_MS = 5000;

/**
 * How long a scheduled run may trust the last session catalog it published.
 * The native store is the source of truth for what is visible, so a bounded
 * window keeps external clears and account-side drift self-healing even when
 * no explicit `syncNow()` arrives.
 */
const SYSTEM_SEARCH_SESSION_CATALOG_TTL_MS = 5 * 60 * 1000;

type KnownCatalogOrganizations = {
  epoch: number;
  organizations: Set<string>;
};

/** The index delta one sync applies, in the shape the native bridge takes. */
export type SystemSearchIndexUpdate = {
  add: SystemSearchDocument[];
  remove: string[];
};

/**
 * The result of handing the entity catalog to the device: whether it stored a
 * different list, or `refused` when the caller's gate kept the write from
 * reaching the device at all. A refusal is not an unchanged catalog, so the
 * sync must keep any pending clear retryable until the device accepts it.
 */
export type SessionCatalogPublishResult = boolean | 'refused';

export type SystemSearchSyncDeps = {
  queryClient: QueryClient;
  collect: () => Promise<SystemSearchCollection>;
  fingerprints: () => Promise<Record<string, string>>;
  apply: (update: SystemSearchIndexUpdate) => Promise<void>;
  /**
   * Publishes the App Intents entity catalog this run collected, returning
   * whether the device stored a different list. Optional: a binary without the
   * catalog passes nothing and every run behaves as it did before. It rides
   * this one sync rather than a second subscription because it is the same
   * cache, the same collection and the same account fence.
   */
  applySessions?: (
    sessions: readonly SessionCatalogEntry[]
  ) => Promise<SessionCatalogPublishResult>;
  report: (error: unknown) => void;
  isEnabled: () => boolean;
  /**
   * Waits for any tracked device-wide clear to settle before a write. Optional
   * for callers whose barriers live in their own dependencies.
   */
  waitForDeviceClears?: () => Promise<void>;
  /**
   * Whether the OS index itself may be read or written on this run. Optional:
   * defaults to enabled. The App Intents catalog is independent of it, because
   * the native catalog store enforces the lock itself.
   */
  isIndexEnabled?: () => boolean;
  /**
   * Loads the organization ids observed earlier whose titles may still be in
   * the device catalog, so a relaunch keeps the evidence after the cached
   * session and finding queries are gone. Optional: absent starts from no
   * stored evidence.
   */
  loadKnownCatalogOrganizations?: () => Promise<readonly string[]>;
  /**
   * Persists the organization ids whose titles may still be in the device
   * catalog. Optional: absent keeps the evidence in memory for this process.
   */
  saveKnownCatalogOrganizations?: (organizationIds: readonly string[]) => Promise<void>;
};

export type SystemSearchSyncResult = 'applied' | 'skipped' | 'failed';

/**
 * The production gate: a dev client built before the native module shipped has
 * no system search at all, and an in-flight sign-out teardown must never
 * re-index the account it is clearing.
 */
export function isSystemSearchSyncEnabled(): boolean {
  return isSystemSearchAvailable && !isSignOutActive();
}

/** Whether two ordered session catalogs publish the same id/title pairs. */
function sameSessionCatalog(
  left: readonly SessionCatalogEntry[],
  right: readonly SessionCatalogEntry[]
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    const entry = left[index];
    const other = right[index];
    if (entry === undefined || other === undefined) {
      return false;
    }
    if (entry.id !== other.id || entry.title !== other.title) {
      return false;
    }
  }
  return true;
}

/** A defensive copy of the pairs, so the cached snapshot cannot be mutated. */
function copySessionCatalog(entries: readonly SessionCatalogEntry[]): SessionCatalogEntry[] {
  return entries.map(entry => ({ id: entry.id, title: entry.title }));
}

/**
 * The indexed ledger in the plan's document shape. Only `id` and `fingerprint`
 * are compared, so the content fields and the route are empty here on purpose.
 */
function indexedDocuments(fingerprints: Record<string, string>): SystemSearchDocument[] {
  return Object.entries(fingerprints).map(([id, fingerprint]) => ({
    id,
    title: '',
    description: '',
    keywords: [],
    route: '',
    fingerprint,
  }));
}

/**
 * Whether a cache event can change the documents the search index reads. Only
 * state-changing events on the families the collector reads are relevant:
 * observer bookkeeping and fetch/refetch lifecycle actions never change the
 * collected documents on their own.
 */
function isRelevantSystemSearchCacheEvent(event: QueryCacheNotifyEvent): boolean {
  if (!isSystemSearchQueryKey(event.query.queryKey as readonly unknown[])) {
    return false;
  }
  if (event.type === 'added') {
    return event.query.state.data !== undefined;
  }
  if (event.type === 'removed') {
    return true;
  }
  if (event.type === 'updated') {
    const { action } = event;
    return action.type === 'success' || action.type === 'error' || action.type === 'setState';
  }
  return false;
}

export class SystemSearchIndexSync {
  private readonly deps: SystemSearchSyncDeps;
  private detachCacheSubscription: (() => void) | null = null;
  private detachRecentPrsSubscription: (() => void) | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private debounceWindowStartedAt: number | null = null;
  private runQueue: Promise<void> | null = null;
  private collectionVersion = 0;
  private lastSyncedVersion = -1;
  private readonly deniedFindingsSources = new DeniedFindingsSources();
  /**
   * The last catalog published successfully, bounded to one snapshot for the
   * auth epoch in which it was published and expiring after a fixed TTL.
   */
  private sessionCatalogCache: {
    epoch: number;
    expiresAt: number;
    entries: readonly SessionCatalogEntry[];
  } | null = null;
  /**
   * The auth epoch for which a run decided the native catalog must be empty,
   * when that clear has not been accepted yet. The index ledger advances in
   * the same run, so later runs may no longer carry the removed entries or any
   * settled sessions read; this keeps the clear retryable until it lands.
   */
  private pendingEmptyCatalogClearEpoch: number | null = null;
  /**
   * The organization ids observed in this auth epoch whose titles may still be
   * in the device catalog. Kept across detach so re-attaching to an account
   * that lost an organization still has evidence to clear the catalog.
   */
  private knownCatalogOrganizations: KnownCatalogOrganizations | null = null;
  /**
   * The auth epoch whose durable organization evidence was loaded
   * successfully. A failed load leaves this unset so a later run retries the
   * load instead of overwriting stored evidence with a partial set.
   */
  private knownCatalogOrganizationsHydratedEpoch: number | null = null;
  /**
   * The organization ids last loaded from or written to durable evidence for
   * the current auth epoch. Repeated syncs with the same set skip the
   * encrypted storage write.
   */
  private knownCatalogOrganizationsStored: KnownCatalogOrganizations | null = null;

  constructor(deps: SystemSearchSyncDeps) {
    // Copy the inputs so a caller cannot retarget this owner by changing them.
    this.deps = { ...deps };
  }

  /** Takes the cache subscription and returns the one detach for this owner. */
  attach(): () => void {
    if (this.detachCacheSubscription !== null) {
      throw new Error('SystemSearchIndexSync already attached');
    }
    // The sync reads the cache itself, so event payloads are never needed: a
    // relevant data change only marks the collection dirty and re-arms the
    // debounce, while unrelated cache traffic is ignored entirely.
    this.detachCacheSubscription = this.deps.queryClient.getQueryCache().subscribe(event => {
      this.deniedFindingsSources.record(event);
      if (!isRelevantSystemSearchCacheEvent(event)) {
        return;
      }
      this.markCollectionDirty();
    });
    this.detachRecentPrsSubscription = subscribeRecentPrsChanges(() => {
      this.markCollectionDirty();
    });
    return () => {
      this.detach();
    };
  }

  detach(): void {
    this.detachCacheSubscription?.();
    this.detachCacheSubscription = null;
    this.detachRecentPrsSubscription?.();
    this.detachRecentPrsSubscription = null;
    this.debounceWindowStartedAt = null;
    this.lastSyncedVersion = -1;
    this.sessionCatalogCache = null;
    this.deniedFindingsSources.clear();
    this.clearDebounce();
  }

  /**
   * One sync: gate, collect, diff against the indexed ledger, apply.
   *
   * `applied` when a native call accepted a change — the index delta or the
   * entity catalog; `skipped` when the sync is disabled, there was nothing to
   * change, or the run's account transitioned while it was collecting, and
   * then no further native call is made; `failed` after a single report, with
   * the ledger left untouched so the next trigger re-plans the same delta.
   * Never rejects.
   */
  syncNow(): Promise<SystemSearchSyncResult> {
    return this.enqueueSync(false);
  }

  /**
   * The foreground-resume entry point: runs only when the cache has changed
   * since the last successful sync, and lets a scheduled run reuse a fresh
   * session catalog it already published. An explicit `syncNow()` still forces
   * the work for unlock and catalog republishing.
   */
  syncOnResume(): Promise<SystemSearchSyncResult> {
    return this.enqueueSync(true);
  }

  private markCollectionDirty(): void {
    this.collectionVersion += 1;
    this.schedule();
  }

  private async enqueueSync(scheduled: boolean): Promise<SystemSearchSyncResult> {
    const previous = this.runQueue;
    let result: SystemSearchSyncResult = 'skipped';
    const run = (async () => {
      // At most one sync at a time: a run never overlaps its predecessor.
      if (previous !== null) {
        await previous;
      }
      // A scheduled run only exists to pick up a change it has not seen yet.
      // An explicit `syncNow()` always runs so retries and catalog
      // republishing keep working even when the cache version is unchanged.
      if (scheduled && this.collectionVersion === this.lastSyncedVersion) {
        return;
      }
      const version = this.collectionVersion;
      const outcome = await this.performSync(scheduled);
      if (outcome.synced) {
        this.lastSyncedVersion = version;
      }
      result = outcome.result;
    })();
    this.runQueue = run;
    await run;
    return result;
  }

  /** Resolves when every sync scheduled so far has settled. */
  async getRunQueue(): Promise<void> {
    const queue = this.runQueue;
    if (queue !== null) {
      await queue;
    }
  }

  private schedule(): void {
    if (this.detachCacheSubscription === null) {
      return;
    }
    const now = Date.now();
    const windowStartedAt = this.debounceWindowStartedAt ?? now;
    const waited = now - windowStartedAt;
    // A burst cannot postpone the sync past the maximum wait: once the window
    // is older than it, run now and start a fresh window rather than re-arm.
    if (waited >= SYSTEM_SEARCH_SYNC_MAX_WAIT_MS) {
      this.clearDebounce();
      this.debounceWindowStartedAt = now;
      void this.enqueueSync(true);
      return;
    }
    // Trailing debounce: a burst re-arms the same timer and runs once, but the
    // timer never reaches past the maximum-wait deadline.
    this.debounceWindowStartedAt = windowStartedAt;
    this.clearDebounce();
    this.debounceTimer = setTimeout(
      () => {
        this.debounceTimer = null;
        this.debounceWindowStartedAt = null;
        void this.enqueueSync(true);
      },
      Math.min(SYSTEM_SEARCH_SYNC_COALESCE_MS, SYSTEM_SEARCH_SYNC_MAX_WAIT_MS - waited)
    );
  }

  private clearDebounce(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private async applyIndexPlan(
    plan: NonNullable<ReturnType<typeof planSystemSearchUpdate>>,
    epoch: number,
    isIndexEnabled: () => boolean
  ): Promise<'applied' | 'withheld' | 'stale'> {
    // Read again synchronously, with no await in between, so a lock or an
    // App Lock enable during the collect or ledger read cannot write the
    // stale plan back after the index was cleared.
    if (!isIndexEnabled()) {
      return 'withheld';
    }
    await this.deps.waitForDeviceClears?.();
    if (!isCurrentAuthEpoch(epoch) || !this.deps.isEnabled()) {
      if (!isCurrentAuthEpoch(epoch)) {
        this.sessionCatalogCache = null;
        this.deniedFindingsSources.prune(currentAuthEpoch());
      }
      return 'stale';
    }
    if (!isIndexEnabled()) {
      return 'withheld';
    }
    await this.deps.apply({ add: plan.add, remove: plan.remove });
    return 'applied';
  }

  private async publishSessionCatalog({
    applySessions,
    catalog,
    epoch,
    scheduled,
  }: {
    applySessions: NonNullable<SystemSearchSyncDeps['applySessions']>;
    catalog: readonly SessionCatalogEntry[];
    epoch: number;
    scheduled: boolean;
  }): Promise<'published' | 'unchanged' | 'refused' | 'stale'> {
    // The index write awaited, so the fences are read once more for the second
    // write: the catalog is account-scoped for the same reason.
    if (!isCurrentAuthEpoch(epoch) || !this.deps.isEnabled()) {
      if (!isCurrentAuthEpoch(epoch)) {
        this.sessionCatalogCache = null;
        this.deniedFindingsSources.prune(currentAuthEpoch());
      }
      return 'stale';
    }
    const cached = this.sessionCatalogCache;
    const canSkipCatalog =
      scheduled &&
      cached?.epoch === epoch &&
      Date.now() < cached.expiresAt &&
      sameSessionCatalog(cached.entries, catalog);
    if (canSkipCatalog) {
      return 'unchanged';
    }
    // A device-wide clear can still be in flight even when the OS index plan
    // was skipped, so every catalog write waits for the same barrier the
    // ledger read does.
    await this.deps.waitForDeviceClears?.();
    if (!isCurrentAuthEpoch(epoch) || !this.deps.isEnabled()) {
      if (!isCurrentAuthEpoch(epoch)) {
        this.sessionCatalogCache = null;
        this.deniedFindingsSources.prune(currentAuthEpoch());
      }
      return 'stale';
    }
    let published: SessionCatalogPublishResult = false;
    try {
      published = await applySessions(catalog);
    } catch (error) {
      // A failed publish may have left the device with a partial or unknown
      // catalog, so the next scheduled run must try again.
      this.sessionCatalogCache = null;
      throw error;
    }
    if (published === 'refused') {
      // The gate kept the write from reaching the device, so this is neither a
      // failure nor an accepted catalog. Leave any pending clear in place and
      // do not cache the list as published.
      this.sessionCatalogCache = null;
      return 'refused';
    }
    this.pendingEmptyCatalogClearEpoch = null;
    this.sessionCatalogCache = {
      epoch,
      expiresAt: Date.now() + SYSTEM_SEARCH_SESSION_CATALOG_TTL_MS,
      entries: copySessionCatalog(catalog),
    };
    return published ? 'published' : 'unchanged';
  }

  private async hydrateKnownCatalogOrganizations(epoch: number): Promise<void> {
    if (
      this.knownCatalogOrganizations?.epoch === epoch &&
      this.knownCatalogOrganizationsHydratedEpoch === epoch
    ) {
      return;
    }
    const load = this.deps.loadKnownCatalogOrganizations;
    if (load === undefined) {
      this.knownCatalogOrganizationsHydratedEpoch = epoch;
      return;
    }
    let stored: readonly string[] = [];
    try {
      stored = await load();
    } catch {
      return;
    }
    if (!isCurrentAuthEpoch(epoch)) {
      return;
    }
    const storedOrganizations = new Set(stored);
    const organizations =
      this.knownCatalogOrganizations?.epoch === epoch
        ? new Set(this.knownCatalogOrganizations.organizations)
        : new Set<string>();
    for (const organizationId of storedOrganizations) {
      organizations.add(organizationId);
    }
    this.knownCatalogOrganizations = { epoch, organizations };
    this.knownCatalogOrganizationsHydratedEpoch = epoch;
    this.knownCatalogOrganizationsStored = { epoch, organizations: storedOrganizations };
  }

  private async rememberKnownCatalogOrganizations(
    epoch: number,
    known: KnownCatalogOrganizations | null
  ): Promise<void> {
    if (known === null || known.epoch !== epoch || !isCurrentAuthEpoch(epoch)) {
      return;
    }
    this.knownCatalogOrganizations = known;
    const save = this.deps.saveKnownCatalogOrganizations;
    if (save === undefined) {
      return;
    }
    if (
      this.deps.loadKnownCatalogOrganizations !== undefined &&
      this.knownCatalogOrganizationsHydratedEpoch !== epoch
    ) {
      // Loading the stored evidence failed, so saving this run's partial set
      // would overwrite evidence a later run could still merge.
      return;
    }
    const stored = this.knownCatalogOrganizationsStored;
    if (
      stored?.epoch === epoch &&
      stored.organizations.size === known.organizations.size &&
      [...known.organizations].every(organizationId => stored.organizations.has(organizationId))
    ) {
      return;
    }
    try {
      await save([...known.organizations]);
      this.knownCatalogOrganizationsStored = {
        epoch,
        organizations: new Set(known.organizations),
      };
    } catch {
      // The in-memory evidence stays authoritative when the mirror cannot be
      // written; the next run retries the catalog work either way.
    }
  }

  private async performSync(
    scheduled: boolean
  ): Promise<{ result: SystemSearchSyncResult; synced: boolean }> {
    try {
      // The run's own fence, captured before its first await: a sign-out or a
      // newer sign-in moves the auth epoch, and the re-read before the write
      // then refuses this run's documents. The gate is inside the try so a
      // dependency that throws resolves to `failed` instead of rejecting
      // `syncNow` at its fire-and-forget call sites (the coalescing timer and
      // the mount).
      const epoch = currentAuthEpoch();
      if (this.sessionCatalogCache !== null && this.sessionCatalogCache.epoch !== epoch) {
        this.sessionCatalogCache = null;
      }
      if (
        this.pendingEmptyCatalogClearEpoch !== null &&
        this.pendingEmptyCatalogClearEpoch !== epoch
      ) {
        this.pendingEmptyCatalogClearEpoch = null;
      }
      if (
        this.knownCatalogOrganizations !== null &&
        this.knownCatalogOrganizations.epoch !== epoch
      ) {
        this.knownCatalogOrganizations = null;
      }
      if (
        this.knownCatalogOrganizationsHydratedEpoch !== null &&
        this.knownCatalogOrganizationsHydratedEpoch !== epoch
      ) {
        this.knownCatalogOrganizationsHydratedEpoch = null;
      }
      if (
        this.knownCatalogOrganizationsStored !== null &&
        this.knownCatalogOrganizationsStored.epoch !== epoch
      ) {
        this.knownCatalogOrganizationsStored = null;
      }
      this.deniedFindingsSources.prune(epoch);
      if (!this.deps.isEnabled()) {
        return { result: 'skipped', synced: false };
      }
      const deniedSnapshot = this.deniedFindingsSources.snapshot(epoch);
      const withVisibleDocuments = (collection: SystemSearchCollection): SystemSearchCollection => {
        const observedSources = new Set(collection.observedSources);
        for (const source of deniedSnapshot) {
          observedSources.add(source);
        }
        const documents =
          deniedSnapshot.size === 0
            ? collection.documents
            : collection.documents.filter(
                document =>
                  !systemSearchSourceKeysOfId(document.id).some(source =>
                    deniedSnapshot.has(source)
                  )
              );
        return { ...collection, documents, observedSources };
      };
      const applySessions = this.deps.applySessions;
      const isIndexEnabled = (): boolean => this.deps.isIndexEnabled?.() ?? true;
      const indexEnabledAtStart = isIndexEnabled();
      if (!indexEnabledAtStart && applySessions === undefined) {
        return { result: 'skipped', synced: false };
      }
      const knownOrganizationsHydration = this.hydrateKnownCatalogOrganizations(epoch);
      const { documents, plan, indexed } = await (async (): Promise<{
        documents: Awaited<ReturnType<SystemSearchSyncDeps['collect']>>;
        plan: ReturnType<typeof planSystemSearchUpdate> | null;
        indexed: SystemSearchDocument[];
      }> => {
        try {
          if (!indexEnabledAtStart) {
            return {
              documents: withVisibleDocuments(await this.deps.collect()),
              plan: null,
              indexed: [],
            };
          }
          // Document collection and the native ledger read are independent, so
          // start both before awaiting either to avoid stacking their latencies.
          const [collected, fingerprints] = await Promise.all([
            this.deps.collect(),
            this.deps.fingerprints(),
          ]);
          const collectedDocuments = withVisibleDocuments(collected);
          const indexedDocumentsSnapshot = indexedDocuments(fingerprints);
          return {
            documents: collectedDocuments,
            indexed: indexedDocumentsSnapshot,
            plan: planSystemSearchUpdate({
              indexed: indexedDocumentsSnapshot,
              documents: collectedDocuments.documents,
              observedSources: collectedDocuments.observedSources,
              accessibleOrganizations: collectedDocuments.accessibleOrganizations,
            }),
          };
        } finally {
          // A failed collect must not leave a slow load running after this run
          // returns, where it could merge stale evidence into a later run's state.
          await knownOrganizationsHydration;
        }
      })();
      const planIsEmpty = plan === null || (plan.add.length === 0 && plan.remove.length === 0);
      // Both fences are read again after the awaits and immediately before the
      // write, with no await in between. The collects above can outlive a
      // sign-out, whose teardown fires the native clear: writing this run's
      // documents then would put the outgoing account's entries back into the
      // index after it was wiped. The flag covers the teardown window (where
      // the epoch has not moved yet); the epoch covers a sign-out that finished
      // or an account switch that landed during the collects, whose own clear
      // must not be undone by this run's now-stale plan either.
      if (!isCurrentAuthEpoch(epoch) || !this.deps.isEnabled()) {
        if (!isCurrentAuthEpoch(epoch)) {
          this.sessionCatalogCache = null;
          this.deniedFindingsSources.prune(currentAuthEpoch());
        }
        return { result: 'skipped', synced: false };
      }
      // A run with no index delta still has work when the catalog may have
      // drifted: the privacy lock clears it while it leaves the index and its
      // ledger alone, so the next run has to re-publish an unchanged plan.
      if (planIsEmpty && applySessions === undefined) {
        return { result: 'skipped', synced: true };
      }
      let changed = false;
      let indexWithheld = false;
      if (plan !== null && !planIsEmpty) {
        const indexOutcome = await this.applyIndexPlan(plan, epoch, isIndexEnabled);
        if (indexOutcome === 'stale') {
          return { result: 'skipped', synced: false };
        }
        indexWithheld = indexOutcome === 'withheld';
        changed = indexOutcome === 'applied';
      }
      // A null catalog means no sessions read settled in this run's cache (a
      // cold launch, or the list entry a rename dropped while it refetches).
      // The device keeps the titles it already stored: replacing them with the
      // none this run saw would break every saved shortcut that names one.
      // The exception is any evidence the account lost an organization: an
      // indexed removal from a closed scope, a cached document still naming
      // one, or an organization observed earlier in this auth epoch that the
      // settled membership list no longer names.
      const knownOrganizations = this.knownCatalogOrganizations?.organizations;
      const accessibleOrganizations = documents.accessibleOrganizations;
      const revokedKnownOrganization =
        knownOrganizations !== undefined &&
        accessibleOrganizations !== null &&
        [...knownOrganizations].some(
          organizationId => !accessibleOrganizations.has(organizationId)
        );
      const closedOrganizationRemoved =
        plan !== null &&
        documents.sessions === null &&
        planRemovesClosedOrganizationDocument({
          indexed,
          remove: plan.remove,
          accessibleOrganizations,
        });
      const closedOrganizationInDocuments =
        documents.sessions === null &&
        documentsContainClosedOrganization({
          documents: documents.documents,
          accessibleOrganizations,
        });
      const observedOrganizationIds = new Set<string>();
      if (accessibleOrganizations !== null) {
        for (const organizationId of accessibleOrganizations) {
          observedOrganizationIds.add(organizationId);
        }
      }
      for (const organizationId of organizationIdsOfDocuments(documents.documents)) {
        observedOrganizationIds.add(organizationId);
      }
      const catalog =
        documents.sessions ??
        (closedOrganizationRemoved ||
        closedOrganizationInDocuments ||
        revokedKnownOrganization ||
        this.pendingEmptyCatalogClearEpoch === epoch
          ? []
          : null);
      // An empty catalog is an authoritative clear, whether it came from a
      // settled empty read or from an organization the account can no longer
      // open. Remember it until the device actually accepts the clear: the
      // evidence can leave the cache before the next attempt, and a failed or
      // refused write must still be retried.
      if (catalog?.length === 0) {
        this.pendingEmptyCatalogClearEpoch = epoch;
      }
      const mergeObservedKnown = (): KnownCatalogOrganizations => {
        const organizations =
          this.knownCatalogOrganizations?.epoch === epoch
            ? new Set(this.knownCatalogOrganizations.organizations)
            : new Set<string>();
        for (const organizationId of observedOrganizationIds) {
          organizations.add(organizationId);
        }
        return { epoch, organizations };
      };
      // Without a settled membership list there is no authoritative set to
      // drop from, so keep earlier evidence and merge this run's observed
      // organizations even when the stored evidence could not be loaded.
      const nextKnownCatalogOrganizations =
        accessibleOrganizations !== null
          ? { epoch, organizations: new Set(accessibleOrganizations) }
          : mergeObservedKnown();
      if (applySessions !== undefined && catalog !== null) {
        let catalogOutcome: 'published' | 'unchanged' | 'refused' | 'stale' = 'stale';
        try {
          catalogOutcome = await this.publishSessionCatalog({
            applySessions,
            catalog,
            epoch,
            scheduled,
          });
        } catch (error) {
          // A failed publish may have left titles from the organizations first
          // seen in this run on the device, so keep them as evidence before
          // the outer handler reports the failure.
          await this.rememberKnownCatalogOrganizations(epoch, mergeObservedKnown());
          throw error;
        }
        if (catalogOutcome === 'stale' || catalogOutcome === 'refused') {
          // Any non-success outcome may have left titles from organizations
          // first observed in this run on the device, so keep those
          // organizations as evidence for the next retry. The auth-epoch guard
          // inside drops evidence from an account that changed mid-run.
          await this.rememberKnownCatalogOrganizations(epoch, mergeObservedKnown());
          return { result: changed ? 'applied' : 'skipped', synced: false };
        }
        changed = catalogOutcome === 'published' || changed;
      }
      // Only drop the revoked organization ids once the device accepted the
      // replacement catalog (or no replacement was needed). A failed, refused
      // or stale publish leaves the old titles on the device, so the previous
      // memberships stay as evidence that a later run still has to clear them.
      if (catalog === null || applySessions !== undefined) {
        await this.rememberKnownCatalogOrganizations(epoch, nextKnownCatalogOrganizations);
      }
      return { result: changed ? 'applied' : 'skipped', synced: !indexWithheld };
    } catch (error) {
      // The native ledger advances only on success, so the next trigger
      // re-plans the same delta. Never log a document id or a title.
      try {
        this.deps.report(error);
      } catch {
        // `syncNow` never rejects, so a broken reporter must not become an
        // unhandled rejection; the ledger is unchanged and the next trigger
        // retries either way.
      }
      return { result: 'failed', synced: false };
    }
  }
}
