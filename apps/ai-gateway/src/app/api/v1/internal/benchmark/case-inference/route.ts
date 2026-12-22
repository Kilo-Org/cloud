import { BENCHMARK_CASE_INFERENCE_STS_PATH } from '@kilocode/auto-routing-contracts';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import { handleBenchmarkCaseInference } from '@kilocode/web-shared/lib/ai-gateway/handlers/benchmark-case-inference';

// Internal: the auto-routing benchmark Worker's just-in-time payer boundary. The Worker signs
// one assignment per model request; this route authenticates it and delegates to the normal
// LLM proxy so the case is billed by native usage under the signed payer.
export const POST = withRestTiming(BENCHMARK_CASE_INFERENCE_STS_PATH, (request: Request) =>
  handleBenchmarkCaseInference(request)
);

export const maxDuration = 1800;
