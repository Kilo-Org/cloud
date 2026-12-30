'use client';

import type { AlertingConfigInput } from '@kilocode/app-shared/observability';
import type { AlertingDraft } from '@/app/admin/alerting/types';
import { useModelDrafts } from '@/app/admin/alerting/use-model-drafts';
import { DEFAULT_ERROR_RATE_PERCENT, DEFAULT_MIN_REQUESTS } from '@/app/admin/alerting/utils';

type UseAlertingModelDraftsParams = {
  configs: AlertingConfigInput[] | null | undefined;
};

function toDraft(config: AlertingConfigInput): AlertingDraft {
  return {
    enabled: config.enabled,
    errorRatePercent: ((1 - config.errorRateSlo) * 100).toFixed(2),
    minRequestsPerWindow: String(config.minRequestsPerWindow),
  };
}

function createDefaultDraft(): AlertingDraft {
  return {
    enabled: false,
    errorRatePercent: DEFAULT_ERROR_RATE_PERCENT,
    minRequestsPerWindow: DEFAULT_MIN_REQUESTS,
  };
}

export function useAlertingModelDrafts({ configs }: UseAlertingModelDraftsParams) {
  return useModelDrafts<AlertingConfigInput, AlertingDraft>({
    configs,
    toDraft,
    createDefaultDraft,
  });
}
