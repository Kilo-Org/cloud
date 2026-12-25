export type AlertingDraft = {
  enabled: boolean;
  errorRatePercent: string;
  minRequestsPerWindow: string;
};

export type AlertingBaseline = {
  model: string;
  errorRate1d: number;
  errorRate3d: number;
  errorRate7d: number;
  requests1d: number;
  requests3d: number;
  requests7d: number;
};

export type BaselineEntry<T> =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; baseline: T | null };

export type ModelOption = {
  openrouterId: string;
  name: string;
};
