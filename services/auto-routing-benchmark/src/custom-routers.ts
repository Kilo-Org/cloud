import {
  ALIAS_MODEL_PREFIX,
  ComplexityLabelsSchema,
  benchmarkPairKey,
  customRouterCandidateModel,
  customRouterEntryKey,
  linkedAvgCostUsd,
  toCustomRouterEntryRef,
  type AutoRouter,
  type BenchmarkPair,
  type BenchmarkProfileFailure,
  type CandidatePricing,
  type ClientModelPricing,
  type CustomRouterActiveBenchmark,
  type CustomRouterBenchmarkContext,
  type CustomRouterBlockedModelsRequest,
  type CustomRouterBlockedModelsResponse,
  type CustomRouterAvailability,
  type CustomRouterEntry,
  type CustomRouterEntryStatus,
  type CustomRouterPausedBenchmark,
  type CustomRouterServingPin,
  type CustomRouterStatusBatchItem,
  type CustomRouterStatusRequest,
  type CustomRouterStatusResponse,
  type CustomRoutingTableResponse,
  type GatewayCustomRouterEntry,
  type PolicySettingSource,
} from '@kilocode/auto-routing-contracts';
import type * as z from 'zod';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { benchmarkProfiles } from './db-schema';
import {
  clientPairKey,
  clientProfileEntry,
  getClientRoutingCaseResults,
  groupClientProfilesByPair,
  isCurrentClientProfile,
  listOwnerClientProfilesWithRollups,
  materializeOwnerClientProfiles,
  type ClientProfileRow,
} from './client-profiles';
import caseComplexity from './datasets/case-complexity.json';
import {
  exactPairKey,
  getRoutingCaseResultsForEntries,
  getSummariesForRuns,
  listLatestBenchmarkSummariesForRouters,
  listPaidRequestedPairs,
  readBenchmarkCutover,
} from './db';
import { formatError } from './error-log';
import {
  createBenchmarkModelCatalogIndex,
  fetchBenchmarkModelCatalog,
  invalidateBenchmarkModelCatalogCache,
  type BenchmarkModelCatalogIndex,
  type BenchmarkModelCatalogSchema,
} from './platform-models';
import {
  boundFailureReason,
  currentProfileContextFromConfig,
  isCurrentBenchmarkProfile,
  loadProfileRowsForPairs,
  loadProfileRowsWithPaidAdmissionForPairs,
  paidAdmissionSql,
  type CurrentProfileContext,
  type ProfileRow,
  type ProfileRowWithPaidAdmission,
} from './profiles';
import { parseProfileState, wireProfileFailure, type ProfileState } from './profile-failure';
import { loadSubscriptionSnapshot } from './subscriptions';
import { hasMeasuringRun, measuringRunSql, READY_PROFILE_STATUS } from './profile-readiness';
import { variantFromStorage } from './reasoning-effort';
import {
  ACTIVE_MEASUREMENT_REVISION,
  CLIENT_EVAL_REVISION,
  clientEvalCaseCountForRouter,
  PROBE_REVISION,
} from './measurement-revision';
import {
  dropIneligibleAgenticResults,
  dropIneligibleAgenticSummaries,
  pairsMissingProbeResults,
} from './probe/eligibility';
import {
  buildCustomRoutingTable,
  computeRegistryRoutingTableVersion,
  routingTablePolicyKnobs,
} from './routing-table-builder';

type ModelCatalog = z.infer<typeof BenchmarkModelCatalogSchema>;

export type CatalogSource = {
  catalogEnv: { KILO_WEB_API_BASE_URL: string };
  fetchImpl?: typeof fetch;
};

/** Drop every cached remote catalog, including preventing in-flight lookups from repopulating. */
export function invalidateCustomRouterCatalogCache(): void {
  invalidateBenchmarkModelCatalogCache();
}

export const CATALOG_UNAVAILABLE_FAILURE_REASON = 'Model is unavailable in the current catalog.';

export type ResolvedCustomRouterEntry =
  | {
      measuredBy: 'client';
      entry: CustomRouterEntry;
      variants: (string | null)[];
      linkedVariants?: Map<string | null, BenchmarkPair>;
    }
  | {
      measuredBy: 'platform';
      entry: GatewayCustomRouterEntry;
      /** The concrete pairs whose measurements serve this entry (pinned target when one applies). */
      pairs: BenchmarkPair[] | null;
      /** The saved pin, when this entry has one. */
      servingPin: CustomRouterServingPin | null;
      /** True when the pin names a target the current catalog no longer lists. */
      servingFallback: boolean;
      /** The pinned concrete model while the catalog still lists it, or null when absent. */
      pinnedTarget: string | null;
      /** The concrete model the live catalog resolves this entry to now, or null when unknown. */
      currentTarget: string | null;
    };

type ProfileReadinessRow = Pick<
  ProfileRow,
  | 'model'
  | 'router'
  | 'variant'
  | 'engine_identity'
  | 'repetitions'
  | 'status'
  | 'run_id'
  | 'completed_at'
  | 'updated_at'
> & { paid_admitted: number };

/** Selects only the columns readiness resolution reads, for ready rows of the wanted pairs. */
async function loadReadyProfileRowsForPairs(
  db: D1Database,
  router: AutoRouter,
  pairs: readonly BenchmarkPair[]
): Promise<ProfileReadinessRow[]> {
  const models = [...new Set(pairs.map(pair => pair.model))];
  if (models.length === 0) return [];
  const wanted = new Set(pairs.map(benchmarkPairKey));
  const rows: ProfileReadinessRow[] = [];
  for (let offset = 0; offset < models.length; offset += 50) {
    const chunk = models.slice(offset, offset + 50);
    const chunkRows = await drizzle(db)
      .select({
        model: benchmarkProfiles.model,
        router: benchmarkProfiles.router,
        variant: benchmarkProfiles.variant,
        engine_identity: benchmarkProfiles.engine_identity,
        repetitions: benchmarkProfiles.repetitions,
        status: benchmarkProfiles.status,
        run_id: benchmarkProfiles.run_id,
        completed_at: benchmarkProfiles.completed_at,
        updated_at: benchmarkProfiles.updated_at,
        paid_admitted: paidAdmissionSql(),
      })
      .from(benchmarkProfiles)
      .where(
        and(
          eq(benchmarkProfiles.router, router),
          inArray(benchmarkProfiles.model, chunk),
          sql`${benchmarkProfiles.status} = ${READY_PROFILE_STATUS} AND ${sql.raw(
            measuringRunSql('benchmark_profiles')
          )}`
        )
      );
    rows.push(...chunkRows);
  }
  return rows.filter(row =>
    wanted.has(benchmarkPairKey({ model: row.model, variant: variantFromStorage(row.variant) }))
  );
}

/** Distinct ready pairs with a measuring run for the given `measuredAs` models. */
async function loadReadyLinkedPairs(
  db: D1Database,
  router: AutoRouter,
  models: readonly string[]
): Promise<Set<string>> {
  const keys = new Set<string>();
  for (let offset = 0; offset < models.length; offset += 50) {
    const chunk = models.slice(offset, offset + 50);
    const rows = await drizzle(db)
      .selectDistinct({ model: benchmarkProfiles.model, variant: benchmarkProfiles.variant })
      .from(benchmarkProfiles)
      .where(
        and(
          eq(benchmarkProfiles.router, router),
          inArray(benchmarkProfiles.model, chunk),
          sql`${benchmarkProfiles.status} = ${READY_PROFILE_STATUS} AND ${sql.raw(
            measuringRunSql('benchmark_profiles')
          )}`
        )
      );
    for (const row of rows) {
      keys.add(benchmarkPairKey({ model: row.model, variant: variantFromStorage(row.variant) }));
    }
  }
  return keys;
}

