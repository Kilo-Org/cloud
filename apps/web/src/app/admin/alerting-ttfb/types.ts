export type TtfbAlertingDraft = {
  enabled: boolean;
  ttfbThresholdMs: string;
  ttfbSlo: string;
  minRequestsPerWindow: string;
};

export type { TtfbBaseline } from '@kilocode/app-shared/observability';
