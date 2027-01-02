import { readdirSync } from 'node:fs';
import { BaseSequencer, type TestSpecification, type Vitest } from 'vitest/node';
import { describe, expect, it } from 'vitest';
import {
  assignLptBins,
  compareShardableEntries,
  parseWorkersTimingManifest,
  resolveWorkersWeightMs,
  selectLptShard,
  WORKERS_ROOT,
  WORKERS_SHARD_COUNT,
  WORKERS_TIMING_MANIFEST,
  WorkersTimingSequencer,
  workersRelativePath,
  type ShardableEntry,
} from '../../vitest-workers-sequencer';

const INTEGRATION_DIR = `${WORKERS_ROOT}/test/integration`;
const UNLISTED_NEW_FILES = [
  'test/integration/not-in-manifest-yet.test.ts',
  'test/integration/also-unlisted-split.test.ts',
];

function integrationFiles(): string[] {
  return readdirSync(INTEGRATION_DIR)
    .filter(name => name.endsWith('.test.ts'))
    .sort()
    .map(name => `test/integration/${name}`);
}

function fakeSpec(relativePath: string): TestSpecification {
  return {
    moduleId: `${WORKERS_ROOT}${relativePath}`,
    project: { name: 'integration' },
  } as TestSpecification;
}

function createSequencer(
  shard: { index: number; count: number } | undefined
): WorkersTimingSequencer {
  const ctx = { config: { root: WORKERS_ROOT, shard } } as unknown as Vitest;
  return new WorkersTimingSequencer(ctx);
}

function createDefaultSequencer(shard: { index: number; count: number }): BaseSequencer {
  const ctx = { config: { root: WORKERS_ROOT, shard } } as unknown as Vitest;
  return new BaseSequencer(ctx);
}

async function collectShardPartition(specs: TestSpecification[]): Promise<TestSpecification[][]> {
  const shards: TestSpecification[][] = [];
  for (let index = 1; index <= WORKERS_SHARD_COUNT; index += 1) {
    const sequencer = createSequencer({ index, count: WORKERS_SHARD_COUNT });
    shards.push(await sequencer.shard(specs));
  }
  return shards;
}

async function collectDefaultHashPartition(
  specs: TestSpecification[]
): Promise<TestSpecification[][]> {
  const shards: TestSpecification[][] = [];
  for (let index = 1; index <= WORKERS_SHARD_COUNT; index += 1) {
    shards.push(await createDefaultSequencer({ index, count: WORKERS_SHARD_COUNT }).shard(specs));
  }
  return shards;
}

function expectExactPartition(input: TestSpecification[], shards: TestSpecification[][]): void {
  const expected = new Set(input.map(spec => spec.moduleId));
  const seen = new Set<string>();
  for (const shard of shards) {
    for (const spec of shard) {
      expect(seen.has(spec.moduleId)).toBe(false);
      seen.add(spec.moduleId);
    }
  }
  expect(seen.size).toBe(expected.size);
  expect([...seen].sort()).toEqual([...expected].sort());
}

function weightOf(spec: TestSpecification): number {
  return resolveWorkersWeightMs(
    WORKERS_TIMING_MANIFEST,
    workersRelativePath(WORKERS_ROOT, spec.moduleId)
  );
}

function predictedMaxLoad(shards: TestSpecification[][]): number {
  return Math.max(...shards.map(shard => shard.reduce((total, spec) => total + weightOf(spec), 0)));
}

