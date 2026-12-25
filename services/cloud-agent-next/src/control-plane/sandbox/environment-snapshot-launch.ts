import { withTimeout } from '@kilocode/worker-utils';
import { workspaceFailureUserMessage } from '@kilocode/worker-utils/cloud-agent-failure';
import type { WorkspaceSpecRecord } from './workspace-spec.js';
import type { EnvironmentBuild } from '../../environment-build/environment-build-do.js';
import type { SnapshotResolution } from '../../environment-build/coordinator.js';
import { SNAPSHOT_LOOKUP_BUDGET_MS } from '../../environment-build/policy.js';
import type { BuildAdmission } from '../../environment-build/sqlite-schema.js';
import {
  sameEnvironmentScope,
  type SessionEnvironmentReference,
} from '../../environment-build/reference.js';
import { isTerminal } from '../../environment-build/store.js';
import type {
  SnapshotProvider,
  SnapshotRestoreRequest,
  SnapshotStartFailureReason,
} from '../../sandbox-control/snapshots.js';
import {
  environmentWorkspaceDirectory,
  ISOLATED_CONTAINER_WORKSPACE_PATH,
} from '../../shared/environment-workspace.js';
import type { RouteRecord } from './routes.js';

export type EnvironmentLaunchCandidate = {
  reference: SessionEnvironmentReference;
  actorUserId: string;
  /**
   * How many leading setup commands the admitted environment supplies. A
   * non-zero count means the session may only start from that environment's
   * published snapshot; a miss is a failure, never a base-image start.
   */
  buildCommands: number;
};

export type EnvironmentCandidateResult =
  | { candidate: EnvironmentLaunchCandidate }
  | {
      reason:
        | 'no_preparing_routes'
        | 'no_environment'
        | 'not_isolated'
        | 'multiple_environments'
        | 'no_actor';
    };

/** Whether a route sits at the cwd an isolated sandbox gives its admitted environment. */
function routeAtExpectedDirectory(route: RouteRecord): boolean {
  return (
    route.spec.directory ===
    environmentWorkspaceDirectory({
      sessionDirectory: ISOLATED_CONTAINER_WORKSPACE_PATH,
      environment: route.environment,
    })
  );
}

export function environmentLaunchCandidate(
  routes: readonly RouteRecord[]
): EnvironmentCandidateResult {
  const preparing = routes.filter(route => route.state === 'preparing');
  if (preparing.length === 0) return { reason: 'no_preparing_routes' };
  if (preparing.some(route => !routeAtExpectedDirectory(route))) {
    return { reason: 'not_isolated' };
  }
  const [first] = preparing;
  const reference = first?.environment ?? null;
  if (reference === null) return { reason: 'no_environment' };
  // One snapshot serves the routes only when they admitted the same environment
  // at the same revision: a route on another revision may need other setup.
  const same = preparing.every(
    route =>
      route.environment !== null &&
      route.environment.configurationRevision === reference.configurationRevision &&
      sameEnvironmentScope(route.environment, reference)
  );
  if (!same) return { reason: 'multiple_environments' };
  const actorUserId = first?.credentialSource?.userId;
  if (actorUserId === undefined) return { reason: 'no_actor' };
  const buildCommands = Math.max(
    ...preparing.map(route => route.spec.environmentSetupCommandCount ?? 0)
  );
  return { candidate: { reference, actorUserId, buildCommands } };
}

/**
 * The environment candidate a workspace owns before its first chat. A routed
 * candidate reads the route's admitted environment; a workspace-first one reads
 * the persisted environment pin, so the requested build is never replaced by a
 * plain image.
 */
export function workspaceEnvironmentLaunchCandidate(
  workspace: WorkspaceSpecRecord | null
): EnvironmentCandidateResult {
  const reference = workspace?.spec.environment ?? null;
  if (reference === null) return { reason: 'no_environment' };
  return {
    candidate: {
      reference,
      actorUserId: workspace?.spec.owner.userId ?? '',
      buildCommands: workspace?.spec.environmentSetupCommandCount ?? 0,
    },
  };
}