export async function resolveCustomRouterEntries(
  entries: readonly CustomRouterEntry[],
  clientEvalEntryKeys: readonly string[],
  source: CatalogSource,
  profiles: { db: D1Database; router: AutoRouter },
  options: {
    /** A catalog already loaded for a status batch; `null` means no catalog is needed. */
    catalog?: ModelCatalog | null;
    /** Catalog index already built for a status batch, sharing one lookup across items. */
    catalogIndex?: BenchmarkModelCatalogIndex | null;
    /** Linked ready pairs already loaded for a status batch. */
    readyLinkedPairs?: ReadonlySet<string>;
  } = {}
): Promise<{
  resolved: ResolvedCustomRouterEntry[];
  catalog: ModelCatalog | null;
  catalogIndex: BenchmarkModelCatalogIndex | null;
}> {
  const needsCatalog = entries.some(entry => entry.kind === 'gateway');
  const catalogPromise =
    options.catalog !== undefined
      ? Promise.resolve(options.catalog)
      : needsCatalog
        ? fetchBenchmarkModelCatalog(source.catalogEnv, source.fetchImpl)
        : Promise.resolve(null);
  const clientEval = new Set(clientEvalEntryKeys);
  const isClientEntry = (entry: CustomRouterEntry) =>
    entry.kind === 'client' || clientEval.has(customRouterEntryKey(entry));
  const measuredAsModels = [
    ...new Set(
      entries.flatMap(entry => {
        const measuredAs = isClientEntry(entry) ? entry.measuredAs : undefined;
        return measuredAs ? [measuredAs] : [];
      })
    ),
  ];
  const readyLinkedPairsPromise: Promise<ReadonlySet<string>> =
    options.readyLinkedPairs !== undefined
      ? Promise.resolve(options.readyLinkedPairs)
      : measuredAsModels.length > 0
        ? loadReadyLinkedPairs(profiles.db, profiles.router, measuredAsModels)
        : Promise.resolve(new Set<string>());
  const [catalog, readyLinkedPairs] = await Promise.all([catalogPromise, readyLinkedPairsPromise]);
  const catalogIndex =
    options.catalogIndex !== undefined
      ? options.catalogIndex
      : catalog
        ? createBenchmarkModelCatalogIndex(catalog)
        : null;
  const resolved = entries.map((entry): ResolvedCustomRouterEntry => {
    const servingPin = entry.kind === 'gateway' ? (entry.servingPin ?? null) : null;
    // A pin is a measurement of one concrete target. When that target is still listed it is what
    // the entry measures and serves; when it is gone the current alias target serves instead and
    // the status reports a fallback warning.
    const pinned = servingPin && catalogIndex ? catalogIndex.modelVariants(servingPin.model) : null;
    const concrete =
      entry.kind === 'gateway' && catalogIndex ? catalogIndex.modelVariants(entry.model) : null;
    const served = pinned ?? concrete;
    if (entry.kind === 'client' || clientEval.has(customRouterEntryKey(entry))) {
      const variants =
        entry.kind === 'client'
          ? entry.variants.length > 0
            ? entry.variants
            : [null]
          : (concrete?.variants ?? [null]);
      const measuredAs = entry.measuredAs;
      if (!measuredAs) return { measuredBy: 'client', entry, variants };
      // Same-name variants link only when the platform has measured them: the catalog lists
      // variants it has not benchmarked yet, and those stay on the owner's client eval.
      const linkedVariants = new Map(
        variants
          .filter(variant => readyLinkedPairs.has(benchmarkPairKey({ model: measuredAs, variant })))
          .map(variant => [variant, { model: measuredAs, variant }] as const)
      );
      return { measuredBy: 'client', entry, variants, linkedVariants };
    }
    return {
      measuredBy: 'platform',
      entry,
      pairs: served?.variants.map(variant => ({ model: served.model, variant })) ?? null,
      servingPin,
      servingFallback: Boolean(servingPin && !pinned),
      pinnedTarget: pinned?.model ?? null,
      currentTarget: concrete?.model ?? null,
    };
  });
  return { resolved, catalog, catalogIndex };
}

/**
 * ADR 0005 custom-router currency: a pair serves its current-identity ready
 * measurement, otherwise its newest ready measurement from an older identity,
 * flagged stale. A current measurement that does not yet cover every planned case
 * (a client eval in progress) yields to a stale one, so the entry keeps the routes the
 * new measurement has not reached; with no stale one, the partial current one serves.
 * Platform tables never use this; they require exact identity.
 */
export function newestReadyMeasurement<T extends { status: string }>(
  rows: readonly T[],
  isCurrent: (row: T) => boolean,
  measuredAt: (row: T) => string,
  isComplete: (row: T) => boolean = () => true
): { row: T; stale: boolean } | null {
  const ready = rows.filter(row => row.status === 'ready');
  const current = ready.find(isCurrent);
  if (current && isComplete(current)) return { row: current, stale: false };
  let newest: T | null = null;
  for (const row of ready) {
    if (isCurrent(row)) continue;
    if (!newest || measuredAt(row) > measuredAt(newest)) newest = row;
  }
  if (newest) return { row: newest, stale: true };
  return current ? { row: current, stale: false } : null;
}

const platformMeasuredAt = (row: Pick<ProfileRow, 'completed_at' | 'updated_at'>) =>
  row.completed_at ?? row.updated_at;
const clientMeasuredAt = (row: ClientProfileRow) => row.updated_at;

function clientProfileComplete(router: AutoRouter, repetitions: number) {
  const planned = clientEvalCaseCountForRouter(router, CLIENT_EVAL_REVISION) * repetitions;
  return (row: ClientProfileRow) => row.results >= planned;
}

// Client pricing is per million tokens; absent pricing means $0 (ADR 0005).
function clientCandidatePricing(pricing: ClientModelPricing | null): CandidatePricing {
  return {
    promptUsdPerToken: (pricing?.inputPerMTokUsd ?? 0) / 1_000_000,
    completionUsdPerToken: (pricing?.outputPerMTokUsd ?? 0) / 1_000_000,
    cacheReadUsdPerToken:
      pricing?.cacheReadPerMTokUsd === undefined ? null : pricing.cacheReadPerMTokUsd / 1_000_000,
  };
}

function groupPlatformRows<
  T extends { model: string; variant: string; status: string; run_id: string | null },
>(rows: readonly T[]): Map<string, T[]> {
  const byPair = new Map<string, T[]>();
  for (const row of rows) {
    // A ready platform row counts as serving evidence only when it names a measuring run, so
    // every consumer derives its ready set from the same filtered rows.
    if (row.status === READY_PROFILE_STATUS && !hasMeasuringRun(row.run_id)) continue;
    const key = benchmarkPairKey({ model: row.model, variant: variantFromStorage(row.variant) });
    const list = byPair.get(key);
    if (list) list.push(row);
    else byPair.set(key, [row]);
  }
  return byPair;
}

function platformPairs(resolved: readonly ResolvedCustomRouterEntry[]): BenchmarkPair[] {
  return resolved.flatMap(item =>
    item.measuredBy === 'platform' ? (item.pairs ?? []) : [...(item.linkedVariants?.values() ?? [])]
  );
}

/** One ready row for a platform gateway entry, resolved to the candidate id it ranks under. */
type ReadyPlatformRow = {
  entry: GatewayCustomRouterEntry;
  pair: BenchmarkPair;
  runId: string;
  stale: boolean;
  candidate: string;
};

