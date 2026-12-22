import { describe, expect, it } from 'vitest';
import {
  AUTO_ROUTING_BILLING_MODEL_PREFIX,
  AUTO_ROUTING_CLASSIFIER_MODEL,
  AUTO_ROUTING_GRADER_MODEL,
  isAutoRoutingBillingModelId,
} from './billing-models';

describe('auto routing billing model identifiers', () => {
  it('keeps the billed model ids stable', () => {
    expect(AUTO_ROUTING_BILLING_MODEL_PREFIX).toBe('auto-routing/');
    expect(AUTO_ROUTING_CLASSIFIER_MODEL).toBe('auto-routing/classifier');
    expect(AUTO_ROUTING_GRADER_MODEL).toBe('auto-routing/grader');
  });

  it('matches every internal billing model id and rejects customer models', () => {
    expect(isAutoRoutingBillingModelId(AUTO_ROUTING_CLASSIFIER_MODEL)).toBe(true);
    expect(isAutoRoutingBillingModelId(AUTO_ROUTING_GRADER_MODEL)).toBe(true);
    expect(isAutoRoutingBillingModelId('vendor/model')).toBe(false);
  });
});
