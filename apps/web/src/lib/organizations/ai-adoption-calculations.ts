export const MAX_FREQUENCY_SCORE = 40;
export const MAX_DEPTH_SCORE = 40;
export const MAX_COVERAGE_SCORE = 20;
export const MAX_TOTAL_SCORE = 100;

export const FREQUENCY_COMPONENT_COUNT = 3; // agent interactions, Cloud Agent sessions, code reviews
export const FREQUENCY_POINTS_PER_COMPONENT = MAX_FREQUENCY_SCORE / FREQUENCY_COMPONENT_COUNT;
export const DEPTH_POINTS_PER_COMPONENT = 13.33; // 3 components × 13.33 ≈ 40
export const COVERAGE_POINTS_PER_COMPONENT = 5;

export const COVERAGE_LOOKBACK_DAYS = 7;
export const DAYS_IN_WEEK = 7;
export const MIN_AGENT_TYPES_FOR_TWO_PLUS = 2;
export const MIN_AGENT_TYPES_FOR_THREE_PLUS = 3;

export const STANDARD_WORKDAY_HOURS = 8;
export const MOCK_SUGGESTIONS_ACCEPTED_PERCENT = 70;

export const MIN_DATA_POINTS_FOR_TRENDS = 2;
export const TREND_NEUTRAL_THRESHOLD_PERCENT = 1;

export const SCORE_DECIMAL_PLACES = 1;
export const SCORE_ROUNDING_MULTIPLIER = 10;

export const AI_ADOPTION_THRESHOLDS = {
  frequency: {
    agentInteractionsPerDay: 10,
    cloudAgentSessions: 1,
    reviewerAgentRuns: 1,
  },
  depth: {
    queriesPerHourWorked: 1,
    suggestionsAcceptedPercent: 50,
    multiAgentChains: 1,
  },
  coverage: {
    weeklyAIUsagePercent: 100,
    twoAgentAdoptionPercent: 100,
    threeAgentAdoptionPercent: 100,
    weekdayUsageBreadth: 100,
  },
} as const;

export type UserMetrics = {
  agentInteractionsPerDay: number;
  cloudAgentSessions: number;
  reviewerAgentRuns: number;
  queriesPerHourWorked: number;
  suggestionsAcceptedPercent: number;
  multiAgentChains: number;
  weeklyAIUsagePercent: number;
  twoAgentAdoptionPercent: number;
  threeAgentAdoptionPercent: number;
  weekdayUsageBreadth: number;
};

export type DailyActivityData = {
  agentInteractions: Map<string, Map<string, number>>; // date -> userId -> count
  cloudAgentSessions: Map<string, Map<string, number>>;
  codeReviews: Map<string, Map<string, number>>;
};

export type MemberInfo = {
  userId: string;
  email: string;
};

export function normalizeComponentScore(
  rawValue: number,
  threshold: number,
  pointsPerComponent: number
): number {
  return Math.min(1, rawValue / threshold) * pointsPerComponent;
}

export function hasActivity(userMetrics: UserMetrics): boolean {
  return (
    userMetrics.agentInteractionsPerDay > 0 ||
    userMetrics.cloudAgentSessions > 0 ||
    userMetrics.reviewerAgentRuns > 0
  );
}

export function buildActivityDataMaps(
  agentInteractionsData: Array<{ userId: string; date: string; requestCount: number }>,
  cloudAgentSessionsData: Array<{ userId: string; date: string; sessionCount: number }>,
  codeReviewsData: Array<{ userId: string | null; date: string; reviewCount: number }>
): DailyActivityData {
  const activityData: DailyActivityData = {
    agentInteractions: new Map(),
    cloudAgentSessions: new Map(),
    codeReviews: new Map(),
  };

  agentInteractionsData.forEach(row => {
    if (!activityData.agentInteractions.has(row.date)) {
      activityData.agentInteractions.set(row.date, new Map());
    }
    const dateMap = activityData.agentInteractions.get(row.date);
    if (dateMap) {
      dateMap.set(row.userId, row.requestCount);
    }
  });

  cloudAgentSessionsData.forEach(row => {
    if (!activityData.cloudAgentSessions.has(row.date)) {
      activityData.cloudAgentSessions.set(row.date, new Map());
    }
    const dateMap = activityData.cloudAgentSessions.get(row.date);
    if (dateMap) {
      dateMap.set(row.userId, row.sessionCount);
    }
  });

  codeReviewsData.forEach(row => {
    if (row.userId) {
      if (!activityData.codeReviews.has(row.date)) {
        activityData.codeReviews.set(row.date, new Map());
      }
      const dateMap = activityData.codeReviews.get(row.date);
      if (dateMap) {
        dateMap.set(row.userId, row.reviewCount);
      }
    }
  });

  return activityData;
}

