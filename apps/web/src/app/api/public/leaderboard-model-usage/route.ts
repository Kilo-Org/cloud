import { createPublicReportHandler, publicReportOptions } from '@/lib/public-report';
import { leaderboardModelUsageReport } from '@/lib/public-reports/leaderboard-model-usage';

export const GET = createPublicReportHandler(leaderboardModelUsageReport);

export const OPTIONS = publicReportOptions;
