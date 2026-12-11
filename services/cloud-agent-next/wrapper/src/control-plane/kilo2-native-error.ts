import { z } from 'zod';
import {
  classifyAssistantFailure,
  NATIVE_CHATGPT_USAGE_LIMIT_TYPE,
} from '../../../src/shared/assistant-failure.js';
import { assistantUnknownSubtype } from '../../../src/shared/assistant-unknown-subtype.js';

export const nativeErrorSchema = z.object({
  type: z.string(),
  message: z.string(),
  status: z.number().int().optional(),
  name: z
    .string()
    .optional()
    .catch(() => undefined),
});

// Kilo v2-104: Kilo-Org/kilocode@1649d3bf, packages/core/src/session/{to-session-error,runner/{llm,step}}.ts.
const NATIVE_ERROR_NAMES = new Map([
  ['provider.auth', 'ProviderAuthError'],
  ['provider.content-filter', 'ContentFilterError'],
  ['provider.invalid-output', 'AI_InvalidResponseDataError'],
  ['tool.result-missing', 'AI_InvalidResponseDataError'],
  ['output-limit', 'MessageOutputLengthError'],
]);

const NATIVE_ERROR_STATUSES = new Map([
  ['provider.rate-limit', 429],
  ['provider.free-limit', 429],
  ['provider.budget-limit', 429],
  ['provider.model-budget-limit', 429],
  ['provider.go-limit', 429],
  [NATIVE_CHATGPT_USAGE_LIMIT_TYPE, 429],
  ['provider.quota', 402],
  ['provider.internal', 500],
  ['provider.transport', 503],
  ['provider.unknown', 503],
  ['provider.timeout', 408],
  ['provider.invalid-request', 400],
  ['provider.unsupported-operation', 400],
]);

export function nativeTurnError(error: z.infer<typeof nativeErrorSchema>) {
  const status = error.status ?? NATIVE_ERROR_STATUSES.get(error.type);
  const name =
    status === undefined
      ? (NATIVE_ERROR_NAMES.get(error.type) ?? error.name ?? 'UnknownError')
      : 'APIError';
  const data = status === undefined ? {} : { statusCode: status };
  const message = classifyAssistantFailure({ type: error.type, message: error.message });
  const byokPrefix = message.providerOwnership === 'byok' ? '[BYOK] ' : '';
  // The ChatGPT limit belongs to the user's ChatGPT account. Kilo v2 types only
  // the plan limit as `provider.chatgpt-limit`; the other limit texts arrive with
  // other types or a 200 stream status. The status must not turn it into a
  // provider rate limit that code review retries.
  //
  // A confirmed account quota has the same shape of problem: its only bounded
  // evidence was the native type, and the status-only second pass below would
  // read 429 as a generic rate limit. Keeping the canonical message in `data`
  // lets that pass recover the reason instead of losing it.
  if (message.reason === 'chatgpt_usage_limit' || message.reason === 'account_quota_exceeded') {
    return {
      name,
      data: { ...data, message: `${byokPrefix}${message.safeMessage}` },
    };
  }
  // Generic request rejections omit the native context-overflow classification.
  const structured = classifyAssistantFailure({
    name,
    data: {
      ...data,
      ...(error.type === 'provider.invalid-request' &&
      (error.status === undefined || error.status === 400 || error.status === 413) &&
      (message.reason === 'context_limit' || message.reason === 'output_limit')
        ? { message: error.message }
        : {}),
    },
  });
  // V1 lets specific message text override structured errors. Canonicalize only
  // the v2 adapter's stronger signal, keeping BYOK ownership and honest fallback.
  // An unclassified native type keeps its bounded subtype beside the raw message,
  // so the settlement path can name the runtime event that produced it.
  const nativeType =
    structured.reason === 'unknown' ? assistantUnknownSubtype(error.type) : undefined;
  return {
    name,
    data: {
      ...data,
      message:
        structured.reason === 'unknown' ? error.message : `${byokPrefix}${structured.safeMessage}`,
      ...(nativeType === undefined ? {} : { nativeType }),
    },
  };
}
