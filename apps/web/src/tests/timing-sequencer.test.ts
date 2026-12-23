type TestEntry = { path: string };
type ShardOptions = { shardIndex: number; shardCount: number };

type SequencerModule = (new (options: unknown) => {
  shard: (tests: TestEntry[], options: ShardOptions) => TestEntry[];
}) & {
  shardTests: (tests: TestEntry[], options: ShardOptions) => TestEntry[];
  testWeight: (testPath: string) => number;
};

const sequencerModule = jest.requireActual<SequencerModule>('./setup/timing-sequencer.cjs');

const testFiles = [
  'apps/web/src/lib/utils.test.ts',
  'apps/web/src/lib/format.test.ts',
  'apps/web/src/lib/date.test.ts',
  'apps/web/src/lib/url.test.ts',
  'apps/web/src/lib/strings.test.ts',
  'apps/web/src/routers/user-router.test.ts',
  'apps/web/src/routers/credits-router.test.ts',
  'apps/web/src/routers/organizations/organization-router.test.ts',
  'apps/web/src/app/api/stripe/webhook/route.test.ts',
  'apps/web/src/app/api/admin/users/route.test.ts',
  'apps/web/src/app/api/cron/cleanup/route.test.ts',
  'apps/web/src/integration/auth.integration.test.ts',
  'apps/web/src/integration/billing.integration.test.ts',
  'packages/web-shared/src/lib/drizzle.test.ts',
  'packages/web-shared/src/lib/error.test.ts',
  'apps/ai-gateway/src/route.test.mjs',
];

function sampleTests(): TestEntry[] {
  return testFiles.map(file => ({ path: `/repo/${file}` }));
}

describe('timing-sequencer', () => {
  it.each([1, 2, 3, 6])(
    'places every test file in exactly one shard across %i shards',
    shardCount => {
      const tests = sampleTests();
      const seen = new Map<string, number>();
      for (let shardIndex = 1; shardIndex <= shardCount; shardIndex++) {
        for (const test of sequencerModule.shardTests(tests, { shardIndex, shardCount })) {
          expect(seen.has(test.path)).toBe(false);
          seen.set(test.path, shardIndex);
        }
      }
      expect(seen.size).toBe(tests.length);
      expect([...seen.keys()].sort()).toEqual(tests.map(test => test.path).sort());
    }
  );

  it('partitions independently of input order', () => {
    const tests = sampleTests();
    const partition = (input: TestEntry[]) => {
      const mapping = new Map<string, number>();
      for (let shardIndex = 1; shardIndex <= 6; shardIndex++) {
        for (const test of sequencerModule.shardTests(input, {
          shardIndex,
          shardCount: 6,
        })) {
          mapping.set(test.path, shardIndex);
        }
      }
      return mapping;
    };
    const forward = partition(tests);
    const reversed = partition([...tests].reverse());
    const rotated = partition([...tests.slice(5), ...tests.slice(0, 5)]);
    expect([...reversed.entries()]).toEqual([...forward.entries()]);
    expect([...rotated.entries()]).toEqual([...forward.entries()]);
  });

  it('weights heavy suites above pure unit tests and balances shard loads', () => {
    expect(sequencerModule.testWeight('/repo/apps/web/src/integration/a.integration.test.ts')).toBe(
      8
    );
    expect(sequencerModule.testWeight('/repo/apps/web/src/routers/a.integration.test.ts')).toBe(8);
    expect(sequencerModule.testWeight('/repo/apps/web/src/routers/a.integration.ts')).toBe(8);
    expect(sequencerModule.testWeight('/repo/apps/web/src/routers/user-router.test.ts')).toBe(4);
    expect(sequencerModule.testWeight('/repo/apps/web/src/app/api/foo/route.test.ts')).toBe(3);
    expect(sequencerModule.testWeight('/repo/apps/web/src/lib/utils.test.ts')).toBe(1);

    const tests = sampleTests();
    const loads = Array.from({ length: 6 }, (_, index) =>
      sequencerModule
        .shardTests(tests, { shardIndex: index + 1, shardCount: 6 })
        .reduce((sum, test) => sum + sequencerModule.testWeight(test.path), 0)
    );
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(8);
  });

  it('exposes shard through the sequencer class Jest instantiates', () => {
    const sequencer = new sequencerModule({ contexts: [], globalConfig: {} });
    const tests = sampleTests();
    expect(sequencer.shard(tests, { shardIndex: 2, shardCount: 6 })).toEqual(
      sequencerModule.shardTests(tests, { shardIndex: 2, shardCount: 6 })
    );
    expect(() => sequencerModule.shardTests(tests, { shardIndex: 0, shardCount: 6 })).toThrow();
    expect(() => sequencerModule.shardTests(tests, { shardIndex: 7, shardCount: 6 })).toThrow();
  });
});
