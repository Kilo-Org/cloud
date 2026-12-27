import { useEffect, useSyncExternalStore } from 'react';

import {
  getVoiceRecognitionLocales,
  invalidateVoiceRecognitionLocalesCache,
} from './voice-input-language';

export type VoiceRecognitionLanguages = {
  /** Locale tags the device's speech recognition reports as supported. */
  languages: string[];
  isLoading: boolean;
  /** The service call failed. Distinct from "the service reported no languages". */
  isError: boolean;
  /** Drop the session cache and query the service again. */
  refetch: () => void;
};

type VoiceRecognitionLanguagesSnapshot = Pick<
  VoiceRecognitionLanguages,
  'languages' | 'isLoading' | 'isError'
>;

/**
 * The settings row and the picker sheet are mounted at the same time (the row
 * lives in the settings screen under the pushed picker), so they must agree on
 * one probe result: the picker's probe or retry updates the row too. The state
 * lives here rather than in each hook instance, and is dropped when the last
 * consumer unmounts so a later mount probes again (failures are never cached).
 */
const INITIAL_SNAPSHOT: VoiceRecognitionLanguagesSnapshot = {
  languages: [],
  isLoading: true,
  isError: false,
};

let snapshot = INITIAL_SNAPSHOT;
const listeners = new Set<() => void>();
let loadInFlight = false;
let loadToken = 0;

function setSnapshot(next: VoiceRecognitionLanguagesSnapshot): void {
  if (
    next.languages === snapshot.languages &&
    next.isLoading === snapshot.isLoading &&
    next.isError === snapshot.isError
  ) {
    return;
  }
  snapshot = next;
  for (const listener of listeners) {
    listener();
  }
}

function startLoad(): void {
  loadToken += 1;
  const token = loadToken;
  loadInFlight = true;
  setSnapshot({ ...snapshot, isLoading: true, isError: false });

  void (async () => {
    let result: Awaited<ReturnType<typeof getVoiceRecognitionLocales>> | null = null;
    try {
      result = await getVoiceRecognitionLocales();
    } catch {
      result = null;
    }
    if (token !== loadToken) {
      return;
    }
    loadInFlight = false;
    if (result === null) {
      setSnapshot({ languages: [], isLoading: false, isError: true });
      return;
    }
    setSnapshot({ languages: [...result.locales], isLoading: false, isError: false });
  })();
}

function ensureLoaded(): void {
  if (loadInFlight) {
    return;
  }
  // The initial snapshot is loading; a failed probe is retried when another
  // consumer mounts; a successful answer (even an empty one) is shared.
  if (snapshot.isLoading || snapshot.isError) {
    startLoad();
  }
}

function resetSharedState(): void {
  loadToken += 1;
  loadInFlight = false;
  snapshot = INITIAL_SNAPSHOT;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      resetSharedState();
    }
  };
}

function getSnapshot(): VoiceRecognitionLanguagesSnapshot {
  return snapshot;
}

function refetch(): void {
  if (listeners.size === 0) {
    return;
  }
  invalidateVoiceRecognitionLocalesCache();
  loadInFlight = false;
  startLoad();
}

/**
 * The recognition service's supported locale list for the voice-language
 * picker and the settings row. `getVoiceRecognitionLocales` memoizes the fetch
 * for the session, so reopening the picker reuses it. A `null` result (the
 * service call failed) is the retryable error state; an empty list is a
 * successful answer the service gave, which no retry can change. `refetch`
 * invalidates the cache first so a retry actually re-queries instead of
 * replaying the memoized failure, and every mounted consumer sees the update.
 */
export function useVoiceRecognitionLanguages(): VoiceRecognitionLanguages {
  const { languages, isLoading, isError } = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getSnapshot
  );

  useEffect(() => {
    ensureLoaded();
  }, []);

  return { languages, isLoading, isError, refetch };
}
