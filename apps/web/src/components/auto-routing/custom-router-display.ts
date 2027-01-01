import {
  AUTO_ROUTING_CUSTOM_ROUTERS_PATH,
  AUTO_ROUTING_PLATFORM_MEASUREMENTS_PATH,
  PlatformMeasurementsResponseSchema,
  CustomRouterErrorResponseSchema,
  CustomRouterListResponseSchema,
  CustomRouterResponseSchema,
  customRouterPath,
  type AutoRouter,
  type AutoRoutingMode,
  type CustomRouterEntryRef,
  type CustomRouterListEntry,
  type CustomRouterListResponse,
  type OwnerType,
  type CustomRouterSummary,
} from '@kilocode/auto-routing-contracts';
import type { QueryClient } from '@tanstack/react-query';
import { adminFetch } from '@/lib/admin/admin-fetch';

export const BASE_ROUTER_OPTIONS: Array<{ value: AutoRouter; label: string }> = [
  { value: 'efficient', label: 'Efficient' },
  { value: 'frontier', label: 'Frontier' },
];

export const MODE_OPTIONS: Array<{ value: AutoRoutingMode; label: string }> = [
  { value: 'cost_per_accuracy', label: 'Best accuracy per dollar' },
  { value: 'best_accuracy', label: 'Best accuracy' },
  { value: 'cheapest', label: 'Cheapest' },
];

export const CUSTOM_ROUTERS_POLL_INTERVAL_MS = 15_000;
export const CUSTOM_ROUTERS_QUERY_KEY_PREFIX = 'auto-routing-custom-routers' as const;

export function customRoutersQueryKey(
  organizationId: string | undefined,
  viewerKey?: string | null
) {
  const base = [CUSTOM_ROUTERS_QUERY_KEY_PREFIX, organizationId ?? 'personal'] as const;
  return viewerKey === undefined ? base : ([...base, viewerKey ?? 'signed-out'] as const);
}

/** Clears every custom-router list cache, optionally keeping entries for the active viewer key. */
export function clearCustomRoutersQueries(
  queryClient: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>,
  keepViewerKey?: string
): void {
  const predicate = keepViewerKey
    ? (query: { queryKey: readonly unknown[] }) =>
        query.queryKey.length < 3 || query.queryKey[query.queryKey.length - 1] !== keepViewerKey
    : undefined;
  const filters = {
    queryKey: [CUSTOM_ROUTERS_QUERY_KEY_PREFIX],
    ...(predicate ? { predicate } : {}),
  };
  void queryClient.cancelQueries(filters);
  queryClient.removeQueries(filters);
}

function withOrganization(path: string, organizationId: string | undefined): string {
  return organizationId ? `${path}?${new URLSearchParams({ organizationId })}` : path;
}

export function customRoutersEndpoint(organizationId: string | undefined): string {
  return withOrganization(AUTO_ROUTING_CUSTOM_ROUTERS_PATH, organizationId);
}

export function customRouterItemEndpoint(
  scope: OwnerType,
  slug: string,
  organizationId: string | undefined
): string {
  return withOrganization(customRouterPath(scope, slug), organizationId);
}

export async function fetchPlatformMeasurements(
  baseRouter: AutoRouter,
  organizationId: string | undefined
) {
  const params = new URLSearchParams({ router: baseRouter });
  if (organizationId) params.set('organizationId', organizationId);
  const response = await adminFetch(`${AUTO_ROUTING_PLATFORM_MEASUREMENTS_PATH}?${params}`);
  if (!response.ok) throw new Error(await errorMessage(response));
  return PlatformMeasurementsResponseSchema.parse(await response.json());
}

export function entryLabel(entry: CustomRouterEntryRef): string {
  return entry.kind === 'gateway' ? entry.model : `${entry.provider}/${entry.model}`;
}
export const EMPTY_ALIAS_TARGETS: ReadonlyMap<string, string> = new Map();

export function aliasTargetsFromModels(
  models: ReadonlyArray<{ id: string; alias_target?: string }> | undefined
): Map<string, string> {
  const targets = new Map<string, string>();
  for (const model of models ?? []) {
    if (model.alias_target !== undefined) targets.set(model.id, model.alias_target);
  }
  return targets;
}

