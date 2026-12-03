export class ServiceFetchTimeoutError extends Error {
  constructor(
    readonly budgetMs: number,
    readonly totalBudgetMs: number = budgetMs,
    readonly stage: 'operation' | 'credential' | 'fetch_headers' | 'response_body' = 'operation'
  ) {
    super(`Internal service did not respond within ${totalBudgetMs}ms`);
    this.name = 'ServiceFetchTimeoutError';
  }
}
