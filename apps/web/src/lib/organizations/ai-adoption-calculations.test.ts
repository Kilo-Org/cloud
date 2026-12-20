import {
  normalizeComponentScore,
  hasActivity,
  calculateUserMetricsForDate,
  calculateFrequencyScore,
  calculateDepthScore,
  calculateCoverageScore,
  calculateUserScore,
  calculateUserScores,
  calculateWeeklyTrends,
  generateDailyTimeseries,
  generateDailyTimeseriesAndUserScores,
  AI_ADOPTION_THRESHOLDS,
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

  describe('calculateUserMetricsForDate', () => {
    it('should calculate metrics correctly for a user with activity', () => {
      const member: MemberInfo = {
        userId: 'user1',
        email: 'user1@example.com',
      };

      const activityData: DailyActivityData = {
        agentInteractions: new Map([
          ['2024-01-01', new Map([['user1', 5]])],
          ['2023-12-31', new Map([['user1', 3]])],
          ['2023-12-30', new Map([['user1', 2]])],
        ]),
        cloudAgentSessions: new Map([['2024-01-01', new Map([['user1', 1]])]]),
        codeReviews: new Map([['2024-01-01', new Map([['user1', 1]])]]),
      };

      const currentDate = new Date('2024-01-01T00:00:00Z');
      const dateStr = '2024-01-01';

      const metrics = calculateUserMetricsForDate(member, dateStr, currentDate, activityData);

      expect(metrics.agentInteractionsPerDay).toBe(5);
      expect(metrics.cloudAgentSessions).toBe(1);
      expect(metrics.reviewerAgentRuns).toBe(1);
      expect(metrics.queriesPerHourWorked).toBe(5 / 8);
      expect(metrics.multiAgentChains).toBe(1); // min(5, 1, 1)
      expect(metrics.twoAgentAdoptionPercent).toBe(100);
      expect(metrics.threeAgentAdoptionPercent).toBe(100); // agent, cloud and review all used
    });

    it('should return 0 for multiAgentChains when not all agent types are used', () => {
      const member: MemberInfo = {
        userId: 'user1',
        email: 'user1@example.com',
      };

      const activityData: DailyActivityData = {
        agentInteractions: new Map([['2024-01-01', new Map([['user1', 5]])]]),
        cloudAgentSessions: new Map(), // No cloud agent sessions
        codeReviews: new Map([['2024-01-01', new Map([['user1', 1]])]]),
      };

      const currentDate = new Date('2024-01-01T00:00:00Z');
      const dateStr = '2024-01-01';

      const metrics = calculateUserMetricsForDate(member, dateStr, currentDate, activityData);

      expect(metrics.multiAgentChains).toBe(0);
    });

    it('should calculate coverage metrics based on 7-day lookback', () => {
      const member: MemberInfo = {
        userId: 'user1',
        email: 'user1@example.com',
      };

      // User has activity on 5 out of 7 days
      const activityData: DailyActivityData = {
        agentInteractions: new Map([
          ['2024-01-01', new Map([['user1', 1]])],
          ['2023-12-31', new Map([['user1', 1]])],
          ['2023-12-30', new Map([['user1', 1]])],
          ['2023-12-29', new Map([['user1', 1]])],
          ['2023-12-28', new Map([['user1', 1]])],
        ]),
        cloudAgentSessions: new Map(),
        codeReviews: new Map(),
      };

      const currentDate = new Date('2024-01-01T00:00:00Z');
      const dateStr = '2024-01-01';

      const metrics = calculateUserMetricsForDate(member, dateStr, currentDate, activityData);

      expect(metrics.weeklyAIUsagePercent).toBeCloseTo((5 / 7) * 100, 1);
      expect(metrics.twoAgentAdoptionPercent).toBe(0); // Only 1 agent type used
      expect(metrics.threeAgentAdoptionPercent).toBe(0);
    });
  });

  describe('calculateFrequencyScore', () => {
    it('should return 0 for empty metrics', () => {
      const metricsForDay = new Map<string, UserMetrics>();
      expect(calculateFrequencyScore(metricsForDay)).toBe(0);
    });

    it('should return 0 when no users have activity', () => {
      const metricsForDay = new Map<string, UserMetrics>([
        [
          'user1',
          {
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
          },
        ],
      ]);
      expect(calculateFrequencyScore(metricsForDay)).toBe(0);
    });

    it('should calculate correct score for single user at threshold', () => {
      const metricsForDay = new Map<string, UserMetrics>([
        [
          'user1',
          {
            agentInteractionsPerDay: AI_ADOPTION_THRESHOLDS.frequency.agentInteractionsPerDay,
            cloudAgentSessions: AI_ADOPTION_THRESHOLDS.frequency.cloudAgentSessions,
            reviewerAgentRuns: AI_ADOPTION_THRESHOLDS.frequency.reviewerAgentRuns,
            queriesPerHourWorked: 0,
            suggestionsAcceptedPercent: 0,
            multiAgentChains: 0,
            weeklyAIUsagePercent: 0,
            twoAgentAdoptionPercent: 0,
            threeAgentAdoptionPercent: 0,
            weekdayUsageBreadth: 0,
          },
        ],
      ]);
      expect(calculateFrequencyScore(metricsForDay)).toBe(40); // Max score
    });

    it('should average scores across multiple active users', () => {
      const metricsForDay = new Map<string, UserMetrics>([
        [
          'user1',
          {
            agentInteractionsPerDay: 10, // Full component score (40 / 3 points)
            cloudAgentSessions: 0,
            reviewerAgentRuns: 0,
            queriesPerHourWorked: 0,
            suggestionsAcceptedPercent: 0,
            multiAgentChains: 0,
            weeklyAIUsagePercent: 0,
            twoAgentAdoptionPercent: 0,
            threeAgentAdoptionPercent: 0,
            weekdayUsageBreadth: 0,
          },
        ],
        [
          'user2',
          {
            agentInteractionsPerDay: 5, // Half component score (20 / 3 points)
            cloudAgentSessions: 0,
            reviewerAgentRuns: 0,
            queriesPerHourWorked: 0,
            suggestionsAcceptedPercent: 0,
            multiAgentChains: 0,
            weeklyAIUsagePercent: 0,
            twoAgentAdoptionPercent: 0,
            threeAgentAdoptionPercent: 0,
            weekdayUsageBreadth: 0,
          },
        ],
      ]);
      expect(calculateFrequencyScore(metricsForDay)).toBeCloseTo(10, 5); // Average of 40/3 and 20/3
    });
  });

  describe('calculateDepthScore', () => {
    it('should return 0 for empty metrics', () => {
      const metricsForDay = new Map<string, UserMetrics>();
      expect(calculateDepthScore(metricsForDay)).toBe(0);
    });

    it('should calculate correct score at threshold', () => {
      const metricsForDay = new Map<string, UserMetrics>([
        [
          'user1',
          {
            agentInteractionsPerDay: 1, // Need some activity
            cloudAgentSessions: 0,
            reviewerAgentRuns: 0,
            queriesPerHourWorked: AI_ADOPTION_THRESHOLDS.depth.queriesPerHourWorked,
            suggestionsAcceptedPercent: AI_ADOPTION_THRESHOLDS.depth.suggestionsAcceptedPercent,
            multiAgentChains: AI_ADOPTION_THRESHOLDS.depth.multiAgentChains,
            weeklyAIUsagePercent: 0,
            twoAgentAdoptionPercent: 0,
            threeAgentAdoptionPercent: 0,
            weekdayUsageBreadth: 0,
          },
        ],
      ]);
      expect(calculateDepthScore(metricsForDay)).toBeCloseTo(40, 1); // Max score (13.33 * 3)
    });
  });

  describe('calculateCoverageScore', () => {
    it('should return 0 for empty metrics', () => {
      const metricsForDay = new Map<string, UserMetrics>();
      expect(calculateCoverageScore(metricsForDay)).toBe(0);
    });

    it('should calculate correct score at threshold', () => {
      const metricsForDay = new Map<string, UserMetrics>([
        [
          'user1',
          {
            agentInteractionsPerDay: 1, // Need some activity
            cloudAgentSessions: 0,
            reviewerAgentRuns: 0,
            queriesPerHourWorked: 0,
            suggestionsAcceptedPercent: 0,
            multiAgentChains: 0,
            weeklyAIUsagePercent: 100,
            twoAgentAdoptionPercent: 100,
            threeAgentAdoptionPercent: 100,
            weekdayUsageBreadth: 100,
          },
        ],
      ]);
      expect(calculateCoverageScore(metricsForDay)).toBe(20); // Max score (5 * 4)
    });
  });

  describe('calculateUserScore', () => {
    it('should return zeros when user has no activity', () => {
      const userMetricsByDate = new Map<string, Map<string, UserMetrics>>([
        [
          '2024-01-01',
          new Map([
            [
              'user1',
              {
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
              },
            ],
          ]),
        ],
      ]);

      const scores = calculateUserScore('user1', userMetricsByDate);
      expect(scores.frequency).toBe(0);
      expect(scores.depth).toBe(0);
      expect(scores.coverage).toBe(0);
      expect(scores.total).toBe(0);
    });

    it('should average scores across multiple days with activity', () => {
      const userMetricsByDate = new Map<string, Map<string, UserMetrics>>([
        [
          '2024-01-01',
          new Map([
            [
              'user1',
              {
                agentInteractionsPerDay: 10, // Max threshold
                cloudAgentSessions: 1,
                reviewerAgentRuns: 1,
                queriesPerHourWorked: 1,
                suggestionsAcceptedPercent: 50,
                multiAgentChains: 1,
                weeklyAIUsagePercent: 100,
                twoAgentAdoptionPercent: 100,
                threeAgentAdoptionPercent: 100,
                weekdayUsageBreadth: 100,
              },
            ],
          ]),
        ],
        [
          '2024-01-02',
          new Map([
            [
              'user1',
              {
                agentInteractionsPerDay: 5, // Half threshold
                cloudAgentSessions: 0,
                reviewerAgentRuns: 0,
                queriesPerHourWorked: 0.5,
                suggestionsAcceptedPercent: 25,
                multiAgentChains: 0,
                weeklyAIUsagePercent: 50,
                twoAgentAdoptionPercent: 0,
                threeAgentAdoptionPercent: 0,
                weekdayUsageBreadth: 50,
              },
            ],
          ]),
        ],
      ]);

      const scores = calculateUserScore('user1', userMetricsByDate);

      // Day 1: frequency=40, depth=40, coverage=20 (total=100)
      // Day 2: frequency=6.67, depth=13.33, coverage=5 (total=25)
      // Average: frequency=23.33, depth=26.67, coverage=12.5 (total=62.5)
      expect(scores.frequency).toBeCloseTo(23.3, 1);
      expect(scores.depth).toBeCloseTo(26.7, 0);
      expect(scores.coverage).toBeCloseTo(12.5, 0);
      expect(scores.total).toBeCloseTo(62.5, 0);
    });

    it('should only count days with activity', () => {
      const userMetricsByDate = new Map<string, Map<string, UserMetrics>>([
        [
          '2024-01-01',
          new Map([
            [
              'user1',
              {
                agentInteractionsPerDay: 10,
                cloudAgentSessions: 0,
                reviewerAgentRuns: 0,
                queriesPerHourWorked: 1.25,
                suggestionsAcceptedPercent: 50,
                multiAgentChains: 0,
                weeklyAIUsagePercent: 100,
                twoAgentAdoptionPercent: 0,
                threeAgentAdoptionPercent: 0,
                weekdayUsageBreadth: 100,
              },
            ],
          ]),
        ],
        [
          '2024-01-02',
          new Map([
            [
              'user1',
              {
                agentInteractionsPerDay: 0, // No activity
                cloudAgentSessions: 0,
                reviewerAgentRuns: 0,
                queriesPerHourWorked: 0,
                suggestionsAcceptedPercent: 0,
                multiAgentChains: 0,
                weeklyAIUsagePercent: 0,
                twoAgentAdoptionPercent: 0,
                threeAgentAdoptionPercent: 0,
                weekdayUsageBreadth: 0,
              },
            ],
          ]),
        ],
      ]);

      const scores = calculateUserScore('user1', userMetricsByDate);

      // Should only average day 1, not day 2
      expect(scores.frequency).toBeCloseTo(13.3, 1);
      expect(scores.depth).toBeCloseTo(26.7, 0);
      expect(scores.coverage).toBe(10);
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

  describe('generateDailyTimeseries', () => {
    const members: MemberInfo[] = [{ userId: 'user1', email: 'user1@example.com' }];
    const activityData: DailyActivityData = {
      agentInteractions: new Map([
        ['2026-12-01', new Map([['user1', 10]])],
        ['2026-12-03', new Map([['user1', 10]])],
      ]),
      cloudAgentSessions: new Map(),
      codeReviews: new Map(),
    };

    it('does not add the day an end at midnight excludes', () => {
      const { timeseries } = generateDailyTimeseries(
        '2026-12-03T00:00:00.000Z',
        '2026-12-04T00:00:00.000Z',
        members,
        activityData
      );

      expect(timeseries.map(point => point.datetime)).toEqual(['2026-12-03T00:00:00.000Z']);
      expect(timeseries[0].frequency).toBeGreaterThan(0);
    });

    it('keeps the last day when the range ends on an hour inside it', () => {
      const { timeseries } = generateDailyTimeseries(
        '2026-11-26T10:00:00.000Z',
        '2026-12-03T10:00:00.000Z',
        members,
        activityData
      );

      expect(timeseries.at(-1)?.datetime).toBe('2026-12-03T10:00:00.000Z');
      expect(timeseries.at(-1)?.frequency).toBeGreaterThan(0);
    });

    it('gives a day without member activity null scores instead of zeros', () => {
      const { timeseries } = generateDailyTimeseries(
        '2026-12-01T00:00:00.000Z',
        '2026-12-04T00:00:00.000Z',
        members,
        activityData
      );

      expect(timeseries.map(point => point.frequency === null)).toEqual([false, true, false]);
      expect(timeseries[1]).toEqual({
        datetime: '2026-12-02T00:00:00.000Z',
        frequency: null,
        depth: null,
        coverage: null,
      });
    });

    it('only computes metrics for members with activity on an active day', () => {
      const twoMembers: MemberInfo[] = [
        { userId: 'user1', email: 'user1@example.com' },
        { userId: 'inactive', email: 'inactive@example.com' },
      ];
      const { timeseries, userMetricsByDate } = generateDailyTimeseries(
        '2026-12-01T00:00:00.000Z',
        '2026-12-04T00:00:00.000Z',
        twoMembers,
        activityData
      );

      expect(userMetricsByDate.get('2026-12-01')?.has('user1')).toBe(true);
      expect(userMetricsByDate.get('2026-12-01')?.has('inactive')).toBe(false);
      expect(calculateUserScore('inactive', userMetricsByDate).total).toBe(0);

      const activeOnly = generateDailyTimeseries(
        '2026-12-01T00:00:00.000Z',
        '2026-12-04T00:00:00.000Z',
        [twoMembers[0]],
        activityData
      );
      expect(timeseries).toEqual(activeOnly.timeseries);
    });

    it('keeps the 7-day coverage lookback and agent-type coverage across the start date', () => {
      const startDate = '2026-12-07T00:00:00.000Z';
      const activity: DailyActivityData = {
        agentInteractions: new Map([
          ['2026-12-01', new Map([['user1', 10]])],
          ['2026-12-07', new Map([['user1', 10]])],
        ]),
        cloudAgentSessions: new Map([['2026-12-07', new Map([['user1', 2]])]]),
        codeReviews: new Map([['2026-12-07', new Map([['user1', 3]])]]),
      };

      const { userMetricsByDate } = generateDailyTimeseries(
        startDate,
        '2026-12-08T00:00:00.000Z',
        members,
        activity
      );

      const expected = calculateUserMetricsForDate(
        members[0],
        '2026-12-07',
        new Date(startDate),
        activity
      );
      const metrics = userMetricsByDate.get('2026-12-07')?.get('user1');
      expect(metrics).toEqual(expected);
      expect(metrics?.weeklyAIUsagePercent).toBeCloseTo((2 / 7) * 100, 5);
      expect(metrics?.twoAgentAdoptionPercent).toBe(100);
      expect(metrics?.threeAgentAdoptionPercent).toBe(100);
    });

    it('computes per-user scores in one pass with the same results as calculateUserScore', () => {
      const twoMembers: MemberInfo[] = [
        { userId: 'user1', email: 'user1@example.com' },
        { userId: 'user2', email: 'user2@example.com' },
      ];
      const multiUserActivity: DailyActivityData = {
        agentInteractions: new Map([
          ['2026-12-01', new Map([['user1', 10]])],
          ['2026-12-03', new Map([['user1', 5]])],
          ['2026-12-02', new Map([['user2', 3]])],
        ]),
        cloudAgentSessions: new Map([['2026-12-03', new Map([['user1', 1]])]]),
        codeReviews: new Map(),
      };
      const { userMetricsByDate } = generateDailyTimeseries(
        '2026-12-01T00:00:00.000Z',
        '2026-12-04T00:00:00.000Z',
        twoMembers,
        multiUserActivity
      );
      const userIds = twoMembers.map(member => member.userId);

      expect(calculateUserScores(userIds, userMetricsByDate)).toEqual(
        userIds.map(userId => calculateUserScore(userId, userMetricsByDate))
      );
    });
  });

  describe('generateDailyTimeseriesAndUserScores', () => {
    const expectParity = (
      startDate: string,
      endDate: string,
      members: MemberInfo[],
      activityData: DailyActivityData
    ) => {
      const legacy = generateDailyTimeseries(startDate, endDate, members, activityData);
      const legacyUserScores = calculateUserScores(
        members.map(member => member.userId),
        legacy.userMetricsByDate
      );
      const fused = generateDailyTimeseriesAndUserScores(startDate, endDate, members, activityData);

      expect(fused.timeseries).toEqual(legacy.timeseries);
      expect(fused.userScores).toEqual(legacyUserScores);
    };

    it('matches separate calculations across users, gaps, inactive and non-member rows', () => {
      const members: MemberInfo[] = [
        { userId: 'user1', email: 'user1@example.com' },
        { userId: 'user2', email: 'user2@example.com' },
        { userId: 'user2', email: 'user2@example.com' },
        { userId: 'inactive', email: 'inactive@example.com' },
      ];
      const activityData: DailyActivityData = {
        agentInteractions: new Map([
          ['2026-11-30', new Map([['user1', 10]])],
          ['2026-12-01', new Map([['user1', 10]])],
          ['2026-12-03', new Map([['user1', 5]])],
          ['2026-12-02', new Map([['user2', 3]])],
          ['2026-12-04', new Map([['outsider', 100]])],
        ]),
        cloudAgentSessions: new Map([['2026-12-03', new Map([['user1', 1]])]]),
        codeReviews: new Map([
          ['2026-12-03', new Map([['user1', 2]])],
          ['2026-12-04', new Map([['user2', 4]])],
        ]),
      };

      expectParity('2026-12-01T00:00:00.000Z', '2026-12-06T00:00:00.000Z', members, activityData);
    });

    it('matches the separate calculations for an empty range and an inactive-only range', () => {
      const members: MemberInfo[] = [{ userId: 'user1', email: 'user1@example.com' }];
      const emptyActivity: DailyActivityData = {
        agentInteractions: new Map(),
        cloudAgentSessions: new Map(),
        codeReviews: new Map(),
      };

      expectParity('2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', members, emptyActivity);
      expectParity('2026-12-01T00:00:00.000Z', '2026-12-04T00:00:00.000Z', members, emptyActivity);
      expectParity('2026-12-01T10:00:00.000Z', '2026-12-04T10:00:00.000Z', [], emptyActivity);
    });
  });
});
