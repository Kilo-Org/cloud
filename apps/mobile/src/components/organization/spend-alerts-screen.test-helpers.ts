import { type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';

export type RuleFixture = {
  kind: 'threshold' | 'anomaly';
  enabled: boolean;
  threshold: number | null;
  windowHours: number | null;
  multiplierBasisPoints: number | null;
  emailEnabled: boolean;
  pushEnabled: boolean;
  firing: boolean;
};

export function thresholdRule(overrides: Partial<RuleFixture> = {}): RuleFixture {
  return {
    kind: 'threshold',
    enabled: true,
    threshold: 25,
    windowHours: 24,
    multiplierBasisPoints: null,
    emailEnabled: true,
    pushEnabled: false,
    firing: false,
    ...overrides,
  };
}

export function anomalyRule(overrides: Partial<RuleFixture> = {}): RuleFixture {
  return {
    kind: 'anomaly',
    enabled: true,
    threshold: null,
    windowHours: null,
    multiplierBasisPoints: 200,
    emailEnabled: true,
    pushEnabled: false,
    firing: false,
    ...overrides,
  };
}

export function settingsFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope: 'personal',
    scopeName: 'Ada',
    canManage: true,
    pushCategoryEnabled: true,
    pushChannelBlocked: false,
    enabled: true,
    rules: [thresholdRule(), anomalyRule()],
    spend: {
      spend24hMicrodollars: 1_500_000,
      spend7dMicrodollars: 2_000_000,
      baselineHourlyMicrodollars: null,
    },
    ...overrides,
  };
}

export function collectText(node: unknown): string[] {
  if (node == null || typeof node === 'boolean') {
    return [];
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return [String(node)];
  }
  if (Array.isArray(node)) {
    return node.flatMap(item => collectText(item));
  }
  if (typeof node === 'object' && 'children' in node) {
    return collectText((node as { children?: unknown }).children);
  }
  return [];
}

export function texts(renderer: ReactTestRenderer): string[] {
  return collectText(renderer.toJSON());
}

export function byType(renderer: ReactTestRenderer, nodeType: string): ReactTestInstance[] {
  return renderer.root.findAll(node => node.type === nodeType);
}

export function createFormatMock(
  options: { localeAwareUsd?: boolean; includeCurrency?: boolean } = {}
) {
  const normalizeLocalizedNumber = (value: string) => {
    const normalized = value.trim().replaceAll(',', '');
    return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalized) ? normalized : null;
  };
  const formatPrefixedUsd = (
    amount: number,
    _locale?: string,
    formatOptions: Intl.NumberFormatOptions = {}
  ): string =>
    options.localeAwareUsd ? `$${amount.toLocaleString('en-US', formatOptions)}` : `$${amount}`;
  return {
    formatPrefixedMoney: (amount: number) => `$${amount}`,
    formatPrefixedUsd,
    ...(options.includeCurrency ? { formatCurrency: (amount: number) => `$${amount}` } : {}),
    formatNumber: String,
    formatList: (values: readonly string[]) => values.join(' and '),
    normalizeLocalizedNumber,
    parseLocalizedNumber: (value: string) => {
      const normalized = normalizeLocalizedNumber(value);
      if (normalized === null) {
        return null;
      }
      const parsed = Number(normalized);
      return Number.isFinite(parsed) ? parsed : null;
    },
  };
}
