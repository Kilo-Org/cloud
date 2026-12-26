import { revalidatePath } from 'next/cache';
import { invalidateModelStatsCache } from '@kilocode/web-shared/lib/model-stats/model-stats-cache';

/**
 * Clears the in-process model-stats snapshot cache and revalidates both public
 * stats routes. Every admin mutation that changes model stats or promotes eval
 * data uses this so the cache and rendered routes cannot drift apart.
 */
export function invalidateAndRevalidateModelStats(): void {
  invalidateModelStatsCache();
  revalidatePath('/api/models/stats');
  revalidatePath('/api/models/stats/[slug]', 'page');
}
