jest.mock('@/lib/admin-csv', () => ({
  csvField: (value: string) => value,
  downloadCsv: jest.fn(),
}));

import { downloadCsv } from '@/lib/admin-csv';
import { exportUsageTableToCsv } from './csvExport';
import { buildUsageTableColumnSpecs } from './table-columns';
import { metricLabelForCostSource, parseCostSource, type Dimension } from './types';

const rows = [
  {
    datetime: '2026-06-04',
    dimensions: {},
    costMicrodollars: 1_500_000,
    requestCount: 2,
    inputTokens: 3,
    outputTokens: 4,
    cacheWriteTokens: 0,
    cacheHitTokens: 0,
    errorCount: 0,
  },
];

const labelForDimensionValue = (_dimension: Dimension, value: string) => value;

describe('usage analytics cost labels', () => {
  it('parses URL values with a billable cost fallback', () => {
    expect(parseCostSource('market')).toBe('market');
    expect(parseCostSource(null)).toBe('cost');
    expect(parseCostSource('invalid')).toBe('cost');
  });

  it('labels selected market cost metrics explicitly', () => {
    expect(metricLabelForCostSource('cost', 'market')).toBe('Estimated Market Cost');
    expect(metricLabelForCostSource('costPerRequest', 'market')).toBe(
      'Estimated Market Cost / Request'
    );
    expect(metricLabelForCostSource('tokens', 'market')).toBe('Tokens');
  });
});

describe('buildUsageTableColumnSpecs', () => {
  it('lists table and CSV columns in one canonical order with shared labels', () => {
    const specs = buildUsageTableColumnSpecs({
      groupBy: ['model', 'project'],
      granularity: 'day',
      period: 'today',
      costSource: 'cost',
      labelForDimensionValue,
    });

    expect(
      specs.map(({ key, label, csvHeader, align }) => ({
        key,
        label,
        csvHeader: csvHeader ?? label,
        align: align ?? null,
      }))
    ).toEqual([
      { key: 'datetime', label: 'Date', csvHeader: 'Date', align: null },
      { key: 'dim_model', label: 'Model', csvHeader: 'Model', align: null },
      { key: 'dim_project', label: 'Project', csvHeader: 'Project', align: null },
      {
        key: 'costMicrodollars',
        label: 'Cost',
        csvHeader: 'Cost (USD)',
        align: 'right',
      },
      { key: 'requestCount', label: 'Requests', csvHeader: 'Requests', align: 'right' },
      { key: 'inputTokens', label: 'Input Tokens', csvHeader: 'Input Tokens', align: 'right' },
      { key: 'outputTokens', label: 'Output Tokens', csvHeader: 'Output Tokens', align: 'right' },
    ]);
  });

  it('renders empty project values while collapsing other empty dimensions', () => {
    const specs = buildUsageTableColumnSpecs({
      groupBy: ['project', 'model'],
      granularity: 'day',
      period: 'today',
      costSource: 'cost',
      labelForDimensionValue: (dimension, value) => `${dimension}:${value}`,
    });
    const projectColumn = specs.find(column => column.key === 'dim_project');
    const modelColumn = specs.find(column => column.key === 'dim_model');
    if (!projectColumn || !modelColumn) throw new Error('Dimension columns missing');

    const projectRow = { datetime: '2026-06-04', dimensions: { project: '' } };
    const modelRow = { datetime: '2026-06-04', dimensions: { model: '' } };

    expect(projectColumn.render?.('', projectRow)).toBe('project:');
    expect(projectColumn.sortAccessor?.(projectRow)).toBe('project:');
    expect(projectColumn.csvValue(projectRow)).toBe('');
    expect(modelColumn.render?.('', modelRow)).toBe('—');
    expect(modelColumn.sortAccessor?.(modelRow)).toBe('');
    expect(modelColumn.csvValue(modelRow)).toBe('');
  });

  it('derives cost and metric labels, accessors, and raw CSV values from the same specs', () => {
    const specs = buildUsageTableColumnSpecs({
      groupBy: [],
      granularity: 'day',
      period: 'today',
      costSource: 'market',
      labelForDimensionValue,
    });
    const row = {
      costMicrodollars: 1_500_000,
      requestCount: 2,
      inputTokens: 3,
      outputTokens: 4,
    };

    expect(specs.map(column => column.label)).toEqual([
      'Date',
      'Estimated Market Cost',
      'Requests',
      'Input Tokens',
      'Output Tokens',
    ]);
    expect(specs.map(column => column.csvHeader ?? column.label)).toEqual([
      'Date',
      'Estimated Market Cost (USD)',
      'Requests',
      'Input Tokens',
      'Output Tokens',
    ]);
    expect(specs[1]?.csvValue(row)).toBe('1.5');
    expect(specs[1]?.sortAccessor?.(row)).toBe(1_500_000);
    expect(specs[2]?.csvValue(row)).toBe('2');
    expect(specs[2]?.sortAccessor?.(row)).toBe(2);
    expect(specs[3]?.csvValue(row)).toBe('3');
    expect(specs[3]?.sortAccessor?.(row)).toBe(3);
    expect(specs[4]?.csvValue(row)).toBe('4');
    expect(specs[4]?.sortAccessor?.(row)).toBe(4);
  });
});

