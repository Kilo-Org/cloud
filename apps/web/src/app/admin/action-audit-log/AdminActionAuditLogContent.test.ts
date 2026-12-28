import { describe, expect, it } from '@jest/globals';
import { AdminActionAuditTargetType } from '@kilocode/db/schema-types';
import { toListInput } from './AdminActionAuditLogContent';

const baseFilters = {
  action: 'any',
  actorEmail: '',
  targetType: 'any',
  targetId: '',
  search: '',
};

describe('toListInput', () => {
  it('accepts every canonical admin action audit target type', () => {
    for (const targetType of AdminActionAuditTargetType.options) {
      expect(toListInput({ ...baseFilters, targetType }).targetType).toBe(targetType);
    }
  });

  it('drops any and unknown target types', () => {
    expect(toListInput({ ...baseFilters, targetType: 'any' }).targetType).toBeUndefined();
    expect(toListInput({ ...baseFilters, targetType: 'unknown' }).targetType).toBeUndefined();
  });
});
