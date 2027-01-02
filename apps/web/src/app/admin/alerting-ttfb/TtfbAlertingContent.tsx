'use client';

import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Search } from 'lucide-react';
import {
  useTtfbAlertingBaseline,
  useTtfbAlertingConfigs,
  useDeleteTtfbAlertingConfig,
  useUpdateTtfbAlertingConfig,
} from '@/app/admin/api/alerting/hooks';
import { AddModelDialog } from '@/app/admin/alerting/AddModelDialog';
import { TtfbAlertingTable } from '@/app/admin/alerting-ttfb/TtfbAlertingTable';
import { useTtfbAlertingModelDrafts } from '@/app/admin/alerting-ttfb/use-ttfb-alerting-model-drafts';
import {
  computeSuggestedMinRequests,
  useAlertingEditor,
} from '@/app/admin/alerting/use-alerting-editor';
import type { TtfbBaseline } from '@/app/admin/alerting-ttfb/types';
import {
  AlertingMinRequestsPerWindowSchema,
  AlertingSloSchema,
  TtfbThresholdMsSchema,
} from '@kilocode/app-shared/observability';
import {
  DEFAULT_TTFB_THRESHOLD_MS,
  DEFAULT_MIN_REQUESTS,
  DEFAULT_TTFB_SLO,
} from '@/app/admin/alerting-ttfb/utils';

export function TtfbAlertingContent() {
  const { data: configsData } = useTtfbAlertingConfigs();
  const updateConfig = useUpdateTtfbAlertingConfig();
  const baselineMutation = useTtfbAlertingBaseline();
  const deleteConfig = useDeleteTtfbAlertingConfig();
  const { drafts, updateDraft, addDraft, removeDraft, isDirty } = useTtfbAlertingModelDrafts({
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
      const thresholdMs = Number(draft.ttfbThresholdMs);
      const minRequests = Number(draft.minRequestsPerWindow);
      const ttfbSlo = Number(draft.ttfbSlo);

      if (!TtfbThresholdMsSchema.safeParse(thresholdMs).success) {
        throw new Error(`Invalid TTFB threshold for ${modelId}`);
      }
      if (!AlertingMinRequestsPerWindowSchema.safeParse(minRequests).success) {
        throw new Error(`Invalid min requests for ${modelId}`);
      }
      if (!AlertingSloSchema.safeParse(ttfbSlo).success) {
        throw new Error(`Invalid SLO for ${modelId}`);
      }

      await updateConfig.mutateAsync({
        model: modelId,
        enabled: draft.enabled,
        ttfbThresholdMs: thresholdMs,
        ttfbSlo,
        minRequestsPerWindow: minRequests,
      });
    },
    addModel: async modelId => {
      await updateConfig.mutateAsync({
        model: modelId,
        enabled: false,
        ttfbThresholdMs: Number(DEFAULT_TTFB_THRESHOLD_MS),
        ttfbSlo: Number(DEFAULT_TTFB_SLO),
        minRequestsPerWindow: Number(DEFAULT_MIN_REQUESTS),
      });
    },
    getSuggestedDraft: (baseline: TtfbBaseline) => {
      const rounded = Math.round((baseline.p95Ttfb3d * 1.2) / 100) * 100;
      const suggestedThreshold = Math.max(500, rounded);

      return {
        ttfbThresholdMs: String(suggestedThreshold),
        ttfbSlo: '0.95',
        minRequestsPerWindow: String(computeSuggestedMinRequests(baseline.requests3d)),
      };
    },
    messages: {
      saved: 'TTFB alerting configs saved',
      saveFailed: 'Failed to save TTFB alerting configs',
      modelAdded: 'TTFB alerting model added',
      addFailed: 'Failed to add model',
      ruleDeleted: 'TTFB alerting rule deleted',
      deleteFailed: 'Failed to delete TTFB alerting rule',
    },
  });
  return (
    <div className="flex w-full flex-col gap-y-4">
      <p className="text-muted-foreground">
        Configure per-model TTFB latency alerting. Baselines show 3d p50/p95/p99 TTFB values and
        request counts. The SLO p-value controls what fraction of requests must stay under the
        threshold.
      </p>
      <p className="text-muted-foreground">
        Alerts fire when the configured percentile of successful requests exceeds the TTFB threshold
        across both the short and long burn-rate windows. Only enabled models are evaluated.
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
        <TtfbAlertingTable
          configs={editor.filteredConfigs}
          drafts={drafts}
          baselines={editor.baselines}
          savingAll={editor.savingAll}
          deletingModelId={editor.deletingModelId}
          onToggleEnabled={(modelId, enabled) => updateDraft(modelId, { enabled })}
          onThresholdChange={(modelId, value) => updateDraft(modelId, { ttfbThresholdMs: value })}
          onSloChange={(modelId, value) => updateDraft(modelId, { ttfbSlo: value })}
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
