const dataPolicy = {
  training: false,
  trainingOpenRouter: false,
  retainsPrompts: false,
  canPublish: false,
  safetyRetention: false,
};

/** The regular model of the production-shaped provider listing below. */
export const REGULAR_PROVIDER_MODEL_SLUG = 'moonshotai/kimi-k2.6';

/**
 * Shaped like OpenRouter's `models/find?providers=<Provider>&fmt=cards` response: the `~…-latest`
 * aliases it lists under every provider carry a null `updated_at`, and the endpoint of an
 * unrelated provider or none at all.
 */
export const providerModelsWithLatestAliases = {
  data: {
    models: [
      {
        slug: REGULAR_PROVIDER_MODEL_SLUG,
        permaslug: 'moonshotai/kimi-k2.6-20260420',
        name: 'MoonshotAI: Kimi K2.6',
        author: 'moonshotai',
        description: 'Kimi K2.6 is a multimodal agentic model.',
        context_length: 262144,
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
        group: 'Other',
        created_at: '2026-04-20T10:00:00.000Z',
        updated_at: '2026-12-03T23:43:45.830Z',
        endpoint: {
          provider_display_name: 'Together',
          variant: 'standard',
          is_free: false,
          pricing: { prompt: '0.0000008', completion: '0.0000035', discount: 0 },
          data_policy: dataPolicy,
        },
      },
      {
        slug: '~moonshotai/kimi-pro-latest',
        permaslug: '~moonshotai/kimi-pro-latest',
        name: 'MoonshotAI: Kimi Pro Latest',
        author: 'moonshotai',
        description: 'This model always redirects to the latest model in the Kimi Pro family.',
        context_length: 1048576,
        input_modalities: ['text', 'image', 'video'],
        output_modalities: ['text'],
        group: 'Router',
        created_at: '2026-11-30T14:10:03.207Z',
        updated_at: null,
        endpoint: {
          provider_display_name: 'Relace',
          variant: 'standard',
          is_free: false,
          pricing: {
            prompt: '0.0000002403',
            completion: '0.0000081523',
            input_cache_read: '0.0000002',
            discount: 0,
          },
          data_policy: dataPolicy,
        },
      },
      {
        slug: '~google/gemini-neon-latest',
        permaslug: '~google/gemini-neon-latest',
        name: 'Google: Gemini Neon Latest',
        author: 'google',
        description: 'This model always redirects to the latest Gemini Neon model.',
        context_length: 1048576,
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
        group: 'Router',
        created_at: '2026-11-30T14:10:03.207Z',
        updated_at: null,
        endpoint: null,
      },
    ],
  },
};
