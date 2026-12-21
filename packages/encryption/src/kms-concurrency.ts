/** At most this many Cloud KMS calls of one request run at a time, bounding a burst. */
export const KMS_CALL_CONCURRENCY = 8;

/**
 * Maps every item with at most `KMS_CALL_CONCURRENCY` calls in flight and keeps the input order.
 * The first failure starts no further work and rejects once the running calls settle.
 */
export async function mapWithKmsConcurrency<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  const pending = items.entries();
  let failure: { error: unknown } | undefined;
  async function run(): Promise<void> {
    for (const [index, item] of pending) {
      if (failure) return;
      try {
        results[index] = await work(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(KMS_CALL_CONCURRENCY, items.length) }, run));
  if (failure) throw failure.error;
  return results;
}