export type EnvironmentLookup =
  | { kind: 'resolved'; resolution: SnapshotResolution }
  | { kind: 'timeout' }
  | { kind: 'unavailable' };

/**
 * One bounded lookup: at most `SNAPSHOT_LOOKUP_BUDGET_MS`, capped by what is left
 * of the launch deadline. A timeout does not cancel coordinator work; admission
 * is idempotent, so a later lookup returns the same build.
 */
export async function lookupEnvironmentSnapshot(input: {
  namespace: DurableObjectNamespace<EnvironmentBuild> | undefined;
  candidate: EnvironmentLaunchCandidate;
  /** The session's pinned provider; the coordinator compares snapshots against it. */
  provider: SnapshotProvider;
  /** Set for a `/v1` workspace: a build this lookup admits needs its live entitlement. */
  admission?: BuildAdmission;
  launchDeadlineAt: number;
  now?: () => number;
}): Promise<EnvironmentLookup> {
  const now = input.now ?? Date.now;
  if (input.namespace === undefined) return { kind: 'unavailable' };
  const deadlineAt = Math.min(now() + SNAPSHOT_LOOKUP_BUDGET_MS, input.launchDeadlineAt);
  const stub = input.namespace.getByName(input.candidate.reference.environmentId);
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const remaining = deadlineAt - now();
    if (remaining <= 0) return { kind: 'timeout' };
    let timedOut = false;
    try {
      const resolution = (await withTimeout(
        stub.resolveSnapshot({
          reference: input.candidate.reference,
          actorUserId: input.candidate.actorUserId,
          provider: input.provider,
          ...(input.admission === undefined ? {} : { admission: input.admission }),
        }),
        remaining,
        'Environment snapshot lookup timed out',
        () => {
          timedOut = true;
        }
      )) as SnapshotResolution;
      return { kind: 'resolved', resolution };
    } catch {
      if (timedOut) return { kind: 'timeout' };
    }
  }
  return { kind: 'unavailable' };
}

export function snapshotStart(resolution: SnapshotResolution): SnapshotRestoreRequest | undefined {
  const snapshot = resolution.snapshot;
  if (snapshot === null) return undefined;
  return {
    kind: 'environment',
    buildId: snapshot.buildId,
    snapshotId: snapshot.snapshotId,
    provider: snapshot.provider,
    baseImage: snapshot.baseImage,
    ...(snapshot.stale === 'image' && resolution.currentBaseImage != null
      ? { currentBaseImage: resolution.currentBaseImage }
      : {}),
  };
}

export type EnvironmentSnapshotBlockReason =
  | 'environment_lookup_timeout'
  | 'environment_lookup_unavailable'
  | 'environment_not_built'
  | 'environment_building'
  | 'environment_build_failed'
  | 'environment_build_backoff'
  | 'environment_build_unavailable'
  | 'environment_snapshot_expired'
  | 'environment_snapshot_incompatible'
  | 'environment_snapshot_unavailable'
  | 'environment_snapshot_start_failed'
  | 'environment_not_supported';

/**
 * A blocked start for an environment that has build commands. `environmentId`
 * and `buildId` identify the build a client links to; there is no URL route for
 * the environment build, so the client opens its build panel from these values.
 */
export type EnvironmentSnapshotBlock = {
  reason: EnvironmentSnapshotBlockReason;
  detail: string;
  environmentId: string;
  buildId: string | null;
};

export type EnvironmentSnapshotDecision =
  | { kind: 'start'; snapshot: SnapshotRestoreRequest | undefined }
  | { kind: 'blocked'; block: EnvironmentSnapshotBlock };

// Keep user-facing recovery instructions consistent while retaining precise
// failure reasons in the control plane and diagnostics.
export const ENVIRONMENT_SNAPSHOT_MESSAGES = {
  rebuild: 'Environment snapshot is unavailable. Rebuild the environment.',
  startFailed: `${workspaceFailureUserMessage('environment_snapshot_required')}. Send the message again to retry. Rebuild the environment only if this failure repeats.`,
  retry: 'Environment snapshot is temporarily unavailable. Try again.',
  networkSecretConfiguration:
    'Network secret configuration is invalid. Check the allowed domains before rebuilding.',
  unsupported: 'Environment snapshots are not supported for this session.',
  newSession: 'This session cannot use the environment snapshot. Start a new session.',
  providerMismatch:
    "This session runs on different compute than the environment's snapshot. Use the environment's compute.",
} as const;

