import type { ReasoningEffort } from '@kilocode/db/schema-types';
import type { GeminiThinkingLevel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
export const GEMMA_4_26B_A4B_IT_ID = 'google/gemma-4-26b-a4b-it';
export const GEMMA_4_26B_A4B_IT_FREE_ID = `${GEMMA_4_26B_A4B_IT_ID}:free`;

export function isGeminiModel(model: string) {
  return model.includes('gemini');
}

export const GEMINI_4_ARGON_MODEL_ID = 'google/gemini-4-argon';

/** The Gemini thinking level of a reasoning effort; `HIGH` also stands for the higher efforts. */
export function toGeminiThinkingLevel(
  effort: Exclude<ReasoningEffort, 'none'>
): GeminiThinkingLevel {
  switch (effort) {
    case 'minimal':
      return 'MINIMAL';
    case 'low':
      return 'LOW';
    case 'medium':
      return 'MEDIUM';
    case 'high':
    case 'xhigh':
    case 'max':
      return 'HIGH';
  }
}
