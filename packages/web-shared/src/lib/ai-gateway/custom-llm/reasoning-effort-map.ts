import { ReasoningEffortSchema, type ReasoningEffortMap } from '@kilocode/db/schema-types';
import type {
  GatewayRequest,
  GeminiGenerationConfig,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { toGeminiThinkingLevel } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';

function mapEffortField(container: unknown, key: string, map: ReasoningEffortMap) {
  if (!isRecord(container)) return;
  const effort = ReasoningEffortSchema.safeParse(container[key]);
  if (!effort.success) return;
  const mapped = map[effort.data];
  if (mapped !== undefined) container[key] = mapped;
}

/** Rewrites the reasoning efforts the request carries for its API kind; see `ReasoningEffortMapSchema`. */
export function applyReasoningEffortMap(
  request: GatewayRequest,
  map: ReasoningEffortMap | undefined
) {
  if (!map) return;
  const body = request.body as Record<string, unknown>;
  switch (request.kind) {
    case 'chat_completions':
      mapEffortField(body.reasoning, 'effort', map);
      mapEffortField(body, 'reasoning_effort', map);
      break;
    case 'responses':
      mapEffortField(body.reasoning, 'effort', map);
      break;
    case 'messages':
      mapEffortField(body.output_config, 'effort', map);
      break;
    case 'generate_content':
      mapGeminiThinkingLevel(request.body.generationConfig?.thinkingConfig, map);
      break;
  }
}

/**
 * Gemini names the effort as an upper-case thinking level, such as `HIGH`. An effort mapped to
 * `none` turns thinking off the way Gemini does, with a zero thinking budget.
 */
function mapGeminiThinkingLevel(
  thinkingConfig: GeminiGenerationConfig['thinkingConfig'],
  map: ReasoningEffortMap
) {
  const level: unknown = thinkingConfig?.thinkingLevel;
  if (!thinkingConfig || typeof level !== 'string') return;
  const effort = ReasoningEffortSchema.safeParse(level.toLowerCase());
  if (!effort.success) return;
  const mapped = map[effort.data];
  if (mapped === undefined) return;
  if (mapped === 'none') {
    delete thinkingConfig.thinkingLevel;
    thinkingConfig.thinkingBudget = 0;
  } else {
    thinkingConfig.thinkingLevel = toGeminiThinkingLevel(mapped);
  }
}

/**
 * The request as the upstream receives it after `applyReasoningEffortMap`, leaving the request
 * itself untouched. Only the objects the map can rewrite are copied.
 */
export function withReasoningEffortMap(
  request: GatewayRequest,
  map: ReasoningEffortMap | undefined
): GatewayRequest {
  if (!map) return request;
  const body: Record<string, unknown> = { ...request.body };
  for (const key of ['reasoning', 'output_config']) {
    const value = body[key];
    if (isRecord(value)) body[key] = { ...value };
  }
  const { generationConfig } = body;
  if (isRecord(generationConfig)) {
    const { thinkingConfig } = generationConfig;
    body.generationConfig = {
      ...generationConfig,
      ...(isRecord(thinkingConfig) ? { thinkingConfig: { ...thinkingConfig } } : {}),
    };
  }
  const copy = { kind: request.kind, body } as GatewayRequest;
  applyReasoningEffortMap(copy, map);
  return copy;
}
