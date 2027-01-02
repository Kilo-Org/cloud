'use client';

import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Search } from 'lucide-react';
import {
  useAlertingBaseline,
  useAlertingConfigs,
  useDeleteAlertingConfig,
  useUpdateAlertingConfig,
} from '@/app/admin/api/alerting/hooks';
import { AddModelDialog } from '@/app/admin/alerting/AddModelDialog';
import { AlertingTable } from '@/app/admin/alerting/AlertingTable';
import { useAlertingModelDrafts } from '@/app/admin/alerting/use-alerting-model-drafts';
import {
  computeSuggestedMinRequests,
  useAlertingEditor,
} from '@/app/admin/alerting/use-alerting-editor';
import type { AlertingBaseline } from '@/app/admin/alerting/types';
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
  const { data: configsData } = useAlertingConfigs();
  const updateConfig = useUpdateAlertingConfig();
  const baselineMutation = useAlertingBaseline();
  const deleteConfig = useDeleteAlertingConfig();
  const { drafts, updateDraft, addDraft, removeDraft, isDirty } = useAlertingModelDrafts({
    configs: configsData?.configs,
  });

  const editor = useAlertingEditor({
    configsData,
    drafts,
    updateDraft,
    addDraft,
    removeDraft,
    isDirty,
    baselineMutation,
    deleteConfig,
    saveDraft: async (modelId, draft) => {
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
    },
    addModel: async modelId => {
      await updateConfig.mutateAsync({
        model: modelId,
        enabled: false,
        errorRateSlo: toErrorRateSlo(Number(DEFAULT_ERROR_RATE_PERCENT)),
        minRequestsPerWindow: Number(DEFAULT_MIN_REQUESTS),
      });
    },
    getSuggestedDraft: (baseline: AlertingBaseline) => {
      const baselineErrorRatePercent = baseline.errorRate3d * 100;
      const bufferPercent = Math.min(baselineErrorRatePercent * 0.2, 0.5);
      const suggestedErrorRate = Math.max(0.5, baselineErrorRatePercent + bufferPercent);
      const clampedErrorRate = Math.min(suggestedErrorRate, 20);

      return {
        errorRatePercent: clampedErrorRate.toFixed(2),
        minRequestsPerWindow: String(computeSuggestedMinRequests(baseline.requests3d)),
      };
    },
    messages: {
      saved: 'Alerting configs saved',
      saveFailed: 'Failed to save alerting configs',
      modelAdded: 'Alerting model added',
      addFailed: 'Failed to add model',
      ruleDeleted: 'Alerting rule deleted',
      deleteFailed: 'Failed to delete alerting rule',
    },
  });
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
            value={editor.searchTerm}
            onChange={e => editor.handleSearchChange(e.target.value)}
            className="pl-8"
          />
        </div>
        <AddModelDialog
          isOpen={editor.isAddDialogOpen}
          onOpenChange={editor.setIsAddDialogOpen}
          searchTerm={editor.addSearchTerm}
          onSearchChange={editor.setAddSearchTerm}
          isLoading={editor.addSearchLoading}
          error={editor.addSearchError}
          models={editor.addSearchResults}
          existingModels={editor.existingModels}
          onAddModel={editor.handleAddModel}
        />
      </div>
      {!configsData ? (
        <div className="text-center">Loading...</div>
      ) : (
        <AlertingTable
          configs={editor.filteredConfigs}
          drafts={drafts}
          baselines={editor.baselines}
          savingAll={editor.savingAll}
          deletingModelId={editor.deletingModelId}
          onToggleEnabled={(modelId, enabled) => updateDraft(modelId, { enabled })}
          onErrorRateChange={(modelId, value) => updateDraft(modelId, { errorRatePercent: value })}
          onMinRequestsChange={(modelId, value) =>
            updateDraft(modelId, { minRequestsPerWindow: value })
          }
          onLoadBaseline={editor.loadBaseline}
          onSuggestDefaults={editor.applySuggestedDefaults}
          onDelete={editor.handleDeleteModel}
        />
      )}
      {configsData && editor.filteredConfigs.length > 0 && (
        <div className="flex justify-end">
          <Button onClick={editor.saveAllConfigs} disabled={editor.savingAll}>
            {editor.savingAll ? 'Saving...' : 'Save all'}
          </Button>
        </div>
      )}
    </div>
  );
}
