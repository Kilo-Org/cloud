import fs from 'node:fs';
import path from 'node:path';

type TestEntry = { path: string };
type ShardOptions = { shardIndex: number; shardCount: number };

type SequencerModule = (new (options: unknown) => {
  shard: (tests: TestEntry[], options: ShardOptions) => TestEntry[];
}) & {
  shardTests: (tests: TestEntry[], options: ShardOptions) => TestEntry[];
  testWeight: (testPath: string) => number;
};

const manifestPath = path.join(__dirname, 'setup/timing-manifest.json');
const repoRoot = path.resolve(__dirname, '../../../..');

function loadSequencer(readManifest: () => string): SequencerModule {
  const readFileSync = fs.readFileSync;
  const read = jest.spyOn(fs, 'readFileSync').mockImplementation(((
    ...args: Parameters<typeof readFileSync>
  ) => (args[0] === manifestPath ? readManifest() : readFileSync(...args))) as typeof readFileSync);
  try {
    let loaded: SequencerModule | undefined;
    jest.isolateModules(() => {
      loaded = jest.requireActual<SequencerModule>('./setup/timing-sequencer.cjs');
    });
    if (!loaded) throw new Error('timing-sequencer did not load');
    expect(read).toHaveBeenCalledWith(manifestPath, 'utf8');
    return loaded;
  } finally {
    read.mockRestore();
  }
}

const sequencerModule = loadSequencer(() => {
  throw new Error('ENOENT');
});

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

  describe('with a timing manifest', () => {
    const manifest = {
      schema: 'web-jest-timing-manifest-v1',
      classMediansMs: { 1: 1500, 3: 2500, 4: 6400, 8: 4400 },
      files: {
        'apps/web/src/lib/utils.test.ts': 52_000,
        'apps/web/src/integration/auth.integration.test.ts': 300,
      },
    };
    const measured = loadSequencer(() => JSON.stringify(manifest));
    const tests = testFiles.map(file => ({ path: path.join(repoRoot, file) }));
    const weigh = (file: string) => measured.testWeight(path.join(repoRoot, file));

    it('weighs a listed file by its measured duration', () => {
      expect(weigh('apps/web/src/lib/utils.test.ts')).toBe(52_000);
      expect(weigh('apps/web/src/integration/auth.integration.test.ts')).toBe(300);
    });

    it('weighs an unlisted file by the measured median of its path class', () => {
      expect(weigh('apps/web/src/lib/new.test.ts')).toBe(1500);
      expect(weigh('apps/web/src/app/api/new/route.test.ts')).toBe(2500);
      expect(weigh('apps/web/src/routers/new.test.ts')).toBe(6400);
      expect(weigh('apps/web/src/integration/new.integration.test.ts')).toBe(4400);
    });

    it('gives the longest measured file a shard of its own', () => {
      const shard = [1, 2, 3]
        .map(shardIndex => measured.shardTests(tests, { shardIndex, shardCount: 3 }))
        .find(files => files.some(test => test.path.endsWith('/lib/utils.test.ts')));
      expect(shard).toHaveLength(1);
    });

    it.each([1, 2, 3, 6, 16, 36])(
      'places every test file in exactly one of %i shards in any input order',
      shardCount => {
        const partition = (input: TestEntry[]) =>
          Array.from({ length: shardCount }, (_, index) =>
            measured
              .shardTests(input, { shardIndex: index + 1, shardCount })
              .map(test => test.path)
          );
        const shards = partition(tests);
        expect(shards.flat().sort()).toEqual(tests.map(test => test.path).sort());
        expect(partition([...tests].reverse())).toEqual(shards);
      }
    );

    it.each([
      ['truncated JSON', JSON.stringify(manifest).slice(0, -5)],
      ['JSON null', 'null'],
      ['another schema', JSON.stringify({ ...manifest, schema: 'other' })],
      ['no files', JSON.stringify({ ...manifest, files: undefined })],
      ['a missing class median', JSON.stringify({ ...manifest, classMediansMs: { 1: 1500 } })],
      [
        'an invalid duration',
        JSON.stringify({
          ...manifest,
          files: { ...manifest.files, 'apps/web/src/lib/url.test.ts': -1 },
        }),
      ],
    ])('falls back to the path-class weights for %s', (_name, text) => {
      const fallback = loadSequencer(() => text);
      for (const test of tests) {
        expect(fallback.testWeight(test.path)).toBe(sequencerModule.testWeight(test.path));
      }
    });
  });

  it('accepts the committed manifest', () => {
    const text = fs.readFileSync(manifestPath, 'utf8');
    const { files } = JSON.parse(text) as { files: Record<string, number> };
    const entries = Object.entries(files);
    expect(entries.length).toBeGreaterThan(0);
    const committed = loadSequencer(() => text);
    for (const [file, durationMs] of entries) {
      expect(committed.testWeight(path.join(repoRoot, file))).toBe(durationMs);
    }
  });
});
