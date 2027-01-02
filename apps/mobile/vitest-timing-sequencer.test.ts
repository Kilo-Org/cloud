import { describe, expect, it } from 'vitest';
import type { TestSpecification, Vitest } from 'vitest/node';

import { buildTimingManifest } from './scripts/update-vitest-timings.mjs';
import {
  assignLptBins,
  compareShardableEntries,
  defaultWeightMs,
  loadTimingManifest,
  MobileTimingSequencer,
  MOBILE_GATE_SHARD_COUNT,
  MOBILE_ROOT,
  resolveWeightMs,
  shardOneOverheadMsForRun,
  type MobileTimingManifest,
  type ShardableEntry,
} from './vitest-timing-sequencer';

const SHARD_COUNT = MOBILE_GATE_SHARD_COUNT;
const UNLISTED_PURE = 'src/lib/not-in-manifest-yet.test.ts';
const UNLISTED_MOUNTED = 'src/components/not-in-manifest-yet.mounted.test.tsx';

function fakeSpec(relativePath: string, project: string): TestSpecification {
  return {
    moduleId: `${MOBILE_ROOT}${relativePath}`,
    project: { name: project },
  } as TestSpecification;
}

function createSequencer(
  shard: { index: number; count: number } | undefined
): MobileTimingSequencer {
  const ctx = { config: { root: MOBILE_ROOT, shard } } as unknown as Vitest;
  return new MobileTimingSequencer(ctx);
}

function weightOf(spec: TestSpecification, manifest: MobileTimingManifest): number {
  const relativePath = spec.moduleId.slice(MOBILE_ROOT.length);
  return resolveWeightMs(manifest, relativePath, spec.project.name);
}

function findManifestPaths(manifest: MobileTimingManifest): {
  pure: string[];
  mounted: string[];
} {
  const pure: string[] = [];
  const mounted: string[] = [];
  for (const path of Object.keys(manifest.durationsMs).sort()) {
    if (path.endsWith('.mounted.test.tsx')) mounted.push(path);
    else pure.push(path);
  }
  return { pure, mounted };
}

function sampleSpecs(manifest: MobileTimingManifest): TestSpecification[] {
  const paths = findManifestPaths(manifest);
  const purePaths = paths.pure.length > 0 ? paths.pure : ['src/lib/sample.test.ts'];
  const mountedPaths =
    paths.mounted.length > 0 ? paths.mounted : ['src/components/sample.mounted.test.tsx'];
  return [
    ...purePaths.slice(0, 40).map(path => fakeSpec(path, 'mobile-pure')),
    ...mountedPaths.slice(0, 30).map(path => fakeSpec(path, 'mobile-mounted')),
    fakeSpec(UNLISTED_PURE, 'mobile-pure'),
    fakeSpec(UNLISTED_MOUNTED, 'mobile-mounted'),
  ];
}

