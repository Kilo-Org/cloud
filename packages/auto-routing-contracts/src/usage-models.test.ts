import { describe, expect, it } from 'vitest';
import {
  AUTO_ROUTING_CLASSIFIER_USAGE_MODEL,
  AUTO_ROUTING_GRADER_USAGE_MODEL,
  AUTO_ROUTING_INTERNAL_USAGE_MODEL_PREFIX,
  isAutoRoutingInternalUsageModel,
} from './usage-models';

describe('auto routing internal usage models', () => {
  it('derives the classifier and grader IDs from one shared prefix', () => {
    expect(AUTO_ROUTING_INTERNAL_USAGE_MODEL_PREFIX).toBe('auto-routing/');
    expect(AUTO_ROUTING_CLASSIFIER_USAGE_MODEL).toBe('auto-routing/classifier');
    expect(AUTO_ROUTING_GRADER_USAGE_MODEL).toBe('auto-routing/grader');
    expect(
      AUTO_ROUTING_CLASSIFIER_USAGE_MODEL.startsWith(AUTO_ROUTING_INTERNAL_USAGE_MODEL_PREFIX)
    ).toBe(true);
    expect(
      AUTO_ROUTING_GRADER_USAGE_MODEL.startsWith(AUTO_ROUTING_INTERNAL_USAGE_MODEL_PREFIX)
    ).toBe(true);
  });

  it('recognizes internal usage models and rejects missing or external ones', () => {
    expect(isAutoRoutingInternalUsageModel(AUTO_ROUTING_CLASSIFIER_USAGE_MODEL)).toBe(true);
    expect(isAutoRoutingInternalUsageModel(AUTO_ROUTING_GRADER_USAGE_MODEL)).toBe(true);
    expect(
      isAutoRoutingInternalUsageModel(`${AUTO_ROUTING_INTERNAL_USAGE_MODEL_PREFIX}future`)
    ).toBe(true);
    expect(isAutoRoutingInternalUsageModel('kilo-auto/frontier')).toBe(false);
    expect(isAutoRoutingInternalUsageModel('vendor/a')).toBe(false);
    expect(isAutoRoutingInternalUsageModel(null)).toBe(false);
    expect(isAutoRoutingInternalUsageModel(undefined)).toBe(false);
    expect(isAutoRoutingInternalUsageModel('')).toBe(false);
  });
});
