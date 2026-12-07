'use client';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { UNCONFIRMED_CLOSURES_TITLE } from '@/lib/abuse/unconfirmed-closures';

/**
 * A block or backfill committed, but at least one realtime service did not
 * confirm every socket close. Kept apart from the committed block count so the
 * two are never confused. The caller owns the text because the count means
 * different things per surface.
 */
export function UnconfirmedSocketClosuresWarning({
  message,
  className,
}: {
  message: string | null;
  className?: string;
}) {
  if (message === null) return null;

  return (
    <Alert variant="warning" className={className}>
      <AlertTitle>{UNCONFIRMED_CLOSURES_TITLE}</AlertTitle>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}