async function errorMessage(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => null);
  const parsed = CustomRouterErrorResponseSchema.safeParse(body);
  return parsed.success ? parsed.data.error.message : `Request failed (HTTP ${response.status})`;
}

export async function fetchCustomRouters(
  organizationId: string | undefined
): Promise<CustomRouterListResponse> {
  const response = await adminFetch(customRoutersEndpoint(organizationId));
  if (!response.ok) throw new Error(await errorMessage(response));
  return CustomRouterListResponseSchema.parse(await response.json());
}

export async function readCustomRouterResponse(response: Response): Promise<CustomRouterSummary> {
  if (!response.ok) throw new Error(await errorMessage(response));
  return CustomRouterResponseSchema.parse(await response.json()).router;
}

export async function deleteCustomRouter(
  router: Pick<CustomRouterSummary, 'scope' | 'slug'>,
  organizationId: string | undefined
): Promise<void> {
  const response = await adminFetch(
    customRouterItemEndpoint(router.scope, router.slug, organizationId),
    {
      method: 'DELETE',
    }
  );
  if (!response.ok) throw new Error(await errorMessage(response));
}

export type RoutingStatusKind =
  | 'active'
  | 'active-old-target'
  | 'active-older-benchmark'
  | 'benchmarking'
  | 'paused'
  | 'failed'
  | 'permanently-failed'
  | 'not-benchmarked'
  | 'unavailable'
  | 'needs-client-eval'
  | 'unknown';

export type EntryRoutingStatus = {
  kind: RoutingStatusKind;
  label: string;
  detail: string | null;
  tone: 'default' | 'muted' | 'warning' | 'destructive';
};

export type PausedRequestInfo = {
  reason: string | null;
  /**
   * Concrete models the paused request affects, from the server's summary.
   * Undefined when an older Worker cannot report them, so the caller can fall
   * back without claiming every model is affected.
   */
  models: readonly string[] | undefined;
};

type EntryRoutingInputs = {
  aliasTargets?: ReadonlyMap<string, string>;
  /** The pool's latest benchmark request is paused, with the models it covers. */
  paused?: PausedRequestInfo | null;
};

type EntryVariantStatus = CustomRouterListEntry['variants'][number];

export type EntryRowFacts = {
  label: string;
  pin: NonNullable<CustomRouterListEntry['servingPin']> | null;
  aliasTarget: string | null;
  serving: boolean;
  running: boolean;
  permanent: EntryVariantStatus | undefined;
  failed: EntryVariantStatus | undefined;
  fallback: EntryVariantStatus | undefined;
  fallbackTarget: string | null;
};

/**
 * Only ready/stale rows serve. The backend reports a usable old measurement as
 * ready/stale before any running row, so a lone `running` row is a first
 * measurement and serves nothing yet.
 */
function servesNow(entry: CustomRouterListEntry): boolean {
  return entry.variants.some(variant => variant.status === 'ready' || variant.status === 'stale');
}

function entryIdentityMatchesPausedModels(
  entry: CustomRouterListEntry,
  pausedModels: readonly string[]
): boolean {
  if (pausedModels.includes(entryLabel(entry.entry))) return true;
  // Status rows only carry the concrete target for failed variants, so an unpinned alias
  // entry's aliasTarget is what names the paused model for pending/running variants.
  if (entry.aliasTarget != null && pausedModels.includes(entry.aliasTarget)) return true;
  const pin =
    entry.servingPin ??
    (entry.entry.kind === 'gateway' ? entry.entry.servingPin : undefined) ??
    null;
  return pin !== null && pausedModels.includes(pin.model);
}

function entryMatchesPausedModels(
  entry: CustomRouterListEntry,
  pausedModels: readonly string[]
): boolean {
  return (
    entryIdentityMatchesPausedModels(entry, pausedModels) ||
    entry.variants.some(
      variant => variant.resolvedModel != null && pausedModels.includes(variant.resolvedModel)
    )
  );
}

function variantMatchesPausedModels(
  entry: CustomRouterListEntry,
  variant: EntryVariantStatus,
  pausedModels: readonly string[]
): boolean {
  return (
    entryIdentityMatchesPausedModels(entry, pausedModels) ||
    (variant.resolvedModel != null && pausedModels.includes(variant.resolvedModel))
  );
}

