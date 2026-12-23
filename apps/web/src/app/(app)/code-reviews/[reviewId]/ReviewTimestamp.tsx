'use client';

import { useEffect, useState } from 'react';
import { format, formatDistanceToNow } from 'date-fns';

/**
 * Renders a local-time date and relative age only after mount. The hydrated
 * review detail renders during SSR, where the server timezone and wall clock
 * differ from the browser's, so formatting these on the server would trigger a
 * hydration mismatch.
 */
export function ReviewTimestamp({ value }: { value: string }) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  if (!mounted) return null;
  const date = new Date(value);
  return (
    <>
      {format(date, 'MMM d, yyyy HH:mm:ss')}
      <span className="text-muted-foreground ml-1 text-xs">
        ({formatDistanceToNow(date, { addSuffix: true })})
      </span>
    </>
  );
}