function buildIdOf(resolution: SnapshotResolution): string | null {
  if (resolution.admission.status === 'admitted' || resolution.admission.status === 'active') {
    return resolution.admission.buildId;
  }
  return resolution.build?.buildId ?? null;
}

function buildIsActive(resolution: SnapshotResolution): boolean {
  return resolution.build != null && !isTerminal(resolution.build.state);
}

function blockedEnvironment(
  candidate: EnvironmentLaunchCandidate,
  resolution: SnapshotResolution
): EnvironmentSnapshotBlock {
  const environmentId = candidate.reference.environmentId;
  const buildId = buildIdOf(resolution);
  switch (resolution.reason) {
    case 'unsupported':
      return {
        reason: 'environment_not_supported',
        detail: ENVIRONMENT_SNAPSHOT_MESSAGES.unsupported,
        environmentId,
        buildId,
      };
    case 'provider_mismatch':
      return {
        reason: 'environment_not_supported',
        detail: ENVIRONMENT_SNAPSHOT_MESSAGES.providerMismatch,
        environmentId,
        buildId,
      };
    case 'deleted':
      return {
        reason: 'environment_snapshot_unavailable',
        detail: 'This environment was deleted. Choose another environment.',
        environmentId,
        buildId,
      };
    case 'newer_than_session':
      return {
        reason: 'environment_snapshot_unavailable',
        detail: ENVIRONMENT_SNAPSHOT_MESSAGES.newSession,
        environmentId,
        buildId,
      };
    case 'scope_mismatch':
    case 'expired':
    case 'incompatible':
    case 'missing':
      break;
  }
  switch (resolution.admission.status) {
    case 'admitted':
    case 'active':
      return {
        reason: 'environment_building',
        detail: 'Environment is building. Retry when it finishes.',
        environmentId,
        buildId,
      };
    case 'skipped':
      switch (resolution.admission.reason) {
        case 'network_secret_configuration_invalid':
          return {
            reason: 'environment_build_failed',
            detail: ENVIRONMENT_SNAPSHOT_MESSAGES.networkSecretConfiguration,
            environmentId,
            buildId,
          };
        case 'backoff':
          if (buildIsActive(resolution)) {
            return {
              reason: 'environment_building',
              detail: 'Environment is building. Retry when it finishes.',
              environmentId,
              buildId,
            };
          }
          return resolution.build?.state === 'failed' || resolution.build?.outcome === 'failed'
            ? {
                reason: 'environment_build_failed',
                detail: 'Environment build failed. Check the build logs and rebuild.',
                environmentId,
                buildId,
              }
            : {
                reason: 'environment_build_backoff',
                detail: 'Environment build paused after failures. Try again later.',
                environmentId,
                buildId,
              };
        case 'container_limit_reached':
          return {
            reason: 'environment_build_unavailable',
            detail: 'Container limit reached. Retry when a container is available.',
            environmentId,
            buildId,
          };
        case 'build_in_progress':
          if (resolution.reason === 'scope_mismatch') {
            return {
              reason: 'environment_snapshot_unavailable',
              detail: ENVIRONMENT_SNAPSHOT_MESSAGES.newSession,
              environmentId,
              buildId,
            };
          }
          return {
            reason: 'environment_building',
            detail: 'Environment is building. Retry when it finishes.',
            environmentId,
            buildId,
          };
        case 'cleanup_pending':
          return {
            reason: 'environment_building',
            detail: 'Environment is building. Retry when it finishes.',
            environmentId,
            buildId,
          };
        case 'unsupported':
          return {
            reason: 'environment_not_supported',
            detail: ENVIRONMENT_SNAPSHOT_MESSAGES.unsupported,
            environmentId,
            buildId,
          };
        case 'revision_superseded':
          return {
            reason: 'environment_snapshot_unavailable',
            detail: ENVIRONMENT_SNAPSHOT_MESSAGES.newSession,
            environmentId,
            buildId,
          };
        case 'environment_deleted':
          return {
            reason: 'environment_snapshot_unavailable',
            detail: 'This environment was deleted. Choose another environment.',
            environmentId,
            buildId,
          };
        case 'unavailable':
          return {
            reason: 'environment_build_unavailable',
            detail: ENVIRONMENT_SNAPSHOT_MESSAGES.retry,
            environmentId,
            buildId,
          };
      }
      break;
    case 'not_needed':
      if (resolution.reason === 'scope_mismatch') {
        return {
          reason: 'environment_snapshot_unavailable',
          detail: ENVIRONMENT_SNAPSHOT_MESSAGES.newSession,
          environmentId,
          buildId,
        };
      }
      if (resolution.reason === 'expired') {
        return {
          reason: 'environment_snapshot_expired',
          detail: ENVIRONMENT_SNAPSHOT_MESSAGES.rebuild,
          environmentId,
          buildId,
        };
      }
      if (resolution.reason === 'incompatible') {
        return {
          reason: 'environment_snapshot_incompatible',
          detail: ENVIRONMENT_SNAPSHOT_MESSAGES.rebuild,
          environmentId,
          buildId,
        };
      }
      return {
        reason: 'environment_not_built',
        detail: 'Environment has no snapshot. Build the environment first.',
        environmentId,
        buildId,
      };
  }
}

