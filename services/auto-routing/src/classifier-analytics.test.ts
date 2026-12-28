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
        'anthropic/claude-sonnet-4',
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
});
