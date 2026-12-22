import { describe, expect, it } from '@jest/globals';
import { KILO_PASS_ORG_AGREEMENT_STATES } from '@kilocode/app-shared/commerce';

import { AdminOrganizationSchema } from './admin';

describe('AdminOrganizationSchema kilo_pass_state', () => {
  const schema = AdminOrganizationSchema.shape.kilo_pass_state;

  it('accepts null and every canonical agreement state', () => {
    expect(schema.safeParse(null).success).toBe(true);
    for (const state of KILO_PASS_ORG_AGREEMENT_STATES) {
      expect(schema.safeParse(state).success).toBe(true);
    }
  });

  it('keeps the persisted agreement state values stable', () => {
    for (const state of ['pending_payment', 'active', 'cancel_at_period_end', 'ended']) {
      expect(schema.safeParse(state).success).toBe(true);
    }
    for (const state of ['requires_action', 'suspended_for_review', 'bogus']) {
      expect(schema.safeParse(state).success).toBe(false);
    }
  });
});
