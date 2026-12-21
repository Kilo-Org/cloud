import {
  normalizeComponentScore,
  hasActivity,
  calculateWeeklyTrends,
  generateDailyTimeseriesAndUserScores,
  type UserMetrics,
  type DailyActivityData,
  type MemberInfo,
} from './ai-adoption-calculations';

describe('AI Adoption Calculations', () => {
  describe('normalizeComponentScore', () => {
    it('should return 0 when rawValue is 0', () => {
      expect(normalizeComponentScore(0, 10, 10)).toBe(0);
    });

    it('should return full points when rawValue equals threshold', () => {
      expect(normalizeComponentScore(10, 10, 10)).toBe(10);
    });

    it('should return half points when rawValue is half of threshold', () => {
      expect(normalizeComponentScore(5, 10, 10)).toBe(5);
    });

    it('should cap at pointsPerComponent when rawValue exceeds threshold', () => {
      expect(normalizeComponentScore(20, 10, 10)).toBe(10);
    });

    it('should handle decimal thresholds correctly', () => {
      expect(normalizeComponentScore(0.5, 1, 13.33)).toBeCloseTo(6.665, 2);
    });
  });

  describe('hasActivity', () => {
    it('should return false when all frequency components are 0', () => {
      const metrics: UserMetrics = {
        agentInteractionsPerDay: 0,
        cloudAgentSessions: 0,
        reviewerAgentRuns: 0,
        queriesPerHourWorked: 0,
        suggestionsAcceptedPercent: 0,
        multiAgentChains: 0,
        weeklyAIUsagePercent: 0,
        twoAgentAdoptionPercent: 0,
        threeAgentAdoptionPercent: 0,
        weekdayUsageBreadth: 0,
      };
      expect(hasActivity(metrics)).toBe(false);
    });

    it('should return true when agentInteractionsPerDay > 0', () => {
      const metrics: UserMetrics = {
        agentInteractionsPerDay: 1,
        cloudAgentSessions: 0,
        reviewerAgentRuns: 0,
        queriesPerHourWorked: 0,
        suggestionsAcceptedPercent: 0,
        multiAgentChains: 0,
        weeklyAIUsagePercent: 0,
        twoAgentAdoptionPercent: 0,
        threeAgentAdoptionPercent: 0,
        weekdayUsageBreadth: 0,
      };
      expect(hasActivity(metrics)).toBe(true);
    });

    it('should return true when any frequency component > 0', () => {
      const metrics: UserMetrics = {
        agentInteractionsPerDay: 0,
        cloudAgentSessions: 0,
        reviewerAgentRuns: 5,
        queriesPerHourWorked: 0,
        suggestionsAcceptedPercent: 0,
        multiAgentChains: 0,
        weeklyAIUsagePercent: 0,
        twoAgentAdoptionPercent: 0,
        threeAgentAdoptionPercent: 0,
        weekdayUsageBreadth: 0,
      };
      expect(hasActivity(metrics)).toBe(true);
    });
  });

  describe('generateDailyTimeseriesAndUserScores', () => {
    const members: MemberInfo[] = [{ userId: 'user1', email: 'user1@example.com' }];

    it('scores a full-threshold day with category caps and one-decimal rounding', () => {
      const activityData: DailyActivityData = {
        agentInteractions: new Map([['2026-12-01', new Map([['user1', 10]])]]),
        cloudAgentSessions: new Map([['2026-12-01', new Map([['user1', 1]])]]),
        codeReviews: new Map([['2026-12-01', new Map([['user1', 1]])]]),
      };

      const { timeseries, userScores } = generateDailyTimeseriesAndUserScores(
        '2026-12-01T00:00:00.000Z',
        '2026-12-02T00:00:00.000Z',
        members,
        activityData
      );

      expect(timeseries).toEqual([
        {
          datetime: '2026-12-01T00:00:00.000Z',
          frequency: 40,
          depth: 40,
          coverage: 11.4,
        },
      ]);
      expect(userScores).toEqual([{ frequency: 40, depth: 40, coverage: 11.4, total: 91.4 }]);
    });

    it('keeps the 7-day coverage lookback and agent-type adoption thresholds', () => {
      const lookbackActivity: DailyActivityData = {
        agentInteractions: new Map([
          ['2026-12-01', new Map([['user1', 10]])],
          ['2026-12-07', new Map([['user1', 10]])],
        ]),
        cloudAgentSessions: new Map([['2026-12-07', new Map([['user1', 2]])]]),
        codeReviews: new Map([['2026-12-07', new Map([['user1', 3]])]]),
      };

      const { timeseries: allTypes } = generateDailyTimeseriesAndUserScores(
        '2026-12-07T00:00:00.000Z',
        '2026-12-08T00:00:00.000Z',
        members,
        lookbackActivity
      );
      expect(allTypes[0]).toEqual({
        datetime: '2026-12-07T00:00:00.000Z',
        frequency: 40,
        depth: 40,
        coverage: 12.9,
      });

      const twoTypesActivity: DailyActivityData = {
        agentInteractions: new Map([['2026-12-07', new Map([['user1', 10]])]]),
        cloudAgentSessions: new Map([['2026-12-07', new Map([['user1', 1]])]]),
        codeReviews: new Map(),
      };
      const { timeseries: twoTypes } = generateDailyTimeseriesAndUserScores(
        '2026-12-07T00:00:00.000Z',
        '2026-12-08T00:00:00.000Z',
        members,
        twoTypesActivity
      );
      expect(twoTypes[0].coverage).toBe(6.4);

      const oneTypeActivity: DailyActivityData = {
        agentInteractions: new Map([['2026-12-07', new Map([['user1', 10]])]]),
        cloudAgentSessions: new Map(),
        codeReviews: new Map(),
      };
      const { timeseries: oneType } = generateDailyTimeseriesAndUserScores(
        '2026-12-07T00:00:00.000Z',
        '2026-12-08T00:00:00.000Z',
        members,
        oneTypeActivity
      );
      expect(oneType[0].coverage).toBe(1.4);
    });

    it('averages uncapped component totals across active members and ignores non-members', () => {
      const roster: MemberInfo[] = [
        { userId: 'user1', email: 'user1@example.com' },
        { userId: 'user2', email: 'user2@example.com' },
        { userId: 'user2', email: 'user2@example.com' },
        { userId: 'inactive', email: 'inactive@example.com' },
      ];
      const activityData: DailyActivityData = {
        agentInteractions: new Map([
          [
            '2026-12-01',
            new Map([
              ['user1', 10],
              ['user2', 5],
              ['outsider', 100],
            ]),
          ],
        ]),
        cloudAgentSessions: new Map(),
        codeReviews: new Map(),
      };

      const { timeseries, userScores } = generateDailyTimeseriesAndUserScores(
        '2026-12-01T00:00:00.000Z',
        '2026-12-02T00:00:00.000Z',
        roster,
        activityData
      );

      expect(timeseries[0].frequency).toBe(10);
      expect(timeseries[0].depth).toBe(24.2);
      expect(userScores.map(score => score.frequency)).toEqual([13.3, 6.7, 6.7, 0]);
      expect(userScores[3].total).toBe(0);
    });

    it('returns null scores for days without active members and skips them in user averages', () => {
      const activityData: DailyActivityData = {
        agentInteractions: new Map([
          ['2026-12-01', new Map([['user1', 10]])],
          ['2026-12-03', new Map([['user1', 5]])],
        ]),
        cloudAgentSessions: new Map(),
        codeReviews: new Map(),
      };

      const { timeseries, userScores } = generateDailyTimeseriesAndUserScores(
        '2026-12-01T00:00:00.000Z',
        '2026-12-04T00:00:00.000Z',
        members,
        activityData
      );

      expect(timeseries.map(point => point.datetime)).toEqual([
        '2026-12-01T00:00:00.000Z',
        '2026-12-02T00:00:00.000Z',
        '2026-12-03T00:00:00.000Z',
      ]);
      expect(timeseries[1]).toEqual({
        datetime: '2026-12-02T00:00:00.000Z',
        frequency: null,
        depth: null,
        coverage: null,
      });
      expect(userScores).toEqual([{ frequency: 10, depth: 24.2, coverage: 2.1, total: 36.3 }]);
    });

    it('returns zeros when no member has activity and honors the exclusive end date', () => {
      const emptyActivity: DailyActivityData = {
        agentInteractions: new Map(),
        cloudAgentSessions: new Map(),
        codeReviews: new Map(),
      };

      const { timeseries, userScores } = generateDailyTimeseriesAndUserScores(
        '2026-12-01T00:00:00.000Z',
        '2026-12-03T00:00:00.000Z',
        members,
        emptyActivity
      );

      expect(timeseries.map(point => point.frequency)).toEqual([null, null]);
      expect(userScores).toEqual([{ frequency: 0, depth: 0, coverage: 0, total: 0 }]);

      const activeDayActivity: DailyActivityData = {
        agentInteractions: new Map([['2026-12-03', new Map([['user1', 10]])]]),
        cloudAgentSessions: new Map(),
        codeReviews: new Map(),
      };
      const { timeseries: midnightEnd } = generateDailyTimeseriesAndUserScores(
        '2026-12-03T00:00:00.000Z',
        '2026-12-04T00:00:00.000Z',
        members,
        activeDayActivity
      );
      expect(midnightEnd.map(point => point.datetime)).toEqual(['2026-12-03T00:00:00.000Z']);

      const { timeseries: intradayEnd } = generateDailyTimeseriesAndUserScores(
        '2026-11-26T10:00:00.000Z',
        '2026-12-03T10:00:00.000Z',
        members,
        activeDayActivity
      );
      expect(intradayEnd.at(-1)?.datetime).toBe('2026-12-03T10:00:00.000Z');
      expect(intradayEnd.at(-1)?.frequency).not.toBeNull();
    });

    it('returns an empty member list result without errors', () => {
      const activityData: DailyActivityData = {
        agentInteractions: new Map([['2026-12-01', new Map([['user1', 10]])]]),
        cloudAgentSessions: new Map(),
        codeReviews: new Map(),
      };

      const { timeseries, userScores } = generateDailyTimeseriesAndUserScores(
        '2026-12-01T00:00:00.000Z',
        '2026-12-02T00:00:00.000Z',
        [],
        activityData
      );

      expect(timeseries).toEqual([
        {
          datetime: '2026-12-01T00:00:00.000Z',
          frequency: null,
          depth: null,
          coverage: null,
        },
      ]);
      expect(userScores).toEqual([]);
    });
  });

  describe('calculateWeeklyTrends', () => {
    it('should return null for empty data', () => {
      expect(calculateWeeklyTrends([])).toBeNull();
    });

    it('should return null for single data point', () => {
      const data = [{ frequency: 10, depth: 10, coverage: 5 }];
      expect(calculateWeeklyTrends(data)).toBeNull();
    });

    it('should calculate upward trend correctly', () => {
      const data = [
        { frequency: 10, depth: 10, coverage: 5 }, // total: 25
        { frequency: 20, depth: 20, coverage: 10 }, // total: 50
      ];

      const trends = calculateWeeklyTrends(data);
      expect(trends).not.toBeNull();
      expect(trends?.frequency.change).toBe(100); // 10 -> 20 is 100% increase
      expect(trends?.frequency.trend).toBe('up');
      expect(trends?.total.change).toBe(100); // 25 -> 50 is 100% increase
      expect(trends?.total.trend).toBe('up');
    });

    it('should calculate downward trend correctly', () => {
      const data = [
        { frequency: 20, depth: 20, coverage: 10 },
        { frequency: 10, depth: 10, coverage: 5 },
      ];

      const trends = calculateWeeklyTrends(data);
      expect(trends).not.toBeNull();
      expect(trends?.frequency.change).toBe(-50); // 20 -> 10 is 50% decrease
      expect(trends?.frequency.trend).toBe('down');
    });

    it('should calculate neutral trend for small changes', () => {
      const data = [
        { frequency: 10, depth: 10, coverage: 5 },
        { frequency: 10.05, depth: 10, coverage: 5 }, // 0.5% change
      ];

      const trends = calculateWeeklyTrends(data);
      expect(trends).not.toBeNull();
      expect(trends?.frequency.trend).toBe('neutral'); // < 1% change
    });

    it('compares the first and last days with activity, skipping days without any', () => {
      const gap = { frequency: null, depth: null, coverage: null };
      const data = [
        gap,
        { frequency: 10, depth: 10, coverage: 5 },
        gap,
        { frequency: 20, depth: 20, coverage: 10 },
        gap,
      ];

      const trends = calculateWeeklyTrends(data);
      expect(trends?.total.change).toBe(100);
      expect(trends?.total.trend).toBe('up');
    });

    it('returns null when fewer than two days have activity', () => {
      const gap = { frequency: null, depth: null, coverage: null };
      expect(
        calculateWeeklyTrends([gap, { frequency: 10, depth: 10, coverage: 5 }, gap])
      ).toBeNull();
    });

    it('should handle zero to non-zero transition', () => {
      const data = [
        { frequency: 0, depth: 0, coverage: 0 },
        { frequency: 10, depth: 10, coverage: 5 },
      ];

      const trends = calculateWeeklyTrends(data);
      expect(trends).not.toBeNull();
      expect(trends?.frequency.change).toBe(100); // 0 -> 10 is treated as 100%
      expect(trends?.frequency.trend).toBe('up');
    });
  });
});
