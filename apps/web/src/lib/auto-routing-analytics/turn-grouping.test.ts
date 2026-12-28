import { describe, expect, test } from '@jest/globals';

import { SESSION_CLOSED_TURN_REASONS } from '@kilocode/db/schema';
import { TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { type ClosedTurnReason } from './turn-grouping';
import {
  DEFAULT_TURN_GROUPING_RULES,
  groupClosedTurns,
  type ClosedTurnInput,
  type LabelAttemptInput,
  type RequestLabelInput,
  type TurnGroupingInput,
  type UsageAttemptInput,
} from './turn-grouping';

const CANONICAL_CLOSED_TURN_REASONS: readonly ClosedTurnReason[] = [
  'completed',
  'error',
  'interrupted',
  'superseded',
];

const ORG = '00000000-0000-4000-8000-000000000001';
const OTHER_ORG = '00000000-0000-4000-8000-000000000002';
const START = '2026-12-01T00:00:00.000Z';
const END = '2026-12-08T00:00:00.000Z';
const IN_PERIOD = '2026-12-03T10:00:00.000Z';
const HOUR = 60 * 60 * 1000;

let nextUsageId = 0;

function turn(overrides: Partial<ClosedTurnInput> = {}): ClosedTurnInput {
  return {
    kiloUserId: 'user-a',
    sessionId: 'ses_a',
    turnMessageId: 'msg_start',
    organizationId: ORG,
    closedAt: '2026-12-03T10:05:00.000Z',
    reason: 'completed',
    auto: true,
    continuationMessageIds: [],
    ...overrides,
  };
}

function usage(overrides: Partial<UsageAttemptInput> = {}): UsageAttemptInput {
  nextUsageId += 1;
  return {
    id: `usage-${nextUsageId}`,
    kiloUserId: 'user-a',
    organizationId: ORG,
    createdAt: IN_PERIOD,
    costMicrodollars: 100,
    hasError: false,
    model: 'anthropic/claude-sonnet-4.5',
    autoModel: 'kilo-auto/efficient',
    sessionId: 'ses_a',
    clientRequestId: 'msg_start',
    taskTypeCode: TASK_TYPE_CODES.debugging,
    ...overrides,
  };
}

function manualUsage(overrides: Partial<UsageAttemptInput> = {}): UsageAttemptInput {
  return usage({ autoModel: null, taskTypeCode: null, ...overrides });
}

function label(claim: string, overrides: Partial<RequestLabelInput> = {}): RequestLabelInput {
  return {
    kiloUserId: 'user-a',
    requestClaim: claim,
    status: 'labelled',
    taskTypeCode: TASK_TYPE_CODES.implementation,
    ...overrides,
  };
}

function attempt(row: UsageAttemptInput, claim: string): LabelAttemptInput {
  return { usageId: row.id, kiloUserId: row.kiloUserId, requestClaim: claim };
}

function compare(input: Partial<TurnGroupingInput>) {
  return groupClosedTurns({
    organizationId: ORG,
    period: { start: START, end: END },
    usageLookbackMs: 24 * HOUR,
    closedTurns: [],
    usage: [],
    labelAttempts: [],
    requestLabels: [],
    ...input,
  });
}

describe('ClosedTurnReason', () => {
  it('matches the canonical session close reason tuple', () => {
    expect(SESSION_CLOSED_TURN_REASONS).toEqual(CANONICAL_CLOSED_TURN_REASONS);
  });
});

describe('groupClosedTurns', () => {
  describe('organization isolation', () => {
    test('ignores turns and usage of other organizations, even with the same turn keys', () => {
      const result = compare({
        closedTurns: [turn(), turn({ sessionId: 'ses_other', organizationId: OTHER_ORG })],
        usage: [
          usage({ costMicrodollars: 100 }),
          usage({ organizationId: OTHER_ORG, costMicrodollars: 9_000 }),
          usage({ organizationId: null, costMicrodollars: 7_000 }),
          usage({ sessionId: 'ses_other', organizationId: OTHER_ORG, costMicrodollars: 5_000 }),
        ],
      });
      expect(result.groups).toEqual([
        expect.objectContaining({
          selection: 'autoEfficient',
          closedTurns: 1,
          costMicrodollars: 100,
        }),
      ]);
      expect(result.coverage.closedTurns).toBe(1);
      expect(result.coverage.unmatchedAnswerUsage.noTurnInOtherSessions).toEqual({
        requests: 0,
        costMicrodollars: 0,
      });
    });

    test('ignores personal turns', () => {
      const result = compare({
        closedTurns: [turn({ organizationId: null })],
        usage: [usage()],
      });
      expect(result.coverage.closedTurns).toBe(0);
      expect(result.groups).toEqual([]);
    });

    test('does not apply a label whose attempt belongs to another user', () => {
      const row = manualUsage();
      const result = compare({
        closedTurns: [turn({ auto: false })],
        usage: [row],
        labelAttempts: [{ usageId: row.id, kiloUserId: 'user-b', requestClaim: 'claim-1' }],
        requestLabels: [
          label('claim-1', { kiloUserId: 'user-b' }),
          label('claim-1', { kiloUserId: 'user-a' }),
        ],
      });
      expect(result.groups).toEqual([
        expect.objectContaining({ selection: 'manual', taskType: 'unknown' }),
      ]);
    });

    test('does not match usage of another user in the same session and message', () => {
      const result = compare({
        closedTurns: [turn()],
        usage: [usage({ kiloUserId: 'user-b' })],
      });
      expect(result.coverage.unmatchedTurns).toBe(1);
      expect(result.coverage.unmatchedAnswerUsage.noTurnInOtherSessions.requests).toBe(1);
    });
  });

  describe('one count per closed turn', () => {
    test('counts a turn once and sums each billed attempt once', () => {
      const first = usage({ costMicrodollars: 100 });
      const result = compare({
        closedTurns: [turn()],
        usage: [first, usage({ costMicrodollars: 200 }), usage({ costMicrodollars: 300 }), first],
      });
      expect(result.groups).toEqual([
        {
          selection: 'autoEfficient',
          taskType: 'debugging',
          closedTurns: 1,
          completedTurns: 1,
          answerRequests: 3,
          costMicrodollars: 600,
          costPerClosedTurnMicrodollars: 600,
          errorRequests: 0,
          errorCostMicrodollars: 0,
        },
      ]);
    });

    test('keeps the first row of a replayed close and counts the duplicate in coverage', () => {
      const result = compare({
        closedTurns: [turn({ reason: 'completed' }), turn({ reason: 'error' })],
        usage: [usage({ costMicrodollars: 100 })],
      });
      expect(result.coverage).toMatchObject({
        closedTurns: 1,
        completedTurns: 1,
        duplicateTurnRows: 1,
      });
      expect(result.groups).toEqual([
        expect.objectContaining({ closedTurns: 1, completedTurns: 1, costMicrodollars: 100 }),
      ]);
    });

    test('treats a retry as its own billed attempt of the same turn, carrying the same label', () => {
      const original = manualUsage({ costMicrodollars: 100 });
      const retry = manualUsage({ costMicrodollars: 150 });
      const result = compare({
        closedTurns: [turn({ auto: false })],
        usage: [original, retry],
        labelAttempts: [attempt(original, 'claim-1'), attempt(retry, 'claim-1')],
        requestLabels: [label('claim-1')],
      });
      expect(result.groups).toEqual([
        expect.objectContaining({
          selection: 'manual',
          taskType: 'implementation',
          closedTurns: 1,
          answerRequests: 2,
          costMicrodollars: 250,
        }),
      ]);
      expect(result.coverage.labelledAnswerRequests).toBe(2);
    });

    test('counts closed and completed turns from the recorded close reason', () => {
      const result = compare({
        closedTurns: [
          turn({ turnMessageId: 'msg_1', reason: 'completed' }),
          turn({ turnMessageId: 'msg_2', reason: 'interrupted' }),
          turn({ turnMessageId: 'msg_3', reason: 'superseded' }),
          turn({ turnMessageId: 'msg_4', reason: 'error' }),
        ],
        usage: ['msg_1', 'msg_2', 'msg_3', 'msg_4'].map(id =>
          usage({ clientRequestId: id, costMicrodollars: 100 })
        ),
      });
      expect(result.groups).toEqual([
        expect.objectContaining({
          closedTurns: 4,
          completedTurns: 1,
          costMicrodollars: 400,
          costPerClosedTurnMicrodollars: 100,
        }),
      ]);
      expect(result.coverage).toMatchObject({ closedTurns: 4, completedTurns: 1 });
    });

    test('divides cost by the closed turns of each group', () => {
      const result = compare({
        closedTurns: [turn({ turnMessageId: 'msg_1' }), turn({ turnMessageId: 'msg_2' })],
        usage: [
          usage({ clientRequestId: 'msg_1', costMicrodollars: 100 }),
          usage({ clientRequestId: 'msg_2', costMicrodollars: 200 }),
          usage({ clientRequestId: 'msg_2', costMicrodollars: 300 }),
        ],
      });
      expect(result.groups).toEqual([
        expect.objectContaining({
          closedTurns: 2,
          answerRequests: 3,
          costMicrodollars: 600,
          costPerClosedTurnMicrodollars: 300,
        }),
      ]);
    });
  });

  describe('continuations and the usage window', () => {
    test('matches usage sent under a continuation message', () => {
      const result = compare({
        closedTurns: [turn({ continuationMessageIds: ['msg_compaction', 'msg_subtask'] })],
        usage: [
          usage({ clientRequestId: 'msg_start', costMicrodollars: 100 }),
          usage({ clientRequestId: 'msg_compaction', costMicrodollars: 200 }),
          usage({ clientRequestId: 'msg_subtask', costMicrodollars: 300 }),
        ],
      });
      expect(result.groups).toEqual([
        expect.objectContaining({ closedTurns: 1, answerRequests: 3, costMicrodollars: 600 }),
      ]);
    });

    test('does not match a continuation id of another session', () => {
      const result = compare({
        closedTurns: [turn({ continuationMessageIds: ['msg_compaction'] })],
        usage: [usage({ sessionId: 'ses_b', clientRequestId: 'msg_compaction' })],
      });
      expect(result.coverage.unmatchedTurns).toBe(1);
      expect(result.coverage.unmatchedAnswerUsage.noTurnInOtherSessions.requests).toBe(1);
    });

    test('attributes usage that matches two closed turns to neither', () => {
      const result = compare({
        closedTurns: [
          turn({ turnMessageId: 'msg_1', continuationMessageIds: ['msg_shared'] }),
          turn({ turnMessageId: 'msg_2', continuationMessageIds: ['msg_shared'] }),
        ],
        usage: [usage({ clientRequestId: 'msg_shared', costMicrodollars: 400 })],
      });
      expect(result.groups).toEqual([]);
      expect(result.coverage.unmatchedTurns).toBe(0);
      expect(result.coverage.partiallyMatchedTurns).toEqual({
        turns: 2,
        requests: 0,
        costMicrodollars: 0,
      });
      expect(result.coverage.unmatchedAnswerUsage.ambiguousTurn).toEqual({
        requests: 1,
        costMicrodollars: 400,
      });
    });

    function partiallyMatched(rules: TurnGroupingInput['rules']) {
      return compare({
        closedTurns: [
          turn({ turnMessageId: 'msg_1', continuationMessageIds: ['msg_shared'] }),
          turn({ turnMessageId: 'msg_2', continuationMessageIds: ['msg_shared'] }),
          turn({ turnMessageId: 'msg_3' }),
        ],
        usage: [
          usage({ clientRequestId: 'msg_1', costMicrodollars: 100 }),
          usage({ clientRequestId: 'msg_1', costMicrodollars: 20, hasError: true }),
          usage({
            clientRequestId: 'msg_shared',
            costMicrodollars: 400,
            createdAt: '2026-11-30T12:00:00.000Z',
          }),
          usage({ clientRequestId: 'msg_3', costMicrodollars: 300 }),
        ],
        rules,
      });
    }

    test('reports a turn sharing usage as partially matched, never dropping it', () => {
      const result = partiallyMatched({});
      expect(result.groups).toEqual([
        expect.objectContaining({ closedTurns: 1, costMicrodollars: 300 }),
      ]);
      expect(result.coverage).toMatchObject({
        closedTurns: 3,
        unmatchedTurns: 0,
        partiallyMatchedTurns: { turns: 2, requests: 2, costMicrodollars: 120 },
      });
    });

    test('groups the unambiguous spend of a partially matched turn under includeMatchedSpend', () => {
      const result = partiallyMatched({ partiallyMatchedTurns: 'includeMatchedSpend' });
      expect(result.groups).toEqual([
        expect.objectContaining({
          closedTurns: 2,
          answerRequests: 2,
          costMicrodollars: 420,
          errorRequests: 1,
          errorCostMicrodollars: 20,
        }),
      ]);
      expect(result.coverage.partiallyMatchedTurns.turns).toBe(2);
    });

    test('matches lookback usage to a turn closed in the period and drops older usage', () => {
      const result = compare({
        closedTurns: [turn({ closedAt: '2026-12-01T01:00:00.000Z' })],
        usage: [
          usage({ createdAt: '2026-11-30T12:00:00.000Z', costMicrodollars: 100 }),
          usage({ createdAt: '2026-11-29T23:59:59.999Z', costMicrodollars: 1_000 }),
          usage({ createdAt: '2026-11-30T00:00:00.000Z', costMicrodollars: 10 }),
        ],
      });
      expect(result.groups).toEqual([
        expect.objectContaining({ answerRequests: 2, costMicrodollars: 110 }),
      ]);
    });

    test("matches usage from a turn's own earlier usage start to that turn only", () => {
      const result = compare({
        closedTurns: [
          turn({
            closedAt: '2026-12-01T01:00:00.000Z',
            continuationMessageIds: ['msg_c'],
            usageStartAt: '2026-11-27T10:00:00.000Z',
          }),
          turn({ sessionId: 'ses_b', closedAt: '2026-12-01T01:00:00.000Z' }),
          turn({ sessionId: 'ses_d', usageStartAt: 'not a time' }),
          turn({ sessionId: 'ses_e', usageStartAt: '2026-11-30T12:00:00.000Z' }),
        ],
        usage: [
          usage({
            clientRequestId: 'msg_c',
            createdAt: '2026-11-28T09:30:00.000Z',
            costMicrodollars: 1_000,
          }),
          usage({
            clientRequestId: 'msg_c',
            createdAt: '2026-11-27T09:59:59.999Z',
            costMicrodollars: 5,
          }),
          usage({ sessionId: 'ses_b', createdAt: '2026-11-28T09:30:00.000Z', costMicrodollars: 7 }),
          usage({ sessionId: 'ses_d', createdAt: '2026-11-28T09:30:00.000Z', costMicrodollars: 9 }),
          usage({
            sessionId: 'ses_e',
            createdAt: '2026-11-29T12:00:00.000Z',
            costMicrodollars: 11,
          }),
          usage({
            sessionId: 'ses_e',
            createdAt: '2026-11-30T12:00:00.000Z',
            costMicrodollars: 13,
          }),
        ],
      });
      expect(result.groups).toEqual([
        expect.objectContaining({ closedTurns: 2, answerRequests: 2, costMicrodollars: 1_013 }),
      ]);
      expect(result.coverage.unmatchedTurns).toBe(2);
      expect(result.coverage.invalidRows.usageWithInvalidCost).toBe(0);
    });

    test("leaves usage that matches no turn out of coverage before the period's lookback", () => {
      const result = compare({
        closedTurns: [
          turn({
            closedAt: '2026-12-01T01:00:00.000Z',
            continuationMessageIds: ['msg_c'],
            usageStartAt: '2026-11-27T10:00:00.000Z',
          }),
        ],
        usage: [
          usage({
            clientRequestId: 'msg_c',
            createdAt: '2026-11-28T09:30:00.000Z',
            costMicrodollars: 1_000,
          }),
          usage({
            sessionId: 'ses_b',
            createdAt: '2026-11-28T09:30:00.000Z',
            costMicrodollars: 1.5,
          }),
          usage({
            clientRequestId: 'msg_other',
            createdAt: '2026-11-28T09:30:00.000Z',
            costMicrodollars: Number.NaN,
          }),
        ],
      });
      expect(result.groups).toEqual([
        expect.objectContaining({ closedTurns: 1, answerRequests: 1, costMicrodollars: 1_000 }),
      ]);
      expect(result.coverage.invalidRows.usageWithInvalidCost).toBe(0);
    });

    test('counts each turn with usage cut off once and changes nothing else', () => {
      const turns = [
        turn({ usageCutOff: true }),
        turn({ sessionId: 'ses_b', usageCutOff: true }),
        turn({ sessionId: 'ses_c', usageCutOff: true }),
        turn({ sessionId: 'ses_c', turnMessageId: 'msg_c', usageCutOff: true }),
        turn({ sessionId: 'ses_d', usageCutOff: true, closedAt: END }),
        turn({ sessionId: 'ses_e', usageCutOff: true, organizationId: OTHER_ORG }),
        turn({ usageCutOff: true }),
        turn({ sessionId: 'ses_f', usageCutOff: false }),
        turn({ sessionId: 'ses_g' }),
      ];
      const rows = [
        usage({ costMicrodollars: 300 }),
        usage({ sessionId: 'ses_c', clientRequestId: 'msg_shared' }),
      ];
      const shared = turns.map(item =>
        item.sessionId === 'ses_c' ? { ...item, continuationMessageIds: ['msg_shared'] } : item
      );
      const withCutOff = compare({ closedTurns: shared, usage: rows });
      const without = compare({
        closedTurns: shared.map(({ usageCutOff: _usageCutOff, ...item }) => item),
        usage: rows,
      });
      // A grouped turn, an unmatched turn and two partially matched turns; the turn closed at the
      // period end, the other organization's turn and the duplicate row are not counted.
      expect(withCutOff.coverage.turnsWithUsageCutOff).toBe(4);
      expect(without.coverage.turnsWithUsageCutOff).toBe(0);
      expect(withCutOff.groups).toEqual(without.groups);
      expect({ ...withCutOff.coverage, turnsWithUsageCutOff: 0 }).toEqual(without.coverage);
    });

    test('leaves unmatched lookback usage out of coverage', () => {
      const result = compare({
        closedTurns: [turn()],
        usage: [usage({ createdAt: '2026-11-30T12:00:00.000Z', clientRequestId: 'msg_earlier' })],
      });
      expect(result.coverage.unmatchedAnswerUsage.noTurnInSessionWithTurns.requests).toBe(0);
    });

    test('selects turns closed in [start, end) and usage created before the end', () => {
      const result = compare({
        closedTurns: [
          turn({ turnMessageId: 'msg_at_start', closedAt: START }),
          turn({ turnMessageId: 'msg_at_end', closedAt: END }),
        ],
        usage: [
          usage({ clientRequestId: 'msg_at_start', createdAt: START }),
          usage({ clientRequestId: 'msg_at_end', createdAt: END }),
        ],
      });
      expect(result.coverage.closedTurns).toBe(1);
      expect(result.coverage.unmatchedAnswerUsage.noTurnInSessionWithTurns.requests).toBe(0);
      expect(result.groups).toEqual([expect.objectContaining({ answerRequests: 1 })]);
    });

    test('rejects an empty period and a negative lookback', () => {
      expect(() => compare({ period: { start: END, end: END } })).toThrow('period start');
      expect(() => compare({ usageLookbackMs: -1 })).toThrow('lookback');
      expect(() => compare({ usageLookbackMs: Number.NaN })).toThrow('lookback');
    });
  });

  describe('labels', () => {
    test('labels manual requests through their attempts before matching turns', () => {
      const first = manualUsage({ clientRequestId: 'msg_start' });
      const followUp = manualUsage({ clientRequestId: 'msg_start' });
      const result = compare({
        closedTurns: [turn({ auto: false })],
        usage: [first, followUp],
        labelAttempts: [attempt(first, 'claim-1'), attempt(followUp, 'claim-2')],
        requestLabels: [label('claim-1'), label('claim-2')],
      });
      expect(result.groups).toEqual([
        expect.objectContaining({ selection: 'manual', taskType: 'implementation' }),
      ]);
    });

    function competingManualTurn(rules: TurnGroupingInput['rules']) {
      const later = manualUsage({ id: 'usage-a', createdAt: '2026-12-03T10:02:00.000Z' });
      const earlier = manualUsage({ id: 'usage-b', createdAt: '2026-12-03T10:01:00.000Z' });
      return compare({
        closedTurns: [turn({ auto: false })],
        usage: [later, earlier],
        labelAttempts: [attempt(later, 'claim-1'), attempt(earlier, 'claim-2')],
        requestLabels: [
          label('claim-1'),
          label('claim-2', { taskTypeCode: TASK_TYPE_CODES.debugging }),
        ],
        rules,
      });
    }

    test('types competing labels by the earliest labelled request by default', () => {
      const result = competingManualTurn({});
      expect(result.groups).toEqual([
        expect.objectContaining({ taskType: 'debugging', answerRequests: 2 }),
      ]);
      expect(result.coverage.competingLabelTurns).toBe(1);
    });

    test('reports competing labels as mixed under the mixed rule', () => {
      const result = competingManualTurn({ competingLabels: 'mixed' });
      expect(result.groups).toEqual([expect.objectContaining({ taskType: 'mixed' })]);
      expect(result.coverage.competingLabelTurns).toBe(1);
    });

    test('applies the first labelled request rule to Auto turns too, breaking ties by usage id', () => {
      const result = compare({
        closedTurns: [turn()],
        usage: [
          usage({ id: 'usage-z', taskTypeCode: TASK_TYPE_CODES.refactoring }),
          usage({ id: 'usage-y', taskTypeCode: null, createdAt: '2026-12-03T09:00:00.000Z' }),
          usage({ id: 'usage-x', taskTypeCode: TASK_TYPE_CODES.implementation }),
        ],
        rules: { partialLabels: 'partial' },
      });
      expect(result.groups).toEqual([expect.objectContaining({ taskType: 'partial' })]);
      const complete = compare({
        closedTurns: [turn()],
        usage: [
          usage({ id: 'usage-z', taskTypeCode: TASK_TYPE_CODES.refactoring }),
          usage({ id: 'usage-x', taskTypeCode: TASK_TYPE_CODES.implementation }),
        ],
      });
      expect(complete.groups).toEqual([
        expect.objectContaining({ selection: 'autoEfficient', taskType: 'implementation' }),
      ]);
    });

    test('counts agreeing labels once and not as competing', () => {
      const result = compare({ closedTurns: [turn()], usage: [usage(), usage(), usage()] });
      expect(result.groups).toEqual([expect.objectContaining({ taskType: 'debugging' })]);
      expect(result.coverage).toMatchObject({ competingLabelTurns: 0, partiallyLabelledTurns: 0 });
    });

    test.each([
      [{}, 'mixed'],
      [{ partialLabels: 'partial' }, 'partial'],
    ] as const)('types a partially labelled turn under rules %j as %s', (rules, taskType) => {
      const first = manualUsage();
      const result = compare({
        closedTurns: [turn({ auto: false })],
        usage: [first, manualUsage()],
        labelAttempts: [attempt(first, 'claim-1')],
        requestLabels: [label('claim-1')],
        rules,
      });
      expect(result.groups).toEqual([expect.objectContaining({ taskType })]);
      expect(result.coverage).toMatchObject({
        labelledAnswerRequests: 1,
        unlabelledAnswerRequests: 1,
        partiallyLabelledTurns: 1,
        competingLabelTurns: 0,
      });
    });

    test.each([
      [{}, 'mixed'],
      [{ partialLabels: 'partial' }, 'partial'],
      [{ competingLabels: 'mixed', partialLabels: 'partial' }, 'partial'],
    ] as const)(
      'applies the partial rule before the competing rule under %j',
      (rules, taskType) => {
        const result = compare({
          closedTurns: [turn()],
          usage: [
            usage({
              taskTypeCode: TASK_TYPE_CODES.debugging,
              createdAt: '2026-12-03T09:00:00.000Z',
            }),
            usage({ taskTypeCode: TASK_TYPE_CODES.implementation }),
            usage({ taskTypeCode: null }),
          ],
          rules,
        });
        expect(result.groups).toEqual([expect.objectContaining({ taskType })]);
        expect(result.coverage).toMatchObject({
          competingLabelTurns: 1,
          partiallyLabelledTurns: 1,
        });
      }
    );

    test.each([
      ['claimed', TASK_TYPE_CODES.implementation],
      ['failed', null],
      ['labelled', 99],
      ['labelled', null],
    ] as const)('treats a %s label with code %s as missing', (status, taskTypeCode) => {
      const row = manualUsage();
      const result = compare({
        closedTurns: [turn({ auto: false })],
        usage: [row],
        labelAttempts: [attempt(row, 'claim-1')],
        requestLabels: [label('claim-1', { status, taskTypeCode })],
      });
      expect(result.groups).toEqual([expect.objectContaining({ taskType: 'unknown' })]);
      expect(result.coverage.unlabelledAnswerRequests).toBe(1);
    });

    test('reports a manual turn without any label as unknown', () => {
      const result = compare({ closedTurns: [turn({ auto: false })], usage: [manualUsage()] });
      expect(result.groups).toEqual([
        expect.objectContaining({ selection: 'manual', taskType: 'unknown' }),
      ]);
    });

    test('labels Auto requests from their routing decision and ignores manual labels on them', () => {
      const row = usage({ taskTypeCode: TASK_TYPE_CODES.refactoring });
      const result = compare({
        closedTurns: [turn()],
        usage: [row],
        labelAttempts: [attempt(row, 'claim-1')],
        requestLabels: [label('claim-1')],
      });
      expect(result.groups).toEqual([
        expect.objectContaining({ selection: 'autoEfficient', taskType: 'refactoring' }),
      ]);
      expect(result.coverage.manualLabelsOnAutoRequests).toBe(1);
    });

    test('does not count an Auto request without an attempt as carrying a manual label', () => {
      const result = compare({ closedTurns: [turn()], usage: [usage()] });
      expect(result.coverage.manualLabelsOnAutoRequests).toBe(0);
    });
  });

  describe('selection', () => {
    test.each([
      ['kilo-auto/efficient', true, 'autoEfficient'],
      ['kilo-auto/frontier', true, 'autoFrontier'],
      [null, false, 'manual'],
      ['', false, 'manual'],
    ] as const)('alias %s with client flag %s is %s', (autoModel, auto, selection) => {
      const result = compare({ closedTurns: [turn({ auto })], usage: [usage({ autoModel })] });
      expect(result.groups).toEqual([expect.objectContaining({ selection })]);
      expect(result.coverage.selectionUnknown).toEqual({
        otherAlias: 0,
        mixedSelections: 0,
        missingClientFlag: 0,
        clientFlagDisagrees: 0,
      });
    });

    test.each([
      ['otherAlias', [usage({ autoModel: 'kilo-auto/balanced' })], true],
      ['otherAlias', [usage(), usage({ autoModel: 'org-pool' })], true],
      ['otherAlias', [usage({ autoModel: 'constructor' })], true],
      ['otherAlias', [usage({ autoModel: '__proto__' })], true],
      ['mixedSelections', [usage(), usage({ autoModel: 'kilo-auto/frontier' })], true],
      ['mixedSelections', [usage(), manualUsage()], true],
      ['missingClientFlag', [usage()], null],
      ['clientFlagDisagrees', [usage()], false],
      ['clientFlagDisagrees', [manualUsage()], true],
    ] as const)('reports %s as unknown selection', (reason, rows, auto) => {
      const result = compare({ closedTurns: [turn({ auto })], usage: rows });
      expect(result.groups).toEqual([expect.objectContaining({ selection: 'unknown' })]);
      expect(result.coverage.selectionUnknown).toEqual({
        otherAlias: 0,
        mixedSelections: 0,
        missingClientFlag: 0,
        clientFlagDisagrees: 0,
        [reason]: 1,
      });
    });
  });

  describe('errors, classifier and unmatched usage', () => {
    test('includes each billed errored attempt once in cost by default', () => {
      const failure = usage({ hasError: true, costMicrodollars: 30, taskTypeCode: null });
      const result = compare({
        closedTurns: [turn()],
        usage: [usage({ costMicrodollars: 100 }), failure, failure],
      });
      expect(result.groups).toEqual([
        expect.objectContaining({
          selection: 'autoEfficient',
          taskType: 'debugging',
          answerRequests: 1,
          costMicrodollars: 130,
          costPerClosedTurnMicrodollars: 130,
          errorRequests: 1,
          errorCostMicrodollars: 30,
        }),
      ]);
      expect(result.coverage.partiallyLabelledTurns).toBe(0);
    });

    test('uses errored attempts as selection evidence by default', () => {
      const result = compare({
        closedTurns: [turn()],
        usage: [usage(), usage({ hasError: true, autoModel: 'org-pool' })],
      });
      expect(result.groups).toEqual([expect.objectContaining({ selection: 'unknown' })]);
      expect(result.coverage.selectionUnknown.otherAlias).toBe(1);
    });

    test('uses errored attempts as label evidence by default', () => {
      const result = compare({
        closedTurns: [turn()],
        usage: [
          usage(),
          usage({
            hasError: true,
            taskTypeCode: TASK_TYPE_CODES.refactoring,
            createdAt: '2026-12-03T09:59:00.000Z',
          }),
        ],
      });
      expect(result.groups).toEqual([
        expect.objectContaining({ selection: 'autoEfficient', taskType: 'refactoring' }),
      ]);
      expect(result.coverage.competingLabelTurns).toBe(1);
    });

    test('groups a turn with only billed errored attempts by default', () => {
      const result = compare({
        closedTurns: [turn({ turnMessageId: 'msg_1' }), turn({ turnMessageId: 'msg_2' })],
        usage: [
          usage({
            clientRequestId: 'msg_1',
            hasError: true,
            costMicrodollars: 40,
            taskTypeCode: TASK_TYPE_CODES.refactoring,
          }),
        ],
      });
      expect(result.groups).toEqual([
        expect.objectContaining({
          taskType: 'refactoring',
          closedTurns: 1,
          answerRequests: 0,
          costMicrodollars: 40,
          errorRequests: 1,
        }),
      ]);
      expect(result.coverage).toMatchObject({
        unmatchedTurns: 1,
        errorOnlyTurns: 0,
        errorOnlyUsage: { requests: 0, costMicrodollars: 0 },
      });
    });

    test('reports errored attempts separately from answer cost under reportSeparately', () => {
      const result = compare({
        closedTurns: [turn()],
        usage: [
          usage({ costMicrodollars: 100 }),
          usage({
            hasError: true,
            costMicrodollars: 30,
            autoModel: 'org-pool',
            taskTypeCode: TASK_TYPE_CODES.refactoring,
            createdAt: '2026-12-03T09:59:00.000Z',
          }),
        ],
        rules: { errorAttempts: 'reportSeparately' },
      });
      expect(result.coverage.competingLabelTurns).toBe(0);
      expect(result.groups).toEqual([
        expect.objectContaining({
          selection: 'autoEfficient',
          taskType: 'debugging',
          answerRequests: 1,
          costMicrodollars: 100,
          errorRequests: 1,
          errorCostMicrodollars: 30,
        }),
      ]);
    });

    test('leaves a turn with only errored attempts out of the groups under reportSeparately', () => {
      const result = compare({
        closedTurns: [turn({ turnMessageId: 'msg_1' }), turn({ turnMessageId: 'msg_2' })],
        usage: [usage({ clientRequestId: 'msg_1', hasError: true })],
        rules: { errorAttempts: 'reportSeparately' },
      });
      expect(result.groups).toEqual([]);
      expect(result.coverage).toMatchObject({ unmatchedTurns: 2, errorOnlyTurns: 1 });
    });

    test('reports the requests and cost of error-only turns in their bucket only under reportSeparately', () => {
      const closedTurns = [
        turn(),
        turn({ turnMessageId: 'msg_err', continuationMessageIds: ['msg_err_2'] }),
      ];
      const answer = usage({ costMicrodollars: 100 });
      const errorOnly = [
        usage({ clientRequestId: 'msg_err', hasError: true, costMicrodollars: 7 }),
        usage({
          clientRequestId: 'msg_err_2',
          hasError: true,
          costMicrodollars: 11,
          createdAt: '2026-11-30T12:00:00.000Z',
        }),
      ];
      const rules = { errorAttempts: 'reportSeparately' } as const;
      const alone = compare({ closedTurns: [turn()], usage: [answer], rules });
      const result = compare({ closedTurns, usage: [answer, ...errorOnly], rules });
      expect(result.coverage.errorOnlyUsage).toEqual({ requests: 2, costMicrodollars: 18 });
      expect(result.groups).toEqual(alone.groups);
      expect(result.competingLabelsBySelection).toEqual(alone.competingLabelsBySelection);
      expect(result.coverage).toEqual({
        ...alone.coverage,
        closedTurns: 2,
        completedTurns: 2,
        unmatchedTurns: 1,
        errorOnlyTurns: 1,
        errorOnlyUsage: { requests: 2, costMicrodollars: 18 },
      });
    });

    test.each(['reportAsUnmatched', 'includeMatchedSpend'] as const)(
      'keeps a partially matched turn with only errored attempts out of the error-only bucket under %s',
      partiallyMatchedTurns => {
        const result = compare({
          closedTurns: [
            turn({ turnMessageId: 'msg_1', continuationMessageIds: ['msg_shared'] }),
            turn({ turnMessageId: 'msg_2', continuationMessageIds: ['msg_shared'] }),
          ],
          usage: [
            usage({ clientRequestId: 'msg_1', costMicrodollars: 100 }),
            usage({ clientRequestId: 'msg_2', hasError: true, costMicrodollars: 7 }),
            usage({ clientRequestId: 'msg_shared', costMicrodollars: 400 }),
          ],
          rules: { errorAttempts: 'reportSeparately', partiallyMatchedTurns },
        });
        expect(result.coverage).toMatchObject({
          errorOnlyTurns: 0,
          errorOnlyUsage: { requests: 0, costMicrodollars: 0 },
          partiallyMatchedTurns: { turns: 2, requests: 2, costMicrodollars: 107 },
        });
      }
    );

    test('reports classifier charges in coverage only', () => {
      const result = compare({
        closedTurns: [turn()],
        usage: [
          usage({ costMicrodollars: 100 }),
          usage({ model: 'auto-routing/classifier', costMicrodollars: 7 }),
          usage({
            model: 'auto-routing/classifier',
            costMicrodollars: 5,
            createdAt: '2026-11-30T12:00:00.000Z',
          }),
        ],
      });
      expect(result.groups).toEqual([expect.objectContaining({ costMicrodollars: 100 })]);
      expect(result.coverage.classifierUsage).toEqual({ requests: 1, costMicrodollars: 7 });
      expect(result.coverage.answerRequests).toBe(1);
    });

    test('reports unmatched usage by reason', () => {
      const result = compare({
        closedTurns: [turn()],
        usage: [
          usage({ sessionId: null, costMicrodollars: 1 }),
          usage({ clientRequestId: null, costMicrodollars: 2 }),
          usage({ clientRequestId: 'msg_unclosed', costMicrodollars: 3 }),
          usage({ sessionId: 'ses_erased', costMicrodollars: 4 }),
          usage({ clientRequestId: 'msg_unclosed', hasError: true, costMicrodollars: 5 }),
          usage({ sessionId: null, hasError: true, costMicrodollars: 6 }),
        ],
      });
      expect(result.coverage.unmatchedAnswerUsage).toEqual({
        missingSession: { requests: 1, costMicrodollars: 1 },
        missingClientRequestId: { requests: 1, costMicrodollars: 2 },
        ambiguousTurn: { requests: 0, costMicrodollars: 0 },
        noTurnInSessionWithTurns: { requests: 1, costMicrodollars: 3 },
        noTurnInOtherSessions: { requests: 1, costMicrodollars: 4 },
      });
      expect(result.coverage.unmatchedErrorUsage).toEqual({ requests: 2, costMicrodollars: 11 });
      expect(result.coverage.unmatchedTurns).toBe(1);
      expect(result.groups).toEqual([]);
    });

    test.each(['includeInCost', 'reportSeparately'] as const)(
      'keeps group, unmatched and classifier cost equal to the period usage under %s',
      errorAttempts => {
        const rows = [
          usage({ costMicrodollars: 100 }),
          usage({ clientRequestId: 'msg_2', autoModel: null, costMicrodollars: 200 }),
          usage({ clientRequestId: 'msg_none', costMicrodollars: 300 }),
          usage({ hasError: true, costMicrodollars: 40 }),
          usage({ clientRequestId: 'msg_3', hasError: true, costMicrodollars: 7 }),
          usage({ clientRequestId: 'msg_4', costMicrodollars: 11 }),
          usage({ clientRequestId: 'msg_shared', costMicrodollars: 13 }),
          usage({ model: 'auto-routing/classifier', costMicrodollars: 5 }),
        ];
        const result = compare({
          closedTurns: [
            turn(),
            turn({ turnMessageId: 'msg_2', auto: false }),
            turn({ turnMessageId: 'msg_3' }),
            turn({ turnMessageId: 'msg_4', continuationMessageIds: ['msg_shared'] }),
            turn({ turnMessageId: 'msg_5', continuationMessageIds: ['msg_shared'] }),
          ],
          usage: rows,
          rules: { errorAttempts },
        });
        const errorsOutsideCost = errorAttempts === 'includeInCost' ? 0 : 1;
        const grouped = result.groups.reduce(
          (sum, group) =>
            sum + group.costMicrodollars + errorsOutsideCost * group.errorCostMicrodollars,
          0
        );
        const unmatched = Object.values(result.coverage.unmatchedAnswerUsage).reduce(
          (sum, bucket) => sum + bucket.costMicrodollars,
          0
        );
        expect(
          grouped +
            result.coverage.errorOnlyUsage.costMicrodollars +
            unmatched +
            result.coverage.partiallyMatchedTurns.costMicrodollars +
            result.coverage.unmatchedErrorUsage.costMicrodollars +
            result.coverage.classifierUsage.costMicrodollars
        ).toBe(rows.reduce((sum, row) => sum + row.costMicrodollars, 0));
        expect(result.coverage.errorOnlyUsage).toEqual(
          errorAttempts === 'includeInCost'
            ? { requests: 0, costMicrodollars: 0 }
            : { requests: 1, costMicrodollars: 7 }
        );
      }
    );
  });

  describe('rules', () => {
    test('applies and returns the owner defaults when no rules are given', () => {
      const result = groupClosedTurns({
        organizationId: ORG,
        period: { start: START, end: END },
        usageLookbackMs: 0,
        closedTurns: [turn()],
        usage: [usage()],
        labelAttempts: [],
        requestLabels: [],
      });
      expect(DEFAULT_TURN_GROUPING_RULES).toEqual({
        competingLabels: 'firstLabelledRequest',
        partialLabels: 'mixed',
        errorAttempts: 'includeInCost',
        partiallyMatchedTurns: 'reportAsUnmatched',
      });
      expect(result.rules).toEqual(DEFAULT_TURN_GROUPING_RULES);
      expect(result.groups).toEqual([expect.objectContaining({ closedTurns: 1 })]);
    });

    test('takes the default for a rule given as undefined', () => {
      const result = compare({ rules: { competingLabels: undefined, partialLabels: 'partial' } });
      expect(result.rules).toEqual({ ...DEFAULT_TURN_GROUPING_RULES, partialLabels: 'partial' });
    });
  });

  describe('invalid rows', () => {
    test('counts a turn with an unparsable close time in coverage instead of dropping it', () => {
      const result = compare({
        closedTurns: [
          turn({ turnMessageId: 'msg_bad', closedAt: 'not a time' }),
          turn({ turnMessageId: 'msg_other_org', closedAt: '', organizationId: OTHER_ORG }),
          turn(),
        ],
        usage: [usage({ clientRequestId: 'msg_bad' }), usage()],
      });
      expect(result.coverage.invalidRows).toEqual({
        turnsWithInvalidCloseTime: 1,
        usageWithInvalidCreationTime: 0,
        usageWithInvalidCost: 0,
      });
      expect(result.coverage.closedTurns).toBe(1);
      expect(result.coverage.unmatchedAnswerUsage.noTurnInSessionWithTurns.requests).toBe(1);
    });

    test.each([Number.NaN, Number.POSITIVE_INFINITY, 1.5])(
      'counts a usage row with cost %s in coverage and nowhere else',
      costMicrodollars => {
        const bad = usage({ costMicrodollars });
        const result = compare({
          closedTurns: [turn()],
          usage: [bad, bad, usage({ costMicrodollars: 100 })],
        });
        expect(result.coverage.invalidRows).toEqual({
          turnsWithInvalidCloseTime: 0,
          usageWithInvalidCreationTime: 0,
          usageWithInvalidCost: 1,
        });
        expect(result.groups).toEqual([
          expect.objectContaining({ answerRequests: 1, costMicrodollars: 100 }),
        ]);
        expect(result.coverage.answerRequests).toBe(1);
      }
    );

    test('counts a usage row with an unparsable creation time once', () => {
      const bad = usage({ createdAt: 'yesterday' });
      const result = compare({
        closedTurns: [turn()],
        usage: [bad, bad, usage({ createdAt: 'x', organizationId: OTHER_ORG }), usage()],
      });
      expect(result.coverage.invalidRows).toEqual({
        turnsWithInvalidCloseTime: 0,
        usageWithInvalidCreationTime: 1,
        usageWithInvalidCost: 0,
      });
      expect(result.groups).toEqual([expect.objectContaining({ answerRequests: 1 })]);
    });

    test('does not count an invalid cost outside the usage window', () => {
      const result = compare({
        closedTurns: [turn()],
        usage: [usage({ createdAt: '2026-11-01T00:00:00.000Z', costMicrodollars: Number.NaN })],
      });
      expect(result.coverage.invalidRows.usageWithInvalidCost).toBe(0);
    });
  });

  describe('grouped turns', () => {
    test('totals competing labels per selection and counts distinct users on request', () => {
      const input = {
        closedTurns: [
          turn(),
          turn({ turnMessageId: 'msg_2', kiloUserId: 'user-b' }),
          turn({ turnMessageId: 'msg_3', kiloUserId: 'user-b' }),
        ],
        usage: [
          usage({ costMicrodollars: 100 }),
          usage({ costMicrodollars: 30, hasError: true }),
          usage({
            costMicrodollars: 200,
            taskTypeCode: TASK_TYPE_CODES.implementation,
            createdAt: '2026-12-03T11:00:00.000Z',
          }),
          usage({ kiloUserId: 'user-b', clientRequestId: 'msg_2', costMicrodollars: 50 }),
          usage({ kiloUserId: 'user-b', clientRequestId: 'msg_3', costMicrodollars: 20 }),
        ],
      };
      const result = compare(input);
      expect(result.competingLabelsBySelection).toEqual([
        {
          selection: 'autoEfficient',
          closedTurns: 3,
          competingLabelTurns: 1,
          costMicrodollars: 400,
          competingLabelCostMicrodollars: 330,
        },
      ]);
      expect(result.groups).toEqual([
        expect.objectContaining({
          closedTurns: 3,
          costMicrodollars: 400,
          errorCostMicrodollars: 30,
        }),
      ]);
      expect(result.groups[0]).not.toHaveProperty('distinctUsers');
      expect(compare({ ...input, countDistinctUsers: true }).groups).toEqual([
        expect.objectContaining({ closedTurns: 3, distinctUsers: 2 }),
      ]);
    });

    test('does not round the cost per closed turn', () => {
      const result = compare({
        closedTurns: ['msg_1', 'msg_2', 'msg_3'].map(id => turn({ turnMessageId: id })),
        usage: [
          usage({ clientRequestId: 'msg_1', costMicrodollars: 100 }),
          usage({ clientRequestId: 'msg_2', costMicrodollars: 100 }),
          usage({ clientRequestId: 'msg_3', costMicrodollars: 101 }),
        ],
      });
      expect(result.groups).toEqual([
        expect.objectContaining({ costMicrodollars: 301, costPerClosedTurnMicrodollars: 301 / 3 }),
      ]);
    });
  });

  test('orders groups by selection, then task type', () => {
    const manualRow = manualUsage({ clientRequestId: 'msg_m' });
    const result = compare({
      closedTurns: [
        turn({ turnMessageId: 'msg_m', auto: false }),
        turn({ turnMessageId: 'msg_u', auto: null }),
        turn({ turnMessageId: 'msg_f' }),
        turn({ turnMessageId: 'msg_e2' }),
        turn({ turnMessageId: 'msg_e1' }),
      ],
      usage: [
        manualRow,
        usage({ clientRequestId: 'msg_u' }),
        usage({ clientRequestId: 'msg_f', autoModel: 'kilo-auto/frontier' }),
        usage({ clientRequestId: 'msg_e2', taskTypeCode: null }),
        usage({ clientRequestId: 'msg_e1', taskTypeCode: TASK_TYPE_CODES.implementation }),
      ],
    });
    expect(result.groups.map(group => [group.selection, group.taskType])).toEqual([
      ['autoEfficient', 'implementation'],
      ['autoEfficient', 'unknown'],
      ['autoFrontier', 'debugging'],
      ['manual', 'unknown'],
      ['unknown', 'debugging'],
    ]);
  });
});
