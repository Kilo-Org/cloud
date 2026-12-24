import { UTS_RUNTIME_DELEGATION_ACTOR as STS_RUNTIME_DELEGATION_ACTOR } from '@kilocode/sts-contracts/service-names';
import { describe, expect, it } from 'vitest';
import {
  RuntimeDelegationDeadlineSchema,
  RuntimeDelegationRequestSchema,
  UTS_RUNTIME_DELEGATION_ACTOR,
} from './exchange';

describe('Cloud Agent delegation input', () => {
  it('re-exports the canonical runtime delegation workload identity', () => {
    expect(UTS_RUNTIME_DELEGATION_ACTOR).toBe('cloud-agent-next');
    expect(UTS_RUNTIME_DELEGATION_ACTOR).toBe(STS_RUNTIME_DELEGATION_ACTOR);
  });
  it('reads Unix seconds without accepting milliseconds, fractional seconds or exponents', () => {
    expect(RuntimeDelegationDeadlineSchema.parse('1796230800')).toBe(1796230800);
    for (const value of ['1796230800000', '1796230800.5', '1e9', ' 1796230800']) {
      expect(RuntimeDelegationDeadlineSchema.safeParse(value).success).toBe(false);
    }
  });

  it('does not accept subject or tenant overrides on a renewal request', () => {
    const request = { delegation_id: 'b6806bf2-2f0f-421d-a010-30b3c8873da2' };
    expect(RuntimeDelegationRequestSchema.safeParse(request).success).toBe(true);
    for (const field of ['sub', 'org', 'scope']) {
      const parsed = RuntimeDelegationRequestSchema.safeParse({ ...request, [field]: 'override' });
      expect(parsed.success).toBe(false);
    }
  });
});
