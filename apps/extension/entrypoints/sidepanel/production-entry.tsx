import { storage } from '#imports';
import { useCallback, useEffect, useState } from 'react';
import type { JSX } from 'react';
import { loadStoredAuth } from '@/src/shared/auth';
import { selectUtsEntry } from '@/src/shared/uts-entry';
import type { UtsEntrySelection } from '@/src/shared/uts-entry';
import { readSession } from '@/src/shared/uts-session-store';
import type { UtsTarget } from '@/src/shared/uts-target';
import { App } from './app';
import { UtsApp } from './uts-app';

/**
 * The release side-panel entry. It signs in with production UTS, and keeps an install that
 * already signed in with the legacy device code on that panel until its session ends, so the
 * update never signs the user out of the UI while the stored token is still valid.
 */
export function ProductionEntry({ target }: { readonly target: UtsTarget }): JSX.Element | null {
  const [entry, setEntry] = useState<UtsEntrySelection | null>(null);
  const showUts = useCallback((): void => {
    setEntry('uts');
  }, []);

  useEffect(() => {
    let active = true;
    void (async (): Promise<void> => {
      let hasUtsSession = false;
      try {
        hasUtsSession = (await readSession(target.environment)) !== undefined;
      } catch {
        // An unreadable store cannot prove a UTS session exists, so the legacy fallback applies.
        hasUtsSession = false;
      }
      const legacyAuth = await loadStoredAuth(storage);
      if (active) {
        setEntry(
          selectUtsEntry({
            hasLegacyAuth: legacyAuth !== undefined,
            hasUtsSession,
          })
        );
      }
    })();
    return (): void => {
      active = false;
    };
  }, [target.environment]);

  if (entry === null) {
    return null;
  }
  return entry === 'uts' ? <UtsApp target={target} /> : <App onSessionEnded={showUts} />;
}
