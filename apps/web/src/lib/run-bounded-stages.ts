/**
 * Run independent async stages with bounded concurrency, preserving each
 * stage's settled outcome at its original index. A rejected stage never stops
 * the other stages from settling.
 */
export async function runBoundedStages<T>(
  stages: readonly (() => Promise<T>)[],
  concurrency: number
): Promise<PromiseSettledResult<T>[]> {
  const outcomes: PromiseSettledResult<T>[] = new Array(stages.length);
  let nextIndex = 0;
  const run = async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      const stage = stages[index];
      if (!stage) return;
      const [outcome] = await Promise.allSettled([Promise.resolve().then(() => stage())]);
      outcomes[index] = outcome;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, stages.length) }, () => run()));
  return outcomes;
}