/**
 * The single interpretation of a status row shared by routing status and
 * benchmark warnings. The fallback target is the status row's concrete
 * `servingModel` first, then the catalog's alias target.
 */
export function entryRowFacts(
  entry: CustomRouterListEntry,
  aliasTargets?: ReadonlyMap<string, string>
): EntryRowFacts {
  const { variants } = entry;
  // A status-resolved target (including an explicit null) wins over the catalog map, which is
  // only consulted for older Worker responses that omit the field.
  const aliasTarget =
    entry.aliasTarget !== undefined
      ? entry.aliasTarget
      : (aliasTargets?.get(entry.entry.model) ?? null);
  const fallback = variants.find(variant => variant.servingFallback === true);
  return {
    label: entryLabel(entry.entry),
    pin:
      entry.servingPin ??
      (entry.entry.kind === 'gateway' ? entry.entry.servingPin : undefined) ??
      null,
    aliasTarget,
    serving: servesNow(entry),
    running: variants.some(variant => variant.status === 'pending' || variant.status === 'running'),
    permanent: variants.find(
      variant =>
        variant.failure?.kind === 'permanent' || variant.availability === 'permanent_failure'
    ),
    failed: variants.find(variant => variant.status === 'failed'),
    fallback,
    fallbackTarget: fallback?.servingModel ?? aliasTarget ?? null,
  };
}

/**
 * What one pool row is doing in routing right now. The states are exclusive and
 * overlap is expressed as detail: a row can serve comfortably, serve on an old
 * pinned target that needs another benchmark, serve older measurements, be
 * measuring, be paused, be permanently failed, or not be benchmarked at all.
 * A model nobody asked to measure is never presented as benchmarking or paused.
 *
 * Every state here is derived from rows the status API really sends: a permanent
 * failure is `variant.failure.kind === 'permanent'` or `availability:
 * 'permanent_failure'`, never a list-level `blocker` field no producer fills.
 */
export function entryRoutingStatus(
  entry: CustomRouterListEntry,
  inputs: EntryRoutingInputs = {}
): EntryRoutingStatus {
  const { variants } = entry;
  const { label, pin, aliasTarget, serving, running, permanent, fallback, fallbackTarget } =
    entryRowFacts(entry, inputs.aliasTargets);

  if (permanent !== undefined) {
    const reason =
      permanent.failure?.reason ??
      permanent.failureReason ??
      permanent.failure?.failureClass ??
      'The benchmark permanently failed';
    return {
      kind: 'permanently-failed',
      label: 'Permanently failed',
      detail: `${reason}.${
        serving
          ? ' Routing still uses its last usable measurement.'
          : ' It cannot serve this pool; replace it or choose another model.'
      }`,
      tone: 'destructive',
    };
  }

  // The saved pin's target is gone from the catalog, so the live alias target
  // serves instead. This must come before the plain "not benchmarked" fallback:
  // a dead pin on an unmeasured target is exactly the case the owner must see.
  if (fallback !== undefined) {
    const benchmarked = pin?.model ?? null;
    const target = fallbackTarget ?? "the alias's current target";
    const targetState = serving
      ? `Routing uses ${target}, which is measured in this pool.`
      : running
        ? `Requests go to ${target}; it is being measured now.`
        : `Requests go to ${target}, which has no measurement in this pool.`;
    return {
      kind: 'unavailable',
      label: serving ? 'Serving new alias target' : 'Benchmarked target no longer served',
      detail: [
        benchmarked !== null
          ? `The benchmarked target ${benchmarked} is no longer served.`
          : 'The benchmarked target for this alias is no longer served.',
        targetState,
        'Benchmark this pool again to pin the current target.',
      ].join(' '),
      tone: serving ? 'warning' : 'destructive',
    };
  }

  if (running) {
    return {
      kind: 'benchmarking',
      label: entry.entry.kind === 'client' ? 'Measuring here' : 'Benchmarking',
      detail: serving
        ? `Measuring ${label}. Routing keeps using its current measurement until this finishes.`
        : `Measuring ${label}. It cannot serve a route until this finishes.`,
      tone: 'default',
    };
  }

  if (inputs.paused != null && inputs.paused.models !== undefined && !serving) {
    if (entryMatchesPausedModels(entry, inputs.paused.models)) {
      return {
        kind: 'paused',
        label: 'Paused',
        detail:
          inputs.paused.reason ??
          'Benchmarking is paused. Start it again to continue measuring this model.',
        tone: 'warning',
      };
    }
  }

  if (variants.length === 0) {
    return {
      kind: 'unknown',
      label: 'Status unavailable',
      detail: null,
      tone: 'muted',
    };
  }

  const failed = variants.find(variant => variant.status === 'failed');
  if (failed !== undefined) {
    return {
      kind: 'failed',
      label: serving ? 'Active · benchmark failed' : 'Benchmark failed',
      detail: `${failed.failureReason ?? failed.failure?.reason ?? 'No reason was recorded.'}${
        serving
          ? ' Routing keeps its last usable measurement.'
          : ' Benchmark this pool again to retry it.'
      }`,
      tone: serving ? 'warning' : 'destructive',
    };
  }

  if (entry.needsClientEval) {
    return {
      kind: 'needs-client-eval',
      label: 'Not measured here',
      detail: 'Run the client eval from the CLI to measure this model in this pool.',
      tone: 'muted',
    };
  }

  if (!serving) {
    return {
      kind: 'not-benchmarked',
      label: 'Not benchmarked yet',
      detail: 'It cannot serve a route until this pool benchmarks it.',
      tone: 'muted',
    };
  }

  if (pin !== null && aliasTarget !== null && aliasTarget !== pin.model) {
    return {
      kind: 'active-old-target',
      label: 'Active on old target',
      detail: [
        `Serving the benchmarked ${pin.model};`,
        `the alias now resolves to ${aliasTarget}.`,
        'Benchmark this pool again to follow the alias.',
      ].join(' '),
      tone: 'warning',
    };
  }

  if (variants.some(variant => variant.status === 'stale')) {
    return {
      kind: 'active-older-benchmark',
      label: 'Active · older benchmark',
      detail: [
        'Routing uses its measurement from an older benchmark.',
        'It ranks in this pool; benchmark again to refresh it.',
      ].join(' '),
      tone: 'warning',
    };
  }

  return {
    kind: 'active',
    label: 'Active',
    detail: 'Serving routes from this pool.',
    tone: 'default',
  };
}

