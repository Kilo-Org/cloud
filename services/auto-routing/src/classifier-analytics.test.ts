import { describe, expect, it, vi } from 'vitest';
import {
  CLASSIFIER_ANALYTICS_BLOB_ORDER,
  CLASSIFIER_ANALYTICS_BLOBS,
  CLASSIFIER_ANALYTICS_DECISION_ROWS_PREDICATE,
  CLASSIFIER_ANALYTICS_DOUBLE_ORDER,
  CLASSIFIER_ANALYTICS_DOUBLES,
  writeClassifierMetricsDataPoint,
} from './classifier-analytics';
import type { ClassifierOutput } from '@kilocode/auto-routing-contracts/classifier';

const classification = {
  taskType: 'debugging',
  subtaskType: 'test_repair',
  contextComplexity: 'medium',
  reasoningComplexity: 'medium',
  riskLevel: 'medium',
  executionMode: 'code_change',
  requiresTools: true,
  confidence: 0.74,
} satisfies ClassifierOutput;

describe('classifier analytics', () => {
  it('keeps shared blob, double, and decision SQL mappings aligned with the writer slots', () => {
    const blobFields = Object.keys(CLASSIFIER_ANALYTICS_BLOBS);
    expect(CLASSIFIER_ANALYTICS_BLOB_ORDER).toHaveLength(blobFields.length);
    expect(new Set(CLASSIFIER_ANALYTICS_BLOB_ORDER)).toEqual(new Set(blobFields));
    CLASSIFIER_ANALYTICS_BLOB_ORDER.forEach((field, index) => {
      expect(CLASSIFIER_ANALYTICS_BLOBS[field]).toBe(`blob${index + 1}`);
    });
    const doubleFields = Object.keys(CLASSIFIER_ANALYTICS_DOUBLES);
    expect(CLASSIFIER_ANALYTICS_DOUBLE_ORDER).toHaveLength(doubleFields.length);
    expect(new Set(CLASSIFIER_ANALYTICS_DOUBLE_ORDER)).toEqual(new Set(doubleFields));
    CLASSIFIER_ANALYTICS_DOUBLE_ORDER.forEach((field, index) => {
      expect(CLASSIFIER_ANALYTICS_DOUBLES[field]).toBe(`double${index + 1}`);
    });
    expect(CLASSIFIER_ANALYTICS_DECISION_ROWS_PREDICATE).toBe(
      "if(blob10 = 'classify_only', 0, 1) = 1"
    );
  });

  it('writes classifier duration and OpenRouter credit cost to the numeric slots', () => {
    const writeDataPoint = vi.fn();

    writeClassifierMetricsDataPoint(
      {
        AUTO_ROUTING_CLASSIFIER_METRICS_V2: { writeDataPoint },
      },
      {
        source: 'decision',
        status: 'classified',
        classifierModel: 'google/gemini-2.5-flash-lite',
        requestedModel: 'anthropic/claude-sonnet-4',
        classification,
        classifierDurationMs: 123.45,
        classifierCostCredits: 0.00000123,
      }
    );

    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: ['google/gemini-2.5-flash-lite'],
      blobs: [
        'google/gemini-2.5-flash-lite',
        'other',
        'classified',
        'debugging',
        'test_repair',
        'medium',
        'medium',
        'code_change',
        '1',
        'decision',
      ],
      doubles: [123.45, 0.00000123, 0.74, 0],
    });
  });

  it('normalizes and bounds requested model analytics labels without changing other slots', () => {
    const captured: Array<{ indexes: string[]; blobs: string[]; doubles: number[] }> = [];
    const env = {
      AUTO_ROUTING_CLASSIFIER_METRICS_V2: {
        writeDataPoint: (point: { indexes: string[]; blobs: string[]; doubles: number[] }) => {
          captured.push(point);
        },
      },
    };
    const requestedModels: Array<string | undefined> = [
      undefined,
      '',
      '   ',
      '\0\0',
      'kilo-auto/efficient',
      ' KILO-AUTO/Frontier\0 ',
      'kilo-auto/custom/team-slug',
      'kilo-auto/custom/org/org-slug',
      'kilo-auto/custom/INVALID_SLUG',
      'anthropic/claude-sonnet-4',
      '\0mixed\0case\0',
      'x'.repeat(1_000_000),
      `${'x'.repeat(129)}\0`,
    ];

    for (const requestedModel of requestedModels) {
      writeClassifierMetricsDataPoint(env, {
        source: 'decision',
        status: 'classified',
        classifierModel: 'google/gemini-2.5-flash-lite',
        requestedModel,
        classification,
        classifierDurationMs: 12,
        classifierCostCredits: 0.5,
      });
    }

    const allowedLabels = new Set([
      '',
      'kilo-auto/efficient',
      'kilo-auto/frontier',
      'kilo-auto/custom',
      'other',
    ]);
    const blob2Values = captured.map(point => point.blobs[1]);
    expect(blob2Values).toEqual([
      '',
      '',
      '',
      '',
      'kilo-auto/efficient',
      'kilo-auto/frontier',
      'kilo-auto/custom',
      'kilo-auto/custom',
      'other',
      'other',
      'other',
      'other',
      'other',
    ]);
    expect(new Set(blob2Values)).toEqual(
      new Set(['', 'kilo-auto/efficient', 'kilo-auto/frontier', 'kilo-auto/custom', 'other'])
    );
    for (const point of captured) {
      expect(allowedLabels.has(point.blobs[1])).toBe(true);
      expect(point.blobs[1].length).toBeLessThanOrEqual(128);
      expect(point.blobs).toHaveLength(CLASSIFIER_ANALYTICS_BLOB_ORDER.length);
      expect(point.indexes).toEqual(['google/gemini-2.5-flash-lite']);
      expect(point.blobs[0]).toBe('google/gemini-2.5-flash-lite');
      expect(point.blobs[2]).toBe('classified');
      expect(point.doubles).toEqual([12, 0.5, 0.74, 0]);
    }
  });

  it('logs a structured warning and does not throw when the analytics write fails', () => {
    const writeDataPoint = vi.fn(() => {
      throw new Error('analytics binding unavailable');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      expect(() =>
        writeClassifierMetricsDataPoint(
          {
            AUTO_ROUTING_CLASSIFIER_METRICS_V2: { writeDataPoint },
          },
          {
            source: 'classify_only',
            status: 'classifier_error:timeout',
            classifierModel: 'google/gemini-2.5-flash-lite',
            requestedModel: 'kilo-auto/frontier',
            classification,
            classifierDurationMs: 12,
            classifierCostCredits: 0.5,
          }
        )
      ).not.toThrow();

      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(warn.mock.calls[0][0] as string)).toEqual({
        event: 'auto_routing_classifier_metrics_write_failed',
        source: 'classify_only',
        status: 'classifier_error:timeout',
        error: 'analytics binding unavailable',
        stack: expect.any(String),
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('does not log a warning when the analytics write succeeds', () => {
    const writeDataPoint = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      writeClassifierMetricsDataPoint(
        {
          AUTO_ROUTING_CLASSIFIER_METRICS_V2: { writeDataPoint },
        },
        {
          source: 'decision',
          status: 'classified',
          classifierModel: 'google/gemini-2.5-flash-lite',
        }
      );

      expect(writeDataPoint).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
