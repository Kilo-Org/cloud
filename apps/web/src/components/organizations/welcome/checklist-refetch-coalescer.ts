export const CHECKLIST_REFETCH_FRESHNESS_MS = 5_000;

export type ChecklistRefetchResult = {
  data?: unknown;
  isError?: boolean;
};

export type ChecklistRefetchCoalescerOptions<T extends ChecklistRefetchResult> = {
  refetch: (options: { cancelRefetch: boolean }) => Promise<T>;
  freshnessMs?: number;
  now?: () => number;
};

export type ChecklistRefetchCoalescer<T extends ChecklistRefetchResult> = {
  refetch: () => Promise<T>;
  reset: () => void;
};

function isSuccessfulResult(result: ChecklistRefetchResult): boolean {
  return !result.isError && result.data !== undefined && result.data !== null;
}

export function createChecklistRefetchCoalescer<T extends ChecklistRefetchResult>({
  refetch: requestRefetch,
  freshnessMs = CHECKLIST_REFETCH_FRESHNESS_MS,
  now = Date.now,
}: ChecklistRefetchCoalescerOptions<T>): ChecklistRefetchCoalescer<T> {
  let inFlight: Promise<T> | null = null;
  let cachedResult: T | null = null;
  let freshUntil = 0;
  let generation = 0;

  const refetch = () => {
    if (inFlight) return inFlight;
    if (cachedResult && now() < freshUntil) return Promise.resolve(cachedResult);

    const requestGeneration = generation;
    const promise = requestRefetch({ cancelRefetch: false }).then(
      result => {
        if (generation !== requestGeneration) return result;
        if (inFlight === promise) inFlight = null;
        if (isSuccessfulResult(result)) {
          cachedResult = result;
          freshUntil = now() + freshnessMs;
        } else {
          cachedResult = null;
          freshUntil = 0;
        }
        return result;
      },
      error => {
        if (generation === requestGeneration) {
          if (inFlight === promise) inFlight = null;
          cachedResult = null;
          freshUntil = 0;
        }
        throw error;
      }
    );
    inFlight = promise;
    return promise;
  };

  const reset = () => {
    generation += 1;
    inFlight = null;
    cachedResult = null;
    freshUntil = 0;
  };

  return { refetch, reset };
}
