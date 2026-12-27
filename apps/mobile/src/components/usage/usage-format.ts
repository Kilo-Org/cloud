import { fromMicrodollars } from '@kilocode/app-shared/utils';

import { formatPrefixedMoney, formatPrefixedUsd } from '@/lib/format';
import { computeHourlyUsdFromCentsPerSecond } from '@/lib/session-compute-total';

const BENCHMARK_PROJECT_PREFIX = 'Auto-routing benchmarks';
const BENCHMARK_PROJECT_SUFFIX = ' (benchmark pool)';
const BENCHMARK_PROJECT_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const BENCHMARK_PROJECT_ROUTER_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type BenchmarkProjectRef = Readonly<{
  slug: string;
  routerId: string;
}>;

/** Read a saved benchmark pool's reserved project id; malformed or platform ids stay raw. */
function parseBenchmarkProjectId(value: string): BenchmarkProjectRef | null {
  if (value === '' || value.length > 256) {
    return null;
  }
  const prefix = `${BENCHMARK_PROJECT_PREFIX} / `;
  if (!value.startsWith(prefix)) {
    return null;
  }
  const parts = value.slice(prefix.length).split('/');
  if (parts.length !== 3) {
    return null;
  }
  const [scope, slug, routerId] = parts;
  if (
    (scope !== 'user' && scope !== 'org') ||
    slug === undefined ||
    routerId === undefined ||
    !BENCHMARK_PROJECT_SLUG_PATTERN.test(slug) ||
    !BENCHMARK_PROJECT_ROUTER_ID_PATTERN.test(routerId)
  ) {
    return null;
  }
  return { slug, routerId };
}

/**
 * Display label for one usage project id. The empty warehouse sentinel reads as
 * unattributed, a saved benchmark pool shows its slug instead of the reserved
 * identifier, and every other project keeps its stored value.
 */
export function projectDisplayLabel(value: string, unattributedLabel: string): string {
  if (value === '') {
    return unattributedLabel;
  }
  const benchmark = parseBenchmarkProjectId(value);
  return benchmark ? `${benchmark.slug}${BENCHMARK_PROJECT_SUFFIX}` : value;
}

/**
 * Display labels for a set of project values, keyed by the full stored id.
 * Pools that share a slug add a short router-id suffix so their rows stay
 * distinguishable instead of collapsing to the same label.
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
  // Two router ids can share a leading or trailing run of characters, so a
  // fixed slice alone can still collide. Compare the full ids within each slug
  // and fall back to the whole router id only when the short suffix is not
  // enough to keep the rows distinct.
  const suffixCounts = new Map<string, number>();
  for (const { benchmark } of parsed) {
    if (ambiguous.has(benchmark.slug)) {
      const key = `${benchmark.slug}\0${benchmark.routerId.slice(-8)}`;
      suffixCounts.set(key, (suffixCounts.get(key) ?? 0) + 1);
    }
  }

  return new Map(
    values.map(value => {
      const benchmark = parseBenchmarkProjectId(value);
      if (benchmark === null) {
        return [value, value === '' ? unattributedLabel : value];
      }
      if (!ambiguous.has(benchmark.slug)) {
        return [value, projectDisplayLabel(value, unattributedLabel)];
      }
      const shortKey = `${benchmark.slug}\0${benchmark.routerId.slice(-8)}`;
      const suffix =
        (suffixCounts.get(shortKey) ?? 0) > 1 ? benchmark.routerId : benchmark.routerId.slice(-8);
      return [value, `${benchmark.slug} (benchmark pool, ${suffix})`];
    })
  );
}

/**
 * A compute charge in web's six-digit precision. Sub-cent segments are real
 * charges, so the row keeps all six fraction digits instead of rounding a real
 * charge to a zero balance.
 */
export function formatComputeAmount(microdollars: number, locale: string): string {
  return formatPrefixedUsd(fromMicrodollars(microdollars), locale, {
    minimumFractionDigits: 6,
    maximumFractionDigits: 6,
  });
}

/** The hourly rate a compute charge row was billed at, matching the session compute sheet. */
export function formatComputeHourlyRate(rateCentsPerSecond: number, locale: string): string {
  return formatPrefixedMoney(computeHourlyUsdFromCentsPerSecond(rateCentsPerSecond), locale);
}

/**
 * A cost in the shape its own scale reads: the warehouse stores microdollars
 * and web's usage dashboard shows dollars, so the same conversion keeps the two
 * surfaces telling the same number.
 */
export function formatUsageCost(value: number, locale: string): string {
  return formatPrefixedMoney(fromMicrodollars(value), locale);
}

/**
 * A per-request average, which is usually a fraction of a cent: web formats
 * this one field with four fraction digits (`formatMicrodollars(value, 4)`), so
 * four digits keep a real $0.0043 from reading as no cost. The symbol leads like
 * every other amount on the screen.
 */
export function formatUsageCostPrecise(value: number, locale: string): string {
  return formatPrefixedUsd(fromMicrodollars(value), locale, {
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  });
}

/**
 * Turns a dimension key into a label. The warehouse stores slug-ish feature and
 * mode names (`code-review`, `smoke_mode`), and web's dashboard title-cases them
 * for display. Casing follows the reader's language: a Turkish `i` upper-cases
 * to `İ`, which a bare `toUpperCase()` would get wrong.
 */
export function humanizeDimension(value: string, locale: string): string {
  if (!value) {
    return value;
  }
  return value
    .replaceAll(/[-_]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map(word => word.charAt(0).toLocaleUpperCase(locale) + word.slice(1).toLocaleLowerCase(locale))
    .join(' ');
}
