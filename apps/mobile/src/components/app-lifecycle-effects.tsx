import { useEffect, useRef } from 'react';

import { useAppLifecycle } from '@/lib/hooks/use-app-lifecycle';
import { flushLastRouteMirror } from '@/lib/last-route';
import { scheduleCacheMaintenance } from '@/lib/query/schedule-cache-maintenance';
import { flushTempFileRegistry, reapTempFiles } from '@/lib/temp-file-registry';

/**
 * Side-effect-only lifecycle observer for the root layout. Keeping the
 * AppState subscription here keeps an app transition from re-rendering the
 * root provider tree; the mounted effects still own cold-start temp-file
 * maintenance, foreground reaping, and the background route-mirror flush.
 */
export function AppLifecycleEffects(): null {
  // Reap expired temp files at cold start, deferred past the current
  // interaction frame so a navigation never waits on it. AppState is already
  // `active` at launch, so the foreground edge alone never reaps in a
  // launch/use/kill cycle.
  useEffect(() => {
    scheduleCacheMaintenance(() => {
      reapTempFiles();
    });
  }, []);

  // The foreground half of the same reap. The app's shared `useAppLifecycle()`
  // store is the single foreground subscription for this work, so the edge
  // fires only on background -> active and never on an active -> active echo.
  // The reap is idempotent, so dropping the layout's own `AppState` listener
  // for this loses nothing.
  const { isActive } = useAppLifecycle();
  const wasActiveRef = useRef(isActive);
  useEffect(() => {
    if (!wasActiveRef.current && isActive) {
      scheduleCacheMaintenance(() => {
        reapTempFiles();
      });
    } else if (wasActiveRef.current && !isActive) {
      // Persist a recently navigated route and any pending temp-file registry
      // writes before the OS may suspend or kill the process, without waiting
      // for the trailing coalesce window.
      flushLastRouteMirror();
      flushTempFileRegistry();
    }
    wasActiveRef.current = isActive;
  }, [isActive]);

  return null;
}