function blockedLookup(
  candidate: EnvironmentLaunchCandidate,
  lookup: { kind: 'timeout' } | { kind: 'unavailable' }
): EnvironmentSnapshotBlock {
  return {
    reason:
      lookup.kind === 'timeout' ? 'environment_lookup_timeout' : 'environment_lookup_unavailable',
    detail: ENVIRONMENT_SNAPSHOT_MESSAGES.retry,
    environmentId: candidate.reference.environmentId,
    buildId: null,
  };
}

/** The final state after a required environment snapshot start failed and was not retried again. */
export function environmentSnapshotStartBlock(
  candidate: EnvironmentLaunchCandidate,
  buildId: string | null,
  failureReason: SnapshotStartFailureReason = 'transient'
): EnvironmentSnapshotBlock {
  const block = { environmentId: candidate.reference.environmentId, buildId };
  switch (failureReason) {
    case 'expired':
      return {
        ...block,
        reason: 'environment_snapshot_expired',
        detail: ENVIRONMENT_SNAPSHOT_MESSAGES.rebuild,
      };
    case 'image_mismatch':
    case 'provenance':
    case 'unsupported':
      return {
        ...block,
        reason: 'environment_snapshot_incompatible',
        detail: ENVIRONMENT_SNAPSHOT_MESSAGES.rebuild,
      };
    case 'missing':
      return {
        ...block,
        reason: 'environment_snapshot_unavailable',
        detail: ENVIRONMENT_SNAPSHOT_MESSAGES.rebuild,
      };
    case 'transient':
      return {
        ...block,
        reason: 'environment_snapshot_start_failed',
        detail: ENVIRONMENT_SNAPSHOT_MESSAGES.startFailed,
      };
  }
}
/**
 * The startup source for an environment session. An environment with build
 * commands must start from its compatible published snapshot: a miss, a build
 * in progress, a failed build or an unavailable lookup blocks the start with a
 * precise reason and the build to open. Environments without build commands
 * keep the ordinary image start.
 */
export function environmentSnapshotDecision(
  candidate: EnvironmentLaunchCandidate,
  lookup: EnvironmentLookup
): EnvironmentSnapshotDecision {
  if (lookup.kind !== 'resolved') {
    return candidate.buildCommands === 0
      ? {
          kind: 'start',
          snapshot: undefined,
        }
      : { kind: 'blocked', block: blockedLookup(candidate, lookup) };
  }
  const snapshot = snapshotStart(lookup.resolution);
  if (candidate.buildCommands === 0 || snapshot !== undefined) {
    return {
      kind: 'start',
      snapshot,
    };
  }
  return { kind: 'blocked', block: blockedEnvironment(candidate, lookup.resolution) };
}
