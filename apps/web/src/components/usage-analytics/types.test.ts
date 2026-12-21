import {
  CostSourceSchema,
  DimensionSchema,
  GranularitySchema,
  MetricSchema,
} from '@/routers/usage-analytics-schemas';
import {
  COST_SOURCE_LABELS,
  DIMENSION_LABELS,
  GRANULARITY_LABELS,
  METRIC_LABELS,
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
      (dimension): dimension is Dimension =>
        dimension !== 'autoModel' && dimension !== 'inferenceProvider'
    );
    expect(Object.keys(DIMENSION_LABELS).sort()).toEqual([...uiDimensions].sort());
  });
});
