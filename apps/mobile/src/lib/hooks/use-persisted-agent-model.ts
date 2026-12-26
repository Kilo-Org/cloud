import { useSyncExternalStore } from 'react';

import {
  clearAgentModelPreference,
  getHasLoadedStoredModelPreferenceSnapshot,
  getPublicStoredModelPreferenceSnapshot,
  getStoredModelPreference,
  setDefaultModelForContext,
  subscribeToModelPreferenceStore,
} from '@/lib/hooks/model-preference-store';

export { clearAgentModelPreference, getStoredModelPreference, setDefaultModelForContext };

export function usePersistedAgentModel() {
  const stored = useSyncExternalStore(
    subscribeToModelPreferenceStore,
    getPublicStoredModelPreferenceSnapshot
  );
  const hasLoaded = useSyncExternalStore(
    subscribeToModelPreferenceStore,
    getHasLoadedStoredModelPreferenceSnapshot
  );
  return { stored, hasLoaded, saveModel: setDefaultModelForContext };
}
