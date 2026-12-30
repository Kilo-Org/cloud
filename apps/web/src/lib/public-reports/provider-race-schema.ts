import { z } from 'zod';

export const providerRaceSchema = z.array(
  z.object({
    weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    provider: z.string().min(1),
    isOpenWeights: z.boolean(),
    tokens: z.number(),
  })
);

export type ProviderRace = z.infer<typeof providerRaceSchema>;

/**
 * The first week, a Monday, of the provider race. Usage before it is partly
 * recorded without a model.
 */
export const PROVIDER_RACE_START = '2025-04-21';