/**
 * Ready platform rows for one pool, in pool order and with source multiplicity preserved (an
 * alias and its own concrete entry stay two rows, as the deployed table recorded them).
 *
 * A saved pin always ranks under its logical pool entry, because both serving paths dispatch
 * `entry.model` or the pinned target. Without a pin, a measurement admitted before the paid flow
 * keeps the concrete target id the deployed table published, so an existing pool's artifact and
 * decision do not change on deploy. Only a measurement the paid flow admitted ranks under the
 * alias, which lets every pool's own entry find the shared result. A direct concrete entry has
 * `entry.model === pair.model`, so it never needs the admission read. The admission proof is
 * loaded inline with the profile rows, so there is no dependent query here.
 */
function resolveReadyPlatformRows(
  current: CurrentProfileContext,
  resolved: readonly ResolvedCustomRouterEntry[],
  platformRows: ReadonlyMap<string, readonly ProfileReadinessRow[]>
): ReadyPlatformRow[] {
  const ready: ReadyPlatformRow[] = [];
  for (const item of resolved) {
    if (item.measuredBy !== 'platform') continue;
    const pinned = item.servingPin !== null;
    for (const pair of item.pairs ?? []) {
      const served = newestReadyMeasurement(
        platformRows.get(benchmarkPairKey(pair)) ?? [],
        row => isCurrentBenchmarkProfile(row, current, pair),
        platformMeasuredAt
      );
      if (!served) continue;
      const runId = served.row.run_id;
      if (!hasMeasuringRun(runId)) continue;
      ready.push({
        entry: item.entry,
        pair,
        runId,
        stale: served.stale,
        candidate:
          !pinned && item.entry.model !== pair.model
            ? served.row.paid_admitted
              ? item.entry.model
              : pair.model
            : item.entry.model,
      });
    }
  }
  return ready;
}

function isCurrentLinkedProfile(
  row: ProfileRow,
  current: CurrentProfileContext,
  pair: BenchmarkPair,
  catalogIndex: BenchmarkModelCatalogIndex | null
): boolean {
  return (
    Boolean(catalogIndex?.modelVariants(pair.model)?.variants.includes(pair.variant)) &&
    isCurrentBenchmarkProfile(row, current, pair)
  );
}

type CustomRouterMeasurements = {
  current: CurrentProfileContext;
  resolved: ResolvedCustomRouterEntry[];
  catalogIndex: BenchmarkModelCatalogIndex | null;
  platformRows: Map<string, ProfileRowWithPaidAdmission[]>;
  clientRows: Map<string, ClientProfileRow[]>;
};

async function resolveCustomRouterMeasurementContext(
  db: D1Database,
  config: PolicySettingSource,
  context: CustomRouterBenchmarkContext,
  source: CatalogSource
): Promise<Pick<CustomRouterMeasurements, 'current' | 'resolved' | 'catalogIndex'>> {
  const resolution = await resolveCustomRouterEntries(
    context.entries,
    context.clientEvalEntryKeys,
    source,
    { db, router: context.baseRouter }
  );
  // Linked client entries price and age their platform rows against the catalog; plans and
  // uploads never read it, so only tables and status pay for the fetch.
  const catalog =
    resolution.catalog ??
    (context.entries.some(entry => entry.measuredAs)
      ? await fetchBenchmarkModelCatalog(source.catalogEnv, source.fetchImpl)
      : null);
  const catalogIndex =
    resolution.catalogIndex ?? (catalog ? createBenchmarkModelCatalogIndex(catalog) : null);
  return {
    current: currentProfileContextFromConfig(config),
    resolved: resolution.resolved,
    catalogIndex,
  };
}

/** Table assembly materializes client rollups; status reads keep their own overlay reads. */
async function loadCustomRouterMeasurements(
  db: D1Database,
  config: PolicySettingSource,
  context: CustomRouterBenchmarkContext,
  source: CatalogSource
): Promise<CustomRouterMeasurements> {
  const { current, resolved, catalogIndex } = await resolveCustomRouterMeasurementContext(
    db,
    config,
    context,
    source
  );
  const loadClientRows = !resolved.some(entry => entry.measuredBy === 'client')
    ? Promise.resolve<ClientProfileRow[]>([])
    : materializeOwnerClientProfiles(db, context, context.baseRouter);
  const [platformRows, clientRows] = await Promise.all([
    loadProfileRowsWithPaidAdmissionForPairs(db, context.baseRouter, platformPairs(resolved)),
    loadClientRows,
  ]);
  return {
    current,
    resolved,
    catalogIndex,
    platformRows: groupPlatformRows(platformRows),
    clientRows: groupClientProfilesByPair(clientRows),
  };
}

/**
 * Sparse routing table for a custom router: every pool pair with a ready
 * measurement for the base router, ranked with the base router's effective
 * policy. Client entries appear as `client:<provider>/<model>` candidates.
 */
