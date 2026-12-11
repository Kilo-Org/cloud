export const GEMMA_4_26B_A4B_IT_ID = 'google/gemma-4-26b-a4b-it';
export const GEMMA_4_26B_A4B_IT_FREE_ID = `${GEMMA_4_26B_A4B_IT_ID}:free`;

export function isGeminiModel(model: string) {
  return model.includes('gemini');
}

export const GEMINI_4_ARGON_MODEL_ID = 'google/gemini-4-argon';

/** Gemini's thinking levels end at `high`, which also stands for the higher efforts. */
export function toGeminiThinkingLevel(effort: string): string {
  return effort === 'xhigh' || effort === 'max' ? 'high' : effort;
}
