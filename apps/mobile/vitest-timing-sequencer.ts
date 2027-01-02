import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaseSequencer, type TestSpecification, type Vitest } from 'vitest/node';
import { z } from 'zod';

// Deterministic duration-weighted sharding for the mobile Vitest projects.
// `scripts/ci/kwf-task.mjs` runs the full suite as 24 `--shard=N/24` jobs and
// scoped related runs as 4 `--shard=N/4` jobs, and Vitest's default sequencer
// slices by sha1 file count, so a few slow suites bunch into the tail shards.
// Longest-processing-time-first bin packing over the checked-in timing
// manifest (written by `scripts/update-vitest-timings.mjs`) spreads those
// suites across shards.

export const MOBILE_ROOT = fileURLToPath(new URL('.', import.meta.url));
export const TIMING_MANIFEST_PATH = fileURLToPath(
  new URL('./vitest-timings.json', import.meta.url)
);
export const MOBILE_GATE_SHARD_COUNT = 24;

const positiveFiniteMs = z.number().finite().positive();

const timingManifestSchema = z.object({
  version: z.literal(1),
  generatedAt: z.string().optional(),
  defaultWeightsMs: z
    .record(z.string(), positiveFiniteMs)
    .refine(weights => Object.keys(weights).length > 0, 'must not be empty'),
  shardOneOverheadMs: positiveFiniteMs,
  durationsMs: z.record(z.string(), positiveFiniteMs),
});

export type MobileTimingManifest = {
  version: 1;
  generatedAt: string;
  defaultWeightsMs: Record<string, number>;
  shardOneOverheadMs: number;
  durationsMs: Record<string, number>;
};

export interface ShardableEntry<T> {
  item: T;
  path: string;
  project: string;
  weightMs: number;
}

export interface LptOptions {
  shardCount: number;
  shardIndex?: number;
  shardOneOverheadMs?: number;
  overheadShardCount?: number;
}

function parseManifest(raw: unknown, source: string): MobileTimingManifest {
  const parsed = timingManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `vitest-timing-sequencer: invalid timing manifest ${source}: ${parsed.error.message}`
    );
  }
  return {
    version: parsed.data.version,
    generatedAt: parsed.data.generatedAt ?? '',
    defaultWeightsMs: parsed.data.defaultWeightsMs,
    shardOneOverheadMs: parsed.data.shardOneOverheadMs,
    durationsMs: parsed.data.durationsMs,
  };
}

