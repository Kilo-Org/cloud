export type ContributorLeaderboardPartitionRow = {
  enrolledTier: string | null;
  enrolledAt: string | null;
  contributions90d: number;
};

export function isEnrolledContributorRow(row: ContributorLeaderboardPartitionRow): boolean {
  return row.enrolledTier !== null || row.enrolledAt !== null;
}

export function isReviewQueueContributorRow(row: ContributorLeaderboardPartitionRow): boolean {
  return row.enrolledTier === null && row.enrolledAt === null && row.contributions90d > 0;
}

export function partitionContributorLeaderboard<T extends ContributorLeaderboardPartitionRow>(
  rows: readonly T[]
): { enrolled: T[]; reviewQueue: T[] } {
  const enrolled: T[] = [];
  const reviewQueue: T[] = [];

  for (const row of rows) {
    if (isEnrolledContributorRow(row)) {
      enrolled.push(row);
    } else if (isReviewQueueContributorRow(row)) {
      reviewQueue.push(row);
    }
  }

  return { enrolled, reviewQueue };
}