export async function assembleCustomRouterTable(
  db: D1Database,
  config: PolicySettingSource,
  context: CustomRouterBenchmarkContext,
  source: CatalogSource & { now?: Date }
): Promise<CustomRoutingTableResponse> {
  const { current, resolved, catalogIndex, platformRows, clientRows } =
    await loadCustomRouterMeasurements(db, config, context, source);
  const servingFallback = resolved.flatMap(item =>
    item.measuredBy === 'platform' &&
    item.servingFallback &&
    item.currentTarget !== null &&
    !item.currentTarget.startsWith(ALIAS_MODEL_PREFIX)
      ? [customRouterEntryKey(item.entry)]
      : []
  );
  const fallback = servingFallback.length > 0 ? { servingFallback } : {};
  const platformReady: {
    /** Ranked candidate, which can differ from its measured concrete pair. */
    entry: BenchmarkPair;
    /** The concrete pair whose measurement and run back it (the pinned or current alias target). */
    measured: BenchmarkPair;
    runId: string;
    stale: boolean;
  }[] = [];
  const linkedReady: {
    entry: BenchmarkPair;
    runId: string;
    stale: boolean;
    candidate: string;
    ownerPricing: CandidatePricing | null;
    platformPricing: CandidatePricing | null;
  }[] = [];
  const clientReady: { profile: ClientProfileRow; stale: boolean }[] = [];
  const prices = new Map(catalogIndex ? catalogIndex.candidatePrices() : []);
  // Ready platform rows are resolved once, before the entry loop, so the fingerprint and the
  // table share one derivation of the candidate id.
  const platformReadyRows = resolveReadyPlatformRows(current, resolved, platformRows);
  for (const ready of platformReadyRows) {
    if (ready.candidate === ready.pair.model) continue;
    // Price the candidate from the measured target, not the alias's current catalog price.
    const concretePricing = prices.get(ready.pair.model);
    if (concretePricing !== undefined) prices.set(ready.candidate, concretePricing);
  }
  for (const item of resolved) {
    if (item.measuredBy === 'platform') continue;
    const ref = toCustomRouterEntryRef(item.entry);
    const candidate = customRouterCandidateModel(ref);
    const ownerPricing =
      item.entry.kind === 'client'
        ? item.entry.pricing === null
          ? null
          : clientCandidatePricing(item.entry.pricing)
        : (prices.get(item.entry.model) ?? null);
    if (item.entry.kind === 'client') {
      prices.set(candidate, clientCandidatePricing(item.entry.pricing));
    }
    for (const variant of item.variants) {
      const linked = item.linkedVariants?.get(variant);
      if (linked) {
        if (item.entry.kind === 'gateway' && ownerPricing === null) continue;
        const served = newestReadyMeasurement(
          platformRows.get(benchmarkPairKey(linked)) ?? [],
          row => isCurrentLinkedProfile(row, current, linked, catalogIndex),
          platformMeasuredAt
        );
        if (served && hasMeasuringRun(served.row.run_id)) {
          linkedReady.push({
            entry: linked,
            runId: served.row.run_id,
            stale: served.stale,
            candidate,
            ownerPricing,
            platformPricing: prices.get(linked.model) ?? null,
          });
        }
        continue;
      }
      const served = newestReadyMeasurement(
        clientRows.get(clientPairKey(ref, variant)) ?? [],
        row => isCurrentClientProfile(row, current),
        clientMeasuredAt,
        clientProfileComplete(context.baseRouter, current.repetitions)
      );
      if (served) clientReady.push({ profile: served.row, stale: served.stale });
    }
  }
  // A saved pin dispatches its concrete target while the catalog still lists it, even with no
  // measurement yet: the serving Worker reads this map independently of `table`, so the pool's
  // default and fallback dispatch reach the pinned target before a ranked candidate exists.
  // A pin whose target left the catalog is omitted, so the live alias serves and `servingFallback`
  // warns instead.
  const servingPins = Object.fromEntries(
    resolved.flatMap(item =>
      item.measuredBy === 'platform' && item.pinnedTarget !== null
        ? [[customRouterEntryKey(item.entry), item.pinnedTarget] as const]
        : []
    )
  );
  const pinned = Object.keys(servingPins).length > 0 ? { servingPins } : {};
  // Duplicate source rows stay in `platformReady` for the version hash (the deployed artifact
  // counted an alias and its own concrete entry separately); only the emission below dedupes.
  for (const ready of platformReadyRows) {
    platformReady.push({
      entry: { model: ready.candidate, variant: ready.pair.variant },
      measured: ready.pair,
      runId: ready.runId,
      stale: ready.stale,
    });
  }

  if (platformReady.length === 0 && linkedReady.length === 0 && clientReady.length === 0) {
    return { table: null, ...fallback, ...pinned };
  }

  const measuredReadies = platformReady.map(ready => ({
    entry: ready.measured,
    runId: ready.runId,
  }));
  // Same route-scoped rule as the platform table (src/probe/eligibility.ts): a platform pair
  // whose run lacks complete probe results keeps every route the owner chose except the
  // agentic ones, and a route it alone covered is omitted from this sparse table.
  const probesActive =
    context.baseRouter === 'efficient' && ACTIVE_MEASUREMENT_REVISION >= PROBE_REVISION;
  const [allPlatformSummaries, allPlatformCases, clientCases, ineligible] = await Promise.all([
    getSummariesForRuns(db, [...new Set([...measuredReadies, ...linkedReady].map(r => r.runId))]),
    getRoutingCaseResultsForEntries(db, [...measuredReadies, ...linkedReady]),
    getClientRoutingCaseResults(
      db,
      clientReady.map(r => r.profile)
    ),
    probesActive
      ? pairsMissingProbeResults(db, {
          entries: [...measuredReadies, ...linkedReady],
          revision: PROBE_REVISION,
        })
      : Promise.resolve(new Set<string>()),
  ]);
  const platformSummaries = dropIneligibleAgenticSummaries(allPlatformSummaries, ineligible);
  const platformCases = dropIneligibleAgenticResults(allPlatformCases, ineligible);
  // A pool holding both an alias and its concrete target resolves both to one measured pair. The
  // deployed table published that pair once (its summaries were keyed by the stored pair), so the
  // emission dedupes here — after the fingerprint above already counted both source rows. One
  // measured row expands to every candidate that measured it, in candidate-id order, so the pool's
  // entry order cannot reach the table.
  const candidatesByMeasurement = new Map<string, Set<string>>();
  const candidatesByMeasuredPair = new Map<string, Set<string>>();
  for (const ready of platformReady) {
    const measuredPair = `${ready.measured.model}\u0000${ready.measured.variant ?? ''}`;
    const measurement = `${measuredPair}\u0000${ready.runId}`;
    candidatesByMeasurement.set(
      measurement,
      (candidatesByMeasurement.get(measurement) ?? new Set()).add(ready.entry.model)
    );
    candidatesByMeasuredPair.set(
      measuredPair,
      (candidatesByMeasuredPair.get(measuredPair) ?? new Set()).add(ready.entry.model)
    );
  }
  const platformSummariesOut = platformSummaries.flatMap(summary =>
    [
      ...(candidatesByMeasurement.get(
        `${summary.model}\u0000${summary.variant ?? ''}\u0000${summary.runId}`
      ) ?? []),
    ]
      .sort()
      .map(model => ({ ...summary, model }))
  );
  const platformCasesOut = platformCases.flatMap(pair =>
    [...(candidatesByMeasuredPair.get(`${pair.model}\u0000${pair.variant ?? ''}`) ?? [])]
      .sort()
      .map(model => ({ ...pair, model }))
  );
  // A profile's run id changes with every upload, so new results produce a new table version.
  const clientEntries = clientReady.map(({ profile, stale }) => {
    const runId = `client-profile:${profile.id}:${profile.results}`;
    return {
      ready: {
        entry: {
          model: customRouterCandidateModel(clientProfileEntry(profile)),
          variant: variantFromStorage(profile.variant),
        },
        runId,
        stale,
      },
      summaries: profile.route_summaries.map(summary => ({ ...summary, runId })),
    };
  });
  const linkedEntries = linkedReady.map(linked => ({
    ready: {
      entry: { model: linked.candidate, variant: linked.entry.variant },
      runId: linked.runId,
      stale: linked.stale,
    },
    summaries: platformSummaries.flatMap(summary => {
      if (
        summary.model !== linked.entry.model ||
        (summary.variant ?? null) !== linked.entry.variant ||
        summary.runId !== linked.runId
      )
        return [];
      const avgCostUsd = linkedAvgCostUsd(summary, linked.ownerPricing, linked.platformPricing);
      return avgCostUsd === null ? [] : [{ ...summary, model: linked.candidate, avgCostUsd }];
    }),
    cases: platformCases
      .filter(pair => pair.model === linked.entry.model && pair.variant === linked.entry.variant)
      .map(pair => ({ ...pair, model: linked.candidate })),
  }));

  const table = buildCustomRoutingTable({
    generatedAt: (source.now ?? new Date()).toISOString(),
    engineIdentity: current.engineIdentity,
    ...routingTablePolicyKnobs(config, context.baseRouter),
    prices,
    readyEntries: [
      // Source multiplicity is part of the deployed version hash: an alias and its own concrete
      // entry counted as two ready contributors even though the table emitted one candidate.
      ...platformReady.map(ready => ({
        entry: ready.entry,
        runId: ready.runId,
        stale: ready.stale,
      })),
      ...linkedEntries.map(c => c.ready),
      ...clientEntries.map(c => c.ready),
    ],
    summaries: [
      ...platformSummariesOut,
      ...linkedEntries.flatMap(c => c.summaries),
      // The probe gate above covers only pairs this benchmark measured: a client-uploaded
      // profile carries the owner's own measurements, which include the agentic routes, so
      // it keeps every route it reports (src/custom-routers-probe.test.ts).
      ...clientEntries.flatMap(c => c.summaries),
    ],
    perCaseResults: [...platformCasesOut, ...linkedEntries.flatMap(c => c.cases), ...clientCases],
    // The deployed build fed case rows in entry-resolution order, so a variant tie resolves to
    // the catalog's first declared variant. Reproduce that order instead of sorting by name:
    // a pool whose served candidates never moved must not gain a different effort.
    casePairOrder: [
      ...platformReady.map(ready => ({
        model: ready.entry.model,
        variant: ready.measured.variant,
      })),
      ...linkedEntries.map(linked => linked.ready.entry),
      ...clientEntries.map(client => client.ready.entry),
    ],
    complexityLabels: ComplexityLabelsSchema.parse(caseComplexity),
  });
  return {
    table,
    ...fallback,
    ...pinned,
  };
}

