'use client';

import { useCallback, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { useBaselineState } from '@/app/admin/alerting/use-baseline-state';
import { useAddModelSearch } from '@/app/admin/alerting/use-add-model-search';

type AlertingEditorMessages = Record<
  'saved' | 'saveFailed' | 'modelAdded' | 'addFailed' | 'ruleDeleted' | 'deleteFailed',
  string
>;

type AlertingEditorParams<
  TConfig extends { model: string },
  TDraft,
  TBaseline extends { requests3d: number },
> = {
  configsData: { configs: TConfig[] } | undefined;
  drafts: Record<string, TDraft>;
  updateDraft: (modelId: string, partial: Partial<TDraft>) => void;
  addDraft: (modelId: string) => void;
  removeDraft: (modelId: string) => void;
  isDirty: (modelId: string) => boolean;
  baselineMutation: {
    mutateAsync: (input: { model: string }) => Promise<{ baseline: TBaseline | null }>;
  };
  deleteConfig: { mutateAsync: (input: { model: string }) => Promise<unknown> };
  saveDraft: (modelId: string, draft: TDraft) => Promise<void>;
  addModel: (modelId: string) => Promise<void>;
  getSuggestedDraft: (baseline: TBaseline) => Partial<TDraft>;
  messages: AlertingEditorMessages;
};

export function computeSuggestedMinRequests(requests3d: number): number {
  const avgRequestsPerMinute = Math.floor((requests3d || 0) / (3 * 24 * 60));
  return Math.max(10, Math.min(500, Math.round(avgRequestsPerMinute * 1.2)));
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function useAlertingEditor<
  TConfig extends { model: string },
  TDraft,
  TBaseline extends { requests3d: number },
>({
  configsData,
  drafts,
  updateDraft,
  addDraft,
  removeDraft,
  isDirty,
  baselineMutation,
  deleteConfig,
  saveDraft,
  addModel,
  getSuggestedDraft,
  messages,
}: AlertingEditorParams<TConfig, TDraft, TBaseline>) {
  const [savingAll, setSavingAll] = useState(false);
  const [deletingModelId, setDeletingModelId] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [addSearchTerm, setAddSearchTerm] = useState('');
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
  const { baselines, setLoading, setBaseline, setError } = useBaselineState<TBaseline>();
  const {
    models: addSearchResults,
    isLoading: addSearchLoading,
    error: addSearchError,
  } = useAddModelSearch(addSearchTerm, isAddDialogOpen);
  const handleSearchChange = useCallback((value: string) => setSearchTerm(value), []);

  const loadBaseline = async (modelId: string) => {
    setLoading(modelId);
    try {
      const { baseline } = await baselineMutation.mutateAsync({ model: modelId });
      setBaseline(modelId, baseline);
      return baseline;
    } catch (error) {
      setError(modelId, errorMessage(error, 'Failed to load baseline'));
      return null;
    }
  };

  const saveAllConfigs = async () => {
    const configs = configsData?.configs ?? [];
    if (configs.length === 0) return;
    setSavingAll(true);
    try {
      for (const { model: modelId } of configs) {
        if (!isDirty(modelId)) continue;
        const draft = drafts[modelId];
        if (!draft) continue;
        await saveDraft(modelId, draft);
        removeDraft(modelId);
      }
      toast.success(messages.saved);
    } catch (error) {
      toast.error(errorMessage(error, messages.saveFailed));
    } finally {
      setSavingAll(false);
    }
  };

  const applySuggestedDefaults = async (modelId: string) => {
    const entry = baselines[modelId];
    const baseline = entry?.status === 'ready' ? entry.baseline : await loadBaseline(modelId);
    if (!baseline) {
      toast.error('Baseline not available for suggestions');
      return;
    }
    updateDraft(modelId, getSuggestedDraft(baseline));
    toast.success('Suggested defaults applied');
  };

  const handleAddModel = async (modelId: string) => {
    addDraft(modelId);
    try {
      await addModel(modelId);
      toast.success(messages.modelAdded);
      setIsAddDialogOpen(false);
      setAddSearchTerm('');
    } catch (error) {
      removeDraft(modelId);
      toast.error(errorMessage(error, messages.addFailed));
    }
  };

  const handleDeleteModel = async (modelId: string) => {
    setDeletingModelId(modelId);
    try {
      await deleteConfig.mutateAsync({ model: modelId });
      removeDraft(modelId);
      toast.success(messages.ruleDeleted);
    } catch (error) {
      toast.error(errorMessage(error, messages.deleteFailed));
    } finally {
      setDeletingModelId(null);
    }
  };

  const filteredConfigs = useMemo(() => {
    const sorted = [...(configsData?.configs ?? [])].sort((a, b) => a.model.localeCompare(b.model));
    if (!searchTerm.trim()) return sorted;
    const query = searchTerm.toLowerCase();
    return sorted.filter(config => config.model.toLowerCase().includes(query));
  }, [configsData, searchTerm]);

  const existingModels = useMemo(
    () => new Set((configsData?.configs ?? []).map(config => config.model)),
    [configsData]
  );

  return {
    savingAll,
    deletingModelId,
    searchTerm,
    addSearchTerm,
    setAddSearchTerm,
    isAddDialogOpen,
    setIsAddDialogOpen,
    handleSearchChange,
    baselines,
    addSearchResults,
    addSearchLoading,
    addSearchError,
    saveAllConfigs,
    loadBaseline,
    applySuggestedDefaults,
    handleAddModel,
    handleDeleteModel,
    filteredConfigs,
    existingModels,
  };
}
