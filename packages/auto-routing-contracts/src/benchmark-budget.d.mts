/**
 * Total live decider containers the benchmark runner may hold, shared by every
 * router and queue. Each queue job holds one container for its consumer
 * invocation, so this equals Cloudflare's limit of 250 concurrent push-consumer
 * invocations. Raising it needs a Cloudflare limit increase plus matching
 * container `max_instances` and jobs consumer `max_concurrency` in wrangler.jsonc.
 */
export declare const BENCHMARK_CONTAINER_BUDGET: 250;
