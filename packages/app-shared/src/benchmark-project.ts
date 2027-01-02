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
export const BENCHMARK_PROJECT_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export const BENCHMARK_PLATFORM_PROJECT_ID = `${BENCHMARK_PROJECT_PREFIX} / platform`;

export const BENCHMARK_PROJECT_ID_MAX_LENGTH = 256;

const BENCHMARK_PROJECT_PREFIX_SEPARATOR = `${BENCHMARK_PROJECT_PREFIX} / `;

/** Suffix that marks a project row as benchmark spend rather than a real workspace. */
const BENCHMARK_LABEL_SUFFIX = ' (benchmark pool)';

// RFC 9562 UUIDs, matching Zod v4's `z.uuid()`: versions 1-8 with the 8/9/a/b variant,
// plus the nil and max UUIDs.
const BENCHMARK_ROUTER_ID_PATTERN =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;

export type BenchmarkProjectScope = 'user' | 'org';

export type BenchmarkProjectRef = Readonly<{
  scope: BenchmarkProjectScope;
  slug: string;
  routerId: string;
}>;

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
  const [scope, slug, routerId, extra] = value
    .slice(BENCHMARK_PROJECT_PREFIX_SEPARATOR.length)
    .split('/');
  if (
    (scope !== 'user' && scope !== 'org') ||
    slug === undefined ||
    routerId === undefined ||
    extra !== undefined ||
    !BENCHMARK_PROJECT_SLUG_PATTERN.test(slug) ||
    !BENCHMARK_ROUTER_ID_PATTERN.test(routerId)
  ) {
    return null;
  }
  return { scope, slug, routerId };
}

/** True for any reserved benchmark project id: a pool id or the platform value. */
export function isBenchmarkProjectId(value: string | null | undefined): boolean {
  return value === BENCHMARK_PLATFORM_PROJECT_ID || parseBenchmarkProjectId(value) !== null;
}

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
  const distinct = [...new Set(values)];
  const parsed = new Map<string, BenchmarkProjectRef | null>();
  const slugCounts = new Map<string, number>();
  for (const value of distinct) {
    const benchmark = parseBenchmarkProjectId(value);
    parsed.set(value, benchmark);
    if (benchmark !== null) {
      slugCounts.set(benchmark.slug, (slugCounts.get(benchmark.slug) ?? 0) + 1);
    }
  }
  const ambiguous = new Set([...slugCounts].filter(([, count]) => count > 1).map(([slug]) => slug));

  return new Map(
    values.map((value): [string, string] => {
      const benchmark = parsed.get(value) ?? null;
      if (benchmark !== null) {
        return [value, benchmarkLabel(benchmark, ambiguous.has(benchmark.slug))];
      }
      return [value, value === '' ? unattributedLabel : value];
    })
  );
}