export function loadTimingManifest(path: string = TIMING_MANIFEST_PATH): MobileTimingManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(
      `vitest-timing-sequencer: cannot read timing manifest ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
  return parseManifest(parsed, path);
}

export function parseTimingManifest(raw: unknown, source = 'manifest'): MobileTimingManifest {
  return parseManifest(raw, source);
}

export function defaultWeightMs(manifest: MobileTimingManifest, project: string): number {
  const projectDefault = manifest.defaultWeightsMs[project];
  if (projectDefault !== undefined) return projectDefault;
  // Unknown projects (for example a project added before the manifest is
  // regenerated) take the heaviest observed default so they never slip into a
  // light shard and extend the tail.
  return Math.max(...Object.values(manifest.defaultWeightsMs));
}

export function resolveWeightMs(
  manifest: MobileTimingManifest,
  relativePath: string,
  project: string
): number {
  const known = manifest.durationsMs[relativePath];
  if (known !== undefined) return known;
  return defaultWeightMs(manifest, project);
}

export function shardOneOverheadMsForRun(
  manifest: MobileTimingManifest,
  env: Record<string, string | undefined> = process.env
): number {
  const override = env.KILO_MOBILE_SHARD1_OVERHEAD_MS;
  if (override !== undefined && override !== '') {
    const parsed = Number(override);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error(
        `vitest-timing-sequencer: KILO_MOBILE_SHARD1_OVERHEAD_MS must be a non-negative number, got ${override}`
      );
    }
    return Math.ceil(parsed);
  }
  return env.CI === 'true' ? manifest.shardOneOverheadMs : 0;
}

export function compareShardableEntries<T>(
  left: ShardableEntry<T>,
  right: ShardableEntry<T>
): number {
  if (left.weightMs !== right.weightMs) return right.weightMs - left.weightMs;
  if (left.path !== right.path) return left.path < right.path ? -1 : 1;
  if (left.project !== right.project) return left.project < right.project ? -1 : 1;
  return 0;
}

function validateShardOptions({ shardCount, shardIndex }: LptOptions): void {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`vitest-timing-sequencer: invalid shard count ${String(shardCount)}`);
  }
  if (
    shardIndex !== undefined &&
    (!Number.isInteger(shardIndex) || shardIndex < 1 || shardIndex > shardCount)
  ) {
    throw new Error(
      `vitest-timing-sequencer: invalid shard ${String(shardIndex)}/${String(shardCount)}; expected 1 <= index <= count`
    );
  }
}

/**
 * Longest-processing-time-first bin packing: sort entries heaviest-first, then
 * assign each to the currently lightest bin. Ties break on lowest bin index and
 * on relative path, so every shard is deterministic, disjoint, and together
 * cover every entry exactly once. Bin 0 (shard 1) starts with the fixed
 * `assert:all` overhead when the runner passes it for the 24-shard gate
 * matrix. If every entry still fits while bin 0 stays empty, the lightest
 * entry from a multi-entry bin moves into bin 0 so a filtered shard run never
 * leaves shard 1 empty.
 */
export function assignLptBins<T>(
  entries: readonly ShardableEntry<T>[],
  options: LptOptions
): ShardableEntry<T>[][] {
  const {
    shardCount,
    shardOneOverheadMs = 0,
    overheadShardCount = MOBILE_GATE_SHARD_COUNT,
  } = options;
  validateShardOptions(options);
  const sorted = [...entries].sort(compareShardableEntries);
  const bins: ShardableEntry<T>[][] = Array.from({ length: shardCount }, () => []);
  const loads = new Array<number>(shardCount).fill(0);
  if (shardCount === overheadShardCount && shardOneOverheadMs > 0) {
    loads[0] = shardOneOverheadMs;
  }
  for (const entry of sorted) {
    let target = 0;
    let targetLoad = loads[0] ?? 0;
    for (let index = 1; index < shardCount; index += 1) {
      const load = loads[index] ?? 0;
      if (load < targetLoad) {
        target = index;
        targetLoad = load;
      }
    }
    bins[target]?.push(entry);
    loads[target] = targetLoad + entry.weightMs;
  }
  for (const bin of bins) bin.sort(compareShardableEntries);
  if (entries.length >= shardCount && (bins[0]?.length ?? 0) === 0) {
    let sourceIndex = -1;
    let lightest: ShardableEntry<T> | undefined;
    for (let index = 1; index < shardCount; index += 1) {
      const bin = bins[index];
      if (!bin || bin.length <= 1) continue;
      const candidate = bin[bin.length - 1];
      if (!candidate) continue;
      if (
        lightest === undefined ||
        candidate.weightMs < lightest.weightMs ||
        (candidate.weightMs === lightest.weightMs &&
          (candidate.path < lightest.path ||
            (candidate.path === lightest.path && candidate.project < lightest.project)))
      ) {
        lightest = candidate;
        sourceIndex = index;
      }
    }
    if (lightest && sourceIndex >= 0) {
      bins[sourceIndex]?.pop();
      bins[0]?.push(lightest);
      bins[0]?.sort(compareShardableEntries);
    }
  }
  return bins;
}

export function selectLptShard<T>(
  entries: readonly ShardableEntry<T>[],
  options: LptOptions & { shardIndex: number }
): ShardableEntry<T>[] {
  validateShardOptions(options);
  return assignLptBins(entries, options)[options.shardIndex - 1] ?? [];
}

export function mobileRelativePath(root: string, moduleId: string): string {
  return relative(root, moduleId).replaceAll('\\', '/');
}

export class MobileTimingSequencer extends BaseSequencer {
  #manifest: MobileTimingManifest | undefined;

  constructor(ctx: Vitest) {
    super(ctx);
  }

  #loadManifest(): MobileTimingManifest {
    this.#manifest ??= loadTimingManifest();
    return this.#manifest;
  }

  #entries(files: readonly TestSpecification[]): ShardableEntry<TestSpecification>[] {
    const manifest = this.#loadManifest();
    const root = this.ctx.config.root;
    return files.map(spec => {
      const path = mobileRelativePath(root, spec.moduleId);
      const project = spec.project?.name ?? '';
      return {
        item: spec,
        path,
        project,
        weightMs: resolveWeightMs(manifest, path, project),
      };
    });
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard) return [...files];
    const manifest = this.#loadManifest();
    const entries = selectLptShard(this.#entries(files), {
      shardCount: shard.count,
      shardIndex: shard.index,
      shardOneOverheadMs: shardOneOverheadMsForRun(manifest),
    });
    return entries.map(entry => entry.item);
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const entries = this.#entries(files).sort(compareShardableEntries);
    return entries.map(entry => entry.item);
  }
}

export default MobileTimingSequencer;
