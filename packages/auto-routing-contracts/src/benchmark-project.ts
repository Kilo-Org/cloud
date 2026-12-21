import * as z from 'zod';
import { CustomRouterSlugSchema, CUSTOM_ROUTER_SLUG_PATTERN } from './custom-router';
import { OwnerTypeSchema } from './owner';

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
export const BENCHMARK_PROJECT_SLUG_PATTERN = CUSTOM_ROUTER_SLUG_PATTERN;

export const BENCHMARK_PLATFORM_PROJECT_ID = `${BENCHMARK_PROJECT_PREFIX} / platform`;

const BenchmarkProjectRefSchema = z.object({
  scope: OwnerTypeSchema,
  slug: CustomRouterSlugSchema,
  routerId: z.uuid(),
});

/** A pool id: the only form that names a saved user or organization pool. */
export type BenchmarkProjectRef = z.infer<typeof BenchmarkProjectRefSchema>;

export const BenchmarkProjectIdSchema = z
  .string()
  .max(256)
  .refine(value => isBenchmarkProjectId(value), { message: 'Not a benchmark project id' });

/** Throws instead of emitting an id the parser would reject. */
export function benchmarkProjectId(ref: BenchmarkProjectRef): string {
  const parsed = BenchmarkProjectRefSchema.safeParse(ref);
  if (!parsed.success) throw new Error(`invalid benchmark project ref: ${parsed.error.message}`);
  const { scope, slug, routerId } = parsed.data;
  return `${BENCHMARK_PROJECT_PREFIX} / ${scope}/${slug}/${routerId}`;
}

/**
 * The only way to read a pool project id. A bare `startsWith` check would accept
 * `Auto-routing benchmarks / junk`; this returns null unless scope, slug and UUID are exact.
 * The platform value also returns null, so a caller that renders pools never sees it.
 */
export function parseBenchmarkProjectId(
  value: string | null | undefined
): BenchmarkProjectRef | null {
  if (!value || value.length > 256) return null;
  const prefix = `${BENCHMARK_PROJECT_PREFIX} / `;
  if (!value.startsWith(prefix)) return null;
  const [scope, slug, routerId, extra] = value.slice(prefix.length).split('/');
  if (!scope || !slug || !routerId || extra !== undefined) return null;
  const parsed = BenchmarkProjectRefSchema.safeParse({ scope, slug, routerId });
  return parsed.success ? parsed.data : null;
}

/** True for any reserved benchmark project id: a pool id or the platform value. */
export function isBenchmarkProjectId(value: string | null | undefined): boolean {
  return value === BENCHMARK_PLATFORM_PROJECT_ID || parseBenchmarkProjectId(value) !== null;
}
