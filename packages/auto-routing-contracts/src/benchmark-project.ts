import * as z from 'zod';
import {
  BENCHMARK_PLATFORM_PROJECT_ID,
  BENCHMARK_PROJECT_ID_MAX_LENGTH,
  BENCHMARK_PROJECT_PREFIX,
  BENCHMARK_PROJECT_SLUG_PATTERN,
  type BenchmarkProjectRef,
  type BenchmarkProjectScope,
  isBenchmarkProjectId,
  parseBenchmarkProjectId,
} from '@kilocode/app-shared/utils';
import { CustomRouterSlugSchema } from './custom-router';
import { OwnerTypeSchema } from './owner';

export {
  BENCHMARK_PLATFORM_PROJECT_ID,
  BENCHMARK_PROJECT_ID_MAX_LENGTH,
  BENCHMARK_PROJECT_PREFIX,
  BENCHMARK_PROJECT_SLUG_PATTERN,
  isBenchmarkProjectId,
  parseBenchmarkProjectId,
  type BenchmarkProjectRef,
  type BenchmarkProjectScope,
};

const BenchmarkProjectRefSchema = z.object({
  scope: OwnerTypeSchema,
  slug: CustomRouterSlugSchema,
  routerId: z.uuid(),
});

export const BenchmarkProjectIdSchema = z
  .string()
  .max(BENCHMARK_PROJECT_ID_MAX_LENGTH)
  .refine(value => isBenchmarkProjectId(value), { message: 'Not a benchmark project id' });

/** Throws instead of emitting an id the parser would reject. */
export function benchmarkProjectId(ref: BenchmarkProjectRef): string {
  const parsed = BenchmarkProjectRefSchema.safeParse(ref);
  if (!parsed.success) throw new Error(`invalid benchmark project ref: ${parsed.error.message}`);
  const { scope, slug, routerId } = parsed.data;
  return `${BENCHMARK_PROJECT_PREFIX} / ${scope}/${slug}/${routerId}`;
}
