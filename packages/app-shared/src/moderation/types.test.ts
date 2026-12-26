import { describe, expect, test } from 'vitest';
import {
  isModerationReportAppealable,
  MODERATION_APPEAL_STATUSES,
  MODERATION_TRIAGE_STATUSES,
} from './types';

describe('isModerationReportAppealable', () => {
  test('allows only undecided appeals on actioned or rejected reports', () => {
    for (const triageStatus of MODERATION_TRIAGE_STATUSES) {
      for (const appealStatus of MODERATION_APPEAL_STATUSES) {
        const expected =
          appealStatus === 'none' && (triageStatus === 'actioned' || triageStatus === 'rejected');
        expect(isModerationReportAppealable({ triageStatus, appealStatus })).toBe(expected);
      }
    }
  });

  test('rejects reports that are still received or open', () => {
    expect(isModerationReportAppealable({ triageStatus: 'received', appealStatus: 'none' })).toBe(
      false
    );
    expect(isModerationReportAppealable({ triageStatus: 'open', appealStatus: 'none' })).toBe(
      false
    );
  });

  test('rejects reports that already have an appeal', () => {
    for (const triageStatus of ['actioned', 'rejected'] as const) {
      for (const appealStatus of ['submitted', 'accepted', 'rejected'] as const) {
        expect(isModerationReportAppealable({ triageStatus, appealStatus })).toBe(false);
      }
    }
  });
});
