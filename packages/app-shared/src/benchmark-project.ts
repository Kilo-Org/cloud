/**
 * Shared, runtime-neutral benchmark project contract. Kept free of Zod and
 * other runtime imports so mobile can parse and label benchmark rows without
 * pulling the auto-routing contracts package into its dependency graph.
 */

/**
 * The project namespace reserved for benchmark inference. `microdollar_usage.project_id` of
 * a benchmark case request starts with this prefix, so an ordinary caller must never be able
 * to write it: the gateway strips a caller-supplied project id under this prefix and only the
 * authenticated benchmark assignment writes one.
 *
 * A pool-funded id is exactly `${prefix} / ${scope}/${slug}/${routerId}`: scope, saved-pool
 * slug and router UUID are all the pool table needs to group a row back to its pool and
 * concrete model, and it carries no owner identifier.
 *
 * The platform has no saved pool, so it uses the one reserved value
 * {@link BENCHMARK_PLATFORM_PROJECT_ID}. It is never a pool id, so the user-visible pool view
 * (which parses the scope form) never renders a platform row as a user's pool.
 */
export const BENCHMARK_PROJECT_PREFIX = 'Auto-routing benchmarks';

/** The saved-pool slug grammar, shared with the custom-router slug contract. */
export const CUSTOM_ROUTER_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export const BENCHMARK_PROJECT_SLUG_PATTERN = CUSTOM_ROUTER_SLUG_PATTERN;

export const BENCHMARK_PLATFORM_PROJECT_ID = `${BENCHMARK_PROJECT_PREFIX} / platform`;

const BENCHMARK_PROJECT_ID_MAX_LENGTH = 256;
const BENCHMARK_PROJECT_PREFIX_SEPARATOR = `${BENCHMARK_PROJECT_PREFIX} / `;
// RFC 9562 versions 1-8, plus the nil and max UUIDs accepted by z.uuid().
const BENCHMARK_ROUTER_ID_PATTERN =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;

/** A pool id: the only form that names a saved user or organization pool. */
export type BenchmarkProjectRef = {
  scope: 'user' | 'org';
  slug: string;
  routerId: string;
};

/**
 * The only way to read a pool project id. A bare `startsWith` check would accept
 * `Auto-routing benchmarks / junk`; this returns null unless scope, slug and UUID are exact.
 * The platform value also returns null, so a caller that renders pools never sees it.
 */
export function parseBenchmarkProjectId(
  value: string | null | undefined
): BenchmarkProjectRef | null {
  if (!value || value.length > BENCHMARK_PROJECT_ID_MAX_LENGTH) return null;
  if (!value.startsWith(BENCHMARK_PROJECT_PREFIX_SEPARATOR)) return null;
  const parts = value.slice(BENCHMARK_PROJECT_PREFIX_SEPARATOR.length).split('/');
  if (parts.length !== 3) return null;
  const [scope, slug, routerId] = parts;
  if (scope !== 'user' && scope !== 'org') return null;
  if (!slug || !BENCHMARK_PROJECT_SLUG_PATTERN.test(slug)) return null;
  if (!routerId || !BENCHMARK_ROUTER_ID_PATTERN.test(routerId)) return null;
  return { scope, slug, routerId };
}

/** True for any reserved benchmark project id: a pool id or the platform value. */
export function isBenchmarkProjectId(value: string | null | undefined): boolean {
  return value === BENCHMARK_PLATFORM_PROJECT_ID || parseBenchmarkProjectId(value) !== null;
}

/** Suffix that marks a project row as benchmark spend rather than a real workspace. */
const BENCHMARK_LABEL_SUFFIX = ' (benchmark pool)';

function benchmarkLabel(benchmark: BenchmarkProjectRef, ambiguousSlug: boolean): string {
  const suffix = ambiguousSlug
    ? ` (benchmark pool, ${benchmark.routerId.slice(0, 8)})`
    : BENCHMARK_LABEL_SUFFIX;
  return `${benchmark.slug}${suffix}`;
}

/**
 * Display label for one usage `project_id`.
 *
 * Benchmark spend is attributed to the reserved benchmark project namespace, so
 * its rows show the saved pool name instead of the raw identifier. Every other
 * project keeps its stored value, and the empty DBT sentinel reads as
 * unattributed.
 */
export function projectDisplayLabel(value: string, unattributedLabel: string): string {
  if (value === '') {
    return unattributedLabel;
  }
  const benchmark = parseBenchmarkProjectId(value);
  return benchmark ? `${benchmark.slug}${BENCHMARK_LABEL_SUFFIX}` : value;
}

/**
 * Labels for a set of project values, keyed by the full stored value so two
 * pools that share a slug never collapse into one row.
 *
 * A slug shared by more than one benchmark pool (a recreated pool, or the same
 * name in two child organizations) gets a short router-id suffix so the rows
 * stay distinguishable while both still read as the pool they belong to.
 */
export function projectDisplayLabels(
  values: readonly string[],
  unattributedLabel: string
): Map<string, string> {
  const parsed: BenchmarkProjectRef[] = [];
  for (const value of values) {
    const benchmark = parseBenchmarkProjectId(value);
    if (benchmark !== null) {
      parsed.push(benchmark);
    }
  }
  const slugCounts = new Map<string, number>();
  for (const benchmark of parsed) {
    slugCounts.set(benchmark.slug, (slugCounts.get(benchmark.slug) ?? 0) + 1);
  }
  const ambiguous = new Set([...slugCounts].filter(([, count]) => count > 1).map(([slug]) => slug));

  return new Map(
    values.map((value): [string, string] => {
      const benchmark = parseBenchmarkProjectId(value);
      if (benchmark !== null) {
        return [value, benchmarkLabel(benchmark, ambiguous.has(benchmark.slug))];
      }
      return [value, value === '' ? unattributedLabel : value];
    })
  );
}