describe('workers timing sequencer', () => {
  it('partitions every integration file plus unlisted new files across 96 shards exactly once', async () => {
    expect(integrationFiles().length).toBeGreaterThanOrEqual(WORKERS_SHARD_COUNT);
    const specs = [...integrationFiles(), ...UNLISTED_NEW_FILES].map(fakeSpec);
    const shards = await collectShardPartition(specs);
    expect(shards).toHaveLength(WORKERS_SHARD_COUNT);
    expectExactPartition(specs, shards);
    expect(shards.every(shard => shard.length > 0)).toBe(true);
    for (const shard of shards) {
      const weights = shard.map(weightOf);
      expect(weights).toEqual([...weights].sort((left, right) => right - left));
    }
    const again = await collectShardPartition(specs);
    expect(again.map(shard => shard.map(spec => spec.moduleId))).toEqual(
      shards.map(shard => shard.map(spec => spec.moduleId))
    );
  });

  it('assigns unlisted new files the conservative default weight', () => {
    const weights = Object.values(WORKERS_TIMING_MANIFEST.durationsMs);
    expect(WORKERS_TIMING_MANIFEST.defaultWeightMs).toBeGreaterThanOrEqual(Math.max(...weights));
    for (const path of UNLISTED_NEW_FILES) {
      expect(resolveWorkersWeightMs(WORKERS_TIMING_MANIFEST, path)).toBe(
        WORKERS_TIMING_MANIFEST.defaultWeightMs
      );
    }
  });

  it('validates positive finite weights and a conservative default', () => {
    const valid = {
      version: 1,
      defaultWeightMs: 2000,
      durationsMs: { 'test/integration/a.test.ts': 1000, 'test/integration/b.test.ts': 2000 },
    };
    expect(parseWorkersTimingManifest(valid)).toEqual(valid);
    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1000', null]) {
      expect(() =>
        parseWorkersTimingManifest({
          version: 1,
          defaultWeightMs: 1000,
          durationsMs: { 'test/integration/a.test.ts': invalid },
        })
      ).toThrow(/invalid timing manifest/);
    }
    expect(() =>
      parseWorkersTimingManifest({ version: 1, defaultWeightMs: 0, durationsMs: { a: 1 } })
    ).toThrow(/invalid timing manifest/);
    expect(() =>
      parseWorkersTimingManifest({ version: 1, defaultWeightMs: 1000, durationsMs: {} })
    ).toThrow(/must not be empty/);
    expect(() =>
      parseWorkersTimingManifest({
        version: 1,
        defaultWeightMs: 999,
        durationsMs: { 'test/integration/a.test.ts': 1000 },
      })
    ).toThrow(/must be at least the heaviest/);
    expect(() =>
      parseWorkersTimingManifest({ version: 2, defaultWeightMs: 1000, durationsMs: { a: 1 } })
    ).toThrow(/invalid timing manifest/);
  });

  it('beats the default hash partition on a skewed-duration fixture and passes the 35s target', async () => {
    const relativePaths = Array.from(
      { length: WORKERS_SHARD_COUNT * 2 },
      (_, index) => `test/integration/skew-fixture-${String(index).padStart(3, '0')}.test.ts`
    );
    const specs = relativePaths.map(fakeSpec);
    // The default Vitest sequencer sorts by SHA-1 of the relative path and
    // slices equal counts, so the first two files share one shard. Make both heavy.
    const defaultOrder = await createDefaultSequencer({ index: 1, count: 1 }).shard(specs);
    const heavyModuleIds = new Set([defaultOrder[0]?.moduleId, defaultOrder[1]?.moduleId]);
    const entries: ShardableEntry<TestSpecification>[] = specs.map(spec => ({
      item: spec,
      path: spec.moduleId.slice(WORKERS_ROOT.length),
      project: 'integration',
      weightMs: heavyModuleIds.has(spec.moduleId) ? 30_000 : 1_000,
    }));
    const weightByModuleId = new Map(
      entries.map(entry => [entry.item.moduleId, entry.weightMs] as const)
    );

    const defaultShards = await collectDefaultHashPartition(specs);
    const defaultMaxLoad = Math.max(
      ...defaultShards.map(shard =>
        shard.reduce((total, spec) => total + (weightByModuleId.get(spec.moduleId) ?? 0), 0)
      )
    );
    expect(defaultMaxLoad).toBeGreaterThan(35_000);

    const bins = assignLptBins(entries, { shardCount: WORKERS_SHARD_COUNT });
    const binLoads = bins.map(bin => bin.reduce((total, entry) => total + entry.weightMs, 0));
    const weightedMaxLoad = Math.max(...binLoads);
    expect(weightedMaxLoad).toBeLessThanOrEqual(30_000);
    expect(weightedMaxLoad).toBeLessThan(35_000);
    expect(weightedMaxLoad).toBeLessThan(defaultMaxLoad);
    expect(weightedMaxLoad).toBe(Math.max(...bins.flat().map(entry => entry.weightMs)));

    const again = assignLptBins(entries, { shardCount: WORKERS_SHARD_COUNT });
    expect(again.map(bin => bin.map(entry => entry.path))).toEqual(
      bins.map(bin => bin.map(entry => entry.path))
    );
    const partition = bins.flat().sort(compareShardableEntries);
    expect(partition).toHaveLength(entries.length);
    expect(new Set(partition.map(entry => entry.item.moduleId)).size).toBe(entries.length);

    const realSpecs = [...integrationFiles(), ...UNLISTED_NEW_FILES].map(fakeSpec);
    const realDefaultMax = predictedMaxLoad(await collectDefaultHashPartition(realSpecs));
    const realWeightedMax = predictedMaxLoad(await collectShardPartition(realSpecs));
    expect(realWeightedMax).toBeLessThanOrEqual(realDefaultMax);
  });

  it('keeps unsharded targeted execution unchanged and sorts shards heaviest first', async () => {
    const specs = integrationFiles().map(fakeSpec);
    const unsharded = await createSequencer(undefined).shard(specs);
    expect(unsharded).toEqual(specs);

    const sorted = await createSequencer(undefined).sort([...specs].reverse());
    expect(sorted).toHaveLength(specs.length);
    const weights = sorted.map(weightOf);
    expect(weights).toEqual([...weights].sort((left, right) => right - left));
  });

  it('rejects invalid shard options', () => {
    expect(() => assignLptBins([], { shardCount: 0 })).toThrow(/invalid shard count/);
    expect(() => assignLptBins([], { shardCount: 4.5 })).toThrow(/invalid shard count/);
    expect(() => selectLptShard([], { shardCount: 64, shardIndex: 0 })).toThrow(/invalid shard/);
    expect(() => selectLptShard([], { shardCount: 64, shardIndex: 65 })).toThrow(/invalid shard/);
  });
});
