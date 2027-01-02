import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type TestEntry = { path: string };
type ShardOptions = { shardIndex: number; shardCount: number };
type Partition = {
  shards: TestEntry[][];
  split: boolean;
  dbShardCount: number;
  pureShardCount: number;
};

type SequencerModule = (new (options: unknown) => {
  shard: (tests: TestEntry[], options: ShardOptions) => TestEntry[];
}) & {
  partitionTests: (tests: TestEntry[], shardCount: number) => Partition;
  shardTests: (tests: TestEntry[], options: ShardOptions) => TestEntry[];
  testWeight: (testPath: string) => number;
};

const sequencerModule = jest.requireActual<SequencerModule>('./setup/timing-sequencer.cjs');

function buildNinetySixShardCorpus(fixtureRoot: string): TestEntry[] {
  const largeDir = join(fixtureRoot, 'apps', 'web', 'src', 'routers');
  const kfactoryDir = join(fixtureRoot, 'apps', 'web', 'src', 'lib', 'kfactory');
  mkdirSync(largeDir, { recursive: true });
  mkdirSync(kfactoryDir, { recursive: true });
  const largeRouter = join(largeDir, 'huge-router.test.ts');
  const largeKfactory = join(kfactoryDir, 'huge-storage.test.ts');
  writeFileSync(largeRouter, 'x'.repeat(280_000));
  writeFileSync(largeKfactory, 'x'.repeat(360_000));

  const entries: TestEntry[] = [{ path: largeRouter }, { path: largeKfactory }];
  for (let i = 0; i < 40; i++) {
    entries.push({ path: `/repo/apps/web/src/integration/suite-${i}.integration.test.ts` });
    entries.push({ path: `/repo/apps/web/src/lib/kfactory/suite-${i}.test.ts` });
    entries.push({ path: `/repo/apps/web/src/routers/router-${i}.test.ts` });
    entries.push({ path: `/repo/apps/web/src/app/api/route-${i}/route.test.ts` });
    entries.push({ path: `/repo/apps/web/src/lib/unit-${i}.test.ts` });
  }
  return entries;
}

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

  it('weights only KFactory suites that touch PostgreSQL and leaves pure KFactory suites light', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'timing-sequencer-kfactory-'));
    try {
      const kfactoryDir = join(fixtureRoot, 'apps', 'web', 'src', 'lib', 'kfactory');
      mkdirSync(kfactoryDir, { recursive: true });
      const workerDbSuite = join(kfactoryDir, 'storage.test.ts');
      const ownPostgresSuite = join(kfactoryDir, 'configurations.test.ts');
      const pureSuite = join(kfactoryDir, 'workflows.test.ts');
      writeFileSync(
        workerDbSuite,
        "import { db } from '@kilocode/web-shared/lib/drizzle';\nexport { db };\n"
      );
      writeFileSync(ownPostgresSuite, '// @jest-own-postgres\nexport const x = 1;\n');
      writeFileSync(pureSuite, 'export const x = 1;\n');

      expect(sequencerModule.testWeight(workerDbSuite)).toBe(8);
      expect(sequencerModule.testWeight(ownPostgresSuite)).toBe(8);
      expect(sequencerModule.testWeight(pureSuite)).toBe(1);
      expect(sequencerModule.testWeight('/repo/apps/web/src/lib/kfactory/pure.test.ts')).toBe(1);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it('scales weight by real file size while keeping synthetic and small paths at base weight', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'timing-sequencer-size-'));
    try {
      const routersDir = join(fixtureRoot, 'routers');
      const kfactoryDir = join(fixtureRoot, 'lib', 'kfactory');
      mkdirSync(routersDir, { recursive: true });
      mkdirSync(kfactoryDir, { recursive: true });

      const largeRouter = join(routersDir, 'large-router.test.ts');
      const largeKfactory = join(kfactoryDir, 'large-kfactory.test.ts');
      const smallRouter = join(routersDir, 'small-router.test.ts');
      writeFileSync(largeRouter, 'x'.repeat(240_000));
      writeFileSync(largeKfactory, 'x'.repeat(360_000));
      writeFileSync(smallRouter, 'x'.repeat(1_000));

      expect(sequencerModule.testWeight(largeRouter)).toBe(6);
      expect(sequencerModule.testWeight(largeKfactory)).toBe(9);
      expect(sequencerModule.testWeight(smallRouter)).toBe(4);

      // Re-reading after a file grows observes the updated size (no stale module-level cache).
      writeFileSync(smallRouter, 'x'.repeat(280_000));
      expect(sequencerModule.testWeight(smallRouter)).toBe(7);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }

    expect(sequencerModule.testWeight('/repo/apps/web/src/routers/does-not-exist.test.ts')).toBe(4);
    expect(sequencerModule.testWeight('/repo/apps/web/src/app/api/nonexistent/route.test.ts')).toBe(
      3
    );
    expect(sequencerModule.testWeight('/repo/apps/web/src/lib/unit/does-not-exist.test.ts')).toBe(
      1
    );
    expect(sequencerModule.testWeight('/repo/apps/web/src/lib/foo/x.integration.test.ts')).toBe(8);
  });

  it('weights real-DB provider and tRPC suites above pure config helpers', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'timing-sequencer-provider-'));
    try {
      const providersDir = join(
        fixtureRoot,
        'apps',
        'web',
        'src',
        'lib',
        'providers',
        'openrouter'
      );
      const trpcDir = join(fixtureRoot, 'packages', 'web-shared', 'src', 'lib', 'trpc');
      mkdirSync(providersDir, { recursive: true });
      mkdirSync(trpcDir, { recursive: true });
      const dbProviderSuite = join(providersDir, 'sync-alias-pins.test.ts');
      const pureProviderSuite = join(providersDir, 'config.test.ts');
      const dbTrpcSuite = join(trpcDir, 'init.test.ts');
      writeFileSync(
        dbProviderSuite,
        "import { db } from '@kilocode/web-shared/lib/drizzle';\nexport { db };\n"
      );
      writeFileSync(pureProviderSuite, 'export const x = 1;\n');
      writeFileSync(
        dbTrpcSuite,
        "import { db } from '@kilocode/web-shared/lib/drizzle';\nexport { db };\n"
      );

      expect(sequencerModule.testWeight(dbProviderSuite)).toBe(4);
      expect(sequencerModule.testWeight(pureProviderSuite)).toBe(1);
      expect(sequencerModule.testWeight(dbTrpcSuite)).toBe(4);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it('keeps 96-shard partitioning deterministic, disjoint, and complete across DB and pure suites', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'timing-sequencer-96-'));
    try {
      const corpus = buildNinetySixShardCorpus(fixtureRoot);

      const partition = (tests: TestEntry[]) => {
        const seen = new Set<string>();
        const mapping = new Map<string, number>();
        for (let shardIndex = 1; shardIndex <= 96; shardIndex++) {
          const slice = sequencerModule.shardTests(tests, { shardIndex, shardCount: 96 });
          expect(slice.length).toBeGreaterThan(0);
          for (const test of slice) {
            expect(seen.has(test.path)).toBe(false);
            seen.add(test.path);
            mapping.set(test.path, shardIndex);
          }
        }
        expect(seen.size).toBe(tests.length);
        return mapping;
      };

      const forward = partition(corpus);
      const reversed = partition([...corpus].reverse());
      expect([...reversed.entries()].sort()).toEqual([...forward.entries()].sort());
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it('weights heavy DB lib suites and spreads them onto distinct shards', () => {
    expect(sequencerModule.testWeight('/repo/apps/web/src/lib/stripe/disputes.test.ts')).toBe(8);
    expect(
      sequencerModule.testWeight(
        '/repo/apps/web/src/lib/auto-routing-analytics/turn-row-source.test.ts'
      )
    ).toBe(8);
    expect(
      sequencerModule.testWeight('/repo/apps/web/src/lib/integrations/discord-service.db.test.ts')
    ).toBe(4);
    expect(
      sequencerModule.testWeight('/repo/apps/web/src/lib/kilo-pass/checkout-session.test.ts')
    ).toBe(4);
    expect(
      sequencerModule.testWeight('/repo/apps/web/src/lib/kilo-pass-org/consumption.test.ts')
    ).toBe(4);
    expect(
      sequencerModule.testWeight(
        '/repo/apps/web/src/lib/user/deletion-queue/deletion-enqueue.test.ts'
      )
    ).toBe(4);

    const heavyFiles = [
      'charge-succeeded-webhook.test.ts',
      'disputes.test.ts',
      'index.test.ts',
      'paid-seat-coverage-webhook.test.ts',
      'payment-event-hook.test.ts',
      'seat-update-lock.test.ts',
      'successful-charge-routing.test.ts',
      'successful-charge-settlement.test.ts',
    ].map(file => `/repo/apps/web/src/lib/stripe/${file}`);
    const turnFiles = [
      'turn-row-source.test.ts',
      'turn-row-source.comparison.test.ts',
      'turn-row-source.continuations.test.ts',
      'turn-row-source.missing-stats.scale.test.ts',
      'turn-row-source.chain.scale.test.ts',
    ].map(file => `/repo/apps/web/src/lib/auto-routing-analytics/${file}`);
    const fillers = Array.from(
      { length: 36 },
      (_, index) => `/repo/apps/web/src/lib/unit-${index}.test.ts`
    );
    const heavy = [...heavyFiles, ...turnFiles];
    const tests = [...heavy, ...fillers].map(path => ({ path }));

    const shardOf = new Map<string, number>();
    for (let shardIndex = 1; shardIndex <= 36; shardIndex++) {
      for (const test of sequencerModule.shardTests(tests, { shardIndex, shardCount: 36 })) {
        expect(shardOf.has(test.path)).toBe(false);
        shardOf.set(test.path, shardIndex);
      }
    }
    expect(shardOf.size).toBe(tests.length);
    expect(new Set(heavy.map(path => shardOf.get(path))).size).toBe(heavy.length);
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

  it('calibrates 96 shards with a 2.4x DB cost multiplier so DB and pure shard loads balance', () => {
    const dbEntries = Array.from({ length: 140 }, (_, i) => ({
      path: `/repo/apps/web/src/integration/db-${i}.integration.test.ts`,
    }));
    const pureEntries = Array.from({ length: 1000 }, (_, i) => ({
      path: `/repo/apps/web/src/lib/pure-${i}.test.ts`,
    }));
    const tests = [...dbEntries, ...pureEntries];
    const partition = sequencerModule.partitionTests(tests, 96);

    expect(partition.split).toBe(true);
    expect(partition.shards).toHaveLength(96);
    expect(partition.dbShardCount).toBe(70);
    expect(partition.pureShardCount).toBe(26);

    const seen = new Set<string>();
    const loads: number[] = [];
    for (const [index, slice] of partition.shards.entries()) {
      expect(slice.length).toBeGreaterThan(0);
      expect(slice.every(test => test.path.includes('.integration.test.ts'))).toBe(
        index < partition.dbShardCount
      );
      expect(slice.every(test => test.path.includes('/pure-'))).toBe(
        index >= partition.dbShardCount
      );
      for (const test of slice) {
        expect(seen.has(test.path)).toBe(false);
        seen.add(test.path);
      }
      loads.push(slice.reduce((sum, test) => sum + sequencerModule.testWeight(test.path), 0));
    }
    expect(seen.size).toBe(tests.length);

    const maxDbLoad = Math.max(...loads.slice(0, partition.dbShardCount));
    const maxPureLoad = Math.max(...loads.slice(partition.dbShardCount));
    expect(maxDbLoad).toBe(16);
    expect(maxPureLoad).toBe(39);
    // 16 weight units * 2.4x DB cost stays within the 39-unit pure shard; DB_SHARD_COST_MULTIPLIER
    // 2 would leave 66 DB shards with a 24-unit max (50% worse) and fail these assertions.
    expect(maxDbLoad * 2.4).toBeLessThanOrEqual(maxPureLoad);
    expect(maxDbLoad).toBeLessThan(24);
  });

  it('isolates DB-backed suites onto dedicated DB shards so pure shards contain zero DB suites', () => {
    const dbEntries = Array.from({ length: 6 }, (_, i) => ({
      path: `/repo/apps/web/src/integration/db-${i}.integration.test.ts`,
    }));
    const pureEntries = Array.from({ length: 30 }, (_, i) => ({
      path: `/repo/apps/web/src/lib/pure-${i}.test.ts`,
    }));
    const all = [...dbEntries, ...pureEntries];

    const seen = new Set<string>();
    let dbShards = 0;
    let pureOnlyShards = 0;
    for (let shardIndex = 1; shardIndex <= 12; shardIndex++) {
      const slice = sequencerModule.shardTests(all, { shardIndex, shardCount: 12 });
      const hasDb = slice.some(t => t.path.includes('.integration.test.ts'));
      const hasPure = slice.some(t => t.path.includes('/pure-'));
      expect(hasDb && hasPure).toBe(false);
      if (hasDb) dbShards++;
      if (hasPure) pureOnlyShards++;
      for (const entry of slice) {
        expect(seen.has(entry.path)).toBe(false);
        seen.add(entry.path);
      }
    }
    expect(seen.size).toBe(all.length);
    expect(dbShards).toBeGreaterThanOrEqual(1);
    expect(pureOnlyShards).toBeGreaterThanOrEqual(1);
  });

  it('caps pureShardCount by pureTests.length so related-sharded runs avoid empty pure shards', () => {
    const dbEntries = Array.from({ length: 10 }, (_, i) => ({
      path: `/repo/apps/web/src/integration/db-${i}.integration.test.ts`,
    }));
    const pureEntries = [
      { path: '/repo/apps/web/src/lib/pure-0.test.ts' },
      { path: '/repo/apps/web/src/lib/pure-1.test.ts' },
    ];
    const all = [...dbEntries, ...pureEntries];
    for (let shardIndex = 1; shardIndex <= 10; shardIndex++) {
      expect(
        sequencerModule.shardTests(all, { shardIndex, shardCount: 10 }).length
      ).toBeGreaterThan(0);
    }
  });
});
