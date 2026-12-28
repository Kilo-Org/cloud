import 'server-only';

import {
  AUTO_SMALL_TARGET_MODELS,
  KILO_AUTO_SMALL_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { GEMMA_4_26B_A4B_IT_ID } from '@kilocode/web-shared/lib/ai-gateway/providers/google';

/** Kilo funds this fallback, so it must never use a user's BYOK key. */
export function isAutoSmallFreeModel(model: string): boolean {
  return model === AUTO_SMALL_TARGET_MODELS.free;
}

export const AUTO_SMALL_FREE_MODEL_UPSTREAM_ID = GEMMA_4_26B_A4B_IT_ID;

export const AUTO_SMALL_FREE_MODEL_CONTEXT_LENGTH = KILO_AUTO_SMALL_MODEL.context_length;
