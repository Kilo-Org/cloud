'use client';

import type { TtfbAlertingConfigInput } from '@kilocode/app-shared/observability';
import type { TtfbAlertingDraft } from '@/app/admin/alerting-ttfb/types';
import { useModelDrafts } from '@/app/admin/alerting/use-model-drafts';
import {
  DEFAULT_TTFB_THRESHOLD_MS,
  DEFAULT_MIN_REQUESTS,
  DEFAULT_TTFB_SLO,
} from '@/app/admin/alerting-ttfb/utils';

type UseTtfbAlertingModelDraftsParams = {
  configs: TtfbAlertingConfigInput[] | null | undefined;
};

function toDraft(config: TtfbAlertingConfigInput): TtfbAlertingDraft {
  return {
    enabled: config.enabled,
    ttfbThresholdMs: String(config.ttfbThresholdMs),
    ttfbSlo: String(config.ttfbSlo),
    minRequestsPerWindow: String(config.minRequestsPerWindow),
  };
}

function createDefaultDraft(): TtfbAlertingDraft {
  return {
    enabled: false,
    ttfbThresholdMs: DEFAULT_TTFB_THRESHOLD_MS,
    ttfbSlo: DEFAULT_TTFB_SLO,
    minRequestsPerWindow: DEFAULT_MIN_REQUESTS,
  };
}

export function useTtfbAlertingModelDrafts({ configs }: UseTtfbAlertingModelDraftsParams) {
  return useModelDrafts<TtfbAlertingConfigInput, TtfbAlertingDraft>({
    configs,
    toDraft,
    createDefaultDraft,
  });
}
