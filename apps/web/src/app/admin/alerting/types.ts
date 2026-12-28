export type AlertingDraft = {
  enabled: boolean;
  errorRatePercent: string;
  minRequestsPerWindow: string;
};

export type { AlertingBaseline } from '@kilocode/app-shared/observability';

export type BaselineEntry<T> =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; baseline: T | null };

export type ModelOption = {
  openrouterId: string;
  name: string;
};
