/**
 * Maps items with bounded concurrency while preserving input order.
 *
 * Concurrency is floored to an integer, values below 1 or `NaN` clamp to 1,
 * and `Infinity` caps at `items.length`. Dispatch stops on the first rejection or synchronous
 * throw (fail-fast), while already in-flight work is allowed to drain before
 * the returned promise rejects with the chronologically first caught error.
 * Remaining items are not attempted after a failure.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];

  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, Math.floor(concurrency) || 1), items.length);
  const entries = items.entries();
  let failed = false;
  let firstError: unknown;

  const worker = async () => {
    for (;;) {
      if (failed) return;
      const next = entries.next();
      if (next.done) return;
      const [index, item] = next.value;
      try {
        results[index] = await fn(item, index);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (failed) throw firstError;
  return results;
}
