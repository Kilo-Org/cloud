type TimeoutFactory = { timeout: (ms: number) => AbortSignal };

const timeoutFactory: TimeoutFactory = {
  timeout: () => new AbortController().signal,
};

declare const controller: AbortController;
declare const other: TimeoutFactory & { AbortSignal: TimeoutFactory };
declare const withTimeoutSignal: () => Promise<void>;
declare const fetchWithTimeout: (...args: unknown[]) => Promise<Response>;

export async function acceptedTimeoutPatterns() {
  await withTimeoutSignal();
  await fetchWithTimeout(fetch, 'https://example.invalid/', undefined, 1_000);
  const timer = setTimeout(() => controller.abort(), 1_000);
  clearTimeout(timer);
  AbortSignal.any([controller.signal]);
  AbortSignal.abort();
  controller.abort();
  other.timeout(1_000);
  other.AbortSignal.timeout(1_000);
}

export function localShadowing() {
  const localAbortSignal = timeoutFactory;
  localAbortSignal.timeout(1_000);
  const AbortSignal = timeoutFactory;
  AbortSignal.timeout(1_000);
  {
    const AbortSignal = timeoutFactory;
    AbortSignal.timeout(1_000);
  }
  return AbortSignal.any([]);
}

export function parameterShadowing(AbortSignal: TimeoutFactory) {
  return AbortSignal.timeout(1_000);
}

export function classShadowing() {
  class AbortSignal {
    static timeout(_ms: number) {
      return controller.signal;
    }
  }
  AbortSignal.timeout(1_000);
}

export function globalThisShadowing() {
  function local(globalThis: { AbortSignal: TimeoutFactory }) {
    return globalThis.AbortSignal.timeout(1_000);
  }
  return local({ AbortSignal: timeoutFactory });
}

export function shadowedCallbackParameter() {
  const callbacks = [(AbortSignal: TimeoutFactory) => AbortSignal.timeout(1_000)];
  return callbacks[0]?.(timeoutFactory);
}
