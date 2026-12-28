import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import type { PublicReport } from '@/lib/public-report';
import {
  leaderboardModelProviderUsageReport,
  modelProviderUsageSchema,
} from '@/lib/public-reports/leaderboard-model-provider-usage';
import {
  leaderboardModelUsageReport,
  modelUsageSchema,
} from '@/lib/public-reports/leaderboard-model-usage';
import { leaderboardProviderRaceReport } from '@/lib/public-reports/leaderboard-provider-race';
import { ossSponsorsReport, ossSponsorsSchema } from '@/lib/public-reports/oss-sponsors';
import { providerRaceSchema, type ProviderRace } from '@/lib/public-reports/provider-race-schema';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';

const DEFAULT_MODEL_PROVIDER_USAGE_LIMIT = 50;
const DEFAULT_MODEL_USAGE_LIMIT = 100;
const DEFAULT_PROVIDER_RACE_WEEKS = 2;
const MAX_LIMIT = 1_000;
const MAX_PROVIDER_RACE_WEEKS = 200;

// The public leaderboards can be much larger than the MCP tool-result cap. The
// REST routes still serve the full payload; tRPC/MCP default to a bounded slice
// and accept an optional limit to request a different number of rows or weeks.
const limitInput = (defaultLimit: number) =>
  z
    .object({
      limit: z.number().int().min(1).max(MAX_LIMIT).default(defaultLimit),
    })
    .optional();

const weeksInput = z
  .object({
    weeks: z
      .number()
      .int()
      .min(1)
      .max(MAX_PROVIDER_RACE_WEEKS)
      .default(DEFAULT_PROVIDER_RACE_WEEKS),
  })
  .optional();

async function readCachedReport<Usage>(report: PublicReport<Usage>): Promise<Usage> {
  const value = await report.loader.loadCached();
  if (value === null) {
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: report.errorMessage,
    });
  }
  return value;
}

function recentWeeks(rows: ProviderRace, weeks: number): ProviderRace {
  const weekStarts = [...new Set(rows.map(row => row.weekStart))];
  if (weekStarts.length <= weeks) return rows;
  const cutoff = weekStarts.at(-weeks);
  if (cutoff === undefined) return rows;
  return rows.filter(row => row.weekStart >= cutoff);
}

export const publicReportsRouter = createTRPCRouter({
  getLeaderboardModelProviderUsage: baseProcedure
    .input(limitInput(DEFAULT_MODEL_PROVIDER_USAGE_LIMIT))
    .output(modelProviderUsageSchema)
    .query(async ({ input }) => {
      const rows = await readCachedReport(leaderboardModelProviderUsageReport);
      return rows.slice(0, input?.limit ?? DEFAULT_MODEL_PROVIDER_USAGE_LIMIT);
    }),

  getLeaderboardModelUsage: baseProcedure
    .input(limitInput(DEFAULT_MODEL_USAGE_LIMIT))
    .output(modelUsageSchema)
    .query(async ({ input }) => {
      const rows = await readCachedReport(leaderboardModelUsageReport);
      return rows.slice(0, input?.limit ?? DEFAULT_MODEL_USAGE_LIMIT);
    }),

  getLeaderboardProviderRace: baseProcedure
    .input(weeksInput)
    .output(providerRaceSchema)
    .query(async ({ input }) => {
      const rows = await readCachedReport(leaderboardProviderRaceReport);
      return recentWeeks(rows, input?.weeks ?? DEFAULT_PROVIDER_RACE_WEEKS);
    }),

  listOssSponsors: baseProcedure
    // Declaring the empty input publishes a concrete object schema instead of an
    // opaque one, so an organization-scoped MCP grant recognizes the global read.
    .input(z.object({}).optional())
    .output(ossSponsorsSchema)
    .query(() => readCachedReport(ossSponsorsReport)),
});
