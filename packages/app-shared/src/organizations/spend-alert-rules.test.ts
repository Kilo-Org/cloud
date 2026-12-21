import { describe, expect, it } from 'vitest';

import { SPEND_ALERT_RULE_KINDS, spendAlertRuleKindSchema } from './spend-alert-rules';

describe('spend alert rule kinds', () => {
  it('keeps the shared schema and display order aligned', () => {
    expect(SPEND_ALERT_RULE_KINDS).toEqual(['threshold', 'anomaly']);
    for (const kind of SPEND_ALERT_RULE_KINDS) {
      expect(spendAlertRuleKindSchema.safeParse(kind).success).toBe(true);
    }
    expect(spendAlertRuleKindSchema.safeParse('budget').success).toBe(false);
  });
});
