import { createPublicReportHandler, publicReportOptions } from '@/lib/public-report';
import { leaderboardModelProviderUsageReport } from '@/lib/public-reports/leaderboard-model-provider-usage';

export const GET = createPublicReportHandler(leaderboardModelProviderUsageReport);

export const OPTIONS = publicReportOptions;
