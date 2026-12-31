/**
 * Runtime-neutral benchmark-project ID parsing and usage display-label mapping.
 *
 * Kept dependency-free so both web and mobile can share the exact same parsing
 * and formatting rules without pulling in platform or contract packages.
 */

/** The project namespace reserved for benchmark inference. */
export const BENCHMARK_PROJECT_PREFIX = 'Auto-routing benchmarks';

const BENCHMARK_PROJECT_PREFIX_SEPARATOR = `${BENCHMARK_PROJECT_PREFIX} / `;

/** The saved-pool slug grammar, shared with the custom-router slug contract. */
export const BENCHMARK_PROJECT_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

// The UUID shape the server accepts for router ids.
const BENCHMARK_ROUTER_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The platform-wide benchmark project id, which has no saved pool. */
export const BENCHMARK_PLATFORM_PROJECT_ID = `${BENCHMARK_PROJECT_PREFIX} / platform`;

/** Suffix that marks a project row as benchmark spend rather than a real workspace. */
const BENCHMARK_LABEL_SUFFIX = ' (benchmark pool)';

/** A pool id: the only form that names a saved user or organization pool. */
export type BenchmarkProjectRef = Readonly<{
  scope: 'user' | 'org';
  slug: string;
  routerId: string;
}>;

/**
 * The only way to read a pool project id. A bare `startsWith` check would accept
 * `Auto-routing benchmarks / junk`; this returns null unless scope, slug and UUID are exact.
 * The platform value also returns null, so a caller that renders pools never sees it.
 */
export function parseBenchmarkProjectId(value: string): BenchmarkProjectRef | null {
  if (value.length > 256 || !value.startsWith(BENCHMARK_PROJECT_PREFIX_SEPARATOR)) {
    return null;
  }
  const [scope, slug, routerId, extra] = value
    .slice(BENCHMARK_PROJECT_PREFIX_SEPARATOR.length)
    .split('/');
  if (scope !== 'user' && scope !== 'org') {
    return null;
  }
  if (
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
export function isBenchmarkProjectId(value: string): boolean {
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