async function collectShardPartition(specs: TestSpecification[]): Promise<TestSpecification[][]> {
  const shards: TestSpecification[][] = [];
  for (let index = 1; index <= SHARD_COUNT; index += 1) {
    const sequencer = createSequencer({ index, count: SHARD_COUNT });
    shards.push(await sequencer.shard(specs));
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

describe('mobile timing sequencer', () => {
  const manifest = loadTimingManifest();

  it('partitions both mobile projects across 24 shards exactly once each', async () => {
    const specs = sampleSpecs(manifest);
    const shards = await collectShardPartition(specs);
    expectExactPartition(specs, shards);
    for (const shard of shards) {
      const weights = shard.map(spec => weightOf(spec, manifest));
      expect(weights).toEqual([...weights].sort((left, right) => right - left));
    }
  });

  it('partitions both mobile projects across 4 related shards exactly once each', async () => {
    const specs = sampleSpecs(manifest);
    const shards: TestSpecification[][] = [];
    for (let index = 1; index <= 4; index += 1) {
      const sequencer = createSequencer({ index, count: 4 });
      shards.push(await sequencer.shard(specs));
    }
    expectExactPartition(specs, shards);
    for (const shard of shards) {
      const weights = shard.map(spec => weightOf(spec, manifest));
      expect(weights).toEqual([...weights].sort((left, right) => right - left));
    }
  });

  it('keeps a related selection smaller than four specs lossless across four shards', async () => {
    const specs = sampleSpecs(manifest).slice(0, 2);
    const shards: TestSpecification[][] = [];
    for (let index = 1; index <= 4; index += 1) {
      const sequencer = createSequencer({ index, count: 4 });
      shards.push(await sequencer.shard(specs));
    }
    expectExactPartition(specs, shards);
    expect(shards.filter(shard => shard.length === 0)).toHaveLength(2);
  });

  it('keeps pure-only and mounted-only projects exactly partitioned', async () => {
    const specs = sampleSpecs(manifest);
    const pure = specs.filter(spec => spec.project.name === 'mobile-pure');
    const mounted = specs.filter(spec => spec.project.name === 'mobile-mounted');
    expectExactPartition(pure, await collectShardPartition(pure));
    expectExactPartition(mounted, await collectShardPartition(mounted));
  });

  it('assigns unlisted new files the project default weight', () => {
    expect(resolveWeightMs(manifest, UNLISTED_PURE, 'mobile-pure')).toBe(
      manifest.defaultWeightsMs['mobile-pure']
    );
    expect(resolveWeightMs(manifest, UNLISTED_MOUNTED, 'mobile-mounted')).toBe(
      manifest.defaultWeightsMs['mobile-mounted']
    );
    expect(defaultWeightMs(manifest, 'brand-new-project')).toBe(
      Math.max(...Object.values(manifest.defaultWeightsMs))
    );
  });

  it('pre-seeds shard 1 with the fixed assert:all overhead', () => {
    const heavy: ShardableEntry<string> = {
      item: 'heavy',
      path: 'src/lib/heavy.test.ts',
      project: 'mobile-pure',
      weightMs: 10_000,
    };
    const light: ShardableEntry<string>[] = Array.from({ length: 23 }, (_, index) => ({
      item: `light-${index}`,
      path: `src/lib/light-${String(index).padStart(2, '0')}.test.ts`,
      project: 'mobile-pure',
      weightMs: 100,
    }));
    const entries = [heavy, ...light];

    const gateBins = assignLptBins(entries, {
      shardCount: SHARD_COUNT,
      shardOneOverheadMs: 5_000,
    });
    const shardOne = gateBins[0] ?? [];
    expect(shardOne.some(entry => entry.item === 'heavy')).toBe(false);
    // LPT leaves bin 0 empty while its pre-seeded overhead exceeds the other
    // bins; the rebalance moves the lightest entry from a multi-entry bin into
    // bin 0 so filtered shard runs never leave shard 1 empty.
    expect(shardOne).toHaveLength(1);
    expect(shardOne[0]?.item).toMatch(/^light-/);
    expect((gateBins[1] ?? []).some(entry => entry.item === 'heavy')).toBe(true);

    const fourShardBins = assignLptBins(entries, {
      shardCount: 4,
      shardOneOverheadMs: 5_000,
    });
    expect((fourShardBins[0] ?? []).some(entry => entry.item === 'heavy')).toBe(true);
  });

  it('lowers the maximum predicted shard weight dramatically vs equal-count slicing', () => {
    const heavyCount = 8;
    const entries: ShardableEntry<string>[] = [
      ...Array.from({ length: heavyCount }, (_, index) => ({
        item: `heavy-${index}`,
        path: `src/a-heavy-${String(index).padStart(2, '0')}.test.ts`,
        project: 'mobile-pure',
        weightMs: 24_000,
      })),
      ...Array.from({ length: 232 }, (_, index) => ({
        item: `small-${index}`,
        path: `src/lib/small-${String(index).padStart(3, '0')}.test.ts`,
        project: 'mobile-pure',
        weightMs: 500,
      })),
    ];

    const bins = assignLptBins(entries, { shardCount: SHARD_COUNT });
    const binLoads = bins.map(bin => bin.reduce((sum, entry) => sum + entry.weightMs, 0));
    const lptMax = Math.max(...binLoads);

    // Naive equal-count slicing in BaseSequencer order: 240 files / 24 shards
    // = 10 contiguous files per shard, putting all 8 heavy files in shard 1.
    const ordered = [...entries].sort((left, right) => left.path.localeCompare(right.path));
    const equalCountLoads: number[] = [];
    for (let shard = 0; shard < SHARD_COUNT; shard += 1) {
      const slice = ordered.slice(shard * 10, (shard + 1) * 10);
      equalCountLoads.push(slice.reduce((sum, entry) => sum + entry.weightMs, 0));
    }
    const naiveMax = Math.max(...equalCountLoads);

    expect(lptMax).toBeLessThan(naiveMax * 0.5);
    expect(binLoads.reduce((sum, load) => sum + load, 0)).toBe(
      entries.reduce((sum, entry) => sum + entry.weightMs, 0)
    );
    const partition = bins.flat().sort(compareShardableEntries);
    expect(partition).toHaveLength(entries.length);
    expect(new Set(partition.map(entry => entry.item)).size).toBe(entries.length);
  });

  it('gates the shard-1 overhead on CI and honors the explicit env override', () => {
    expect(shardOneOverheadMsForRun(manifest, {})).toBe(0);
    expect(shardOneOverheadMsForRun(manifest, { CI: 'false' })).toBe(0);
    expect(shardOneOverheadMsForRun(manifest, { CI: 'true' })).toBe(manifest.shardOneOverheadMs);
    expect(
      shardOneOverheadMsForRun(manifest, {
        CI: 'true',
        KILO_MOBILE_SHARD1_OVERHEAD_MS: '1234.2',
      })
    ).toBe(1235);
    expect(shardOneOverheadMsForRun(manifest, { KILO_MOBILE_SHARD1_OVERHEAD_MS: '0' })).toBe(0);
    expect(() =>
      shardOneOverheadMsForRun(manifest, { KILO_MOBILE_SHARD1_OVERHEAD_MS: 'nope' })
    ).toThrow(/KILO_MOBILE_SHARD1_OVERHEAD_MS/);
  });

  it('never leaves shard 1 empty when there are at least as many entries as shards', () => {
    const entries: ShardableEntry<string>[] = Array.from({ length: SHARD_COUNT }, (_, index) => ({
      item: `entry-${index}`,
      path: `src/lib/entry-${String(index).padStart(2, '0')}.test.ts`,
      project: 'mobile-pure',
      weightMs: 100 + index,
    }));
    const bins = assignLptBins(entries, {
      shardCount: SHARD_COUNT,
      shardOneOverheadMs: 50_000,
    });
    expect(bins.every(bin => bin.length >= 1)).toBe(true);
    expect(new Set(bins.flat().map(entry => entry.item)).size).toBe(entries.length);
  });

  it('falls back to the overall median when a project has no samples', () => {
    const mountedOnly = buildTimingManifest(
      new Map([
        ['src/components/a.mounted.test.tsx', 300],
        ['src/components/b.mounted.test.tsx', 500],
      ]),
      { assertAllMs: 1000, generatedAt: '2026-01-01T00:00:00.000Z' }
    );
    expect(mountedOnly.defaultWeightsMs).toEqual({
      'mobile-pure': 400,
      'mobile-mounted': 400,
    });
    const pureOnly = buildTimingManifest(
      new Map([
        ['src/lib/a.test.ts', 100],
        ['src/lib/b.test.ts', 200],
      ]),
      { assertAllMs: 1000 }
    );
    expect(pureOnly.defaultWeightsMs).toEqual({
      'mobile-pure': 150,
      'mobile-mounted': 150,
    });
    expect(() => buildTimingManifest(new Map(), { assertAllMs: 1000 })).toThrow(
      /no test results found/
    );
  });

  it('sorts heavier specs first within each shard', async () => {
    const specs = sampleSpecs(manifest).reverse();
    const sorted = await createSequencer(undefined).sort(specs);
    const weights = sorted.map(spec => weightOf(spec, manifest));
    expect(weights).toEqual([...weights].sort((left, right) => right - left));
  });
});
