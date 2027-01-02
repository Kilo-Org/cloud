'use client';

import { useEffect, useState } from 'react';

/**
 * Returns the current timestamp, updated via setInterval every `intervalMs` ms.
 */
export function useNowTicker(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
