import { and, eq, isNull, isNotNull } from 'drizzle-orm';
import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import type { EnvironmentOwner } from '@kilocode/cloud-agent-profile';
import { hasRecentEnvironmentSecretRead } from '../environment-secret-reads.js';
import { hashToSandboxId } from '../sandbox-id.js';
import { getSandboxControlStub } from '../sandbox-control/stub.js';
import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import type { Env } from '../types.js';

/**
 * Deleting an environment's AWS network secret deletes the stack's SSM parameter. A live
 * workspace keeps its own reference to that parameter and the version it pinned, so deleting it
 * breaks a running sandbox's egress. This lookup reports which parameters a live workspace still
 * names; the cleanup then keeps them.
 *
 * A workspace-first (version 2) workspace is reached through its own Sandbox DO. A chat-owned
 * (version 1) workspace places its sessions in per-session DOs that cannot be found from the
 * worktree alone, so its presence keeps every candidate: an orphaned parameter is recoverable,
 * a broken running sandbox is not.
 */
const MAX_LIVE_WORKSPACES = 100;

export type PinnedParameters = (parameters: readonly string[]) => Promise<readonly string[]>;

export type EnvironmentSecretPins = {
  /** False when the lookup cannot prove that no live workspace pins a candidate. */
  safe: boolean;
  parameters: string[];
};

export async function collectEnvironmentSecretPins(
  env: Pick<Env, 'SANDBOX_CONTROL'>,
  db: WorkerDb,
  owner: EnvironmentOwner,
  environmentId: string
): Promise<EnvironmentSecretPins> {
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
    readInFlight = await hasRecentEnvironmentSecretRead(db, environmentId);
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
  let rows: Array<{ worktreeId: string; version: number }>;
  try {
    rows = await db
      .select({
        worktreeId: cloud_agent_worktrees.worktree_id,
        version: cloud_agent_worktrees.version,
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
  const legacy = rows.some(row => row.version !== 2);
  const results = await Promise.allSettled(
    rows
      .filter(row => row.version === 2)
      .map(async row => {
        const sandboxId = await hashToSandboxId(row.worktreeId, 'ses');
        return await getSandboxControlStub(env, sandboxId).workspaceNetworkSecretPins();
      })
  );
  const parameters = new Set<string>();
  for (const result of results) {
    if (result.status !== 'fulfilled') continue;
    const pins = result.value;
    // A workspace with no recorded environment may still hold secrets from an older
    // configuration; keep its parameters too.
    if (pins.environmentId !== null && pins.environmentId !== environmentId) continue;
    for (const parameter of pins.parameters) parameters.add(parameter);
  }
  const failed = results.some(result => result.status === 'rejected');
  if (legacy) logPinRefusal('legacy_workspace');
  if (failed) logPinRefusal('workspace_pin_unavailable');
  return { safe: !legacy && !failed, parameters: [...parameters] };
}

/** The candidate filter `networkSecretWrites` accepts. */
export function environmentSecretPins(
  env: Pick<Env, 'SANDBOX_CONTROL'>,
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
