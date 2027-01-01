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
const defaultMaxCachedProjections = 512;
const defaultCacheTtlMs = 5 * 60_000;
const projectionSchema = cloudWakeupSchema
  .pick({ id: true, dueAt: true, mode: true })
  .extend({ orgId: z.uuid() });
const projectionIdSchema = projectionSchema.pick({ id: true });

type WakeupProjection = z.infer<typeof projectionSchema>;
type OrgEvaluationSummary = { holdUntil: number; earlyCapture: boolean };

export interface SandboxWakeupPolicyOptions {
  /** Maximum entries kept in the in-memory projection cache. */
  maxCachedProjections?: number;
  /** How long a hydrated snapshot is served without re-reading Durable Object KV. */
  cacheTtlMs?: number;
}

function isExpired(wakeup: WakeupProjection, now: number) {
  return wakeup.mode === 'stay-awake'
    ? wakeup.dueAt + CLOUD_WAKEUP_HOLD_MARGIN_MS <= now
    : wakeup.dueAt - now < CLOUD_WAKEUP_MIN_SLEEP_MS;
}

export function createSandboxWakeupPolicy(
  kv: DurableObjectStorage['kv'],
  isEnabledForOrg: (orgId: string) => boolean,
  options: SandboxWakeupPolicyOptions = {}
) {
  const maxCachedProjections = Math.max(
    1,
    options.maxCachedProjections ?? defaultMaxCachedProjections
  );
  const cacheTtlMs = Math.max(0, options.cacheTtlMs ?? defaultCacheTtlMs);
  const cache = new Map<string, WakeupProjection>();
  let overflowSummary: Map<string, OrgEvaluationSummary> | null = null;
  let nextAwakeExpiry = Number.POSITIVE_INFINITY;
  let nextSleepExpiry = Number.POSITIVE_INFINITY;
  let hydratedAt = 0;
  let hydrated = false;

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

  function accumulate(
    result: { holdUntil: number; earlyCapture: boolean },
    wakeup: WakeupProjection,
    now: number,
    memo: Map<string, boolean>
  ) {
    if (!isOrgEnabled(memo, wakeup.orgId)) return;
    addContribution(result, wakeup, now);
  }

  function evaluate(result: { holdUntil: number; earlyCapture: boolean }) {
    return {
      holdUntil: result.holdUntil,
      earlyCapture: result.earlyCapture && result.holdUntil === 0,
    };
  }

  function hydrate(now: number) {
    cache.clear();
    overflowSummary = null;
    nextAwakeExpiry = Number.POSITIVE_INFINITY;
    nextSleepExpiry = Number.POSITIVE_INFINITY;
    const memo = new Map<string, boolean>();
    const result = { holdUntil: 0, earlyCapture: false };
    for (const [key, data] of kv.list({ prefix })) {
      const wakeup = projectionSchema.safeParse(data).data;
      if (!wakeup || isExpired(wakeup, now)) {
        kv.delete(key);
        continue;
      }
      if (cache.size < maxCachedProjections) {
        cache.set(key, wakeup);
      } else {
        overflowSummary ??= new Map();
        let summary = overflowSummary.get(wakeup.orgId);
        if (!summary) {
          summary = { holdUntil: 0, earlyCapture: false };
          overflowSummary.set(wakeup.orgId, summary);
        }
        addContribution(summary, wakeup, now);
        if (wakeup.mode === 'stay-awake')
          nextAwakeExpiry = Math.min(nextAwakeExpiry, wakeup.dueAt + CLOUD_WAKEUP_HOLD_MARGIN_MS);
        else if (wakeup.dueAt - now >= CLOUD_WAKEUP_MIN_SLEEP_MS)
          nextSleepExpiry = Math.min(nextSleepExpiry, wakeup.dueAt - CLOUD_WAKEUP_MIN_SLEEP_MS);
      }
      accumulate(result, wakeup, now, memo);
    }
    hydratedAt = now;
    hydrated = true;
    return evaluate(result);
  }

  return {
    add(sessionId: string, orgId: string, wakeup: CloudWakeup) {
      const endedAt = kv.get<number>(`${settledPrefix}${wakeup.id}`);
      if (wakeup.state !== 'pending' || endedAt !== undefined) return;
      const key = `${prefix}${sessionId}`;
      const projection = projectionSchema.parse({ ...wakeup, orgId });
      kv.put(key, projection);
      if (!hydrated) return;
      if (overflowSummary) {
        hydrated = false;
        return;
      }
      if (cache.has(key) || cache.size < maxCachedProjections) cache.set(key, projection);
      else hydrated = false;
    },
    end(sessionId: string, id: string) {
      const key = `${prefix}${sessionId}`;
      const now = Date.now();
      for (const [entry, endedAt] of kv.list<number>({ prefix: settledPrefix })) {
        if (endedAt + projectionRaceWindowMs <= now) kv.delete(entry);
      }
      kv.put(`${settledPrefix}${id}`, now);
      if (projectionIdSchema.safeParse(kv.get(key)).data?.id === id) kv.delete(key);
      if (cache.get(key)?.id === id) cache.delete(key);
      if (overflowSummary) hydrated = false;
    },
    read(now: number) {
      if (!hydrated || now - hydratedAt >= cacheTtlMs) return hydrate(now);
      if (now >= nextAwakeExpiry || now > nextSleepExpiry) return hydrate(now);
      const memo = new Map<string, boolean>();
      const result = { holdUntil: 0, earlyCapture: false };
      for (const [key, wakeup] of cache) {
        if (isExpired(wakeup, now)) {
          cache.delete(key);
          kv.delete(key);
          continue;
        }
        accumulate(result, wakeup, now, memo);
      }
      if (overflowSummary) {
        for (const [orgId, summary] of overflowSummary) {
          if (!isOrgEnabled(memo, orgId)) continue;
          result.holdUntil = Math.max(result.holdUntil, summary.holdUntil);
          result.earlyCapture ||= summary.earlyCapture;
        }
      }
      return evaluate(result);
    },
    invalidate() {
      cache.clear();
      overflowSummary = null;
      nextAwakeExpiry = Number.POSITIVE_INFINITY;
      nextSleepExpiry = Number.POSITIVE_INFINITY;
      hydrated = false;
      hydratedAt = 0;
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
