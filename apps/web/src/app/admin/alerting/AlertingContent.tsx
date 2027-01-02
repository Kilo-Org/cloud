'use client';

import { useCallback, useMemo, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Search } from 'lucide-react';
import {
  useAlertingBaseline,
  useAlertingConfigs,
  useDeleteAlertingConfig,
  useUpdateAlertingConfig,
} from '@/app/admin/api/alerting/hooks';
import { toast } from 'sonner';
import { AddModelDialog } from '@/app/admin/alerting/AddModelDialog';
import { AlertingTable } from '@/app/admin/alerting/AlertingTable';
import { useAlertingModelDrafts } from '@/app/admin/alerting/use-alerting-model-drafts';
import { useBaselineState } from '@/app/admin/alerting/use-baseline-state';
import type { AlertingBaseline } from '@/app/admin/alerting/types';
import { useAddModelSearch } from '@/app/admin/alerting/use-add-model-search';
import {
  AlertingMinRequestsPerWindowSchema,
  AlertingSloSchema,
} from '@kilocode/app-shared/observability';
import {
  DEFAULT_ERROR_RATE_PERCENT,
  DEFAULT_MIN_REQUESTS,
  toErrorRateSlo,
} from '@/app/admin/alerting/utils';

export function AlertingContent() {
  const [savingAll, setSavingAll] = useState(false);
  const [deletingModelId, setDeletingModelId] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [addSearchTerm, setAddSearchTerm] = useState('');
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);

  const { data: configsData } = useAlertingConfigs();
  const updateConfig = useUpdateAlertingConfig();
  const baselineMutation = useAlertingBaseline();
  const deleteConfig = useDeleteAlertingConfig();
  const { drafts, updateDraft, addDraft, removeDraft, isDirty } = useAlertingModelDrafts({
    configs: configsData?.configs,
  });
  const { baselines, setLoading, setBaseline, setError } = useBaselineState<AlertingBaseline>();
  const {
    models: addSearchResults,
    isLoading: addSearchLoading,
    error: addSearchError,
  } = useAddModelSearch(addSearchTerm, isAddDialogOpen);

  const handleSearchChange = useCallback((value: string) => {
    setSearchTerm(value);
  }, []);

  const saveAllConfigs = async () => {
    const configs = configsData?.configs ?? [];
    if (configs.length === 0) return;

    setSavingAll(true);
    try {
      for (const config of configs) {
        const modelId = config.model;
        if (!isDirty(modelId)) continue;
        const draft = drafts[modelId];
        if (!draft) continue;

        const errorRatePercent = Number(draft.errorRatePercent);
        const minRequests = Number(draft.minRequestsPerWindow);
        const errorRateSlo = toErrorRateSlo(errorRatePercent);

        if (!AlertingSloSchema.safeParse(errorRateSlo).success) {
          throw new Error(`Invalid error rate for ${modelId}`);
        }

        if (!AlertingMinRequestsPerWindowSchema.safeParse(minRequests).success) {
          throw new Error(`Invalid min requests for ${modelId}`);
        }

        await updateConfig.mutateAsync({
          model: modelId,
          enabled: draft.enabled,
          errorRateSlo,
          minRequestsPerWindow: minRequests,
        });
        removeDraft(modelId);
      }
      toast.success('Alerting configs saved');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to save alerting configs');
    } finally {
      setSavingAll(false);
    }
  };

  const loadBaseline = async (modelId: string) => {
    setLoading(modelId);

    try {
      const result = await baselineMutation.mutateAsync({ model: modelId });
      setBaseline(modelId, result.baseline);
      return result.baseline;
    } catch (error) {
      setError(modelId, error instanceof Error ? error.message : 'Failed to load baseline');
      return null;
    }
  };

  const applySuggestedDefaults = async (modelId: string) => {
    const entry = baselines[modelId];
    const baseline = entry?.status === 'ready' ? entry.baseline : await loadBaseline(modelId);
    if (!baseline) {
      toast.error('Baseline not available for suggestions');
      return;
    }

    const baselineErrorRate = baseline.errorRate3d;
    const baselineErrorRatePercent = baselineErrorRate * 100;
    const bufferPercent = Math.min(baselineErrorRatePercent * 0.2, 0.5);
    const suggestedErrorRate = Math.max(0.5, baselineErrorRatePercent + bufferPercent);
    const clampedErrorRate = Math.min(suggestedErrorRate, 20);

    const avgRequestsPerMinute = Math.floor((baseline.requests3d || 0) / (3 * 24 * 60));
    const suggestedMinRequests = Math.max(
      10,
      Math.min(500, Math.round(avgRequestsPerMinute * 1.2))
    );

    updateDraft(modelId, {
      errorRatePercent: clampedErrorRate.toFixed(2),
      minRequestsPerWindow: String(suggestedMinRequests),
    });
    toast.success('Suggested defaults applied');
  };

  const handleAddModel = async (modelId: string) => {
    addDraft(modelId);

    try {
      await updateConfig.mutateAsync({
        model: modelId,
        enabled: false,
        errorRateSlo: toErrorRateSlo(Number(DEFAULT_ERROR_RATE_PERCENT)),
        minRequestsPerWindow: Number(DEFAULT_MIN_REQUESTS),
      });
      toast.success('Alerting model added');
      setIsAddDialogOpen(false);
      setAddSearchTerm('');
    } catch (error) {
      removeDraft(modelId);
      toast.error(error instanceof Error ? error.message : 'Failed to add model');
    }
  };

  const handleDeleteModel = async (modelId: string) => {
    setDeletingModelId(modelId);
    try {
      await deleteConfig.mutateAsync({ model: modelId });
      removeDraft(modelId);
      toast.success('Alerting rule deleted');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to delete alerting rule');
    } finally {
      setDeletingModelId(null);
    }
  };

  const filteredConfigs = useMemo(() => {
    const configs = configsData?.configs ?? [];
    const sorted = [...configs].sort((a, b) => a.model.localeCompare(b.model));
    if (!searchTerm.trim()) return sorted;
    const query = searchTerm.toLowerCase();
    return sorted.filter(config => config.model.toLowerCase().includes(query));
  }, [configsData, searchTerm]);

  const existingModels = useMemo(() => {
    const configs = configsData?.configs ?? [];
    return new Set(configs.map(c => c.model));
  }, [configsData]);

  return (
    <div className="flex w-full flex-col gap-y-4">
      <p className="text-muted-foreground">
        Configure per-model error rate alerting. Baselines load per model and show last 1d, 3d, and
        7d error rates alongside request counts.
      </p>
      <p className="text-muted-foreground">
        Alerts fire when both the short and long windows exceed the configured error-rate SLO. Only
        enabled models are evaluated, and alerts are based on status code &gt;= 400. See{' '}
        <a
          href="https://kilo.ai/docs/contributing/architecture/agent-observability"
          target="_blank"
          rel="noopener noreferrer"
          className="underline"
        >
          documentation
        </a>{' '}
        for details.
      </p>

      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search className="text-muted-foreground absolute top-2.5 left-2 h-4 w-4" />
          <Input
            placeholder="Search by name or OpenRouter ID..."
            aria-label="Search models"
            value={searchTerm}
            onChange={e => handleSearchChange(e.target.value)}
            className="pl-8"
          />
        </div>
        <AddModelDialog
          isOpen={isAddDialogOpen}
          onOpenChange={setIsAddDialogOpen}
          searchTerm={addSearchTerm}
          onSearchChange={setAddSearchTerm}
          isLoading={addSearchLoading}
          error={addSearchError}
          models={addSearchResults}
          existingModels={existingModels}
          onAddModel={handleAddModel}
        />
      </div>
      {!configsData ? (
        <div className="text-center">Loading...</div>
      ) : (
        <AlertingTable
          configs={filteredConfigs}
          drafts={drafts}
          baselines={baselines}
          savingAll={savingAll}
          deletingModelId={deletingModelId}
          onToggleEnabled={(modelId, enabled) => updateDraft(modelId, { enabled })}
          onErrorRateChange={(modelId, value) => updateDraft(modelId, { errorRatePercent: value })}
          onMinRequestsChange={(modelId, value) =>
            updateDraft(modelId, { minRequestsPerWindow: value })
          }
          onLoadBaseline={loadBaseline}
          onSuggestDefaults={applySuggestedDefaults}
          onDelete={handleDeleteModel}
        />
      )}
      {configsData && filteredConfigs.length > 0 && (
        <div className="flex justify-end">
          <Button onClick={saveAllConfigs} disabled={savingAll}>
            {savingAll ? 'Saving...' : 'Save all'}
          </Button>
        </div>
      )}
    </div>
  );
}
