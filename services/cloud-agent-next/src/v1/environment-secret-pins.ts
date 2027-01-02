import { z } from 'zod';
import { and, eq, isNull, isNotNull } from 'drizzle-orm';
import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import type { EnvironmentOwner } from '@kilocode/cloud-agent-profile';
import { cloudAgentWorktreeLocationSchema } from '@kilocode/session-ingest-contracts';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import { hasRecentEnvironmentSecretRead } from '../environment-secret-reads.js';
import { getSandboxControlStub } from '../sandbox-control/stub.js';
import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import type { Env } from '../types.js';

/**
 * Deleting an environment's AWS network secret deletes the stack's SSM parameter. A live
 * workspace keeps its own reference to that parameter and the version it pinned, so deleting it
 * breaks a running sandbox's egress. This lookup reports which parameters a live workspace still
 * names; the cleanup then keeps them.
 *
 * A workspace-first (version 2) workspace is reached through the Sandbox DO named by the
 * location it was registered with; the stored location is the only place that names it. A
 * chat-owned (version 1) workspace places its sessions in per-session DOs that cannot be found
 * from the worktree alone, so its presence keeps every candidate: an orphaned parameter is
 * recoverable, a broken running sandbox is not.
 */
const MAX_LIVE_WORKSPACES = 100;
/** One budget for the whole report: a wedged DO must not hold the environment write open. */
const PIN_READ_DEADLINE_MS = 10_000;

/**
 * A workspace's spec environment id is immutable once adopted, while `cloud_agent_worktrees`
 * does not store it. Remember sandbox placement -> environment id mappings so repeated secret
 * pin lookups can skip SandboxControl DOs that belong to unrelated environments.
 */
export const WORKSPACE_ENVIRONMENT_CACHE_MAX_ENTRIES = 1024;
export const WORKSPACE_ENVIRONMENT_CACHE_TTL_MS = 15 * 60_000;

type WorkspaceEnvironmentCacheEntry = { environmentId: string; expiresAt: number };

const workspaceEnvironmentCache = new Map<string, WorkspaceEnvironmentCacheEntry>();

function cachedWorkspaceEnvironmentId(sandboxId: string, now: number): string | undefined {
  const entry = workspaceEnvironmentCache.get(sandboxId);
  if (entry === undefined) return undefined;
  if (entry.expiresAt <= now) {
    workspaceEnvironmentCache.delete(sandboxId);
    return undefined;
  }
  // Refresh recency for LRU eviction.
  workspaceEnvironmentCache.delete(sandboxId);
  workspaceEnvironmentCache.set(sandboxId, entry);
  return entry.environmentId;
}

function rememberWorkspaceEnvironmentId(
  sandboxId: string,
  environmentId: string,
  now: number
): void {
  workspaceEnvironmentCache.delete(sandboxId);
  workspaceEnvironmentCache.set(sandboxId, {
    environmentId: environmentId.toLowerCase(),
    expiresAt: now + WORKSPACE_ENVIRONMENT_CACHE_TTL_MS,
  });
  while (workspaceEnvironmentCache.size > WORKSPACE_ENVIRONMENT_CACHE_MAX_ENTRIES) {
    const oldest = workspaceEnvironmentCache.keys().next().value;
    if (oldest === undefined) break;
    workspaceEnvironmentCache.delete(oldest);
  }
}

/** Drop cached workspace environment mappings, optionally for one sandbox only. */
export function invalidateWorkspaceEnvironmentCache(sandboxId?: string): void {
  if (sandboxId === undefined) {
    workspaceEnvironmentCache.clear();
  } else {
    workspaceEnvironmentCache.delete(sandboxId);
  }
}

export type PinnedParameters = (parameters: readonly string[]) => Promise<readonly string[]>;

export type EnvironmentSecretPins = {
  /** False when the lookup cannot prove that no live workspace pins a candidate. */
  safe: boolean;
  parameters: string[];
};

