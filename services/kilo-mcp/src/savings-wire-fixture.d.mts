type UsageWindow = { startDate: string; endDate: string } | null;
type SavingsFixture = { usageWindow: UsageWindow };

export function savingsFixture(options?: {
  version?: string;
  unavailable?: boolean;
}): SavingsFixture;
export function emptyFixture(): SavingsFixture;
export function boundedVariants(): {
  unicodeEscapes: SavingsFixture;
  nullWindow: SavingsFixture;
  clippedWindow: SavingsFixture;
  empty: SavingsFixture;
};
export function fixtureAtBytes(target: number): SavingsFixture;
