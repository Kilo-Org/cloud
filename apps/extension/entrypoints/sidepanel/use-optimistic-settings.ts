import { useCallback, useEffect, useState } from 'react';

export interface UseOptimisticSettingsOptions<TValue> {
  readonly initialValue?: TValue;
  readonly load: () => Promise<TValue>;
  readonly save: (next: TValue) => Promise<void>;
}

export interface UseOptimisticSettingsResult<TValue> {
  readonly value: TValue | undefined;
  readonly isLoaded: boolean;
  readonly loadError: boolean;
  readonly saving: boolean;
  readonly saveError: TValue | undefined;
  readonly reload: () => Promise<void>;
  readonly save: (next: TValue) => void;
  readonly retrySave: () => void;
}

export const useOptimisticSettings = <TValue>({
  initialValue,
  load,
  save,
}: UseOptimisticSettingsOptions<TValue>): UseOptimisticSettingsResult<TValue> => {
  /* Undefined until a load succeeds (unless a caller supplies an initial
     value): components gate the toggle on `isLoaded`, so a failed read never
     presents fallback values as the stored settings. */
  const [value, setValue] = useState<TValue | undefined>(initialValue);
  const [isLoaded, setIsLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<TValue | undefined>();

  const reload = useCallback(async () => {
    setLoadError(false);
    setIsLoaded(false);
    setSaveError(undefined);
    try {
      setValue(await load());
      setIsLoaded(true);
    } catch {
      /* Keep the toggle disabled and surface the failure instead of silently
         presenting defaults as the loaded value. */
      setLoadError(true);
    }
  }, [load]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const persist = useCallback(
    async (next: TValue, prior: TValue | undefined) => {
      setSaveError(undefined);
      setSaving(true);
      setValue(next);

      try {
        await save(next);
      } catch {
        /* Keep the prior value visible and surface the failure so the user can
           retry saving the intended value. */
        setValue(prior);
        setSaveError(next);
      } finally {
        setSaving(false);
      }
    },
    [save]
  );

  const saveSettings = useCallback(
    (next: TValue) => {
      if (saving || value === undefined) {
        return;
      }
      void persist(next, value);
    },
    [persist, saving, value]
  );

  const retrySave = useCallback(() => {
    if (saveError === undefined || saving || value === undefined) {
      return;
    }
    // The setting still holds the value rolled back after the failed save.
    void persist(saveError, value);
  }, [persist, saveError, saving, value]);

  return {
    isLoaded,
    loadError,
    reload,
    retrySave,
    save: saveSettings,
    saveError,
    saving,
    value,
  };
};
