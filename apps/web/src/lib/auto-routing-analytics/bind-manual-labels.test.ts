import { describe, expect, test } from '@jest/globals';
import type { TurnGroupingInput } from './turn-grouping';
import { bindManualLabelsToBillingUser } from './bind-manual-labels';

type Rows = Pick<TurnGroupingInput, 'usage' | 'labelAttempts' | 'requestLabels'>;
const rows = (): Rows => ({
  usage: [
    {
      id: 'usage',
      kiloUserId: 'a',
      organizationId: 'org',
      createdAt: '2026-12-07T11:00:00.000Z',
      costMicrodollars: 200,
      hasError: false,
      model: 'model',
      autoModel: null,
      sessionId: 'session',
      clientRequestId: 'message',
      taskTypeCode: null,
    },
  ],
  labelAttempts: [{ usageId: 'usage', kiloUserId: 'a', requestClaim: 'claim' }],
  requestLabels: [{ kiloUserId: 'a', requestClaim: 'claim', status: 'labelled', taskTypeCode: 1 }],
});

describe('bindManualLabelsToBillingUser', () => {
  test('retains the matching billed user and leaves usage intact', () => {
    const input = rows();
    expect(bindManualLabelsToBillingUser(input)).toEqual(input);
  });
  test('does not retain an attempt and label belonging to another user', () => {
    const input = rows();
    input.labelAttempts = [{ usageId: 'usage', kiloUserId: 'b', requestClaim: 'claim' }];
    input.requestLabels = [
      { kiloUserId: 'b', requestClaim: 'claim', status: 'labelled', taskTypeCode: 1 },
    ];
    expect(bindManualLabelsToBillingUser(input)).toEqual({
      ...input,
      labelAttempts: [],
      requestLabels: [],
    });
  });
  test('drops conflicting attempts in either order', () => {
    const input = rows();
    const conflict = { usageId: 'usage', kiloUserId: 'a', requestClaim: 'other' };
    for (const labelAttempts of [
      [...input.labelAttempts, conflict],
      [conflict, ...input.labelAttempts],
    ]) {
      expect(bindManualLabelsToBillingUser({ ...input, labelAttempts })).toEqual({
        ...input,
        labelAttempts: [],
        requestLabels: [],
      });
    }
  });
  test('drops links for duplicate usage ids and keeps unlabelled usage', () => {
    const input = rows();
    input.usage = [...input.usage, { ...input.usage[0], kiloUserId: 'b' }];
    expect(bindManualLabelsToBillingUser(input)).toEqual({
      ...input,
      labelAttempts: [],
      requestLabels: [],
    });
  });
});