export async function collectEnvironmentSecretPins(
  env: Pick<Env, 'SANDBOX_CONTROL' | 'ENVIRONMENT_BUILD'>,
  db: WorkerDb,
  owner: EnvironmentOwner,
  environmentId: string
): Promise<EnvironmentSecretPins> {
  // PostgreSQL matches a UUID regardless of case; the stored spec and marker are canonical
  // lowercase, so normalize the caller's path id before any comparison.
  const targetEnvironmentId = environmentId.toLowerCase();
  const deadlineAt = Date.now() + PIN_READ_DEADLINE_MS;
  const sessionScope =
    owner.type === 'organization'
      ? eq(cli_sessions_v2.organization_id, owner.id)
      : and(eq(cli_sessions_v2.kilo_user_id, owner.id), isNull(cli_sessions_v2.organization_id));
  let standalone: Array<{ id: string }>;
  try {
    standalone = await db
      .select({ id: cli_sessions_v2.session_id })
      .from(cli_sessions_v2)
      .where(
        and(
          sessionScope,
          isNull(cli_sessions_v2.cloud_agent_worktree_id),
          isNull(cli_sessions_v2.parent_session_id),
          isNotNull(cli_sessions_v2.cloud_agent_session_id)
        )
      )
      .limit(1);
  } catch {
    logPinRefusal('standalone_lookup_failed');
    return { safe: false, parameters: [] };
  }
  if (standalone.length > 0) {
    // A supported standalone sandbox has no worktree row and is not reachable from here, so
    // its pins cannot be ruled out.
    logPinRefusal('standalone_session');
    return { safe: false, parameters: [] };
  }
  let readInFlight: boolean;
  try {
    readInFlight = await hasRecentEnvironmentSecretRead(
      env,
      owner,
      targetEnvironmentId,
      deadlineAt
    );
  } catch {
    logPinRefusal('secret_read_lookup_failed');
    return { safe: false, parameters: [] };
  }
  if (readInFlight) {
    // A start loaded this environment's secret reference before it registered; the cleanup
    // must keep the parameters until that start has pinned them.
    logPinRefusal('secret_read_in_flight');
    return { safe: false, parameters: [] };
  }
  const workspaceScope = and(
    owner.type === 'organization'
      ? eq(cloud_agent_worktrees.organization_id, owner.id)
      : and(
          eq(cloud_agent_worktrees.kilo_user_id, owner.id),
          isNull(cloud_agent_worktrees.organization_id)
        ),
    isNull(cloud_agent_worktrees.deletion_started_at),
    isNull(cloud_agent_worktrees.deletion_completed_at)
  );
  if (workspaceScope === undefined) {
    logPinRefusal('workspace_lookup_failed');
    return { safe: false, parameters: [] };
  }
  let rows: Array<{ version: number; runtimeLocations: unknown }>;
  try {
    rows = await db
      .select({
        version: cloud_agent_worktrees.version,
        runtimeLocations: cloud_agent_worktrees.runtime_locations,
      })
      .from(cloud_agent_worktrees)
      .where(workspaceScope)
      .limit(MAX_LIVE_WORKSPACES + 1);
  } catch {
    logPinRefusal('workspace_lookup_failed');
    return { safe: false, parameters: [] };
  }
  if (rows.length > MAX_LIVE_WORKSPACES) {
    logPinRefusal('too_many_workspaces');
    return { safe: false, parameters: [] };
  }
  // Validate every row before fanning out DO RPCs: one legacy or unplaceable row already proves
  // the lookup cannot be safe, so no SandboxControl Durable Object should be woken.
  let legacy = false;
  let unplaced = false;
  const sandboxIds = new Set<string>();
  for (const row of rows) {
    if (row.version !== 2) {
      legacy = true;
      continue;
    }
    const placed = placedSandboxIds(row.runtimeLocations);
    if (placed.length === 0) {
      // A live version-2 row with no usable placement cannot be read, so nothing proves its
      // parameters are unclaimed.
      unplaced = true;
      continue;
    }
    for (const sandboxId of placed) sandboxIds.add(sandboxId);
  }
  if (legacy || unplaced) {
    if (legacy) logPinRefusal('legacy_workspace');
    if (unplaced) logPinRefusal('workspace_placement_unavailable');
    return { safe: false, parameters: [] };
  }
  const now = Date.now();
  const sandboxIdsToRead: string[] = [];
  for (const sandboxId of sandboxIds) {
    const cachedEnvironmentId = cachedWorkspaceEnvironmentId(sandboxId, now);
    if (cachedEnvironmentId !== undefined && cachedEnvironmentId !== targetEnvironmentId) continue;
    sandboxIdsToRead.push(sandboxId);
  }
  const reads = sandboxIdsToRead.map(sandboxId => readWorkspacePins(env, sandboxId, deadlineAt));
  const results = await Promise.allSettled(reads);
  const parameters = new Set<string>();
  for (const result of results) {
    if (result.status !== 'fulfilled') continue;
    const {
      sandboxId,
      environmentId: pinnedEnvironmentId,
      parameters: pinnedParameters,
    } = result.value;
    if (pinnedEnvironmentId !== null) {
      rememberWorkspaceEnvironmentId(sandboxId, pinnedEnvironmentId, now);
    }
    // A workspace with no recorded environment may still hold secrets from an older
    // configuration; keep its parameters too.
    if (pinnedEnvironmentId !== null && pinnedEnvironmentId.toLowerCase() !== targetEnvironmentId) {
      continue;
    }
    for (const parameter of pinnedParameters) parameters.add(parameter);
  }
  const failed = results.some(result => result.status === 'rejected');
  if (failed) logPinRefusal('workspace_pin_unavailable');
  return { safe: !failed, parameters: [...parameters] };
}

/** The Sandbox DO names a live version-2 workspace registered for its current placement. */
function placedSandboxIds(runtimeLocations: unknown): string[] {
  const parsed = z.array(cloudAgentWorktreeLocationSchema).safeParse(runtimeLocations);
  if (!parsed.success) return [];
  return [...new Set(parsed.data.map(location => location.sandboxId))];
}

function readWorkspacePins(
  env: Pick<Env, 'SANDBOX_CONTROL'>,
  sandboxId: string,
  deadlineAt: number
): Promise<{ sandboxId: string; environmentId: string | null; parameters: string[] }> {
  return withCallScope({ deadlineAt }, async () => ({
    sandboxId,
    ...(await getSandboxControlStub(env, sandboxId, {
      retry: stubRetryForDeadline(deadlineAt),
    }).workspaceNetworkSecretPins()),
  }));
}

/** The candidate filter `networkSecretWrites` accepts. */
export function environmentSecretPins(
  env: Pick<Env, 'SANDBOX_CONTROL' | 'ENVIRONMENT_BUILD'>,
  db: WorkerDb,
  owner: EnvironmentOwner,
  environmentId: string
): PinnedParameters {
  let collected: Promise<EnvironmentSecretPins> | undefined;
  return async parameters => {
    if (parameters.length === 0) return [];
    const result = await (collected ??= collectEnvironmentSecretPins(
      env,
      db,
      owner,
      environmentId
    ));
    return result.safe
      ? parameters.filter(parameter => result.parameters.includes(parameter))
      : [...parameters];
  };
}

function logPinRefusal(reason: string): void {
  logControlDiagnostic(
    'cloud_agent_environment_secret_pin_unverified',
    { reason },
    reason === 'legacy_workspace' ? 'info' : 'warn'
  );
}
