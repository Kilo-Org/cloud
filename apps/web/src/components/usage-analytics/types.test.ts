import {
  AccountTypeSchema,
  CostSourceSchema,
  DimensionSchema,
  GranularitySchema,
  MetricSchema,
} from '@/routers/usage-analytics-schemas';
import {
  ACCOUNT_FILTER_LABELS,
  COST_SOURCE_LABELS,
  DIMENSION_LABELS,
  GRANULARITY_LABELS,
  METRIC_LABELS,
  VALID_DIMENSIONS,
  parseAccountFilter,
  parseCostSource,
  type Dimension,
} from './types';

describe('usage analytics types', () => {
  it('parses cost sources via the router schema with a fallback', () => {
    expect(parseCostSource('market')).toBe('market');
    expect(parseCostSource('cost')).toBe('cost');
    expect(parseCostSource('invalid', 'market')).toBe('market');
    expect(parseCostSource(null, 'market')).toBe('market');
    expect(parseCostSource(undefined)).toBe('cost');
    expect(parseCostSource('')).toBe('cost');
  });

  it('covers every router granularity and cost source with a label', () => {
    expect(Object.keys(GRANULARITY_LABELS).sort()).toEqual([...GranularitySchema.options].sort());
    expect(Object.keys(COST_SOURCE_LABELS).sort()).toEqual([...CostSourceSchema.options].sort());
  });

  it('covers every router metric with a label', () => {
    expect(Object.keys(METRIC_LABELS).sort()).toEqual([...MetricSchema.options].sort());
  });

  it('covers the UI dimensions exposed by the router schema', () => {
    const uiDimensions = DimensionSchema.options.filter(
      (dimension): dimension is Dimension => dimension !== 'autoModel' && dimension !== 'provider'
    );
    expect(Object.keys(DIMENSION_LABELS).sort()).toEqual([...uiDimensions].sort());
    expect([...VALID_DIMENSIONS].sort()).toEqual([...uiDimensions].sort());
    expect(Object.keys(DIMENSION_LABELS)).toEqual([...VALID_DIMENSIONS]);
  });

  it('parses valid account filters and falls back to all', () => {
    expect(parseAccountFilter('people')).toBe('people');
    expect(parseAccountFilter('bots')).toBe('bots');
    expect(parseAccountFilter('all')).toBe('all');
    expect(parseAccountFilter('invalid')).toBe('all');
    expect(parseAccountFilter(null)).toBe('all');
    expect(parseAccountFilter('')).toBe('all');
  });

  it('covers every account type with a label plus the all option', () => {
    expect(Object.keys(ACCOUNT_FILTER_LABELS).sort()).toEqual(
      ['all', ...AccountTypeSchema.options].sort()
    );
  });
});
