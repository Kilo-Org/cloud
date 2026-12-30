import type { AutoFreeConfig } from '@kilocode/db/schema-types';
import type { AutoFreeModel } from '@kilocode/web-shared/lib/ai-gateway/models';

// Keep this file free of server-only dependencies: the admin Gateway page imports it.

export const AUTO_FREE_FALLBACK_MODEL: AutoFreeModel = {
  model: 'openrouter/free',
  weight: 1,
  reasoning: { enabled: true },
};

export const AUTO_FREE_FALLBACK_CONFIG: AutoFreeConfig = { models: [AUTO_FREE_FALLBACK_MODEL] };
