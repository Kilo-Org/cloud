import 'server-only';

import { AUTO_SMALL_TARGET_MODELS } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { MISTRAL_5_NANO_CONTEXT_LENGTH } from '@kilocode/web-shared/lib/ai-gateway/providers/mistral-model';

/** Kilo funds this fallback, so it must never use a user's BYOK key. */
export function isAutoSmallFreeModel(model: string): boolean {
  return model === AUTO_SMALL_TARGET_MODELS.free;
}

export const AUTO_SMALL_FREE_MODEL_UPSTREAM_ID = AUTO_SMALL_TARGET_MODELS.paid;

// Unlike the public Auto Small limits, this estimate never has to accommodate Gemma.
export const AUTO_SMALL_FREE_MODEL_CONTEXT_LENGTH = MISTRAL_5_NANO_CONTEXT_LENGTH;