export function calculateUserMetricsForDate(
  member: MemberInfo,
  dateStr: string,
  currentDate: Date,
  activityData: DailyActivityData
): UserMetrics {
  const agentInteractionsForDay =
    activityData.agentInteractions.get(dateStr)?.get(member.userId) || 0;
  const cloudAgentSessionsForDay =
    activityData.cloudAgentSessions.get(dateStr)?.get(member.userId) || 0;
  const codeReviewsForDay = activityData.codeReviews.get(dateStr)?.get(member.userId) || 0;

  const queriesPerHourWorked = agentInteractionsForDay / STANDARD_WORKDAY_HOURS;

  const suggestionsAcceptedPercent = MOCK_SUGGESTIONS_ACCEPTED_PERCENT;

  const multiAgentChains =
    agentInteractionsForDay > 0 && cloudAgentSessionsForDay > 0 && codeReviewsForDay > 0
      ? Math.min(agentInteractionsForDay, cloudAgentSessionsForDay, codeReviewsForDay)
      : 0;

  let daysWithActivity = 0;
  let agentTypesUsed = 0;
  let weekdaysUsed = 0;

  for (let i = 0; i < COVERAGE_LOOKBACK_DAYS; i++) {
    const checkDate = new Date(currentDate);
    checkDate.setDate(checkDate.getDate() - i);
    const checkDateStr = checkDate.toISOString().split('T')[0];

    const hasAgentInteractions =
      (activityData.agentInteractions.get(checkDateStr)?.get(member.userId) || 0) > 0;
    const hasCloudAgent =
      (activityData.cloudAgentSessions.get(checkDateStr)?.get(member.userId) || 0) > 0;
    const hasCodeReview = (activityData.codeReviews.get(checkDateStr)?.get(member.userId) || 0) > 0;

    const hasAnyActivity = hasAgentInteractions || hasCloudAgent || hasCodeReview;

    if (hasAnyActivity) {
      daysWithActivity++;
      weekdaysUsed |= 1 << checkDate.getDay();
    }

    if (hasAgentInteractions) agentTypesUsed |= AGENT_TYPE_AGENT;
    if (hasCloudAgent) agentTypesUsed |= AGENT_TYPE_CLOUD;
    if (hasCodeReview) agentTypesUsed |= AGENT_TYPE_REVIEW;
  }

  const weeklyAIUsagePercent = (daysWithActivity / COVERAGE_LOOKBACK_DAYS) * 100;

  const agentTypeCount = countBits(agentTypesUsed);

  const twoAgentAdoptionPercent = agentTypeCount >= MIN_AGENT_TYPES_FOR_TWO_PLUS ? 100 : 0;

  const threeAgentAdoptionPercent = agentTypeCount >= MIN_AGENT_TYPES_FOR_THREE_PLUS ? 100 : 0;

  const weekdayUsageBreadth = (countBits(weekdaysUsed) / DAYS_IN_WEEK) * 100;

  return {
    agentInteractionsPerDay: agentInteractionsForDay,
    cloudAgentSessions: cloudAgentSessionsForDay,
    reviewerAgentRuns: codeReviewsForDay,

    queriesPerHourWorked,
    suggestionsAcceptedPercent,
    multiAgentChains,

    weeklyAIUsagePercent,
    twoAgentAdoptionPercent,
    threeAgentAdoptionPercent,
    weekdayUsageBreadth,
  };
}

export function calculateMetricScore(
  metricsForDay: Map<string, UserMetrics>,
  getUserValue: (metrics: UserMetrics) => number,
  threshold: number,
  pointsPerComponent: number
): number {
  let sum = 0;
  let activeCount = 0;
  for (const userMetrics of metricsForDay.values()) {
    if (!hasActivity(userMetrics)) continue;
    sum += normalizeComponentScore(getUserValue(userMetrics), threshold, pointsPerComponent);
    activeCount++;
  }

  if (activeCount === 0) return 0;
  return sum / activeCount;
}

export function calculateFrequencyScore(metricsForDay: Map<string, UserMetrics>): number {
  return Math.min(
    MAX_FREQUENCY_SCORE,
    calculateMetricScore(
      metricsForDay,
      m => m.agentInteractionsPerDay,
      AI_ADOPTION_THRESHOLDS.frequency.agentInteractionsPerDay,
      FREQUENCY_POINTS_PER_COMPONENT
    ) +
      calculateMetricScore(
        metricsForDay,
        m => m.cloudAgentSessions,
        AI_ADOPTION_THRESHOLDS.frequency.cloudAgentSessions,
        FREQUENCY_POINTS_PER_COMPONENT
      ) +
      calculateMetricScore(
        metricsForDay,
        m => m.reviewerAgentRuns,
        AI_ADOPTION_THRESHOLDS.frequency.reviewerAgentRuns,
        FREQUENCY_POINTS_PER_COMPONENT
      )
  );
}

export function calculateDepthScore(metricsForDay: Map<string, UserMetrics>): number {
  return Math.min(
    MAX_DEPTH_SCORE,
    calculateMetricScore(
      metricsForDay,
      m => m.queriesPerHourWorked,
      AI_ADOPTION_THRESHOLDS.depth.queriesPerHourWorked,
      DEPTH_POINTS_PER_COMPONENT
    ) +
      calculateMetricScore(
        metricsForDay,
        m => m.suggestionsAcceptedPercent,
        AI_ADOPTION_THRESHOLDS.depth.suggestionsAcceptedPercent,
        DEPTH_POINTS_PER_COMPONENT
      ) +
      calculateMetricScore(
        metricsForDay,
        m => m.multiAgentChains,
        AI_ADOPTION_THRESHOLDS.depth.multiAgentChains,
        DEPTH_POINTS_PER_COMPONENT
      )
  );
}

