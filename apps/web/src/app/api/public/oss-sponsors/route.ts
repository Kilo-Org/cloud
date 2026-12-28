import { createPublicReportHandler, publicReportOptions } from '@/lib/public-report';
import { ossSponsorsReport } from '@/lib/public-reports/oss-sponsors';

export const GET = createPublicReportHandler(ossSponsorsReport);

/** Handle CORS preflight requests. */
export const OPTIONS = publicReportOptions;
