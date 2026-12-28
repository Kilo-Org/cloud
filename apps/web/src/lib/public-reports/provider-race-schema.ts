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

/** The first week, a Monday, the route computes live from `usage_daily`. */
export const LIVE_PROVIDER_RACE_START = '2026-11-23';
