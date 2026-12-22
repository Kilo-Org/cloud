import {
  isModelRewriteExempt,
  LATEST_MODEL_PREFIX,
} from '@kilocode/web-shared/lib/ai-gateway/model-rewrite-exempt';

// First matching rule wins. Usage Analytics compiles these same patterns to
// PostgreSQL; use captures and replacements supported by both engines.
export const SERVED_MODEL_RULES: readonly (readonly [RegExp, string])[] = [
  [/^typesafe-ai\/(jev-\d+\.\d+)\.0$/, 'typesafe/$1'],
  [/^typesafe-ai\/(jev-\d+\.\d+\.\d+)$/, 'typesafe/$1'],
  [/^(?:(?:global\.)?openai\.|openai\/)?(gpt-[^:]+)$/, 'openai/$1'],
  [/^(?:(?:global\.)?xai\.|(?:x-ai|xai|spacexai)\/)?(grok-[^:]+)$/, 'x-ai/$1'],
  [/^(?:google\/)?(gemini-[^:]+)$/, 'google/$1'],
  [
    /^(?:(?:deepseek|deepseek-ai)\/)?deepseek-v(\d+)-(\d+)(-(?:flash|pro).*)$/,
    'deepseek/deepseek-v$1.$2$3',
  ],
  [/^(?:(?:deepseek|deepseek-ai)\/)?(deepseek-v\d+(?:\.\d+)?-(?:flash|pro).*)$/, 'deepseek/$1'],
  [/^(?:zai-)?glm-(\d+)-(\d{1,2})((?:-.*)?)$/, 'z-ai/glm-$1.$2$3'],
  [/^(?:(?:z-ai|zai|zai-org)\/)?(glm-[^:]+)$/, 'z-ai/$1'],
  [
    /^(?:anthropic\/)?(claude-(?:haiku|sonnet|opus|fable)-\d+)-(\d{1,2})((?:-.*)?)$/,
    'anthropic/$1.$2$3',
  ],
  [/^(?:anthropic\/)?(claude-(?:haiku|sonnet|opus|fable)-[^:]+)$/, 'anthropic/$1'],
];

// Only strip snapshot dates for known public families. In particular, DeepSeek
// checkpoint IDs such as flash-1017 and flash-1214 must remain distinct.
export const SERVED_SNAPSHOT =
  /^(typesafe\/jev-|liquid\/d1\.|perplexity\/guardian-\d+-decider|google\/gemini-decision-|recursive\/flint-v|z-ai\/glm-|moonshotai\/kimi-k|openai\/gpt-|baidu\/ernie-|dots-studio\/dots-|google\/gemma-|inclusionai\/ling-|liquid\/lfm-|meta\/muse-|nvidia\/nemotron-|particle-ai\/particle-)(.*)-20\d{2}(?:\d{4}|-\d{2}-\d{2})$/;

/** Preserve unrecognized upstream identifiers and all supplied variant tags. */
export function normalizeServedModelId(served: string): string {
  const colon = served.indexOf(':');
  const name = colon < 0 ? served : served.slice(0, colon);
  const suffix = colon < 0 ? '' : served.slice(colon);
  const lower = name.toLowerCase();
  const rule = SERVED_MODEL_RULES.find(([pattern]) => pattern.test(lower));
  const qualified = rule ? lower.replace(...rule) : name;
  return qualified.replace(SERVED_SNAPSHOT, '$1$2') + suffix;
}

/** Report the concrete model for a routed request without consulting today's catalog. */
export function reportedModelId(requested: string, served: string | null | undefined): string {
  if (!isModelRewriteExempt(requested) || typeof served !== 'string') return requested;
  const id = served.trim();
  if (!id || id.startsWith(LATEST_MODEL_PREFIX) || id === 'unknown' || id.startsWith(':'))
    return requested;
  const normalized = normalizeServedModelId(id);
  return requested.endsWith(':free') && !normalized.endsWith(':free')
    ? `${normalized}:free`
    : normalized;
}
