import { z } from 'zod';

/** The project namespace reserved for benchmark inference. */
const BENCHMARK_PROJECT_PREFIX = 'Auto-routing benchmarks';

/** The saved-pool slug grammar enforced by the auto-routing contracts. */
const BENCHMARK_PROJECT_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

const BenchmarkProjectRefSchema = z.object({
  scope: z.enum(['user', 'org']),
  slug: z.string().regex(BENCHMARK_PROJECT_SLUG_PATTERN),
  routerId: z.uuid(),
});

type BenchmarkProjectRef = z.infer<typeof BenchmarkProjectRefSchema>;

/** Suffix that marks a project row as benchmark spend rather than a real workspace. */
const BENCHMARK_LABEL_SUFFIX = ' (benchmark pool)';

function parseBenchmarkProjectId(value: string): BenchmarkProjectRef | null {
  if (value.length > 256) {
    return null;
  }
  const prefix = `${BENCHMARK_PROJECT_PREFIX} / `;
  if (!value.startsWith(prefix)) {
    return null;
  }
  const [scope, slug, routerId, extra] = value.slice(prefix.length).split('/');
  if (!scope || !slug || !routerId || extra !== undefined) {
    return null;
  }
  const parsed = BenchmarkProjectRefSchema.safeParse({ scope, slug, routerId });
  return parsed.success ? parsed.data : null;
}

function benchmarkLabel(benchmark: BenchmarkProjectRef, ambiguousSlug: boolean): string {
  const suffix = ambiguousSlug
    ? ` (benchmark pool, ${benchmark.routerId.slice(0, 8)})`
    : BENCHMARK_LABEL_SUFFIX;
  return `${benchmark.slug}${suffix}`;
}

/**
 * Display label for one usage project key.
 *
 * Benchmark spend is attributed to the reserved benchmark project namespace, so
 * its rows show the saved pool name instead of the raw identifier. Every other
 * project keeps its stored value, and the empty sentinel reads as unattributed.
 */
export function projectDisplayLabel(value: string, unattributedLabel: string): string {
  if (value === '') {
    return unattributedLabel;
  }
  const benchmark = parseBenchmarkProjectId(value);
  return benchmark ? benchmarkLabel(benchmark, false) : value;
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
  const parsed = values.flatMap(value => {
    const benchmark = parseBenchmarkProjectId(value);
    return benchmark ? [{ value, benchmark }] : [];
  });
  const slugCounts = new Map<string, number>();
  for (const { benchmark } of parsed) {
    slugCounts.set(benchmark.slug, (slugCounts.get(benchmark.slug) ?? 0) + 1);
  }
  const ambiguous = new Set([...slugCounts].filter(([, count]) => count > 1).map(([slug]) => slug));

  return new Map(
    values.map(value => {
      const benchmark = parseBenchmarkProjectId(value);
      let label = value;
      if (benchmark !== null) {
        label = benchmarkLabel(benchmark, ambiguous.has(benchmark.slug));
      } else if (value === '') {
        label = unattributedLabel;
      }
      return [value, label] as const;
    })
  );
}