export function calculateCoverageScore(metricsForDay: Map<string, UserMetrics>): number {
  return Math.min(
    MAX_COVERAGE_SCORE,
    calculateMetricScore(
      metricsForDay,
      m => m.weeklyAIUsagePercent,
      AI_ADOPTION_THRESHOLDS.coverage.weeklyAIUsagePercent,
      COVERAGE_POINTS_PER_COMPONENT
    ) +
      calculateMetricScore(
        metricsForDay,
        m => m.twoAgentAdoptionPercent,
        AI_ADOPTION_THRESHOLDS.coverage.twoAgentAdoptionPercent,
        COVERAGE_POINTS_PER_COMPONENT
      ) +
      calculateMetricScore(
        metricsForDay,
        m => m.threeAgentAdoptionPercent,
        AI_ADOPTION_THRESHOLDS.coverage.threeAgentAdoptionPercent,
        COVERAGE_POINTS_PER_COMPONENT
      ) +
      calculateMetricScore(
        metricsForDay,
        m => m.weekdayUsageBreadth,
        AI_ADOPTION_THRESHOLDS.coverage.weekdayUsageBreadth,
        COVERAGE_POINTS_PER_COMPONENT
      )
  );
}

/** A day's scores, or nulls when no member was active that day. */
export type AdoptionTimeseriesPoint = {
  datetime: string;
  frequency: number | null;
  depth: number | null;
  coverage: number | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;

const AGENT_TYPE_AGENT = 1;
const AGENT_TYPE_CLOUD = 2;
const AGENT_TYPE_REVIEW = 4;

function countBits(mask: number): number {
  let count = 0;
  while (mask !== 0) {
    count += mask & 1;
    mask >>>= 1;
  }
  return count;
}

type ScoredPoint = { frequency: number; depth: number; coverage: number };

export type UserScore = ScoredPoint & { total: number };

type LookbackDayMaps = {
  agent: Map<string, number> | undefined;
  cloud: Map<string, number> | undefined;
  review: Map<string, number> | undefined;
  weekdayBit: number;
};

function roundScore(value: number): number {
  return Math.round(value * SCORE_ROUNDING_MULTIPLIER) / SCORE_ROUNDING_MULTIPLIER;
}

function calculateUserMetricsFromLookback(
  userId: string,
  lookback: LookbackDayMaps[]
): UserMetrics {
  const today = lookback[0];
  const agentInteractionsForDay = today.agent?.get(userId) || 0;
  const cloudAgentSessionsForDay = today.cloud?.get(userId) || 0;
  const codeReviewsForDay = today.review?.get(userId) || 0;

  const queriesPerHourWorked = agentInteractionsForDay / STANDARD_WORKDAY_HOURS;
  const suggestionsAcceptedPercent = MOCK_SUGGESTIONS_ACCEPTED_PERCENT;
  const multiAgentChains =
    agentInteractionsForDay > 0 && cloudAgentSessionsForDay > 0 && codeReviewsForDay > 0
      ? Math.min(agentInteractionsForDay, cloudAgentSessionsForDay, codeReviewsForDay)
      : 0;

  let daysWithActivity = 0;
  let agentTypesUsed = 0;
  let weekdaysUsed = 0;

  for (let i = 0; i < lookback.length; i++) {
    const day = lookback[i];
    const hasAgentInteractions = (day.agent?.get(userId) || 0) > 0;
    const hasCloudAgent = (day.cloud?.get(userId) || 0) > 0;
    const hasCodeReview = (day.review?.get(userId) || 0) > 0;

    if (hasAgentInteractions || hasCloudAgent || hasCodeReview) {
      daysWithActivity++;
      weekdaysUsed |= day.weekdayBit;
    }

    if (hasAgentInteractions) agentTypesUsed |= AGENT_TYPE_AGENT;
    if (hasCloudAgent) agentTypesUsed |= AGENT_TYPE_CLOUD;
    if (hasCodeReview) agentTypesUsed |= AGENT_TYPE_REVIEW;
  }

  const agentTypeCount = countBits(agentTypesUsed);

  return {
    agentInteractionsPerDay: agentInteractionsForDay,
    cloudAgentSessions: cloudAgentSessionsForDay,
    reviewerAgentRuns: codeReviewsForDay,

    queriesPerHourWorked,
    suggestionsAcceptedPercent,
    multiAgentChains,

    weeklyAIUsagePercent: (daysWithActivity / COVERAGE_LOOKBACK_DAYS) * 100,
    twoAgentAdoptionPercent: agentTypeCount >= MIN_AGENT_TYPES_FOR_TWO_PLUS ? 100 : 0,
    threeAgentAdoptionPercent: agentTypeCount >= MIN_AGENT_TYPES_FOR_THREE_PLUS ? 100 : 0,
    weekdayUsageBreadth: (countBits(weekdaysUsed) / DAYS_IN_WEEK) * 100,
  };
}

function calculateDayScores(metricsForDay: Map<string, UserMetrics>): ScoredPoint {
  let activeCount = 0;
  let agentInteractionsSum = 0;
  let cloudAgentSessionsSum = 0;
  let reviewerAgentRunsSum = 0;
  let queriesPerHourSum = 0;
  let suggestionsAcceptedSum = 0;
  let multiAgentChainsSum = 0;
  let weeklyAIUsageSum = 0;
  let twoAgentAdoptionSum = 0;
  let threeAgentAdoptionSum = 0;
  let weekdayUsageBreadthSum = 0;

  for (const metrics of metricsForDay.values()) {
    if (!hasActivity(metrics)) continue;
    activeCount++;

    agentInteractionsSum += normalizeComponentScore(
      metrics.agentInteractionsPerDay,
      AI_ADOPTION_THRESHOLDS.frequency.agentInteractionsPerDay,
      FREQUENCY_POINTS_PER_COMPONENT
    );
    cloudAgentSessionsSum += normalizeComponentScore(
      metrics.cloudAgentSessions,
      AI_ADOPTION_THRESHOLDS.frequency.cloudAgentSessions,
      FREQUENCY_POINTS_PER_COMPONENT
    );
    reviewerAgentRunsSum += normalizeComponentScore(
      metrics.reviewerAgentRuns,
      AI_ADOPTION_THRESHOLDS.frequency.reviewerAgentRuns,
      FREQUENCY_POINTS_PER_COMPONENT
    );

    queriesPerHourSum += normalizeComponentScore(
      metrics.queriesPerHourWorked,
      AI_ADOPTION_THRESHOLDS.depth.queriesPerHourWorked,
      DEPTH_POINTS_PER_COMPONENT
    );
    suggestionsAcceptedSum += normalizeComponentScore(
      metrics.suggestionsAcceptedPercent,
      AI_ADOPTION_THRESHOLDS.depth.suggestionsAcceptedPercent,
      DEPTH_POINTS_PER_COMPONENT
    );
    multiAgentChainsSum += normalizeComponentScore(
      metrics.multiAgentChains,
      AI_ADOPTION_THRESHOLDS.depth.multiAgentChains,
      DEPTH_POINTS_PER_COMPONENT
    );

    weeklyAIUsageSum += normalizeComponentScore(
      metrics.weeklyAIUsagePercent,
      AI_ADOPTION_THRESHOLDS.coverage.weeklyAIUsagePercent,
      COVERAGE_POINTS_PER_COMPONENT
    );
    twoAgentAdoptionSum += normalizeComponentScore(
      metrics.twoAgentAdoptionPercent,
      AI_ADOPTION_THRESHOLDS.coverage.twoAgentAdoptionPercent,
      COVERAGE_POINTS_PER_COMPONENT
    );
    threeAgentAdoptionSum += normalizeComponentScore(
      metrics.threeAgentAdoptionPercent,
      AI_ADOPTION_THRESHOLDS.coverage.threeAgentAdoptionPercent,
      COVERAGE_POINTS_PER_COMPONENT
    );
    weekdayUsageBreadthSum += normalizeComponentScore(
      metrics.weekdayUsageBreadth,
      AI_ADOPTION_THRESHOLDS.coverage.weekdayUsageBreadth,
      COVERAGE_POINTS_PER_COMPONENT
    );
  }

  if (activeCount === 0) {
    return { frequency: 0, depth: 0, coverage: 0 };
  }

  return {
    frequency: Math.min(
      MAX_FREQUENCY_SCORE,
      agentInteractionsSum / activeCount +
        cloudAgentSessionsSum / activeCount +
        reviewerAgentRunsSum / activeCount
    ),
    depth: Math.min(
      MAX_DEPTH_SCORE,
      queriesPerHourSum / activeCount +
        suggestionsAcceptedSum / activeCount +
        multiAgentChainsSum / activeCount
    ),
    coverage: Math.min(
      MAX_COVERAGE_SCORE,
      weeklyAIUsageSum / activeCount +
        twoAgentAdoptionSum / activeCount +
        threeAgentAdoptionSum / activeCount +
        weekdayUsageBreadthSum / activeCount
    ),
  };
}

function calculateSingleUserDayScores(metrics: UserMetrics): ScoredPoint {
  const frequency = Math.min(
    MAX_FREQUENCY_SCORE,
    normalizeComponentScore(
      metrics.agentInteractionsPerDay,
      AI_ADOPTION_THRESHOLDS.frequency.agentInteractionsPerDay,
      FREQUENCY_POINTS_PER_COMPONENT
    ) +
      normalizeComponentScore(
        metrics.cloudAgentSessions,
        AI_ADOPTION_THRESHOLDS.frequency.cloudAgentSessions,
        FREQUENCY_POINTS_PER_COMPONENT
      ) +
      normalizeComponentScore(
        metrics.reviewerAgentRuns,
        AI_ADOPTION_THRESHOLDS.frequency.reviewerAgentRuns,
        FREQUENCY_POINTS_PER_COMPONENT
      )
  );

  const depth = Math.min(
    MAX_DEPTH_SCORE,
    normalizeComponentScore(
      metrics.queriesPerHourWorked,
      AI_ADOPTION_THRESHOLDS.depth.queriesPerHourWorked,
      DEPTH_POINTS_PER_COMPONENT
    ) +
      normalizeComponentScore(
        metrics.suggestionsAcceptedPercent,
        AI_ADOPTION_THRESHOLDS.depth.suggestionsAcceptedPercent,
        DEPTH_POINTS_PER_COMPONENT
      ) +
      normalizeComponentScore(
        metrics.multiAgentChains,
        AI_ADOPTION_THRESHOLDS.depth.multiAgentChains,
        DEPTH_POINTS_PER_COMPONENT
      )
  );

  const coverage = Math.min(
    MAX_COVERAGE_SCORE,
    normalizeComponentScore(
      metrics.weeklyAIUsagePercent,
      AI_ADOPTION_THRESHOLDS.coverage.weeklyAIUsagePercent,
      COVERAGE_POINTS_PER_COMPONENT
    ) +
      normalizeComponentScore(
        metrics.twoAgentAdoptionPercent,
        AI_ADOPTION_THRESHOLDS.coverage.twoAgentAdoptionPercent,
        COVERAGE_POINTS_PER_COMPONENT
      ) +
      normalizeComponentScore(
        metrics.threeAgentAdoptionPercent,
        AI_ADOPTION_THRESHOLDS.coverage.threeAgentAdoptionPercent,
        COVERAGE_POINTS_PER_COMPONENT
      ) +
      normalizeComponentScore(
        metrics.weekdayUsageBreadth,
        AI_ADOPTION_THRESHOLDS.coverage.weekdayUsageBreadth,
        COVERAGE_POINTS_PER_COMPONENT
      )
  );

  return { frequency, depth, coverage };
}

type UserScoreAccumulator = {
  frequencySum: number;
  depthSum: number;
  coverageSum: number;
  daysWithActivity: number;
};

function emptyUserScoreAccumulator(): UserScoreAccumulator {
  return { frequencySum: 0, depthSum: 0, coverageSum: 0, daysWithActivity: 0 };
}

function accumulateUserScore(accumulator: UserScoreAccumulator, metrics: UserMetrics): void {
  if (!hasActivity(metrics)) return;
  const day = calculateSingleUserDayScores(metrics);
  accumulator.frequencySum += day.frequency;
  accumulator.depthSum += day.depth;
  accumulator.coverageSum += day.coverage;
  accumulator.daysWithActivity++;
}

function finalizeUserScore(accumulator: UserScoreAccumulator): UserScore {
  if (accumulator.daysWithActivity === 0) {
    return { frequency: 0, depth: 0, coverage: 0, total: 0 };
  }

  const avgFrequency = accumulator.frequencySum / accumulator.daysWithActivity;
  const avgDepth = accumulator.depthSum / accumulator.daysWithActivity;
  const avgCoverage = accumulator.coverageSum / accumulator.daysWithActivity;

  return {
    frequency: roundScore(avgFrequency),
    depth: roundScore(avgDepth),
    coverage: roundScore(avgCoverage),
    total: roundScore(avgFrequency + avgDepth + avgCoverage),
  };
}

/**
 * One point per day, a day apart from `startDate`, for each UTC day that starts
 * before the exclusive `endDate`: a range ending at midnight does not add the
 * next day, and a range ending later in a day keeps that day.
 */
export function generateDailyTimeseries(
  startDate: string,
  endDate: string,
  members: MemberInfo[],
  activityData: DailyActivityData
): {
  timeseries: AdoptionTimeseriesPoint[];
  userMetricsByDate: Map<string, Map<string, UserMetrics>>;
} {
  const userMetricsByDate = new Map<string, Map<string, UserMetrics>>();
  const start = new Date(startDate);
  const end = new Date(endDate);
  const timeseries: AdoptionTimeseriesPoint[] = [];
  const currentDate = new Date(start);
  const memberIds = new Set(members.map(member => member.userId));

  while (Math.floor(currentDate.getTime() / DAY_MS) * DAY_MS < end.getTime()) {
    const timestamp = currentDate.toISOString();
    const dateStr = timestamp.slice(0, 10);

    const todayAgent = activityData.agentInteractions.get(dateStr);
    const todayCloud = activityData.cloudAgentSessions.get(dateStr);
    const todayReview = activityData.codeReviews.get(dateStr);

    const activeUserIds: string[] = [];
    const seenUserIds = new Set<string>();
    const collectActiveUsers = (map: Map<string, number> | undefined) => {
      if (!map) return;
      for (const [userId, count] of map) {
        if (count > 0 && memberIds.has(userId) && !seenUserIds.has(userId)) {
          seenUserIds.add(userId);
          activeUserIds.push(userId);
        }
      }
    };
    collectActiveUsers(todayAgent);
    collectActiveUsers(todayCloud);
    collectActiveUsers(todayReview);

    const metricsForDay = new Map<string, UserMetrics>();
    userMetricsByDate.set(dateStr, metricsForDay);

    if (activeUserIds.length === 0) {
      timeseries.push({ datetime: timestamp, frequency: null, depth: null, coverage: null });
      currentDate.setDate(currentDate.getDate() + 1);
      continue;
    }

    const lookback: LookbackDayMaps[] = [
      {
        agent: todayAgent,
        cloud: todayCloud,
        review: todayReview,
        weekdayBit: 1 << currentDate.getDay(),
      },
    ];
    const checkDate = new Date(currentDate);
    for (let i = 1; i < COVERAGE_LOOKBACK_DAYS; i++) {
      checkDate.setDate(checkDate.getDate() - 1);
      const checkDateStr = checkDate.toISOString().slice(0, 10);
      lookback.push({
        agent: activityData.agentInteractions.get(checkDateStr),
        cloud: activityData.cloudAgentSessions.get(checkDateStr),
        review: activityData.codeReviews.get(checkDateStr),
        weekdayBit: 1 << checkDate.getDay(),
      });
    }

    for (const userId of activeUserIds) {
      metricsForDay.set(userId, calculateUserMetricsFromLookback(userId, lookback));
    }

    const { frequency, depth, coverage } = calculateDayScores(metricsForDay);
    timeseries.push({
      datetime: timestamp,
      frequency: roundScore(frequency),
      depth: roundScore(depth),
      coverage: roundScore(coverage),
    });

    currentDate.setDate(currentDate.getDate() + 1);
  }

  return { timeseries, userMetricsByDate };
}

/**
 * Computes the daily timeseries and every member's score in a single pass over
 * days and active members, without materializing per-day metrics maps.
 */
export function generateDailyTimeseriesAndUserScores(
  startDate: string,
  endDate: string,
  members: MemberInfo[],
  activityData: DailyActivityData
): {
  timeseries: AdoptionTimeseriesPoint[];
  userScores: UserScore[];
} {
  const start = new Date(startDate);
  const end = new Date(endDate);
  const timeseries: AdoptionTimeseriesPoint[] = [];
  const currentDate = new Date(start);
  const memberIds = new Set(members.map(member => member.userId));
  const accumulators = new Map<string, UserScoreAccumulator>();
  const getAccumulator = (userId: string): UserScoreAccumulator => {
    let accumulator = accumulators.get(userId);
    if (!accumulator) {
      accumulator = emptyUserScoreAccumulator();
      accumulators.set(userId, accumulator);
    }
    return accumulator;
  };

  while (Math.floor(currentDate.getTime() / DAY_MS) * DAY_MS < end.getTime()) {
    const timestamp = currentDate.toISOString();
    const dateStr = timestamp.slice(0, 10);

    const todayAgent = activityData.agentInteractions.get(dateStr);
    const todayCloud = activityData.cloudAgentSessions.get(dateStr);
    const todayReview = activityData.codeReviews.get(dateStr);

    const activeUserIds: string[] = [];
    const seenUserIds = new Set<string>();
    const collectActiveUsers = (map: Map<string, number> | undefined) => {
      if (!map) return;
      for (const [userId, count] of map) {
        if (count > 0 && memberIds.has(userId) && !seenUserIds.has(userId)) {
          seenUserIds.add(userId);
          activeUserIds.push(userId);
        }
      }
    };
    collectActiveUsers(todayAgent);
    collectActiveUsers(todayCloud);
    collectActiveUsers(todayReview);

    if (activeUserIds.length === 0) {
      timeseries.push({ datetime: timestamp, frequency: null, depth: null, coverage: null });
      currentDate.setDate(currentDate.getDate() + 1);
      continue;
    }

    const lookback: LookbackDayMaps[] = [
      {
        agent: todayAgent,
        cloud: todayCloud,
        review: todayReview,
        weekdayBit: 1 << currentDate.getDay(),
      },
    ];
    const checkDate = new Date(currentDate);
    for (let i = 1; i < COVERAGE_LOOKBACK_DAYS; i++) {
      checkDate.setDate(checkDate.getDate() - 1);
      const checkDateStr = checkDate.toISOString().slice(0, 10);
      lookback.push({
        agent: activityData.agentInteractions.get(checkDateStr),
        cloud: activityData.cloudAgentSessions.get(checkDateStr),
        review: activityData.codeReviews.get(checkDateStr),
        weekdayBit: 1 << checkDate.getDay(),
      });
    }

    const today = lookback[0];
    let activeCount = 0;
    let agentInteractionsSum = 0;
    let cloudAgentSessionsSum = 0;
    let reviewerAgentRunsSum = 0;
    let queriesPerHourSum = 0;
    let suggestionsAcceptedSum = 0;
    let multiAgentChainsSum = 0;
    let weeklyAIUsageSum = 0;
    let twoAgentAdoptionSum = 0;
    let threeAgentAdoptionSum = 0;
    let weekdayUsageBreadthSum = 0;

    for (const userId of activeUserIds) {
      const agentInteractionsForDay = today.agent?.get(userId) || 0;
      const cloudAgentSessionsForDay = today.cloud?.get(userId) || 0;
      const codeReviewsForDay = today.review?.get(userId) || 0;

      if (agentInteractionsForDay <= 0 && cloudAgentSessionsForDay <= 0 && codeReviewsForDay <= 0) {
        continue;
      }

      const queriesPerHourWorked = agentInteractionsForDay / STANDARD_WORKDAY_HOURS;
      const suggestionsAcceptedPercent = MOCK_SUGGESTIONS_ACCEPTED_PERCENT;
      const multiAgentChains =
        agentInteractionsForDay > 0 && cloudAgentSessionsForDay > 0 && codeReviewsForDay > 0
          ? Math.min(agentInteractionsForDay, cloudAgentSessionsForDay, codeReviewsForDay)
          : 0;

      let daysWithActivity = 0;
      let agentTypesUsed = 0;
      let weekdaysUsed = 0;

      for (let i = 0; i < lookback.length; i++) {
        const day = lookback[i];
        const hasAgentInteractions = (day.agent?.get(userId) || 0) > 0;
        const hasCloudAgent = (day.cloud?.get(userId) || 0) > 0;
        const hasCodeReview = (day.review?.get(userId) || 0) > 0;

        if (hasAgentInteractions || hasCloudAgent || hasCodeReview) {
          daysWithActivity++;
          weekdaysUsed |= day.weekdayBit;
        }

        if (hasAgentInteractions) agentTypesUsed |= AGENT_TYPE_AGENT;
        if (hasCloudAgent) agentTypesUsed |= AGENT_TYPE_CLOUD;
        if (hasCodeReview) agentTypesUsed |= AGENT_TYPE_REVIEW;
      }

      const agentTypeCount = countBits(agentTypesUsed);
      const weeklyAIUsagePercent = (daysWithActivity / COVERAGE_LOOKBACK_DAYS) * 100;
      const twoAgentAdoptionPercent = agentTypeCount >= MIN_AGENT_TYPES_FOR_TWO_PLUS ? 100 : 0;
      const threeAgentAdoptionPercent = agentTypeCount >= MIN_AGENT_TYPES_FOR_THREE_PLUS ? 100 : 0;
      const weekdayUsageBreadth = (countBits(weekdaysUsed) / DAYS_IN_WEEK) * 100;

      const agentInteractionsScore = normalizeComponentScore(
        agentInteractionsForDay,
        AI_ADOPTION_THRESHOLDS.frequency.agentInteractionsPerDay,
        FREQUENCY_POINTS_PER_COMPONENT
      );
      const cloudAgentSessionsScore = normalizeComponentScore(
        cloudAgentSessionsForDay,
        AI_ADOPTION_THRESHOLDS.frequency.cloudAgentSessions,
        FREQUENCY_POINTS_PER_COMPONENT
      );
      const reviewerAgentRunsScore = normalizeComponentScore(
        codeReviewsForDay,
        AI_ADOPTION_THRESHOLDS.frequency.reviewerAgentRuns,
        FREQUENCY_POINTS_PER_COMPONENT
      );
      const queriesPerHourScore = normalizeComponentScore(
        queriesPerHourWorked,
        AI_ADOPTION_THRESHOLDS.depth.queriesPerHourWorked,
        DEPTH_POINTS_PER_COMPONENT
      );
      const suggestionsAcceptedScore = normalizeComponentScore(
        suggestionsAcceptedPercent,
        AI_ADOPTION_THRESHOLDS.depth.suggestionsAcceptedPercent,
        DEPTH_POINTS_PER_COMPONENT
      );
      const multiAgentChainsScore = normalizeComponentScore(
        multiAgentChains,
        AI_ADOPTION_THRESHOLDS.depth.multiAgentChains,
        DEPTH_POINTS_PER_COMPONENT
      );
      const weeklyAIUsageScore = normalizeComponentScore(
        weeklyAIUsagePercent,
        AI_ADOPTION_THRESHOLDS.coverage.weeklyAIUsagePercent,
        COVERAGE_POINTS_PER_COMPONENT
      );
      const twoAgentAdoptionScore = normalizeComponentScore(
        twoAgentAdoptionPercent,
        AI_ADOPTION_THRESHOLDS.coverage.twoAgentAdoptionPercent,
        COVERAGE_POINTS_PER_COMPONENT
      );
      const threeAgentAdoptionScore = normalizeComponentScore(
        threeAgentAdoptionPercent,
        AI_ADOPTION_THRESHOLDS.coverage.threeAgentAdoptionPercent,
        COVERAGE_POINTS_PER_COMPONENT
      );
      const weekdayUsageBreadthScore = normalizeComponentScore(
        weekdayUsageBreadth,
        AI_ADOPTION_THRESHOLDS.coverage.weekdayUsageBreadth,
        COVERAGE_POINTS_PER_COMPONENT
      );

      activeCount++;
      agentInteractionsSum += agentInteractionsScore;
      cloudAgentSessionsSum += cloudAgentSessionsScore;
      reviewerAgentRunsSum += reviewerAgentRunsScore;
      queriesPerHourSum += queriesPerHourScore;
      suggestionsAcceptedSum += suggestionsAcceptedScore;
      multiAgentChainsSum += multiAgentChainsScore;
      weeklyAIUsageSum += weeklyAIUsageScore;
      twoAgentAdoptionSum += twoAgentAdoptionScore;
      threeAgentAdoptionSum += threeAgentAdoptionScore;
      weekdayUsageBreadthSum += weekdayUsageBreadthScore;

      const accumulator = getAccumulator(userId);
      accumulator.frequencySum += Math.min(
        MAX_FREQUENCY_SCORE,
        agentInteractionsScore + cloudAgentSessionsScore + reviewerAgentRunsScore
      );
      accumulator.depthSum += Math.min(
        MAX_DEPTH_SCORE,
        queriesPerHourScore + suggestionsAcceptedScore + multiAgentChainsScore
      );
      accumulator.coverageSum += Math.min(
        MAX_COVERAGE_SCORE,
        weeklyAIUsageScore +
          twoAgentAdoptionScore +
          threeAgentAdoptionScore +
          weekdayUsageBreadthScore
      );
      accumulator.daysWithActivity++;
    }

    if (activeCount === 0) {
      timeseries.push({ datetime: timestamp, frequency: 0, depth: 0, coverage: 0 });
    } else {
      const frequency = Math.min(
        MAX_FREQUENCY_SCORE,
        agentInteractionsSum / activeCount +
          cloudAgentSessionsSum / activeCount +
          reviewerAgentRunsSum / activeCount
      );
      const depth = Math.min(
        MAX_DEPTH_SCORE,
        queriesPerHourSum / activeCount +
          suggestionsAcceptedSum / activeCount +
          multiAgentChainsSum / activeCount
      );
      const coverage = Math.min(
        MAX_COVERAGE_SCORE,
        weeklyAIUsageSum / activeCount +
          twoAgentAdoptionSum / activeCount +
          threeAgentAdoptionSum / activeCount +
          weekdayUsageBreadthSum / activeCount
      );
      timeseries.push({
        datetime: timestamp,
        frequency: roundScore(frequency),
        depth: roundScore(depth),
        coverage: roundScore(coverage),
      });
    }

    currentDate.setDate(currentDate.getDate() + 1);
  }

  const userScores = members.map(member =>
    finalizeUserScore(accumulators.get(member.userId) ?? emptyUserScoreAccumulator())
  );

  return { timeseries, userScores };
}

export function calculateUserScore(
  userId: string,
  userMetricsByDate: Map<string, Map<string, UserMetrics>>
): UserScore {
  const accumulator = emptyUserScoreAccumulator();
  userMetricsByDate.forEach(metricsForDay => {
    const metrics = metricsForDay.get(userId);
    if (metrics) accumulateUserScore(accumulator, metrics);
  });
  return finalizeUserScore(accumulator);
}

/** Computes every user's score in one pass over the per-day metrics. */
export function calculateUserScores(
  userIds: string[],
  userMetricsByDate: Map<string, Map<string, UserMetrics>>
): UserScore[] {
  const accumulators = new Map<string, UserScoreAccumulator>();
  for (const userId of userIds) {
    accumulators.set(userId, emptyUserScoreAccumulator());
  }

  userMetricsByDate.forEach(metricsForDay => {
    metricsForDay.forEach((metrics, userId) => {
      const accumulator = accumulators.get(userId);
      if (accumulator) accumulateUserScore(accumulator, metrics);
    });
  });

  return userIds.map(userId =>
    finalizeUserScore(accumulators.get(userId) ?? emptyUserScoreAccumulator())
  );
}

function isScored(point: {
  frequency: number | null;
  depth: number | null;
  coverage: number | null;
}): point is ScoredPoint {
  return point.frequency !== null && point.depth !== null && point.coverage !== null;
}

/** Compares the first and last days with activity; days without any are skipped. */
export function calculateWeeklyTrends(
  data: Array<{ frequency: number | null; depth: number | null; coverage: number | null }>
) {
  const scored = data.filter(isScored);
  if (scored.length < MIN_DATA_POINTS_FOR_TRENDS) return null;

  const firstDay = scored[0];
  const lastDay = scored[scored.length - 1];

  const calculateChange = (current: number, previous: number) => {
    if (previous === 0) return current > 0 ? 100 : 0;
    return ((current - previous) / previous) * 100;
  };

  const getTrend = (change: number): 'up' | 'down' | 'neutral' => {
    if (Math.abs(change) < TREND_NEUTRAL_THRESHOLD_PERCENT) return 'neutral';
    return change > 0 ? 'up' : 'down';
  };

  const firstTotal = firstDay.frequency + firstDay.depth + firstDay.coverage;
  const lastTotal = lastDay.frequency + lastDay.depth + lastDay.coverage;

  const frequencyChange = calculateChange(lastDay.frequency, firstDay.frequency);
  const depthChange = calculateChange(lastDay.depth, firstDay.depth);
  const coverageChange = calculateChange(lastDay.coverage, firstDay.coverage);
  const totalChange = calculateChange(lastTotal, firstTotal);

  return {
    frequency: {
      change: frequencyChange,
      trend: getTrend(frequencyChange),
    },
    depth: {
      change: depthChange,
      trend: getTrend(depthChange),
    },
    coverage: {
      change: coverageChange,
      trend: getTrend(coverageChange),
    },
    total: {
      change: totalChange,
      trend: getTrend(totalChange),
    },
  };
}
