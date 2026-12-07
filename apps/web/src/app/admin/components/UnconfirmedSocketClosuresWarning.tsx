'use client';

import type { UnconfirmedDeviceClosures } from '@/lib/auth/device-session-realtime';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { describeUnconfirmedClosures } from '@/lib/abuse/unconfirmed-closures';

/**
 * A block or backfill committed, but at least one realtime service did not
 * confirm every socket close. Kept apart from the committed block count so the
 * two are never confused.
 */
export function UnconfirmedSocketClosuresWarning({
  totals,
  className,
}: {
  totals: UnconfirmedDeviceClosures;
  className?: string;
}) {
  const summary = describeUnconfirmedClosures(totals);
  if (summary === null) return null;

  return (
    <Alert variant="warning" className={className}>
      <AlertTitle>Socket closures unconfirmed</AlertTitle>
      <AlertDescription>
        The realtime services did not confirm every socket close: {summary}. Affected sessions stay
        open until they disconnect.
      </AlertDescription>
    </Alert>
  );
}