/**
 * What the owner's pre-feature serving data recorded for each alias, from the global
 * `benchmark_subscriptions` snapshot the old owner queue maintained. Informational only.
 *
 * It is never adopted as a pin. That snapshot is keyed by owner and base router, not by pool, so
 * every pool of the same owner at the same difficulty shares one row; `replaceSnapshot` overwrites
 * it with the last registration batch; and `pairs` records what the alias resolved to at the last
 * sync rather than what a given pool actually ranked. It therefore cannot prove which target a
 * pool served, and picking one would invent history. A single concrete `servingPairs` model is
 * reported for display; more than one is reported as ambiguous.
 */
async function readLegacyServingTargets(
  db: D1Database,
  context: CustomRouterBenchmarkContext,
  baseRouter: AutoRouter,
  aliases: readonly string[]
): Promise<Map<string, { target: string | null; ambiguous: boolean }>> {
  const models = new Set(aliases);
  const result = new Map<string, { target: string | null; ambiguous: boolean }>();
  if (models.size === 0) return result;
  let snapshot: Awaited<ReturnType<typeof loadSubscriptionSnapshot>>;
  try {
    snapshot = await loadSubscriptionSnapshot(db, baseRouter, {
      ownerType: context.ownerType,
      ownerId: context.ownerId,
    });
  } catch {
    // An unreadable legacy snapshot means nothing is known; it must never fail a status answer.
    return result;
  }
  for (const entry of snapshot) {
    if (!models.has(entry.model)) continue;
    const concrete = new Set(entry.servingPairs.map(pair => pair.model));
    result.set(entry.model, {
      target: concrete.size === 1 ? ([...concrete][0] ?? null) : null,
      ambiguous: concrete.size > 1,
    });
  }
  return result;
}

type MeasuredStatus = Exclude<CustomRouterEntryStatus, 'missing' | 'stale'>;

type MeasurementStatus = {
  status: CustomRouterEntryStatus;
  failureReason: string | null;
  /** Present only for a failed row, so a ready/missing status keeps its old wire shape. */
  failure?: BenchmarkProfileFailure;
};

type MeasurementRow = { status: MeasuredStatus | 'unavailable'; failure_reason: string | null };

/**
 * The failure state of a client-measured row.
 *
 * `client_profiles` stores `status`, `failure_reason` and `updated_at` only — no attempt
 * counters, no class, no `unavailable` state (that is platform-only). Reusing the platform
 * reader put `undefined` attempt counts on the wire (NaN), so the failure is built from the
 * row's own columns: one recorded attempt at its last update, always retryable on a fresh
 * confirmation.
 */
function clientRowProfileState(row: ClientProfileRow): ProfileState {
  const lastFailedAt = row.updated_at;
  return {
    kind: 'retryable_failure',
    runId: null,
    failure: {
      failureClass: 'unknown',
      attempts: 1,
      firstFailedAt: lastFailedAt,
      lastFailedAt,
      reason: boundFailureReason(row.failure_reason),
    },
    retryAfter: lastFailedAt,
  };
}

/**
 * A `pending` profile row is queue work only with a demand flag and a request at or after the
 * paid cutover, or when this owner's live paid request still owes work for the pair — the
 * enroll/release/reopen paths carry neither flag and may keep an old request time. Every other
 * status is real work whatever its request time says; a missing marker (`null`) fails pending
 * closed.
 */
function platformRowIsQueueWork(
  row: ProfileRow,
  cutoverAt: string | null,
  paidRequestedPairs: ReadonlySet<string>
): boolean {
  if (row.status !== 'pending') return true;
  if (paidRequestedPairs.has(exactPairKey(row.model, row.variant))) return true;
  if (cutoverAt === null) return false;
  if (!row.platform_requested && !row.user_requested) return false;
  return row.requested_at >= cutoverAt;
}

function measurementStatus<T extends MeasurementRow>(
  rows: readonly T[],
  isCurrent: (row: T) => boolean,
  measuredAt: (row: T) => string,
  /**
   * How to read this row's failure state. Platform rows share the full registry shape; client
   * rows have only status/reason/updated_at, so each call site passes its own reader rather
   * than forcing one schema onto both.
   */
  failureState: (row: T) => ProfileState,
  isComplete?: (row: T) => boolean
): MeasurementStatus {
  const served = newestReadyMeasurement(rows, isCurrent, measuredAt, isComplete);
  if (served) return { status: served.stale ? 'stale' : 'ready', failureReason: null };
  const currentRow = rows.find(isCurrent);
  if (!currentRow) return { status: 'missing', failureReason: null };
  if (currentRow.status === 'failed' || currentRow.status === 'unavailable') {
    const failure = wireProfileFailure(failureState(currentRow));
    return {
      status: 'failed',
      failureReason: boundFailureReason(currentRow.failure_reason),
      ...(failure ? { failure } : {}),
    };
  }
  return { status: currentRow.status, failureReason: null };
}

/** Measurement-side availability for one variant, before any owner billing state is folded in. */
function availabilityFor(
  status: MeasurementStatus,
  options: { pinMoved: boolean; fallback: boolean }
): CustomRouterAvailability {
  // Only a permanent verdict blocks the pool; a retryable failure is measurable again after a
  // fresh explicit confirmation and must never read as the blocking state.
  if (status.failure?.kind === 'permanent') return 'permanent_failure';
  if (status.status === 'ready') {
    // A served pin hides a moved alias: the measurement is usable, the owner may refresh it.
    return options.pinMoved ? 'alias_rebenchmark_needed' : 'ready';
  }
  if (status.status === 'stale') return 'stale';
  if (status.status === 'pending' || status.status === 'running') return 'benchmarking';
  // A retryable failure is not running; it becomes measurable again on a fresh confirmation.
  if (status.status === 'failed') return 'unbenchmarked';
  if (options.fallback) return 'alias_rebenchmark_needed';
  return 'unbenchmarked';
}

/**
 * Per-variant status of every pool entry. Read-only: a stale measurement is reported as stale and
 * never re-admitted here, because a measurement starts only from an explicit paid confirmation.
 */
export async function lookupCustomRouterStatuses(
  db: D1Database,
  config: PolicySettingSource,
  context: CustomRouterStatusRequest,
  source: CatalogSource & { now?: Date }
): Promise<CustomRouterStatusResponse> {
  const [result] = await lookupCustomRouterStatusesBatchDetailed(
    db,
    [context],
    new Map<AutoRouter, PolicySettingSource>([[context.baseRouter, config]]),
    source
  );
  if (!result) throw new Error('missing custom-router status result');
  if (!result.ok) throw result.cause ?? new Error(result.error);
  const { ok: _ok, ...response } = result;
  return response;
}

type CustomRouterStatusMeasurements = {
  current: CurrentProfileContext;
  resolved: readonly ResolvedCustomRouterEntry[];
  catalogIndex: BenchmarkModelCatalogIndex | null;
  platformRows: ReadonlyMap<string, ProfileRow[]>;
  clientRows: ReadonlyMap<string, ClientProfileRow[]>;
  cutoverAt: string | null;
  paidRequestedPairs: ReadonlySet<string>;
  legacy: ReadonlyMap<string, { target: string | null; ambiguous: boolean }>;
  pausedBenchmark?: CustomRouterPausedBenchmark | null;
  activeBenchmark?: CustomRouterActiveBenchmark | null;
};

