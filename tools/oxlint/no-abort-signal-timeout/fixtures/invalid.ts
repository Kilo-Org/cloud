declare const controller: AbortController;
declare const fallback: AbortSignal | undefined;
declare function choose(condition: boolean): AbortSignal;

export function uncancellableTimeoutCalls() {
  AbortSignal.timeout(1_000); // reported
  AbortSignal['timeout'](1_000); // reported
  AbortSignal[`timeout`](1_000); // reported
  AbortSignal?.timeout(1_000); // reported
  globalThis.AbortSignal.timeout(1_000); // reported
  globalThis['AbortSignal']['timeout'](1_000); // reported
  globalThis?.AbortSignal?.timeout?.(1_000); // reported
  AbortSignal.any([controller.signal, AbortSignal.timeout(1_000)]); // reported
  fallback ?? AbortSignal.timeout(1_000); // reported
  fallback || AbortSignal.timeout(1_000); // reported
  choose(true) ? AbortSignal.timeout(1_000) : controller.signal; // reported
  void (AbortSignal.timeout(1_000) as AbortSignal); // reported
  const nested = () => AbortSignal.timeout(1_000); // reported
  nested();
}
