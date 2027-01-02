import { useEffect, useSyncExternalStore } from 'react';

import {
  ensureVoiceRecognitionLanguagesLoaded,
  getVoiceRecognitionLanguagesSnapshot,
  refetchVoiceRecognitionLanguages,
  subscribeVoiceRecognitionLanguages,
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
    subscribeVoiceRecognitionLanguages,
    getVoiceRecognitionLanguagesSnapshot,
    getVoiceRecognitionLanguagesSnapshot
  );

  useEffect(() => {
    ensureVoiceRecognitionLanguagesLoaded();
  }, []);

  return { languages, isLoading, isError, refetch: refetchVoiceRecognitionLanguages };
}