/**
 * True while a pool has a live paid benchmark request or a row has an active
 * benchmark (a pending or running variant) that can finish without the owner
 * clicking. Idle, failed, paused, and unbenchmarked rows stay stable, so they
 * must not keep the list polling.
 */
export function hasUnsettledEntries(routers: CustomRouterSummary[]): boolean {
  for (let r = 0; r < routers.length; r++) {
    const router = routers[r];
    // A preparing request has not enrolled its pairs yet, so the entries still
    // look idle while the request advances its staging slices.
    if (router.activeBenchmark != null) return true;
    // Paused requests can leave pending rows behind. Only the rows the paused request names stay
    // stable; other pending/running rows (e.g. an independent client eval or linked measurement)
    // can still settle on their own and must keep the poll alive.
    const pausedModels = router.pausedBenchmark?.pausedModels;
    const entries = router.entries;
    for (let e = 0; e < entries.length; e++) {
      const entry = entries[e];
      const variants = entry.variants;
      // Empty variant lists (a failed status fetch or a legacy response) render as "Status
      // unavailable" and recover through focus refetching rather than an endless poll.
      if (variants.length === 0) continue;
      let active = false;
      for (let v = 0; v < variants.length; v++) {
        const variant = variants[v];
        const status = variant.status;
        if (status !== 'pending' && status !== 'running') continue;
        if (
          router.pausedBenchmark != null &&
          (pausedModels === undefined || variantMatchesPausedModels(entry, variant, pausedModels))
        ) {
          continue;
        }
        active = true;
        break;
      }
      if (!active) continue;

      // Permanent failures and dead alias targets take precedence over
      // "benchmarking" in entryRoutingStatus, so they are not unsettled.
      let shadowed = false;
      for (let v = 0; v < variants.length; v++) {
        const variant = variants[v];
        if (
          variant.failure?.kind === 'permanent' ||
          variant.availability === 'permanent_failure' ||
          variant.servingFallback === true
        ) {
          shadowed = true;
          break;
        }
      }
      if (!shadowed) return true;
    }
  }
  return false;
}