function statusResponseFromMeasurements(
  context: CustomRouterStatusRequest,
  measurements: CustomRouterStatusMeasurements
): CustomRouterStatusResponse {
  const {
    current,
    resolved,
    catalogIndex,
    platformRows,
    clientRows,
    cutoverAt,
    paidRequestedPairs,
    legacy,
    pausedBenchmark,
    activeBenchmark,
  } = measurements;
  // Informational only: an unpinned alias reports what the old owner snapshot recorded, when it
  // names exactly one target. A pinned entry has authoritative data and reports none.
  const provenanceFor = (item: ResolvedCustomRouterEntry) => {
    if (item.measuredBy !== 'platform' || item.servingPin !== null) return {};
    const provenance = legacy.get(item.entry.model);
    return provenance
      ? { legacyServingTarget: provenance.target, legacyServingAmbiguous: provenance.ambiguous }
      : {};
  };
  const aliasTargetFor = (item: ResolvedCustomRouterEntry) =>
    item.measuredBy === 'platform' && item.entry.model.startsWith(ALIAS_MODEL_PREFIX)
      ? { aliasTarget: item.currentTarget ?? null }
      : {};

  return {
    ...(context.routerId === undefined
      ? {}
      : {
          pausedBenchmark: pausedBenchmark ?? null,
          activeBenchmark: activeBenchmark ?? null,
        }),
    entries: resolved.map(item => {
      const key = customRouterEntryKey(item.entry);
      if (item.measuredBy === 'client') {
        const ref = toCustomRouterEntryRef(item.entry);
        return {
          key,
          variants: item.variants.map(variant => {
            const linked = item.linkedVariants?.get(variant);
            const status = linked
              ? measurementStatus(
                  platformRows.get(benchmarkPairKey(linked)) ?? [],
                  row =>
                    isCurrentLinkedProfile(row, current, linked, catalogIndex) &&
                    platformRowIsQueueWork(row, cutoverAt, paidRequestedPairs),
                  platformMeasuredAt,
                  parseProfileState
                )
              : measurementStatus(
                  clientRows.get(clientPairKey(ref, variant)) ?? [],
                  row => isCurrentClientProfile(row, current),
                  clientMeasuredAt,
                  clientRowProfileState,
                  clientProfileComplete(context.baseRouter, current.repetitions)
                );
            return {
              variant,
              linked: Boolean(linked),
              ...status,
              availability: availabilityFor(status, { pinMoved: false, fallback: false }),
            };
          }),
        };
      }
      if (!item.pairs) {
        return {
          key,
          ...provenanceFor(item),
          ...aliasTargetFor(item),
          variants: [
            {
              variant: null,
              linked: false,
              status: 'failed' as const,
              failureReason: CATALOG_UNAVAILABLE_FAILURE_REASON,
              failure: null,
              availability: 'unbenchmarked' as const,
            },
          ],
        };
      }
      // `servingModel` needs a ready measurement behind the pin; the dispatch target itself is
      // reported by `servingPins`, so a listed pin with no evidence stays a plain `missing` row.
      const pinUsable = Boolean(
        item.servingPin &&
        item.pairs.some(
          pair =>
            pair.model === item.servingPin?.model &&
            newestReadyMeasurement(
              platformRows.get(benchmarkPairKey(pair)) ?? [],
              row => isCurrentBenchmarkProfile(row, current, pair),
              platformMeasuredAt
            ) !== null
        )
      );
      return {
        key,
        ...provenanceFor(item),
        ...aliasTargetFor(item),
        variants: item.pairs.map(pair => {
          const status = measurementStatus(
            platformRows.get(benchmarkPairKey(pair)) ?? [],
            row =>
              isCurrentBenchmarkProfile(row, current, pair) &&
              platformRowIsQueueWork(row, cutoverAt, paidRequestedPairs),
            platformMeasuredAt,
            parseProfileState
          );
          return {
            variant: pair.variant,
            linked: false,
            ...(status.failure ? { failure: status.failure, resolvedModel: pair.model } : {}),
            ...(!status.failure && pinUsable && item.servingPin
              ? { servingModel: item.servingPin.model }
              : {}),
            ...(item.servingFallback ? { servingFallback: true } : {}),
            ...status,
            availability: availabilityFor(status, {
              pinMoved: Boolean(
                pinUsable &&
                item.servingPin &&
                item.currentTarget !== null &&
                item.currentTarget !== item.servingPin.model
              ),
              fallback: item.servingFallback,
            }),
          };
        }),
      };
    }),
  };
}

function batchErrorMessage(error: unknown): string {
  return formatError(error).error;
}

type DetailedCustomRouterStatus =
  | Extract<CustomRouterStatusBatchItem, { ok: true }>
  | { ok: false; error: string; cause?: unknown };

function failedStatus(error: unknown): { ok: false; error: string; cause: unknown } {
  return { ok: false, error: batchErrorMessage(error), cause: error };
}

/**
 * Batch variant of {@link lookupCustomRouterStatuses}: positionally aligned with `requests`,
 * sharing benchmark config, catalog, cutover, profile and owner reads across the batch. An
 * unconfigured base router or a failed shared read fails only the affected items, leaving the
 * rest unaffected.
 */
export async function lookupCustomRouterStatusesBatch(
  db: D1Database,
  requests: readonly CustomRouterStatusRequest[],
  configs: ReadonlyMap<AutoRouter, PolicySettingSource>,
  source: CatalogSource & { now?: Date }
): Promise<CustomRouterStatusBatchItem[]> {
  const results = await lookupCustomRouterStatusesBatchDetailed(db, requests, configs, source);
  return results.map(result => (result.ok ? result : { ok: false, error: result.error }));
}

