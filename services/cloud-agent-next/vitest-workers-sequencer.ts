import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaseSequencer, type TestSpecification, type Vitest } from 'vitest/node';
import { z } from 'zod';

// Deterministic duration-weighted sharding for the cloud-agent-next Worker
// integration suite. `scripts/ci/run-cloud-agent-parts.sh` runs it as 96
// `--shard=N/96` jobs; Vitest's default sequencer slices by SHA-1 file count,
// which bunches the slow integration suites into the tail shards. Longest-
// processing-time-first bin packing over the measured per-file durations
// spreads those files across all 96 shards.

export const WORKERS_ROOT = fileURLToPath(new URL('.', import.meta.url));
export const WORKERS_SHARD_COUNT = 96;

const positiveFiniteMs = z.number().finite().positive();

const timingManifestSchema = z.object({
  version: z.literal(1),
  defaultWeightMs: positiveFiniteMs,
  durationsMs: z.record(z.string(), positiveFiniteMs),
});

export type WorkersTimingManifest = {
  version: 1;
  defaultWeightMs: number;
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
}

function parseManifest(raw: unknown, source: string): WorkersTimingManifest {
  const parsed = timingManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `vitest-workers-sequencer: invalid timing manifest ${source}: ${parsed.error.message}`
    );
  }
  const durations = parsed.data.durationsMs;
  if (Object.keys(durations).length === 0) {
    throw new Error(
      `vitest-workers-sequencer: invalid timing manifest ${source}: durationsMs must not be empty`
    );
  }
  const heaviest = Math.max(...Object.values(durations));
  if (parsed.data.defaultWeightMs < heaviest) {
    throw new Error(
      `vitest-workers-sequencer: invalid timing manifest ${source}: defaultWeightMs ${parsed.data.defaultWeightMs} must be at least the heaviest measured weight ${heaviest}`
    );
  }
  return {
    version: parsed.data.version,
    defaultWeightMs: parsed.data.defaultWeightMs,
    durationsMs: durations,
  };
}

export function parseWorkersTimingManifest(
  raw: unknown,
  source = 'manifest'
): WorkersTimingManifest {
  return parseManifest(raw, source);
}

