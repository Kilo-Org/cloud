import { ReasoningFormat } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/format';
import {
  ReasoningDetailType,
  type ReasoningDetailUnion,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/reasoning-details';
import { isClaudeModel } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/claude-model';
import type {
  MessageWithReasoning,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

// Vercel streams MiniMax reasoning as `anthropic-claude-v1` with MiniMax's own signature, a hex
// SHA-256. Anthropic signatures are long base64, so a hex one comes from another model, and
// Anthropic rejects it with "Invalid `signature` in `thinking` block".
const FOREIGN_ANTHROPIC_SIGNATURE = /^[0-9a-f]{64}$/i;

// Reasoning another model produced earlier in the session, for example after Auto switched models.
function isForeignReasoning(rd: ReasoningDetailUnion) {
  if (rd.format && rd.format !== ReasoningFormat.AnthropicClaudeV1) {
    return true;
  }
  return (
    rd.type === ReasoningDetailType.Text &&
    typeof rd.signature === 'string' &&
    FOREIGN_ANTHROPIC_SIGNATURE.test(rd.signature)
  );
}

export function fixOpenCodeDuplicateReasoning(
  requestedModel: string,
  request: OpenRouterChatCompletionRequest,
  sessionId: string | undefined
) {
  // workaround for @openrouter/ai-sdk-provider v1 duplicating reasoning
  // possibly fixed in https://github.com/OpenRouterTeam/ai-sdk-provider/pull/344/
  let requestMutated = false;
  for (const msg of request.messages) {
    const msgWithReasoning = msg as MessageWithReasoning;
    if (!msgWithReasoning.reasoning_details) {
      continue;
    }
    const encryptedDataSet = new Set<string>();
    const textSet = new Set<string>();
    const signatureSet = new Set<string>();
    const isDuplicate = (seen: Set<string>, value: string) => {
      if (seen.has(value)) {
        requestMutated = true;
        return true;
      }
      seen.add(value);
      return false;
    };
    msgWithReasoning.reasoning_details = msgWithReasoning.reasoning_details.filter(rd => {
      if (isClaudeModel(requestedModel) && isForeignReasoning(rd)) {
        requestMutated = true;
        return false;
      }
      if (rd.type === ReasoningDetailType.Encrypted && rd.data) {
        return !isDuplicate(encryptedDataSet, rd.data);
      }
      if (rd.type === ReasoningDetailType.Text) {
        if (isClaudeModel(requestedModel) && !rd.signature) {
          requestMutated = true;
          return false;
        }
        if (rd.signature && isDuplicate(signatureSet, rd.signature)) {
          return false;
        }
        if (rd.text && isDuplicate(textSet, rd.text)) {
          return false;
        }
        return true;
      }
      return true;
    });
  }
  if (requestMutated) {
    console.debug(
      `[fixOpenCodeDuplicateReasoning] removed duplicate or invalid reasoning, model: ${requestedModel}, session: ${sessionId || 'unknown'}`
    );
  }
}
