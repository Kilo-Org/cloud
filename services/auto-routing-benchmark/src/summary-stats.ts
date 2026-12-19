import type { BenchmarkModelSummary } from '@kilocode/auto-routing-contracts';

type TokenAndRouteFields = Pick<
  BenchmarkModelSummary,
  | 'avgInputTokens'
  | 'avgCachedInputTokens'
  | 'avgOutputTokens'
  | 'avgReasoningTokens'
  | 'routeAccuracy'
>;

export class SummaryGroup {
  count = 0;
  scoreSum = 0;
  costSum = 0;
  costCount = 0;
  latencySum = 0;
  errors = 0;
  timeouts = 0;
  latencies: number[] = [];

  add(score: number, costUsd: number | null, latencyMs: number, err: boolean, timedOut: boolean) {
    this.count += 1;
    this.scoreSum += score;
    if (costUsd !== null) {
      this.costSum += costUsd;
      this.costCount += 1;
    }
    this.latencySum += latencyMs;
    if (err) this.errors += 1;
    if (timedOut) this.timeouts += 1;
    this.latencies.push(latencyMs);
  }

  summarize(
    model: string,
    variant: string | null,
    routeKey: string,
    extras?: TokenAndRouteFields
  ): BenchmarkModelSummary {
    const latencies = this.latencies.toSorted((a, b) => a - b);
    const n = latencies.length;
    return {
      model,
      variant,
      routeKey: routeKey as BenchmarkModelSummary['routeKey'],
      accuracy: Number((this.scoreSum / this.count).toFixed(4)),
      avgCostUsd: this.costCount ? Number((this.costSum / this.costCount).toFixed(8)) : null,
      avgInputTokens: extras?.avgInputTokens ?? null,
      avgCachedInputTokens: extras?.avgCachedInputTokens ?? null,
      avgOutputTokens: extras?.avgOutputTokens ?? null,
      avgReasoningTokens: extras?.avgReasoningTokens ?? null,
      avgLatencyMs: Math.round(this.latencySum / this.count),
      p50LatencyMs: latencies[Math.floor(n / 2)] ?? null,
      p95LatencyMs: n > 0 ? (latencies[Math.min(n - 1, Math.ceil(0.95 * n) - 1)] ?? null) : null,
      cases: this.count,
      costedCases: this.costCount,
      errors: this.errors,
      timeouts: this.timeouts,
      routeAccuracy: extras?.routeAccuracy ?? null,
    };
  }
}
