import { createPublicReportHandler, publicReportOptions } from '@/lib/public-report';
import { leaderboardModelProviderUsageReport } from '@/lib/public-reports';

export const GET = createPublicReportHandler(leaderboardModelProviderUsageReport);

export const OPTIONS = publicReportOptions;
