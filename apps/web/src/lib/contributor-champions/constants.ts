import { ContributorChampionTier } from '@kilocode/db/schema-types';
import * as z from 'zod';

/** Contributor tiers ordered lowest-to-highest. */
export const CONTRIBUTOR_TIER_VALUES = [
  ContributorChampionTier.Contributor,
  ContributorChampionTier.Ambassador,
  ContributorChampionTier.Champion,
] as const satisfies readonly ContributorChampionTier[];

export const CONTRIBUTOR_TIER_ORDER: Record<ContributorChampionTier, number> = {
  [ContributorChampionTier.Contributor]: 0,
  [ContributorChampionTier.Ambassador]: 1,
  [ContributorChampionTier.Champion]: 2,
};

export const CONTRIBUTOR_TIER_SCHEMA = z.enum(CONTRIBUTOR_TIER_VALUES);

export function parseContributorTier(value: string | null): ContributorChampionTier | null {
  if (value === null) return null;
  const result = CONTRIBUTOR_TIER_SCHEMA.safeParse(value);
  return result.success ? result.data : null;
}

export const DRILL_IN_WINDOW_VALUES = ['all_time', 'rolling_30_days'] as const;

export type DrillInWindow = (typeof DRILL_IN_WINDOW_VALUES)[number];

export const DRILL_IN_WINDOW_SCHEMA = z.enum(DRILL_IN_WINDOW_VALUES);

/** Monthly credit amount in USD for each contributor tier. */
export const TIER_CREDIT_USD: Record<ContributorChampionTier, number> = {
  [ContributorChampionTier.Contributor]: 0,
  [ContributorChampionTier.Ambassador]: 50,
  [ContributorChampionTier.Champion]: 150,
};