// Per-file test durations in milliseconds measured standalone on the CI VM
// (2027-01-02; the heaviest files were split into balanced halves and their
// weights apportioned by measured test duration). The conservative default
// keeps an unlisted new file from slipping into a light shard until the
// manifest is regenerated.
const RAW_WORKERS_TIMING_MANIFEST = {
  version: 1 as const,
  defaultWeightMs: 28814,
  durationsMs: {
    'test/integration/aws-egress.test.ts': 1347,
    'test/integration/aws-stack-proxy.test.ts': 14943,
    'test/integration/aws-transport.test.ts': 21023,
    'test/integration/cloud-agent-transport-background-reader.test.ts': 6571,
    'test/integration/cloud-agent-transport-settlement.test.ts': 6642,
    'test/integration/cloud-wakeups.test.ts': 521,
    'test/integration/control-plane-route-attempt.test.ts': 181,
    'test/integration/control-plane-scope-handle-part2.test.ts': 4540,
    'test/integration/control-plane-scope-handle.test.ts': 15039,
    'test/integration/control-plane-session-cost-total.test.ts': 4454,
    'test/integration/control-plane-session-live-state.test.ts': 1508,
    'test/integration/control-plane-session-v2-assistant-unknown.test.ts': 3566,
    'test/integration/control-plane-session-v2-command-catalog.test.ts': 2298,
    'test/integration/control-plane-session-v2-e2e-part2.test.ts': 15283,
    'test/integration/control-plane-session-v2-e2e.test.ts': 18920,
    'test/integration/control-plane-session-v2-event-retention.test.ts': 4710,
    'test/integration/control-plane-session-v2-flow-a.test.ts': 14732,
    'test/integration/control-plane-session-v2-flow-b.test.ts': 18875,
    'test/integration/control-plane-session-v2-history.test.ts': 20369,
    'test/integration/control-plane-session-v2-interactions.test.ts': 19442,
    'test/integration/control-plane-session-v2-management.test.ts': 7943,
    'test/integration/control-plane-session-v2-native-events.test.ts': 9230,
    'test/integration/control-plane-session-v2-organization-visibility.test.ts': 1041,
    'test/integration/control-plane-session-v2-reports.test.ts': 11221,
    'test/integration/control-plane-session-v2-rpc-part2.test.ts': 12821,
    'test/integration/control-plane-session-v2-rpc.test.ts': 12878,
    'test/integration/control-plane-session-v2-transport-admission.test.ts': 18082,
    'test/integration/control-plane-session-v2-transport-adoption.test.ts': 20974,
    'test/integration/control-plane-session-v2-transport-bounded-part2.test.ts': 14565,
    'test/integration/control-plane-session-v2-transport-bounded.test.ts': 11931,
    'test/integration/control-plane-session-v2-transport-recovery.test.ts': 16853,
    'test/integration/control-plane-session-v2.test.ts': 10364,
    'test/integration/control-plane-status-badge-v2.test.ts': 7340,
    'test/integration/control-plane-terminal-v2.test.ts': 9937,
    'test/integration/control-plane-workspace-authority.test.ts': 3401,
    'test/integration/control-plane-workspace-snapshots-part2.test.ts': 16638,
    'test/integration/control-plane-workspace-snapshots-tail-part2.test.ts': 11057,
    'test/integration/control-plane-workspace-snapshots-tail-part3.test.ts': 7559,
    'test/integration/control-plane-workspace-snapshots-tail-part4.test.ts': 4090,
    'test/integration/control-plane-workspace-snapshots-tail.test.ts': 4996,
    'test/integration/control-plane-workspace-snapshots.test.ts': 23170,
    'test/integration/control-plane-worktree-changes-v2-part2.test.ts': 12429,
    'test/integration/control-plane-worktree-changes-v2.test.ts': 14211,
    'test/integration/control-plane-worktree-deletion-v2.test.ts': 11439,
    'test/integration/e2e-background.test.ts': 206,
    'test/integration/egress-audit.test.ts': 5352,
    'test/integration/environment-build-secret-reads.test.ts': 1407,
    'test/integration/environment-build.test.ts': 23501,
    'test/integration/factory-session.test.ts': 18598,
    'test/integration/git-token-service-client-rpc.test.ts': 164,
    'test/integration/github-task-outbound.test.ts': 26815,
    'test/integration/hosted-workspace-pull-request-pagination.test.ts': 273,
    'test/integration/kilo-facade-answer-capacity.test.ts': 2915,
    'test/integration/kilo-facade-answer-moved-on.test.ts': 2947,
    'test/integration/kilo-facade-cold-runtime.test.ts': 7155,
    'test/integration/kilo-facade-command-balance.test.ts': 4697,
    'test/integration/kilo-facade-history.test.ts': 4110,
    'test/integration/kilo-facade-native-fence.test.ts': 17366,
    'test/integration/kilo-facade-native-read-binding.test.ts': 1400,
    'test/integration/kilo-facade-system-feed.test.ts': 2520,
    'test/integration/network-secrets.test.ts': 2893,
    'test/integration/preview-port-fetch.test.ts': 503,
    'test/integration/preview-tunnel-admission.test.ts': 3763,
    'test/integration/preview-tunnel-demand.test.ts': 6269,
    'test/integration/preview-tunnel-http-part2.test.ts': 13426,
    'test/integration/preview-tunnel-http.test.ts': 15155,
    'test/integration/preview-tunnel-route.test.ts': 6803,
    'test/integration/preview-tunnel-websocket.test.ts': 4936,
    'test/integration/sandbox-alarm-order.test.ts': 17092,
    'test/integration/sandbox-control-v2-admission-part2.test.ts': 13471,
    'test/integration/sandbox-control-v2-admission.test.ts': 16481,
    'test/integration/sandbox-control-v2-credentials-delivery.test.ts': 19478,
    'test/integration/sandbox-control-v2-credentials-diagnostics.test.ts': 21003,
    'test/integration/sandbox-control-v2-credentials-grants-part2.test.ts': 13992,
    'test/integration/sandbox-control-v2-credentials-grants.test.ts': 12998,
    'test/integration/sandbox-control-v2-environment-snapshots.test.ts': 14907,
    'test/integration/sandbox-control-v2-lifecycle-part2.test.ts': 16125,
    'test/integration/sandbox-control-v2-lifecycle.test.ts': 12689,
    'test/integration/sandbox-control-v2-migrations.test.ts': 681,
    'test/integration/sandbox-control-v2-policy-part2.test.ts': 5308,
    'test/integration/sandbox-control-v2-policy.test.ts': 6412,
    'test/integration/sandbox-control-v2-routes-core.test.ts': 17767,
    'test/integration/sandbox-control-v2-routes-deadlines.test.ts': 15047,
    'test/integration/sandbox-control-v2-routes-idle.test.ts': 16631,
    'test/integration/sandbox-control-v2-routes-reconnect-part2.test.ts': 11712,
    'test/integration/sandbox-control-v2-routes-reconnect.test.ts': 14829,
    'test/integration/sandbox-control-v2-runtime-proxy-authorization.test.ts': 19050,
    'test/integration/sandbox-control-v2-runtime-proxy-prepare-fence.test.ts': 3740,
    'test/integration/sandbox-control-v2-runtime-proxy-signing.test.ts': 6570,
    'test/integration/sandbox-egress-audit-store.test.ts': 776,
    'test/integration/sandbox-runtime-startup.test.ts': 17983,
    'test/integration/sandbox-v1-chat-feed.test.ts': 25964,
    'test/integration/sandbox-v1-terminals.test.ts': 1385,
    'test/integration/sandbox-v1-workspace-admission-part2.test.ts': 17983,
    'test/integration/sandbox-v1-workspace-admission.test.ts': 19258,
    'test/integration/sandbox-v1-workspace-fencing-part2.test.ts': 12443,
    'test/integration/sandbox-v1-workspace-fencing-scm-part2.test.ts': 12072,
    'test/integration/sandbox-v1-workspace-fencing-scm.test.ts': 16679,
    'test/integration/sandbox-v1-workspace-fencing.test.ts': 4837,
    'test/integration/sandbox-v1-workspace-lifecycle-part2.test.ts': 18750,
    'test/integration/sandbox-v1-workspace-lifecycle-terminal-close.test.ts': 16410,
    'test/integration/sandbox-v1-workspace-lifecycle.test.ts': 22744,
    'test/integration/sandbox-v1-workspace-refusal-part2.test.ts': 22216,
    'test/integration/sandbox-v1-workspace-refusal.test.ts': 14271,
    'test/integration/sandbox-v1-workspace-spec.test.ts': 17812,
    'test/integration/sandbox-wrapper-admission.test.ts': 1671,
    'test/integration/sandbox-wrapper-frames.test.ts': 18241,
    'test/integration/scm-broker-parity.test.ts': 761,
    'test/integration/scm-push-framing.test.ts': 26261,
    'test/integration/sentry-durable-object.test.ts': 8648,
    'test/integration/session-stored-skill-tolerance.test.ts': 417,
    'test/integration/session-sync-authorization.test.ts': 21645,
    'test/integration/session-sync-lease.test.ts': 252,
    'test/integration/stream-broadcast-closed-socket.test.ts': 1187,
    'test/integration/stream-ticket-nonce.test.ts': 811,
    'test/integration/uts-feed-socket-revocation-stream.test.ts': 714,
    'test/integration/uts-feed-socket-revocation-unavailable.test.ts': 852,
    'test/integration/uts-feed-socket-revocation.test.ts': 488,
    'test/integration/workspace-artifacts-v2.test.ts': 15991,
    'test/integration/workspace-scm-read-only.test.ts': 659,
    'test/integration/workspace-snapshot-diagnostics.test.ts': 4496,
  },
} as const;

