'use client';

import type { UnconfirmedDeviceClosures } from '@/lib/auth/device-session-realtime';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  UNCONFIRMED_CLOSURES_TITLE,
  unconfirmedClosureWarning,
} from '@/lib/abuse/unconfirmed-closures';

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
  const warning = unconfirmedClosureWarning(totals);
  if (warning === null) return null;

  return (
    <Alert variant="warning" className={className}>
      <AlertTitle>{UNCONFIRMED_CLOSURES_TITLE}</AlertTitle>
      <AlertDescription>{warning}</AlertDescription>
    </Alert>
  );
}
