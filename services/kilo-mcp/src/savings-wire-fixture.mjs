// Synthetic only. Thirty days beginning off midnight touch 31 UTC dates.
export function savingsFixture({ version = 'v1', unavailable = false } = {}) {
  const start = Date.parse('2026-11-01T01:00:00.000Z');
  const end = start + 30 * 86400000;
  const daily = [
    {
      day: null,
      at: new Date(start).toISOString(),
      actualAnswerCost: unavailable ? null : 0,
      estimatedAnswerCost: unavailable ? null : 0,
      matchedAnswerCount: unavailable ? null : 0,
      builtHourCount: 0,
      partial: false,
    },
  ];
  for (let i = 0; i < 31; i++) {
    const day = Date.parse('2026-11-01T00:00:00.000Z') + i * 86400000;
    daily.push({
      day: new Date(day).toISOString().slice(0, 10),
      at: new Date(Math.min(day + 86400000, end)).toISOString(),
      actualAnswerCost: unavailable ? null : 170000,
      estimatedAnswerCost: unavailable ? null : 140000,
      matchedAnswerCount: unavailable ? null : 1,
      builtHourCount: i === 1 ? 0 : i === 0 ? 23 : i === 30 ? 1 : 24,
      partial: i === 1,
    });
  }
  // Make the uncovered day carry forward, rather than count a fictional answer.
  if (!unavailable)
    for (const key of ['actualAnswerCost', 'estimatedAnswerCost', 'matchedAnswerCount'])
      daily[2][key] = daily[1][key];
  return {
    router: 'efficient',
    dataAvailableSince: '2026-11-01T02:00:00.000Z',
    usageWindow: { startDate: '2026-11-01T02:00:00.000Z', endDate: new Date(end).toISOString() },
    answerSpendMicrodollars: 170000,
    classifierChargesMicrodollars: 20000,
    unlabelledClassifierChargesMicrodollars: 20000,
    totalAutoSpendMicrodollars: 190000,
    notEstimatedCostMicrodollars: unavailable ? 170000 : 0,
    unattributedAnswerCostMicrodollars: 0,
    unattributedClassifierChargesMicrodollars: 0,
    baselines: [
      {
        kind: 'kilo-wide',
        benchmarkVersion: version,
        minimumBenchmarkAccuracy: 0.95,
        totals: {
          actualAnswerCost: unavailable ? null : 170000,
          estimatedAnswerCost: unavailable ? null : 140000,
          estimatedSavings: unavailable ? null : -30000,
        },
        coverage: {
          totalAnswerCount: 1,
          matchedAnswerCount: unavailable ? 0 : 1,
          builtHourCount: 696,
          expectedHourCount: 720,
        },
        daily,
      },
    ],
    baselineUnavailableReason: unavailable ? 'benchmark' : null,
  };
}
export function emptyFixture() {
  return {
    router: 'efficient',
    dataAvailableSince: null,
    usageWindow: null,
    answerSpendMicrodollars: 0,
    classifierChargesMicrodollars: 0,
    unlabelledClassifierChargesMicrodollars: 0,
    totalAutoSpendMicrodollars: 0,
    notEstimatedCostMicrodollars: 0,
    unattributedAnswerCostMicrodollars: 0,
    unattributedClassifierChargesMicrodollars: 0,
    baselines: [],
    baselineUnavailableReason: null,
  };
}

// Bounded samples, not a claim that the production schema bounds these strings.
export function boundedVariants() {
  const unicodeEscapes = savingsFixture({ version: 'v-é-😀-"-\\-\n'.repeat(64) });
  const nullWindow = savingsFixture({ unavailable: true });
  nullWindow.dataAvailableSince = null;
  nullWindow.usageWindow = null;
  nullWindow.baselines[0].coverage.builtHourCount = 0;
  Object.assign(nullWindow.baselines[0].daily[0], {
    actualAnswerCost: 0,
    estimatedAnswerCost: 0,
    matchedAnswerCount: 0,
  });
  for (const point of nullWindow.baselines[0].daily) {
    point.builtHourCount = 0;
    point.partial = point.day !== null;
  }
  return { unicodeEscapes, nullWindow, clippedWindow: savingsFixture(), empty: emptyFixture() };
}
// Pad a supported scalar string to make the exact serialized data length requested.
export function fixtureAtBytes(target) {
  const data = savingsFixture({ version: '' });
  const overhead = Buffer.byteLength(JSON.stringify(data), 'utf8');
  if (target < overhead) throw new RangeError('target below fixture overhead');
  data.baselines[0].benchmarkVersion = 'x'.repeat(target - overhead);
  if (Buffer.byteLength(JSON.stringify(data), 'utf8') !== target)
    throw new Error('bad fixture size');
  return data;
}