export const WORKERS_TIMING_MANIFEST = parseWorkersTimingManifest(
  RAW_WORKERS_TIMING_MANIFEST,
  'vitest-workers-sequencer'
);

export function resolveWorkersWeightMs(
  manifest: WorkersTimingManifest,
  relativePath: string
): number {
  return manifest.durationsMs[relativePath] ?? manifest.defaultWeightMs;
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
    throw new Error(`vitest-workers-sequencer: invalid shard count ${String(shardCount)}`);
  }
  if (
    shardIndex !== undefined &&
    (!Number.isInteger(shardIndex) || shardIndex < 1 || shardIndex > shardCount)
  ) {
    throw new Error(
      `vitest-workers-sequencer: invalid shard ${String(shardIndex)}/${String(shardCount)}; expected 1 <= index <= count`
    );
  }
}

/**
 * Longest-processing-time-first bin packing: sort entries heaviest-first, then
 * assign each to the currently lightest bin. Ties break on lowest bin index,
 * and entries sort by path, so every shard is deterministic, disjoint, and
 * together cover every entry exactly once.
 */
export function assignLptBins<T>(
  entries: readonly ShardableEntry<T>[],
  options: LptOptions
): ShardableEntry<T>[][] {
  validateShardOptions(options);
  const sorted = [...entries].sort(compareShardableEntries);
  const bins: ShardableEntry<T>[][] = Array.from({ length: options.shardCount }, () => []);
  const loads = new Array<number>(options.shardCount).fill(0);
  for (const entry of sorted) {
    let target = 0;
    let targetLoad = loads[0] ?? 0;
    for (let index = 1; index < options.shardCount; index += 1) {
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
  return bins;
}

export function selectLptShard<T>(
  entries: readonly ShardableEntry<T>[],
  options: LptOptions & { shardIndex: number }
): ShardableEntry<T>[] {
  validateShardOptions(options);
  return assignLptBins(entries, options)[options.shardIndex - 1] ?? [];
}

export function workersRelativePath(root: string, moduleId: string): string {
  return relative(root, moduleId).replaceAll('\\', '/');
}

export class WorkersTimingSequencer extends BaseSequencer {
  #manifest: WorkersTimingManifest | undefined;

  constructor(ctx: Vitest) {
    super(ctx);
  }

  #loadManifest(): WorkersTimingManifest {
    this.#manifest ??= WORKERS_TIMING_MANIFEST;
    return this.#manifest;
  }

  #entries(files: readonly TestSpecification[]): ShardableEntry<TestSpecification>[] {
    const manifest = this.#loadManifest();
    const root = this.ctx.config.root;
    return files.map(spec => {
      const path = workersRelativePath(root, spec.moduleId);
      return {
        item: spec,
        path,
        project: spec.project?.name ?? '',
        weightMs: resolveWorkersWeightMs(manifest, path),
      };
    });
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard) return [...files];
    const entries = selectLptShard(this.#entries(files), {
      shardCount: shard.count,
      shardIndex: shard.index,
    });
    return entries.map(entry => entry.item);
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const entries = this.#entries(files).sort(compareShardableEntries);
    return entries.map(entry => entry.item);
  }
}

export default WorkersTimingSequencer;
