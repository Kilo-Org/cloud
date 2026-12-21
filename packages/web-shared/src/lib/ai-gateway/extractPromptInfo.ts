import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { PromptInfo } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import {
  classifySystemPrompt,
  type SystemPromptKind,
} from '@kilocode/web-shared/lib/ai-gateway/system-prompt-kind';
import {
  extractPromptInfo as extractChatCompletionsPromptInfo,
  extractSystemPromptText,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage';
import {
  extractMessagesPromptInfo,
  extractMessagesSystemPromptText,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.messages';
import {
  extractResponsesPromptInfo,
  extractResponsesSystemPromptText,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.responses';
import {
  extractGenerateContentPromptInfo,
  extractGenerateContentSystemPromptText,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.generateContent';

export type RequestPromptInfoResolver = {
  /** The client guessed from the full system prompt without reporting an unreadable body. */
  getSystemPromptKind(): SystemPromptKind | null;
  /** Prompt info for usage accounting, reporting an unreadable Chat Completions body once. */
  getPromptInfo(): PromptInfo;
};

/**
 * Resolves prompt info at most once per request, letting fallback detection and usage attribution
 * share one extraction and classification pass.
 */
export function createRequestPromptInfoResolver(
  requestBodyParsed: GatewayRequest
): RequestPromptInfoResolver {
  let kindResolved = false;
  let kindFailed = false;
  let kind: SystemPromptKind | null = null;
  let info: PromptInfo | null = null;

  const getSystemPromptKind = (): SystemPromptKind | null => {
    if (kindResolved) return kind;
    if (kindFailed) return null;
    if (requestBodyParsed.kind === 'messages') {
      kind = classifySystemPrompt(extractMessagesSystemPromptText(requestBodyParsed.body));
    } else if (requestBodyParsed.kind === 'responses') {
      kind = classifySystemPrompt(extractResponsesSystemPromptText(requestBodyParsed.body));
    } else if (requestBodyParsed.kind === 'generate_content') {
      kind = classifySystemPrompt(extractGenerateContentSystemPromptText(requestBodyParsed.body));
    } else {
      try {
        kind = classifySystemPrompt(extractSystemPromptText(requestBodyParsed.body));
      } catch {
        kindFailed = true;
        return null;
      }
    }
    kindResolved = true;
    return kind;
  };

  const getPromptInfo = (): PromptInfo => {
    if (info !== null) return info;
    if (kindResolved) {
      info = { system_prompt_kind: kind };
      return info;
    }
    if (requestBodyParsed.kind === 'messages') {
      info = extractMessagesPromptInfo(requestBodyParsed.body);
    } else if (requestBodyParsed.kind === 'responses') {
      info = extractResponsesPromptInfo(requestBodyParsed.body);
    } else if (requestBodyParsed.kind === 'generate_content') {
      info = extractGenerateContentPromptInfo(requestBodyParsed.body);
    } else {
      info = extractChatCompletionsPromptInfo(requestBodyParsed.body);
    }
    kind = info.system_prompt_kind;
    kindResolved = true;
    return info;
  };

  return { getSystemPromptKind, getPromptInfo };
}

export function extractPromptInfo(requestBodyParsed: GatewayRequest): PromptInfo {
  if (requestBodyParsed.kind === 'messages') {
    return extractMessagesPromptInfo(requestBodyParsed.body);
  }
  if (requestBodyParsed.kind === 'responses') {
    return extractResponsesPromptInfo(requestBodyParsed.body);
  }
  if (requestBodyParsed.kind === 'generate_content') {
    return extractGenerateContentPromptInfo(requestBodyParsed.body);
  }
  return extractChatCompletionsPromptInfo(requestBodyParsed.body);
}

/** The client guessed from the full system prompt, without reporting an unreadable body. */
export function extractSystemPromptKind(
  requestBodyParsed: GatewayRequest
): SystemPromptKind | null {
  return createRequestPromptInfoResolver(requestBodyParsed).getSystemPromptKind();
}
