import {
  CLOUD_WAKEUP_HOLD_MARGIN_MS,
  CLOUD_WAKEUP_MIN_SLEEP_MS,
  type CloudWakeup,
} from '../../shared/cloud-wakeup.js';
import { isCloudWakeupEnabledForOrg } from '../../cloud-wakeup-rollout.js';
import type { ControlPlaneRouteSpec } from '../../shared/control-plane-protocol.js';
import { isInteractiveSessionOrigin } from '../../shared/control-plane-permission.js';
import type { AgentSandboxProvider, Env } from '../../types.js';
import type { RouteRecord } from './routes.js';
import { workspaceSnapshotIdentity } from './workspace-snapshot.js';

type WakeupProjection = Pick<CloudWakeup, 'id' | 'dueAt' | 'mode'> & { orgId: string };

function isExpired(wakeup: WakeupProjection, now: number) {
  return wakeup.mode === 'stay-awake'
    ? wakeup.dueAt + CLOUD_WAKEUP_HOLD_MARGIN_MS <= now
    : wakeup.dueAt - now < CLOUD_WAKEUP_MIN_SLEEP_MS;
}

/**
 * In-memory projection of the canonical Session DO wakeups for this sandbox's
 * chats. The Session DO `cloudWakeups` row is the only durable source of truth;
 * callers reconcile this projection from `getWakeup()` results.
 */
export function createSandboxWakeupPolicy(isEnabledForOrg: (orgId: string) => boolean) {
  const projections = new Map<string, WakeupProjection>();

  function isOrgEnabled(memo: Map<string, boolean>, orgId: string) {
    const cached = memo.get(orgId);
    if (cached !== undefined) return cached;
    const enabled = isEnabledForOrg(orgId);
    memo.set(orgId, enabled);
    return enabled;
  }

  function addContribution(
    result: { holdUntil: number; earlyCapture: boolean },
    wakeup: WakeupProjection,
    now: number
  ) {
    if (wakeup.mode === 'stay-awake' && wakeup.dueAt + CLOUD_WAKEUP_HOLD_MARGIN_MS > now)
      result.holdUntil = Math.max(result.holdUntil, wakeup.dueAt + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    if (wakeup.mode === 'sleep' && wakeup.dueAt - now >= CLOUD_WAKEUP_MIN_SLEEP_MS)
      result.earlyCapture = true;
  }

  return {
    /** Applies one canonical wakeup result, or removes the projection when none is pending. */
    apply(
      sessionId: string,
      orgId: string | null | undefined,
      wakeup: CloudWakeup | null,
      now = Date.now()
    ) {
      if (wakeup === null || wakeup.state !== 'pending' || orgId == null) {
        projections.delete(sessionId);
        return;
      }
      const projection: WakeupProjection = {
        id: wakeup.id,
        dueAt: wakeup.dueAt,
        mode: wakeup.mode,
        orgId,
      };
      if (isExpired(projection, now)) {
        projections.delete(sessionId);
        return;
      }
      projections.set(sessionId, projection);
    },
    /** Removes a delivered ended wakeup only when it is still the projected one. */
    end(sessionId: string, id: string) {
      if (projections.get(sessionId)?.id === id) projections.delete(sessionId);
    },
    read(now: number) {
      const memo = new Map<string, boolean>();
      const result = { holdUntil: 0, earlyCapture: false };
      for (const [sessionId, wakeup] of projections) {
        if (isExpired(wakeup, now)) {
          projections.delete(sessionId);
          continue;
        }
        if (!isOrgEnabled(memo, wakeup.orgId)) continue;
        addContribution(result, wakeup, now);
      }
      return {
        holdUntil: result.holdUntil,
        earlyCapture: result.earlyCapture && result.holdUntil === 0,
      };
    },
    sessionIds(): Iterable<string> {
      return projections.keys();
    },
  };
}

/**
 * Whether a route's sandbox, credential source and org can carry Cloud wakeups at all, independent
 * of a connected wrapper's advertised capabilities.
 */
export function wakeupRouteEligible(facts: {
  env: Env;
  sandboxId: string;
  provider: AgentSandboxProvider;
  route: RouteRecord;
}): boolean {
  const { env, route } = facts;
  const source = route.credentialSource;
  return (
    facts.provider === 'cloudflare-containers' &&
    source?.workspaceId !== undefined &&
    isCloudWakeupEnabledForOrg(env, source.orgId) &&
    isInteractiveSessionOrigin(source.createdOnPlatform) &&
    workspaceSnapshotIdentity(facts.sandboxId, route.spec.directory, source) !== null
  );
}

/**
 * The cloud wakeup a route's spec offers its wrapper, or none: `snapshot` when the wrapper can
 * capture the workspace and the route may snapshot it, `stay-awake` only on a local development
 * stack that asks for it.
 */
export function wakeupEligibility(facts: {
  env: Env;
  sandboxId: string;
  provider: AgentSandboxProvider;
  /** What the wrapper advertised on its upgrade; null when its attachment is unreadable. */
  wrapper: { cloudWakeups?: true; runtimeHarness?: string; workspaceSnapshots?: true } | null;
  route: RouteRecord;
  /** Logs why a route may or may not snapshot, so it is asked only once the rest allow a wakeup. */
  snapshotEligible: () => boolean;
}): ControlPlaneRouteSpec['cloudWakeup'] {
  const { env, wrapper } = facts;
  if (
    wrapper?.cloudWakeups !== true ||
    wrapper.runtimeHarness !== 'kilo2' ||
    !wakeupRouteEligible(facts)
  )
    return undefined;
  if (wrapper.workspaceSnapshots === true && facts.snapshotEligible()) return 'snapshot';
  if (env.ENVIRONMENT === 'development' && env.LOCAL_CLOUD_WAKEUPS === '1') return 'stay-awake';
  return undefined;
}
