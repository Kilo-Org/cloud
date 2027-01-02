export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, Math.floor(concurrency) || 1), items.length);
  let nextIndex = 0;
  let aborted = false;
  let firstError: unknown;
  let hasError = false;

  const run = async () => {
    while (!aborted) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        aborted = true;
        throw error;
      }
    }
  };

  await Promise.allSettled(Array.from({ length: workerCount }, () => run()));
  if (hasError) throw firstError;
  return results;
}
