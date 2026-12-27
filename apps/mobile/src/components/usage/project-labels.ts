/**
 * Local copy templates for project display labels. Kept as strings so the
 * helpers stay pure and the screen supplies translated copy; the reserved
 * benchmark namespace parsing mirrors `@kilocode/auto-routing-contracts`
 * without adding that package to the mobile app's dependencies.
 */
export type ProjectLabelTemplates = Readonly<{
  unattributed: string;
  benchmarkPool: string;
  benchmarkPoolDisambiguated: string;
}>;

const BENCHMARK_PROJECT_PREFIX = 'Auto-routing benchmarks';
const BENCHMARK_PROJECT_MAX_LENGTH = 256;
const CUSTOM_ROUTER_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const RFC_UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;

type BenchmarkProjectRef = Readonly<{
  slug: string;
  routerId: string;
}>;

function parseBenchmarkProjectId(value: string): BenchmarkProjectRef | null {
  if (value.length === 0 || value.length > BENCHMARK_PROJECT_MAX_LENGTH) {
    return null;
  }
  const prefix = `${BENCHMARK_PROJECT_PREFIX} / `;
  if (!value.startsWith(prefix)) {
    return null;
  }
  const [scope, slug, routerId, extra] = value.slice(prefix.length).split('/');
  if (
    (scope !== 'user' && scope !== 'org') ||
    slug === undefined ||
    routerId === undefined ||
    extra !== undefined ||
    !CUSTOM_ROUTER_SLUG_PATTERN.test(slug) ||
    !RFC_UUID_PATTERN.test(routerId)
  ) {
    return null;
  }
  return { slug, routerId };
}

function formatTemplate(template: string, values: Readonly<Record<string, string>>): string {
  return template.replaceAll(/\{\{(\w+)\}\}/g, (match, name: string) => values[name] ?? match);
}

/**
 * Display label for one usage `project_id`.
 *
 * Benchmark spend is attributed to the reserved benchmark project namespace, so
 * its rows show the saved pool name instead of the raw identifier. Every other
 * project keeps its stored value, and the empty DBT sentinel reads as
 * unattributed.
 */
export function projectDisplayLabel(value: string, templates: ProjectLabelTemplates): string {
  if (value === '') {
    return templates.unattributed;
  }
  const benchmark = parseBenchmarkProjectId(value);
  if (benchmark === null) {
    return value;
  }
  return formatTemplate(templates.benchmarkPool, { slug: benchmark.slug });
}

/**
 * Labels for a set of project values, keyed by the full stored value so two
 * pools that share a slug never collapse into one row.
 *
 * A slug shared by more than one benchmark pool (a recreated pool, or the same
 * name in two child organizations) gets a short router-id suffix so the rows
 * stay distinguishable while both still read as the pool they belong to.
 */
function disambiguatedRouterIds(benchmarks: readonly BenchmarkProjectRef[]): Map<string, string> {
  const byRouterId = new Map(benchmarks.map(benchmark => [benchmark.routerId, benchmark.routerId]));
  const firstPrefixes = new Map(
    [...byRouterId.keys()].map(routerId => [routerId, routerId.slice(0, 8)])
  );
  if (new Set(firstPrefixes.values()).size === firstPrefixes.size) {
    return firstPrefixes;
  }
  // Router ids normally differ in their first eight characters, but a
  // synthetic or sequential id can share that prefix. Fall back to the tail so
  // two pools still receive distinct labels instead of the same one.
  const lastSuffixes = new Map(
    [...byRouterId.keys()].map(routerId => [routerId, routerId.slice(-8)])
  );
  if (new Set(lastSuffixes.values()).size === lastSuffixes.size) {
    return lastSuffixes;
  }
  return byRouterId;
}

export function projectDisplayLabels(
  values: readonly string[],
  templates: ProjectLabelTemplates
): Map<string, string> {
  const parsed = new Map<string, BenchmarkProjectRef>();
  const benchmarksBySlug = new Map<string, BenchmarkProjectRef[]>();
  for (const value of values) {
    const benchmark = parseBenchmarkProjectId(value);
    if (benchmark !== null && !parsed.has(value)) {
      parsed.set(value, benchmark);
      const slugBenchmarks = benchmarksBySlug.get(benchmark.slug) ?? [];
      slugBenchmarks.push(benchmark);
      benchmarksBySlug.set(benchmark.slug, slugBenchmarks);
    }
  }
  const routerIdsBySlug = new Map<string, Map<string, string>>();
  for (const [slug, benchmarks] of benchmarksBySlug) {
    if (benchmarks.length > 1) {
      routerIdsBySlug.set(slug, disambiguatedRouterIds(benchmarks));
    }
  }

  return new Map(
    values.map((value): [string, string] => {
      const benchmark = parsed.get(value);
      if (benchmark === undefined) {
        return [value, value === '' ? templates.unattributed : value];
      }
      const routerIds = routerIdsBySlug.get(benchmark.slug);
      if (routerIds !== undefined) {
        return [
          value,
          formatTemplate(templates.benchmarkPoolDisambiguated, {
            slug: benchmark.slug,
            routerId: routerIds.get(benchmark.routerId) ?? benchmark.routerId,
          }),
        ];
      }
      return [value, formatTemplate(templates.benchmarkPool, { slug: benchmark.slug })];
    })
  );
}
