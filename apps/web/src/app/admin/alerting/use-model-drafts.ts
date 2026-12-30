'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

type ModelConfig = {
  model: string;
};

type UseModelDraftsParams<TConfig extends ModelConfig, TDraft> = {
  configs: TConfig[] | null | undefined;
  toDraft: (config: TConfig) => TDraft;
  createDefaultDraft: (modelId: string) => TDraft;
};

function getOwn<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function setOwn<T>(record: Record<string, T>, key: string, value: T) {
  if (key === '__proto__') {
    Object.defineProperty(record, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    record[key] = value;
  }
}

function withoutKeys<T>(drafts: Record<string, T>, keys: string[] | Set<string>) {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(drafts)) {
    if (keys instanceof Set ? !keys.has(key) : !keys.includes(key)) {
      setOwn(next, key, value);
    } else {
      changed = true;
    }
  }
  return changed ? next : drafts;
}

export function useModelDrafts<TConfig extends ModelConfig, TDraft>({
  configs,
  toDraft,
  createDefaultDraft,
}: UseModelDraftsParams<TConfig, TDraft>) {
  const [dirtyDrafts, setDirtyDrafts] = useState<Record<string, TDraft>>({});
  const [addedDrafts, setAddedDrafts] = useState<Record<string, TDraft>>({});
  const previousConfigModels = useRef<Set<string> | null>(null);
  const draftsRef = useRef<Record<string, TDraft>>({});

  const configModels = useMemo(
    () => (configs ? new Set(configs.map(config => config.model)) : null),
    [configs]
  );

  useEffect(() => {
    if (!configModels) return;

    const previous = previousConfigModels.current;
    previousConfigModels.current = configModels;
    if (!previous) return;

    const removedModels = new Set<string>();
    for (const modelId of previous) {
      if (!configModels.has(modelId)) removedModels.add(modelId);
    }
    if (removedModels.size === 0) return;

    setDirtyDrafts(prev => withoutKeys(prev, removedModels));
    setAddedDrafts(prev => withoutKeys(prev, removedModels));
  }, [configModels]);

  const drafts = useMemo(() => {
    const next: Record<string, TDraft> = {};
    if (configs) {
      for (const config of configs) {
        setOwn(next, config.model, getOwn(dirtyDrafts, config.model) ?? toDraft(config));
      }
    }
    for (const [modelId, draft] of Object.entries(addedDrafts)) {
      if (configModels?.has(modelId)) continue;
      setOwn(next, modelId, getOwn(dirtyDrafts, modelId) ?? draft);
    }
    return next;
  }, [configs, configModels, dirtyDrafts, addedDrafts, toDraft]);

  useEffect(() => {
    draftsRef.current = drafts;
  }, [drafts]);

  const isDirty = useCallback(
    (modelId: string) => Object.hasOwn(dirtyDrafts, modelId),
    [dirtyDrafts]
  );

  const updateDraft = useCallback((modelId: string, partial: Partial<TDraft>) => {
    setDirtyDrafts(prev => {
      const existing = getOwn(prev, modelId) ?? getOwn(draftsRef.current, modelId);
      if (!existing) return prev;
      return {
        ...prev,
        [modelId]: {
          ...existing,
          ...partial,
        },
      };
    });
  }, []);

  const addDraft = useCallback(
    (modelId: string) => {
      setDirtyDrafts(prev => withoutKeys(prev, [modelId]));
      setAddedDrafts(prev => ({
        ...prev,
        [modelId]: createDefaultDraft(modelId),
      }));
    },
    [createDefaultDraft]
  );

  const removeDraft = useCallback((modelId: string) => {
    setDirtyDrafts(prev => withoutKeys(prev, [modelId]));
    setAddedDrafts(prev => withoutKeys(prev, [modelId]));
  }, []);

  return {
    drafts,
    updateDraft,
    addDraft,
    removeDraft,
    isDirty,
  };
}
