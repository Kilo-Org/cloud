import { safeLocalStorage } from '@/lib/localStorage';

const HEALTH_PERIOD_STORAGE_KEY = 'cloud-agent-next:admin-health-period';

export const HEALTH_PERIOD_OPTIONS = [
  { value: '1h', label: 'Last hour', durationMs: 60 * 60 * 1000 },
  { value: '3h', label: 'Last 3 hours', durationMs: 3 * 60 * 60 * 1000 },
  { value: '24h', label: 'Last 24 hours', durationMs: 24 * 60 * 60 * 1000 },
  { value: '7d', label: 'Last 7 days', durationMs: 7 * 24 * 60 * 60 * 1000 },
  { value: '14d', label: 'Last 14 days', durationMs: 14 * 24 * 60 * 60 * 1000 },
  { value: '30d', label: 'Last 30 days', durationMs: 30 * 24 * 60 * 60 * 1000 },
] as const;

export type HealthPeriodOption = (typeof HEALTH_PERIOD_OPTIONS)[number];
export type HealthPeriod = HealthPeriodOption['value'];

export const DEFAULT_HEALTH_PERIOD: HealthPeriod = '7d';

const HEALTH_PERIOD_OPTION_BY_VALUE = new Map<HealthPeriod, HealthPeriodOption>(
  HEALTH_PERIOD_OPTIONS.map(option => [option.value, option] as const)
);

export function getHealthPeriodOption(period: HealthPeriod): HealthPeriodOption {
  const option = HEALTH_PERIOD_OPTION_BY_VALUE.get(period);
  if (!option) {
    throw new Error(`Unknown health period: ${period}`);
  }
  return option;
}

export function isHealthPeriod(value: string): value is HealthPeriod {
  return HEALTH_PERIOD_OPTION_BY_VALUE.has(value as HealthPeriod);
}

export function parseHealthPeriod(value: string | null): HealthPeriod {
  return value && isHealthPeriod(value) ? value : DEFAULT_HEALTH_PERIOD;
}

export function getStoredHealthPeriod(): HealthPeriod {
  return parseHealthPeriod(safeLocalStorage.getItem(HEALTH_PERIOD_STORAGE_KEY));
}

export function setStoredHealthPeriod(period: HealthPeriod): void {
  safeLocalStorage.setItem(HEALTH_PERIOD_STORAGE_KEY, period);
}
