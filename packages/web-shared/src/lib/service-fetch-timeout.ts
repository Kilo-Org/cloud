// Next.js can load separate copies of this class in route and instrumentation bundles.
const SERVICE_FETCH_TIMEOUT = Symbol.for('kilocode.service-fetch-timeout');

export class ServiceFetchTimeoutError extends Error {
  readonly [SERVICE_FETCH_TIMEOUT] = true;

  constructor(
    readonly budgetMs: number,
    readonly totalBudgetMs: number = budgetMs,
    readonly stage: 'operation' | 'credential' | 'fetch_headers' | 'response_body' = 'operation'
  ) {
    super(`Internal service did not respond within ${totalBudgetMs}ms`);
    this.name = 'ServiceFetchTimeoutError';
  }
}

export function isServiceFetchTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    SERVICE_FETCH_TIMEOUT in error &&
    error[SERVICE_FETCH_TIMEOUT] === true
  );
}
