import { z } from 'zod';
import {
  classifyAssistantFailure,
  NATIVE_CHATGPT_USAGE_LIMIT_TYPE,
  variantUnavailableSelection,
} from '../../../src/shared/assistant-failure.js';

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
  if (message.reason === 'chatgpt_usage_limit') {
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
  // The raw-message classification is the one that sees the kernel's variant
  // text; the structured classification above only reads type, status and name.
  const rejectedVariant =
    message.reason === 'variant_unsupported'
      ? variantUnavailableSelection(error.message)
      : undefined;
  return {
    name,
    data: {
      ...data,
      message:
        structured.reason === 'unknown' ? error.message : `${byokPrefix}${structured.safeMessage}`,
      // The rejected pair is separate from the display message so a caller can
      // clear exactly the selection the runtime refused. The safe message drops
      // the model and variant names the kernel reported.
      ...(rejectedVariant === undefined ? {} : { rejectedVariant }),
    },
  };
}
