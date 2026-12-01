import { CHAT_API_PATHS } from '@kilocode/web-shared/lib/ai-gateway/providers/chat-api-paths';
import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';

const API_NAMES = {
  chat_completions: 'Chat Completions API',
  responses: 'Responses API',
  messages: 'Anthropic Messages API',
} as const satisfies Record<GatewayChatApiKind, string>;

function apiName(apiKind: GatewayChatApiKind): string {
  return `${API_NAMES[apiKind]} (${CHAT_API_PATHS[apiKind]})`;
}

/**
 * A ChatGPT subscription or Claude link would pay for the request, but not over the API the
 * request used. The request fails instead of quietly running on Kilo credits.
 */
export type DelegatedBillingUnsupportedApi = {
  kind: 'unsupported-api-kind';
  message: string;
  supportedApiKinds: readonly GatewayChatApiKind[];
};

/** The refusal names the API the link serves and why the request is not billed another way. */
export function delegatedBillingUnsupportedApiMessage(params: {
  /** Who pays, as the start of a sentence, such as "Your linked Claude organization". */
  payer: string;
  model: string;
  apiKind: GatewayChatApiKind;
  supportedApiKinds: readonly GatewayChatApiKind[];
  /** A closing sentence that says where the link is managed. */
  manage: string;
}): string {
  const supported = params.supportedApiKinds.map(apiName).join(' or ');
  return `${params.payer} pays for requests to ${params.model}, and it serves them only through the ${supported}. This request used the ${apiName(params.apiKind)}, so it was refused rather than billed to Kilo credits. Send it with the ${supported}. ${params.manage}`;
}
