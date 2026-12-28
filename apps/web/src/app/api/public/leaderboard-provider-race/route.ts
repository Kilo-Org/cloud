import { createPublicReportHandler, publicReportOptions } from '@/lib/public-report';
import { leaderboardProviderRaceReport } from '@/lib/public-reports/leaderboard-provider-race';

export const GET = createPublicReportHandler(leaderboardProviderRaceReport);

export const OPTIONS = publicReportOptions;