describe('exportUsageTableToCsv', () => {
  beforeEach(() => {
    jest.mocked(downloadCsv).mockClear();
  });

  it('labels billable cost exports as cost', () => {
    exportUsageTableToCsv({
      rows,
      groupBy: [],
      granularity: 'day',
      period: 'today',
      costSource: 'cost',
      labelForDimensionValue,
    });

    expect(downloadCsv).toHaveBeenCalledWith(
      expect.stringContaining('Cost (USD)'),
      expect.any(String)
    );
  });

  it('labels market cost exports as estimated market cost', () => {
    exportUsageTableToCsv({
      rows,
      groupBy: [],
      granularity: 'day',
      period: 'today',
      costSource: 'market',
      labelForDimensionValue,
    });

    expect(downloadCsv).toHaveBeenCalledWith(
      expect.stringContaining('Estimated Market Cost (USD)'),
      expect.any(String)
    );
  });

  it('exports headers and values matching the canonical table column specs', () => {
    exportUsageTableToCsv({
      rows: [
        {
          ...rows[0],
          dimensions: { model: 'claude-sonnet', project: '' },
        },
      ],
      groupBy: ['model', 'project'],
      granularity: 'day',
      period: 'today',
      costSource: 'cost',
      labelForDimensionValue: (dimension, value) => `${dimension}:${value}`,
    });

    expect(downloadCsv).toHaveBeenCalledWith(
      [
        'Date,Model,Project,Cost (USD),Requests,Input Tokens,Output Tokens',
        '2026-06-04,model:claude-sonnet,,1.5,2,3,4',
      ].join('\n'),
      expect.any(String)
    );
  });

  it.each([
    { granularity: 'hour', period: 'today', costSource: 'cost' },
    { granularity: 'hour', period: '30d', costSource: 'market' },
    { granularity: 'day', period: '30d', costSource: 'cost' },
    { granularity: 'week', period: '30d', costSource: 'market' },
    { granularity: 'month', period: '1y', costSource: 'cost' },
  ] as const)(
    'exports the canonical spec headers and values for $granularity/$period/$costSource',
    ({ granularity, period, costSource }) => {
      const row = {
        ...rows[0],
        datetime: '2026-06-04T05:00:00Z',
        dimensions: { model: 'claude-sonnet', project: '' },
      };
      const args = {
        groupBy: ['model', 'project'] as Dimension[],
        granularity,
        period,
        costSource,
        labelForDimensionValue: (dimension: Dimension, value: string) => `${dimension}:${value}`,
      };
      const specs = buildUsageTableColumnSpecs(args);

      exportUsageTableToCsv({ rows: [row], ...args });

      expect(downloadCsv).toHaveBeenLastCalledWith(
        [
          specs.map(column => column.csvHeader ?? column.label).join(','),
          specs.map(column => column.csvValue(row)).join(','),
        ].join('\n'),
        expect.stringMatching(
          new RegExp(`^usage-${period}-by-model-project-\\d{4}-\\d{2}-\\d{2}\\.csv$`)
        )
      );
    }
  );

  it.each([
    ['hour', 'Hour', '2026-06-04T05:00:00Z', '2026-06-04T05:00:00Z'],
    ['day', 'Date', '2026-06-04T05:00:00Z', '2026-06-04'],
    ['week', 'Week', '2026-06-04T05:00:00Z', '2026-06-04'],
    ['month', 'Month', '2026-06-04T05:00:00Z', '2026-06'],
  ] as const)(
    'derives the %s datetime header and value from the canonical specs',
    (granularity, header, datetime, expectedValue) => {
      exportUsageTableToCsv({
        rows: [{ ...rows[0], datetime }],
        groupBy: [],
        granularity,
        period: 'today',
        costSource: 'market',
        labelForDimensionValue,
      });

      expect(downloadCsv).toHaveBeenCalledWith(
        [
          `${header},Estimated Market Cost (USD),Requests,Input Tokens,Output Tokens`,
          `${expectedValue},1.5,2,3,4`,
        ].join('\n'),
        expect.any(String)
      );
    }
  );

  it('reads headers and cell values from the canonical specs at runtime', async () => {
    await jest.isolateModulesAsync(async () => {
      try {
        jest.doMock('./table-columns', () => ({
          buildUsageTableColumnSpecs: () => [
            {
              key: 'datetime',
              label: 'Bucket',
              csvHeader: 'Bucket CSV',
              csvValue: () => '2026-06-04',
            },
            {
              key: 'customMetric',
              label: 'Custom Metric',
              csvHeader: 'Custom CSV',
              csvValue: () => 'custom-value',
            },
          ],
        }));

        // An isolated module registry owns a fresh mock instance for the mocked
        // admin CSV module, so assert against the instance the isolated export used.
        const isolatedAdminCsv = await import('@/lib/admin-csv');
        const isolatedCsv = await import('./csvExport');
        isolatedCsv.exportUsageTableToCsv({
          rows,
          groupBy: [],
          granularity: 'day',
          period: 'today',
          costSource: 'cost',
          labelForDimensionValue,
        });

        expect(isolatedAdminCsv.downloadCsv).toHaveBeenCalledWith(
          ['Bucket CSV,Custom CSV', '2026-06-04,custom-value'].join('\n'),
          expect.stringMatching(/^usage-today-\d{4}-\d{2}-\d{2}\.csv$/)
        );
      } finally {
        jest.dontMock('./table-columns');
      }
    });
  });
});
