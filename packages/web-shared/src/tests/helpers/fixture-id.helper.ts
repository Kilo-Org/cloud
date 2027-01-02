const FIXTURE_ID_COUNTER = Symbol.for('kilocode.test.fixtureIdCounter');

type FixtureIdStore = {
  [key: symbol]: number | undefined;
};

export function nextFixtureId(prefix: string): string {
  const store = globalThis as unknown as FixtureIdStore;
  const next = (store[FIXTURE_ID_COUNTER] ?? 0) + 1;
  store[FIXTURE_ID_COUNTER] = next;
  const workerId = process.env.JEST_WORKER_ID ?? '0';
  return `${prefix}-${workerId}-${next}`;
}
