import { History } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { formatUtcDateTime } from './format';
import type { UsageCoverage } from './hooks';

/**
 * Shown when the dashboard's account or organization existed before built
 * usage history starts and the selected period reaches back past that start,
 * so its totals likely leave out usage that is not backfilled yet.
 */
export function UsageHistoryNotice({ coverage }: { coverage: UsageCoverage | null }) {
  return (
    <Alert variant="notice">
      <History />
      <AlertTitle>Usage history is still being backfilled</AlertTitle>
      <AlertDescription>
        {coverage
          ? `Usage before ${formatUtcDateTime(coverage.startDate)} UTC isn't available yet, so totals for this period may be incomplete. Earlier usage appears as the backfill continues.`
          : "No usage history is available yet. Usage appears here as it's backfilled."}
      </AlertDescription>
    </Alert>
  );
}