async function lookupCustomRouterStatusesBatchDetailed(
  db: D1Database,
  requests: readonly CustomRouterStatusRequest[],
  configs: ReadonlyMap<AutoRouter, PolicySettingSource>,
  source: CatalogSource & { now?: Date }
): Promise<DetailedCustomRouterStatus[]> {
  if (requests.length === 0) return [];
  const results = new Array<DetailedCustomRouterStatus | undefined>(requests.length);
  const active: {
    index: number;
    context: CustomRouterStatusRequest;
    config: PolicySettingSource;
  }[] = [];
  requests.forEach((context, index) => {
    const config = configs.get(context.baseRouter);
    if (!config) {
      results[index] = {
        ok: false,
        error: `benchmark config not set for the ${context.baseRouter} router`,
      };
      return;
    }
    active.push({ index, context, config });
  });
  if (active.length === 0) return results as DetailedCustomRouterStatus[];

  const measuredAsModelsForItems = (
    items: readonly { context: CustomRouterStatusRequest }[]
  ): Set<string> => {
    const measuredAsModels = new Set<string>();
    for (const { context } of items) {
      const clientEval = new Set(context.clientEvalEntryKeys);
      for (const entry of context.entries) {
        if (
          (entry.kind === 'client' || clientEval.has(customRouterEntryKey(entry))) &&
          entry.measuredAs
        ) {
          measuredAsModels.add(entry.measuredAs);
        }
      }
    }
    return measuredAsModels;
  };

  const contextNeedsCatalog = (context: CustomRouterStatusRequest) =>
    context.entries.some(entry => entry.kind === 'gateway' || entry.measuredAs);
  const needsCatalog = active.some(({ context }) => contextNeedsCatalog(context));
  const catalogOutcome = needsCatalog
    ? fetchBenchmarkModelCatalog(source.catalogEnv, source.fetchImpl).then(
        catalog => ({ ok: true as const, catalog }),
        (error: unknown) => ({ ok: false as const, error })
      )
    : Promise.resolve({ ok: true as const, catalog: null });
  const cutoverOutcome = readBenchmarkCutover(db).then(
    cutoverAt => ({ ok: true as const, cutoverAt }),
    (error: unknown) => ({ ok: false as const, error })
  );
  const activeByBaseRouter = new Map<AutoRouter, typeof active>();
  for (const item of active) {
    const list = activeByBaseRouter.get(item.context.baseRouter);
    if (list) list.push(item);
    else activeByBaseRouter.set(item.context.baseRouter, [item]);
  }
  // Start one deduplicated linked-pair read per base router alongside catalog and cutover. The
  // rejection handler attaches immediately so a later catalog failure cannot orphan it.
  const linkedSpeculations = new Map<
    AutoRouter,
    {
      models: Set<string>;
      outcome: Promise<{ ok: true; readyLinkedPairs: Set<string> } | { ok: false; error: unknown }>;
    }
  >();
  for (const [baseRouter, items] of activeByBaseRouter) {
    const models = measuredAsModelsForItems(items);
    const outcome = loadReadyLinkedPairs(db, baseRouter, [...models]).then(
      readyLinkedPairs => ({ ok: true as const, readyLinkedPairs }),
      (error: unknown) => ({ ok: false as const, error })
    );
    linkedSpeculations.set(baseRouter, { models, outcome });
  }
  // Start one deduplicated router-summary read per owner and base router alongside the catalog,
  // cutover and linked-pair reads. Rejection handlers attach immediately so a later catalog
  // failure cannot orphan a speculative read.
  const summaryOwnerKey = (ownerType: 'user' | 'org', ownerId: string, baseRouter: AutoRouter) =>
    `${baseRouter}\u0000${ownerType}\u0000${ownerId}`;
  const summaryInputs = new Map<
    string,
    {
      ownerType: 'user' | 'org';
      ownerId: string;
      routerIds: Set<string>;
    }
  >();
  for (const { context } of active) {
    if (context.routerId === undefined) continue;
    const key = summaryOwnerKey(context.ownerType, context.ownerId, context.baseRouter);
    const input = summaryInputs.get(key);
    if (input) input.routerIds.add(context.routerId);
    else
      summaryInputs.set(key, {
        ownerType: context.ownerType,
        ownerId: context.ownerId,
        routerIds: new Set([context.routerId]),
      });
  }
  const summarySpeculations = new Map<
    string,
    {
      routerIds: Set<string>;
      outcome: Promise<
        | {
            ok: true;
            benchmarkSummaries: Awaited<ReturnType<typeof listLatestBenchmarkSummariesForRouters>>;
          }
        | { ok: false; error: unknown }
      >;
    }
  >();
  for (const [key, input] of summaryInputs) {
    const outcome = listLatestBenchmarkSummariesForRouters(db, {
      ownerType: input.ownerType,
      ownerId: input.ownerId,
      routerIds: [...input.routerIds],
    }).then(
      benchmarkSummaries => ({ ok: true as const, benchmarkSummaries }),
      (error: unknown) => ({ ok: false as const, error })
    );
    summarySpeculations.set(key, { routerIds: input.routerIds, outcome });
  }
  const [catalogResult, cutoverResult] = await Promise.all([catalogOutcome, cutoverOutcome]);
  const catalog = catalogResult.ok ? catalogResult.catalog : null;
  const cutoverAt = cutoverResult.ok ? cutoverResult.cutoverAt : null;
  const catalogIndex = catalog ? createBenchmarkModelCatalogIndex(catalog) : null;

  const pending = active.filter(item => {
    if (!catalogResult.ok && contextNeedsCatalog(item.context)) {
      results[item.index] = failedStatus(catalogResult.error);
      return false;
    }
    if (!cutoverResult.ok) {
      results[item.index] = failedStatus(cutoverResult.error);
      return false;
    }
    return true;
  });
  if (pending.length === 0) return results as DetailedCustomRouterStatus[];

  const byBaseRouter = new Map<AutoRouter, typeof pending>();
  for (const item of pending) {
    const list = byBaseRouter.get(item.context.baseRouter);
    if (list) list.push(item);
    else byBaseRouter.set(item.context.baseRouter, [item]);
  }

  const processBaseRouter = async (baseRouter: AutoRouter, items: typeof pending) => {
    const first = items[0];
    if (!first) return;
    let current: CurrentProfileContext;
    let readyLinkedPairs: Set<string>;
    try {
      current = currentProfileContextFromConfig(first.config);
      const speculation = linkedSpeculations.get(baseRouter);
      if (!speculation) throw new Error('missing linked-pair speculation');
      const speculated = await speculation.outcome;
      if (speculated.ok) {
        readyLinkedPairs = speculated.readyLinkedPairs;
      } else {
        const survivingModels = measuredAsModelsForItems(items);
        const excludedModels = [...speculation.models].some(model => !survivingModels.has(model));
        if (!catalogResult.ok && excludedModels) {
          // A failed catalog removed items whose models the speculative read covered; retry
          // only for the models the surviving catalog-independent items still need.
          readyLinkedPairs = await loadReadyLinkedPairs(db, baseRouter, [...survivingModels]);
        } else {
          throw speculated.error;
        }
      }
    } catch (error) {
      const failure = failedStatus(error);
      for (const item of items) results[item.index] = failure;
      return;
    }

    type ResolvedItem = {
      index: number;
      context: CustomRouterStatusRequest;
      resolved: ResolvedCustomRouterEntry[];
    };
    const resolvedItems: ResolvedItem[] = [];
    for (const item of items) {
      try {
        const { resolved } = await resolveCustomRouterEntries(
          item.context.entries,
          item.context.clientEvalEntryKeys,
          source,
          { db, router: baseRouter },
          { catalog, catalogIndex, readyLinkedPairs }
        );
        resolvedItems.push({ index: item.index, context: item.context, resolved });
      } catch (error) {
        results[item.index] = failedStatus(error);
      }
    }
    if (resolvedItems.length === 0) return;

    // One platform-profile read per unique base router across every resolved pair in the batch.
    const allPairs = resolvedItems.flatMap(item => platformPairs(item.resolved));
    type OwnerGroup = {
      ownerType: 'user' | 'org';
      ownerId: string;
      representative: CustomRouterStatusRequest;
      items: ResolvedItem[];
    };
    const owners = new Map<string, OwnerGroup>();
    for (const item of resolvedItems) {
      const key = `${item.context.ownerType}\u0000${item.context.ownerId}`;
      const group = owners.get(key);
      if (group) group.items.push(item);
      else
        owners.set(key, {
          ownerType: item.context.ownerType,
          ownerId: item.context.ownerId,
          representative: item.context,
          items: [item],
        });
    }

    // Platform and owner reads all depend only on `resolvedItems`, so they run concurrently and
    // each failure is confined to the items that needed the failed read.
    const platformRowsOutcome = loadProfileRowsForPairs(db, baseRouter, allPairs).then(
      rows => ({ ok: true as const, rows: groupPlatformRows(rows) }),
      (error: unknown) => ({ ok: false as const, error })
    );
    const ownerReadsOutcome = Promise.all(
      [...owners.values()].map(async group => {
        const needClientRows = group.items.some(item =>
          item.resolved.some(entry => entry.measuredBy === 'client')
        );
        const routerIds = [
          ...new Set(
            group.items
              .map(item => item.context.routerId)
              .filter((routerId): routerId is string => routerId !== undefined)
          ),
        ];
        const readBenchmarkSummaries = async () => {
          const speculation = summarySpeculations.get(
            summaryOwnerKey(group.ownerType, group.ownerId, baseRouter)
          );
          if (!speculation || routerIds.length === 0) {
            return {
              paused: new Map<string, CustomRouterPausedBenchmark>(),
              active: new Map<string, CustomRouterActiveBenchmark>(),
            };
          }
          const speculated = await speculation.outcome;
          if (speculated.ok) return speculated.benchmarkSummaries;
          const survivingRouterIds = new Set(routerIds);
          const excludedRouterIds = [...speculation.routerIds].some(
            routerId => !survivingRouterIds.has(routerId)
          );
          if (excludedRouterIds) {
            // A failed catalog or resolution step removed items whose router ids the speculative
            // read covered; retry only for the ids the surviving items still need.
            return listLatestBenchmarkSummariesForRouters(db, {
              ownerType: group.ownerType,
              ownerId: group.ownerId,
              routerIds,
            });
          }
          throw speculated.error;
        };
        try {
          const [clientRows, paidRequestedPairs, legacy, benchmarkSummaries] = await Promise.all([
            needClientRows
              ? listOwnerClientProfilesWithRollups(db, group.representative, baseRouter).then(
                  groupClientProfilesByPair
                )
              : Promise.resolve(new Map<string, ClientProfileRow[]>()),
            listPaidRequestedPairs(db, {
              ownerType: group.ownerType,
              ownerId: group.ownerId,
              router: baseRouter,
              engineIdentity: current.engineIdentity,
              models: [
                ...new Set(
                  group.items.flatMap(item => platformPairs(item.resolved).map(pair => pair.model))
                ),
              ],
            }),
            readLegacyServingTargets(
              db,
              group.representative,
              baseRouter,
              group.items.flatMap(item =>
                item.resolved
                  .filter(entry => entry.measuredBy === 'platform' && entry.servingPin === null)
                  .map(entry => entry.entry.model)
              )
            ),
            readBenchmarkSummaries(),
          ]);
          return {
            ok: true as const,
            group,
            reads: { clientRows, paidRequestedPairs, legacy, benchmarkSummaries },
          };
        } catch (error) {
          return { ok: false as const, group, error };
        }
      })
    );
    const [platformRowsResult, ownerReads] = await Promise.all([
      platformRowsOutcome,
      ownerReadsOutcome,
    ]);
    if (!platformRowsResult.ok) {
      const failure = failedStatus(platformRowsResult.error);
      for (const item of resolvedItems) results[item.index] = failure;
      return;
    }
    const platformRows = platformRowsResult.rows;
    for (const ownerRead of ownerReads) {
      if (!ownerRead.ok) {
        const failure = failedStatus(ownerRead.error);
        for (const item of ownerRead.group.items) {
          results[item.index] = failure;
        }
        continue;
      }
      const { clientRows, paidRequestedPairs, legacy, benchmarkSummaries } = ownerRead.reads;
      for (const item of ownerRead.group.items) {
        const routerId = item.context.routerId;
        results[item.index] = {
          ok: true,
          ...statusResponseFromMeasurements(item.context, {
            current,
            resolved: item.resolved,
            catalogIndex,
            platformRows,
            clientRows,
            cutoverAt,
            paidRequestedPairs,
            legacy,
            pausedBenchmark:
              routerId === undefined
                ? undefined
                : (benchmarkSummaries.paused.get(routerId) ?? null),
            activeBenchmark:
              routerId === undefined
                ? undefined
                : (benchmarkSummaries.active.get(routerId) ?? null),
          }),
        };
      }
    }
  };

  await Promise.all(
    [...byBaseRouter].map(([baseRouter, items]) => processBaseRouter(baseRouter, items))
  );
  return results as DetailedCustomRouterStatus[];
}

