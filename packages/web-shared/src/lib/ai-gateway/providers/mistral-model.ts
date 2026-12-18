import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';

export const MISTRAL_5_NANO_ID = 'mistralai/mistral-5-nano';
export const MISTRAL_5_NANO_CONTEXT_LENGTH = 1_048_576;

export function isMistral5Nano(model: string) {
  const id = normalizeModelId(model.toLowerCase());
  return id === MISTRAL_5_NANO_ID || id === 'mistral/mistral-5-nano' || id === 'mistral-5-nano';
}
