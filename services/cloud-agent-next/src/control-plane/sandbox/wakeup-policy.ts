import { z } from 'zod';
import {
  CLOUD_WAKEUP_HOLD_MARGIN_MS,
  CLOUD_WAKEUP_MIN_SLEEP_MS,
  cloudWakeupSchema,
  type CloudWakeup,
} from '../../shared/cloud-wakeup.js';
import { isCloudWakeupEnabledForOrg } from '../../cloud-wakeup-rollout.js';
import type { ControlPlaneRouteSpec } from '../../shared/control-plane-protocol.js';
import { isInteractiveSessionOrigin } from '../../shared/control-plane-permission.js';
import type { AgentSandboxProvider, Env } from '../../types.js';
import type { RouteRecord } from './routes.js';
import { workspaceSnapshotIdentity } from './workspace-snapshot.js';

const prefix = 'cloud-wakeup/';
const settledPrefix = 'cloud-wakeup-settled/';
const projectionRaceWindowMs = 60_000;
const projectionSchema = cloudWakeupSchema
  .pick({ id: true, dueAt: true, mode: true })
  .extend({ orgId: z.uuid() });

export function createSandboxWakeupPolicy(
  kv: DurableObjectStorage['kv'],
  isEnabledForOrg: (orgId: string) => boolean
) {
  return {
    add(sessionId: string, orgId: string, wakeup: CloudWakeup) {
      const endedAt = kv.get<number>(`${settledPrefix}${wakeup.id}`);
      if (wakeup.state === 'pending' && endedAt === undefined)
        kv.put(`${prefix}${sessionId}`, projectionSchema.parse({ ...wakeup, orgId }));
    },
    end(sessionId: string, id: string) {
      const key = `${prefix}${sessionId}`;
      const now = Date.now();
      for (const [entry, endedAt] of kv.list<number>({ prefix: settledPrefix })) {
        if (endedAt + projectionRaceWindowMs <= now) kv.delete(entry);
      }
      kv.put(`${settledPrefix}${id}`, now);
      if (projectionSchema.pick({ id: true }).safeParse(kv.get(key)).data?.id !== id) return;
      kv.delete(key);
    },
    read(now: number) {
      let holdUntil = 0;
      let earlyCapture = false;
      for (const [, data] of kv.list({ prefix })) {
        const wakeup = projectionSchema.safeParse(data).data;
        if (!wakeup || !isEnabledForOrg(wakeup.orgId)) continue;
        if (wakeup.mode === 'stay-awake' && wakeup.dueAt + CLOUD_WAKEUP_HOLD_MARGIN_MS > now)
          holdUntil = Math.max(holdUntil, wakeup.dueAt + CLOUD_WAKEUP_HOLD_MARGIN_MS);
        if (wakeup.mode === 'sleep' && wakeup.dueAt - now >= CLOUD_WAKEUP_MIN_SLEEP_MS)
          earlyCapture = true;
      }
      return { holdUntil, earlyCapture: earlyCapture && holdUntil === 0 };
    },
  };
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
  const { env, wrapper, route } = facts;
  const source = route.credentialSource;
  if (
    wrapper?.cloudWakeups !== true ||
    wrapper.runtimeHarness !== 'kilo2' ||
    facts.provider !== 'cloudflare-containers' ||
    source?.workspaceId === undefined ||
    !isCloudWakeupEnabledForOrg(env, source.orgId) ||
    !isInteractiveSessionOrigin(source.createdOnPlatform) ||
    workspaceSnapshotIdentity(facts.sandboxId, route.spec.directory, source) === null
  )
    return undefined;
  if (wrapper.workspaceSnapshots === true && facts.snapshotEligible()) return 'snapshot';
  if (env.ENVIRONMENT === 'development' && env.LOCAL_CLOUD_WAKEUPS === '1') return 'stay-awake';
  return undefined;
}