/**
 * Readiness fingerprint for one pool's table, computed without building it: the ready contributor
 * identity the table ranks (logical candidate + variant + measuring run id), plus the knobs that
 * decide whether a candidate competes at all. The serving Worker probes it before rebuilding, so a
 * newly ready measurement — from any payer — invalidates its cache within seconds instead of after
 * the TTL, at the cost of one indexed profile read per context.
 *
 * It reads only the rows the entries already resolve to; it never admits, writes or changes
 * ranking. It is not the table's `version` (that also hashes prices and summaries), so a matching
 * fingerprint means "the ready set a pool ranks is unchanged", never "the built table is identical".
 */
export async function computeCustomRouterReadinessVersion(
  db: D1Database,
  config: PolicySettingSource,
  context: CustomRouterBenchmarkContext,
  source: CatalogSource
): Promise<string> {
  const current = currentProfileContextFromConfig(config);
  const clientEval = new Set(context.clientEvalEntryKeys);
  const platformEntries = context.entries.filter(
    entry => entry.kind === 'gateway' && !clientEval.has(customRouterEntryKey(entry))
  );
  // Client-only pools have no platform-measured contributor, so readiness needs neither the
  // catalog nor any D1 read.
  let contributors: { runId: string; model: string; variant: string | null }[] = [];
  if (platformEntries.length > 0) {
    const { resolved } = await resolveCustomRouterEntries(platformEntries, [], source, {
      db,
      router: context.baseRouter,
    });
    const rows = await loadReadyProfileRowsForPairs(
      db,
      context.baseRouter,
      platformPairs(resolved)
    );
    // Same candidate ids and source multiplicity the table's own version hash counts, so a
    // fingerprint match means the ranked set is unchanged.
    contributors = resolveReadyPlatformRows(current, resolved, groupPlatformRows(rows)).map(
      ready => ({ runId: ready.runId, model: ready.candidate, variant: ready.pair.variant })
    );
  }
  return computeRegistryRoutingTableVersion(contributors, {
    engineIdentity: current.engineIdentity,
    ...routingTablePolicyKnobs(config, context.baseRouter),
  });
}

/**
 * Read-only add-time check for the pool editor: resolve each asked model (an alias included) to the
 * exact gateway pairs at the live base router and report the pairs whose registry row is
 * permanently unavailable. It reads the registry only: it never writes a pending row, never admits
 * a benchmark and never spends.
 *
 * Deliberately broader than `listCurrentFailedProfiles` on two axes, both of which would otherwise
 * hide a real verdict from the editor:
 * - every repetition count at the live engine identity, because permanence is a property of the
 *   model (unsupported tool use, delisted, context too small), not of how many repetitions a run
 *   happened to use; and
 * - every queue flag, because a row's `user_requested`/`platform_requested` flags say who last
 *   wanted it, not whether the model can be measured.
 * It stays on the live engine identity: an engine bump is a new measurement regime, so an older
 * engine's terminal verdict no longer proves anything about the pair that would be measured now.
 */
export async function lookupCustomRouterBlockers(
  db: D1Database,
  config: PolicySettingSource,
  request: CustomRouterBlockedModelsRequest,
  source: CatalogSource
): Promise<CustomRouterBlockedModelsResponse> {
  const current = currentProfileContextFromConfig(config);
  const [catalog, rows] = await Promise.all([
    fetchBenchmarkModelCatalog(source.catalogEnv, source.fetchImpl),
    drizzle(db)
      .select()
      .from(benchmarkProfiles)
      .where(
        and(
          inArray(benchmarkProfiles.status, ['failed', 'unavailable']),
          eq(benchmarkProfiles.router, current.router ?? 'efficient'),
          eq(benchmarkProfiles.engine_identity, current.engineIdentity)
        )
      )
      .orderBy(asc(benchmarkProfiles.model), asc(benchmarkProfiles.variant)),
  ]);
  const catalogIndex = createBenchmarkModelCatalogIndex(catalog);
  const permanent = new Map<
    string,
    { model: string; variant: string | null; failure: BenchmarkProfileFailure }
  >();
  for (const row of rows) {
    const failure = wireProfileFailure(parseProfileState(row));
    if (failure?.kind !== 'permanent') continue;
    const variant = variantFromStorage(row.variant);
    const key = benchmarkPairKey({ model: row.model, variant });
    // One verdict per pair: the first row wins, so the order stays deterministic.
    if (!permanent.has(key)) permanent.set(key, { model: row.model, variant, failure });
  }
  const failedPairs = [...permanent.values()];
  const blocked = request.models.flatMap(model => {
    const concrete = catalogIndex.modelVariants(model);
    if (!concrete) return [];
    return concrete.variants.flatMap(variant => {
      const match = failedPairs.find(
        entry => entry.model === concrete.model && entry.variant === variant
      );
      return match
        ? [
            {
              model,
              pair: { model: concrete.model, variant },
              failure: match.failure,
            },
          ]
        : [];
    });
  });
  return { router: request.router, blocked };
}
