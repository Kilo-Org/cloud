import { useCallback, useEffect, useState } from 'react';

export const useOptimisticSettings = <TValue>({
  initialValue,
  load,
  save,
}: {
  readonly initialValue: TValue;
  readonly load: () => Promise<TValue>;
  readonly save: (value: TValue) => Promise<void>;
}) => {
  const [value, setValue] = useState(initialValue);
  const [isLoaded, setIsLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveErrorValue, setSaveErrorValue] = useState<TValue>();

  const reload = useCallback(() => {
    setLoadError(false);
    setIsLoaded(false);
    setSaveErrorValue(undefined);
    void (async () => {
      try {
        setValue(await load());
        setIsLoaded(true);
      } catch {
        setLoadError(true);
      }
    })();
  }, [load]);

  useEffect(reload, [reload]);

  const persist = useCallback(
    async (next: TValue, prior: TValue) => {
      setSaveErrorValue(undefined);
      setSaving(true);
      setValue(next);
      try {
        await save(next);
      } catch {
        setValue(prior);
        setSaveErrorValue(next);
      } finally {
        setSaving(false);
      }
    },
    [save]
  );

  const saveValue = useCallback(
    (next: TValue) => {
      if (isLoaded && !saving) {
        void persist(next, value);
      }
    },
    [isLoaded, persist, saving, value]
  );

  const retrySave = useCallback(() => {
    if (saveErrorValue !== undefined && isLoaded && !saving) {
      void persist(saveErrorValue, value);
    }
  }, [isLoaded, persist, saveErrorValue, saving, value]);

  return { isLoaded, loadError, reload, retrySave, saveErrorValue, saveValue, saving, value };
};
