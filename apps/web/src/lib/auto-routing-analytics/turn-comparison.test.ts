import { describe, expect, test } from '@jest/globals';

import { TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import {
  buildTurnComparison,
  DEFAULT_TURN_COMPARISON_RULES,
  type TurnComparisonInput,
} from './turn-comparison';
import type { ClosedTurnInput, UsageAttemptInput } from './turn-grouping';

const ORG = '00000000-0000-4000-8000-000000000001';
const START = '2026-12-01T00:00:00.000Z';
const END = '2026-12-08T00:00:00.000Z';

let nextId = 0;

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
  nextId += 1;
  return {
    id: `usage-${nextId}`,
    kiloUserId: 'user-a',
    organizationId: ORG,
    createdAt: '2026-12-03T10:00:00.000Z',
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

type Side = 'efficient' | 'frontier' | 'manual' | 'unknown';
type ManualLabel = { row: UsageAttemptInput; taskTypeCode: number };
type Sides = {
  closedTurns: ClosedTurnInput[];
  rows: UsageAttemptInput[];
  manualCode?: number;
  /** Per-request labels of manual rows, for a side whose rows do not share one label. */
  manualLabels?: ManualLabel[];
};

/** `turns` closed turns of one side and task type, one billed request each. */
function side(kind: Side, taskTypeCode: number, turns: number, users = turns): Sides {
  const closedTurns: ClosedTurnInput[] = [];
  const rows: UsageAttemptInput[] = [];
  for (let index = 0; index < turns; index += 1) {
    nextId += 1;
    const id = `msg_side_${nextId}`;
    const kiloUserId = `user-${index % users}`;
    const auto = kind === 'manual' ? false : kind === 'unknown' ? null : true;
    closedTurns.push(turn({ kiloUserId, turnMessageId: id, auto }));
    rows.push(
      usage({
        kiloUserId,
        clientRequestId: id,
        taskTypeCode: kind === 'manual' ? null : taskTypeCode,
        autoModel:
          kind === 'manual'
            ? null
            : kind === 'frontier'
              ? 'kilo-auto/frontier'
              : 'kilo-auto/efficient',
      })
    );
  }
  return { closedTurns, rows, manualCode: kind === 'manual' ? taskTypeCode : undefined };
}

function compare(sides: Sides[], rules: TurnComparisonInput['rules'] = {}) {
  const labelled = sides.flatMap(group =>
    group.manualCode === undefined
      ? (group.manualLabels ?? [])
      : group.rows.map(row => ({ row, taskTypeCode: group.manualCode ?? null }))
  );
  return buildTurnComparison({
    organizationId: ORG,
    period: { start: START, end: END },
    usageLookbackMs: 0,
    closedTurns: sides.flatMap(group => group.closedTurns),
    usage: sides.flatMap(group => group.rows),
    labelAttempts: labelled.map(({ row }) => ({
      usageId: row.id,
      kiloUserId: row.kiloUserId,
      requestClaim: row.id,
    })),
    requestLabels: labelled.map(({ row, taskTypeCode }) => ({
      kiloUserId: row.kiloUserId,
      requestClaim: row.id,
      status: 'labelled' as const,
      taskTypeCode,
    })),
    rules,
  });
}

const shownGroups = (result: ReturnType<typeof compare>) =>
  result.display.groups.map(group => [group.selection, group.taskType, group.closedTurns]);

const { debugging, refactoring, implementation } = TASK_TYPE_CODES;

describe('buildTurnComparison', () => {
  describe('rules', () => {
    test('applies and returns the owner defaults when no rules are given', () => {
      expect(DEFAULT_TURN_COMPARISON_RULES).toEqual({
        competingLabels: 'firstLabelledRequest',
        partialLabels: 'mixed',
        errorAttempts: 'includeInCost',
        partiallyMatchedTurns: 'reportAsUnmatched',
        minimumGroupTurns: 10,
        minimumGroupUsers: null,
      });
      const result = compare([side('efficient', debugging, 1)], undefined);
      expect(result.internal.rules).toEqual(DEFAULT_TURN_COMPARISON_RULES);
      expect(result.display.groups).toEqual([]);
      expect(result.internal.suppressed).toEqual({ groups: 1, closedTurns: 1 });
    });

    test('passes the grouping rules to the grouping', () => {
      const result = compare([side('efficient', debugging, 2)], {
        partialLabels: 'partial',
        minimumGroupTurns: 0,
      });
      expect(result.internal.rules).toEqual({
        ...DEFAULT_TURN_COMPARISON_RULES,
        partialLabels: 'partial',
        minimumGroupTurns: 0,
      });
      expect(shownGroups(result)).toEqual([['autoEfficient', 'debugging', 2]]);
    });

    test.each([-1, 1.5, Number.NaN])('rejects a minimum group size of %s', minimumGroupTurns => {
      expect(() => compare([], { minimumGroupTurns })).toThrow('minimum group turns');
    });

    test.each([0, 1.5, Number.NaN])(
      'rejects a minimum of distinct users of %s',
      minimumGroupUsers => {
        expect(() => compare([], { minimumGroupUsers })).toThrow('minimum group users');
      }
    );
  });

  describe('small-group suppression', () => {
    test('shows no comparison for a task type when either side is below the minimum', () => {
      const result = compare([
        side('manual', debugging, 40),
        side('efficient', debugging, 9),
        side('manual', refactoring, 10),
        side('efficient', refactoring, 6),
        side('frontier', refactoring, 6),
        side('efficient', implementation, 25),
        side('unknown', debugging, 10),
      ]);
      expect(shownGroups(result)).toEqual([['unknown', 'debugging', 10]]);
      expect(result.internal.suppressed).toEqual({ groups: 6, closedTurns: 96 });
      expect(result.internal.coverage.closedTurns).toBe(106);
    });

    test('shows neither side when Auto splits into tiers that are each below the minimum', () => {
      const result = compare([
        side('manual', refactoring, 10),
        side('efficient', refactoring, 6),
        side('frontier', refactoring, 6),
      ]);
      expect(result.display.groups).toEqual([]);
      expect(result.internal.suppressed).toEqual({ groups: 3, closedTurns: 22 });
    });

    test.each([
      ['autoEfficient', 12, 6],
      ['autoFrontier', 6, 12],
    ] as const)(
      'shows only %s against manual when the other Auto tier is below the minimum',
      (shownTier, efficientTurns, frontierTurns) => {
        const result = compare([
          side('manual', refactoring, 10),
          side('efficient', refactoring, efficientTurns),
          side('frontier', refactoring, frontierTurns),
        ]);
        expect(shownGroups(result)).toEqual([
          [shownTier, 'refactoring', 12],
          ['manual', 'refactoring', 10],
        ]);
        expect(result.internal.suppressed).toEqual({ groups: 1, closedTurns: 6 });
      }
    );

    test('hides every Auto tier when the manual side is below the minimum', () => {
      const result = compare([
        side('manual', refactoring, 9),
        side('efficient', refactoring, 12),
        side('frontier', refactoring, 15),
      ]);
      expect(result.display.groups).toEqual([]);
      expect(result.internal.suppressed).toEqual({ groups: 3, closedTurns: 36 });
    });

    test.each([
      ['a small', 4],
      ['no', 0],
    ])('shows an unknown group at the minimum next to %s manual group', (_, manualTurns) => {
      const result = compare([
        side('unknown', debugging, 10),
        side('manual', debugging, manualTurns),
        side('efficient', debugging, 12),
      ]);
      expect(shownGroups(result)).toEqual([['unknown', 'debugging', 10]]);
      expect(result.internal.suppressed).toEqual({
        groups: manualTurns === 0 ? 1 : 2,
        closedTurns: 12 + manualTurns,
      });
    });

    test('hides an unknown group below the minimum next to a shown comparison', () => {
      const result = compare([
        side('unknown', debugging, 9),
        side('manual', debugging, 10),
        side('efficient', debugging, 10),
      ]);
      expect(shownGroups(result)).toEqual([
        ['autoEfficient', 'debugging', 10],
        ['manual', 'debugging', 10],
      ]);
    });

    test.each([
      [9, 40, 0],
      [40, 9, 0],
      [10, 10, 2],
    ])('with %s Auto and %s manual turns shows %s groups by default', (auto, manual, shown) => {
      const result = compare(
        [side('efficient', debugging, auto), side('manual', debugging, manual)],
        {
          minimumGroupTurns: undefined,
        }
      );
      expect(result.internal.rules.minimumGroupTurns).toBe(10);
      expect(result.display.groups).toHaveLength(shown);
      expect(result.internal.suppressed).toEqual({
        groups: 2 - shown,
        closedTurns: shown === 0 ? auto + manual : 0,
      });
    });

    test('suppresses a comparison that filtered inputs bring below the minimum', () => {
      const auto = side('efficient', debugging, 10);
      const dropped = auto.closedTurns[0].turnMessageId;
      const filtered = {
        closedTurns: auto.closedTurns.filter(row => row.turnMessageId !== dropped),
        rows: auto.rows.filter(row => row.clientRequestId !== dropped),
      };
      const result = compare([filtered, side('manual', debugging, 10)]);
      expect(result.display.groups).toEqual([]);
      expect(result.internal.suppressed).toEqual({ groups: 2, closedTurns: 19 });
    });

    test('does not let a retry raise a side above the minimum', () => {
      const auto = side('efficient', debugging, 9);
      auto.rows.push({ ...auto.rows[0], id: 'usage-retry' });
      const sides = [auto, side('manual', debugging, 40)];
      const result = compare(sides);
      expect(result.display.groups).toEqual([]);
      expect(result.internal.suppressed).toEqual({ groups: 2, closedTurns: 49 });
      expect(compare(sides, { minimumGroupTurns: 0 }).display.groups).toEqual([
        expect.objectContaining({ selection: 'autoEfficient', closedTurns: 9, answerRequests: 10 }),
        expect.objectContaining({ selection: 'manual', closedTurns: 40 }),
      ]);
    });

    test('applies the optional minimum of distinct users to each side', () => {
      const sides = [side('manual', debugging, 10, 2), side('efficient', debugging, 10)];
      expect(compare(sides).display.groups).toHaveLength(2);
      const result = compare(sides, { minimumGroupUsers: 3 });
      expect(result.display.groups).toEqual([]);
      expect(result.internal.suppressed.groups).toBe(2);
      expect(compare(sides, { minimumGroupUsers: 2 }).display.groups).toHaveLength(2);
    });
  });

  describe('display and internal parts', () => {
    const DISPLAY_GROUP_KEYS = [
      'answerRequests',
      'closedTurns',
      'completedTurns',
      'costMicrodollars',
      'costPerClosedTurnMicrodollars',
      'errorCostMicrodollars',
      'errorRequests',
      'selection',
      'taskType',
    ];

    test('the display part holds only the visible groups, with no totals', () => {
      const result = compare([
        side('manual', debugging, 10),
        side('efficient', debugging, 10),
        side('efficient', refactoring, 5),
      ]);
      expect(Object.keys(result.display)).toEqual(['groups']);
      for (const group of result.display.groups) {
        expect(Object.keys(group).sort()).toEqual(DISPLAY_GROUP_KEYS);
      }
      expect(Object.keys(result.internal).sort()).toEqual([
        'competingLabelsBySelection',
        'coverage',
        'rules',
        'suppressed',
      ]);
    });

    test('display groups carry no user counts when the users minimum is on', () => {
      const result = compare([side('manual', debugging, 10), side('efficient', debugging, 10)], {
        minimumGroupUsers: 1,
      });
      expect(result.display.groups).toHaveLength(2);
      for (const group of result.display.groups) {
        expect(Object.keys(group).sort()).toEqual(DISPLAY_GROUP_KEYS);
      }
    });

    test.each([1, 9])(
      'no display field changes with %s turns in each hidden group, so none reveals a suppressed count',
      hiddenTurns => {
        const visible = [side('manual', debugging, 10), side('efficient', debugging, 10)];
        const competing = side('efficient', implementation, hiddenTurns);
        competing.rows.push(
          ...competing.rows.map(row =>
            usage({ ...row, id: `${row.id}-r`, taskTypeCode: refactoring })
          )
        );
        const hidden = [
          side('frontier', debugging, hiddenTurns),
          side('efficient', refactoring, hiddenTurns),
          side('manual', refactoring, 40),
          side('unknown', debugging, hiddenTurns),
          competing,
          { closedTurns: [turn({ turnMessageId: 'msg_unmatched' })], rows: [] },
        ];
        const alone = compare(visible);
        const withHidden = compare([...visible, ...hidden]);
        expect(withHidden.display).toEqual(alone.display);
        expect(alone.internal.suppressed).toEqual({ groups: 0, closedTurns: 0 });
        expect(withHidden.internal.suppressed).toEqual({
          groups: 5,
          closedTurns: 4 * hiddenTurns + 40,
        });
        expect(withHidden.internal.coverage.unmatchedTurns).toBe(1);
      }
    );

    test('reports error-only turns in internal coverage only, leaving display unchanged', () => {
      const visible = [side('manual', debugging, 10), side('efficient', debugging, 10)];
      const errorOnly: Sides = {
        closedTurns: [turn({ turnMessageId: 'msg_error_only' })],
        rows: [usage({ clientRequestId: 'msg_error_only', hasError: true, costMicrodollars: 7 })],
      };
      const rules = { errorAttempts: 'reportSeparately' } as const;
      const alone = compare(visible, rules);
      const withErrorOnly = compare([...visible, errorOnly], rules);
      expect(withErrorOnly.display).toEqual(alone.display);
      expect(withErrorOnly.internal.suppressed).toEqual(alone.internal.suppressed);
      expect(withErrorOnly.internal.coverage.errorOnlyUsage).toEqual({
        requests: 1,
        costMicrodollars: 7,
      });
      expect(alone.internal.coverage.errorOnlyUsage).toEqual({ requests: 0, costMicrodollars: 0 });
    });
  });

  describe('competing labels by selection', () => {
    /** Manual rows carry no routing code; their labels come only from per-request labels. */
    function competingTurns(competingCount: number, plainCount: number, manual = false): Sides {
      const closedTurns: ClosedTurnInput[] = [];
      const rows: UsageAttemptInput[] = [];
      const manualLabels: ManualLabel[] = [];
      const add = (row: UsageAttemptInput) => {
        rows.push(manual ? { ...row, autoModel: null, taskTypeCode: null } : row);
        if (manual && row.taskTypeCode !== null) {
          manualLabels.push({ row: rows[rows.length - 1], taskTypeCode: row.taskTypeCode });
        }
      };
      for (let index = 0; index < competingCount + plainCount; index += 1) {
        const id = `msg_${manual ? 'm' : 'a'}${index}`;
        closedTurns.push(turn({ turnMessageId: id, auto: !manual }));
        add(usage({ clientRequestId: id, costMicrodollars: 100 }));
        if (index < competingCount) {
          add(
            usage({
              clientRequestId: id,
              costMicrodollars: 300,
              taskTypeCode: implementation,
              createdAt: '2026-12-03T10:01:00.000Z',
            })
          );
        }
      }
      return { closedTurns, rows, manualLabels };
    }

    test('reports competing-label frequency and spend share per selection', () => {
      const result = compare([competingTurns(10, 30)]);
      expect(result.internal.competingLabelsBySelection).toEqual([
        {
          selection: 'autoEfficient',
          closedTurns: 40,
          competingLabelTurns: 10,
          costMicrodollars: 7_000,
          competingLabelCostMicrodollars: 4_000,
          competingLabelTurnShare: 0.25,
          competingLabelSpendShare: 4_000 / 7_000,
        },
      ]);
      expect(result.internal.coverage.competingLabelTurns).toBe(10);
    });

    test('counts competing-label turns per selection under the mixed rule too', () => {
      const result = compare([competingTurns(2, 0)], {
        competingLabels: 'mixed',
        minimumGroupTurns: 0,
      });
      expect(result.display.groups).toEqual([expect.objectContaining({ taskType: 'mixed' })]);
      expect(result.internal.competingLabelsBySelection).toEqual([
        expect.objectContaining({ competingLabelTurns: 2, competingLabelTurnShare: 1 }),
      ]);
    });

    test('counts the turns of hidden groups, in selection order, whatever their size', () => {
      const unknown = side('unknown', debugging, 1);
      unknown.rows[0] = { ...unknown.rows[0], costMicrodollars: 0 };
      const result = compare([unknown, competingTurns(1, 2, true), competingTurns(9, 30)]);
      expect(result.display.groups).toEqual([]);
      expect(result.internal.competingLabelsBySelection).toEqual([
        expect.objectContaining({
          selection: 'autoEfficient',
          closedTurns: 39,
          competingLabelTurns: 9,
        }),
        {
          selection: 'manual',
          closedTurns: 3,
          competingLabelTurns: 1,
          costMicrodollars: 600,
          competingLabelCostMicrodollars: 400,
          competingLabelTurnShare: 1 / 3,
          competingLabelSpendShare: 400 / 600,
        },
        expect.objectContaining({
          selection: 'unknown',
          closedTurns: 1,
          costMicrodollars: 0,
          competingLabelSpendShare: null,
        }),
      ]);
    });
  });
});
