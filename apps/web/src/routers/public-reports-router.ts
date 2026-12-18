import { TRPCError } from '@trpc/server';

import {
  leaderboardModelProviderUsageReport,
  leaderboardModelUsageReport,
  leaderboardProviderRaceReport,
  loadOssSponsors,
  modelProviderUsageSchema,
  modelUsageSchema,
  ossSponsorsSchema,
  providerRaceSchema,
} from '@/lib/public-reports';
import type { PublicReport } from '@/lib/public-report';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';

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

export const publicReportsRouter = createTRPCRouter({
  getLeaderboardModelProviderUsage: baseProcedure
    .output(modelProviderUsageSchema)
    .query(() => readCachedReport(leaderboardModelProviderUsageReport)),

  getLeaderboardModelUsage: baseProcedure
    .output(modelUsageSchema)
    .query(() => readCachedReport(leaderboardModelUsageReport)),

  getLeaderboardProviderRace: baseProcedure
    .output(providerRaceSchema)
    .query(() => readCachedReport(leaderboardProviderRaceReport)),

  listOssSponsors: baseProcedure.output(ossSponsorsSchema).query(() => loadOssSponsors()),
});
