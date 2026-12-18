import { createPublicReportHandler, publicReportOptions } from '@/lib/public-report';
import { leaderboardProviderRaceReport } from '@/lib/public-reports';

export const GET = createPublicReportHandler(leaderboardProviderRaceReport);

export const OPTIONS = publicReportOptions;
