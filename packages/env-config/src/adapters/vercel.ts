import { z } from 'zod';
import { ProtectedVarConflictError, type ReconcilePlan } from '../diff';
import { fetchWithRetry, RemoteApiError, type HttpRetryOptions } from './http';

const VERCEL_API_BASE = 'https://api.vercel.com';
const VERCEL_USER_AGENT = 'kilo-env-config';

const VercelEnvRecordSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  value: z.string().optional(),
  type: z.string().min(1),
  target: z.union([z.array(z.string()), z.string()]).optional(),
  customEnvironmentIds: z.array(z.string()).optional(),
  gitBranch: z.string().nullable().optional(),
});

const VercelEnvListResponseSchema = z.object({
  envs: z.array(VercelEnvRecordSchema),
});

const VercelCreatedItemSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1).optional(),
  type: z.string().optional(),
});

const VercelCreateResponseSchema = z.object({
  created: z.union([VercelCreatedItemSchema, z.array(VercelCreatedItemSchema).min(1)]).optional(),
  failed: z
    .array(
      z.object({
        error: z.object({ code: z.string().optional() }).optional(),
      })
    )
    .optional(),
  id: z.string().min(1).optional(),
});

export type VercelManagedRecord = {
  id: string;
  key: string;
  value: string;
};

export type VercelReadResult = {
  current: Map<string, string>;
  records: Map<string, VercelManagedRecord>;
  /**
   * Keys skipped because they are encrypted/sensitive/secret/system, branch-scoped, or shared
   * across non-production/custom environments (cannot be atomically split via Vercel REST API).
   */
  skippedProtected: string[];
};

export type VercelTargetScope = {
  projectId: string;
  projectName: string;
  teamId?: string;
};

export type VercelAdapterDeps = {
  token: string;
  apiBase?: string;
  retry?: HttpRetryOptions;
};

function teamQuery(teamId: string | undefined): string {
  return teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';
}

function buildHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'User-Agent': VERCEL_USER_AGENT,
    'Content-Type': 'application/json',
  };
}

function normalizeTargets(target: string[] | string | undefined): string[] {
  if (target === undefined) return [];
  return Array.isArray(target) ? target : [target];
}

/**
 * Reads ONLY production-exclusive `type === 'plain'` environment variables from a Vercel project.
 *
 * Safety invariants:
 * - Any `encrypted`, `sensitive`, `secret`, `system`, or `gitBranch`-scoped record is classified as
 *   protected and never modified or deleted.
 * - Any `plain` record shared with `preview`, `development`, or `customEnvironmentIds` is also
 *   classified as protected so the reconciler never performs a non-atomic detach-then-create split
 *   that could briefly drop a live production binding.
 */
export async function readVercelProductionPlainVars(
  scope: VercelTargetScope,
  deps: VercelAdapterDeps
): Promise<VercelReadResult> {
  const apiBase = deps.apiBase ?? VERCEL_API_BASE;
  const url = `${apiBase}/v9/projects/${encodeURIComponent(scope.projectId)}/env${teamQuery(scope.teamId)}`;
  const response = await fetchWithRetry(
    url,
    { method: 'GET', headers: buildHeaders(deps.token) },
    deps.retry
  );

  if (!response.ok) {
    throw new RemoteApiError(
      `Vercel list env failed (${String(response.status)}) for ${scope.projectName}`,
      response.status,
      response.status === 429 || response.status >= 500
    );
  }

  const body: unknown = await response.json();
  const parsed = VercelEnvListResponseSchema.parse(body);

  const current = new Map<string, string>();
  const records = new Map<string, VercelManagedRecord>();
  const skippedProtected: string[] = [];

  for (const item of parsed.envs) {
    const targets = normalizeTargets(item.target);
    if (!targets.includes('production')) continue;

    const otherTargets = targets.filter(t => t !== 'production');
    const hasCustomEnvs = (item.customEnvironmentIds?.length ?? 0) > 0;
    const isBranchScoped = item.gitBranch !== undefined && item.gitBranch !== null;

    if (item.type !== 'plain' || isBranchScoped || otherTargets.length > 0 || hasCustomEnvs) {
      skippedProtected.push(item.key);
      continue;
    }

    const value = item.value ?? '';
    current.set(item.key, value);
    records.set(item.key, {
      id: item.id,
      key: item.key,
      value,
    });
  }

  return { current, records, skippedProtected };
}

/**
 * Applies a reconciliation plan to production-exclusive Vercel `plain` environment variables.
 * Every update and delete targets the exact verified record ID; every create validates the
 * response payload (`failed` array empty and record created).
 */
export async function applyVercelPlan(
  scope: VercelTargetScope,
  plan: ReconcilePlan,
  existingRecords: ReadonlyMap<string, VercelManagedRecord>,
  deps: VercelAdapterDeps
): Promise<void> {
  if (plan.conflicts.length > 0) {
    throw new ProtectedVarConflictError(plan.targetId, plan.conflicts);
  }

  const apiBase = deps.apiBase ?? VERCEL_API_BASE;
  const headers = buildHeaders(deps.token);
  const query = teamQuery(scope.teamId);
  const createUrl = `${apiBase}/v10/projects/${encodeURIComponent(scope.projectId)}/env${query}`;
  const itemBase = `${apiBase}/v9/projects/${encodeURIComponent(scope.projectId)}/env`;

  for (const op of plan.creates) {
    const response = await fetchWithRetry(
      createUrl,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          key: op.key,
          value: op.value,
          type: 'plain',
          target: ['production'],
        }),
      },
      deps.retry
    );
    if (!response.ok) {
      throw new RemoteApiError(
        `Vercel create env '${op.key}' failed (${String(response.status)}) on ${scope.projectName}`,
        response.status,
        response.status === 429 || response.status >= 500
      );
    }
    const rawBody: unknown = await response.json();
    const parsed = VercelCreateResponseSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new Error(`Vercel create env '${op.key}' returned an unexpected response body`);
    }
    if (parsed.data.failed && parsed.data.failed.length > 0) {
      const reason = parsed.data.failed[0]?.error?.code ?? 'failed';
      throw new Error(
        `Vercel create env '${op.key}' reported partial failure (${reason}) on ${scope.projectName}`
      );
    }
    const createdItem = Array.isArray(parsed.data.created)
      ? parsed.data.created[0]
      : parsed.data.created;
    const createdId = createdItem?.id ?? parsed.data.id;
    if (!createdId) {
      throw new Error(
        `Vercel create env '${op.key}' returned no created record ID on ${scope.projectName}`
      );
    }
    if (createdItem?.key !== undefined && createdItem.key !== op.key) {
      throw new Error(
        `Vercel create env '${op.key}' returned mismatched key on ${scope.projectName}`
      );
    }
  }

  const reverifyEligible = async (
    action: 'update' | 'delete',
    key: string,
    id: string
  ): Promise<void> => {
    const checkResp = await fetchWithRetry(
      `${itemBase}/${encodeURIComponent(id)}${query}`,
      { method: 'GET', headers },
      deps.retry
    );
    if (!checkResp.ok) {
      throw new RemoteApiError(
        `Refusing Vercel ${action} for '${key}': live eligibility re-check failed (${String(checkResp.status)}) on ${scope.projectName}`,
        checkResp.status,
        checkResp.status === 429 || checkResp.status >= 500
      );
    }
    const raw: unknown = await checkResp.json();
    const parsed = VercelEnvRecordSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(
        `Refusing Vercel ${action} for '${key}': unexpected live record shape on ${scope.projectName}`
      );
    }
    const targets = normalizeTargets(parsed.data.target);
    const otherTargets = targets.filter(t => t !== 'production');
    const hasCustomEnvs = (parsed.data.customEnvironmentIds?.length ?? 0) > 0;
    const isBranchScoped = parsed.data.gitBranch !== undefined && parsed.data.gitBranch !== null;
    const stillEligible =
      parsed.data.id === id &&
      parsed.data.key === key &&
      parsed.data.type === 'plain' &&
      targets.includes('production') &&
      otherTargets.length === 0 &&
      !hasCustomEnvs &&
      !isBranchScoped;
    if (!stillEligible) {
      throw new Error(
        `Refusing Vercel ${action} for '${key}': record '${id}' is no longer an eligible production-exclusive plain variable`
      );
    }
  };

  for (const op of plan.updates) {
    const existing = existingRecords.get(op.key);
    if (!existing) {
      throw new Error(
        `Refusing Vercel update for '${op.key}': no eligible production-exclusive plaintext record found`
      );
    }
    await reverifyEligible('update', op.key, existing.id);
    const response = await fetchWithRetry(
      `${itemBase}/${encodeURIComponent(existing.id)}${query}`,
      {
        method: 'PATCH',
        headers,
        redirect: 'manual',
        // Value-only PATCH: never re-specify type or target so an update cannot alter record protection.
        body: JSON.stringify({
          value: op.after,
        }),
      },
      deps.retry
    );
    if (!response.ok) {
      throw new RemoteApiError(
        `Vercel update env '${op.key}' failed (${String(response.status)}) on ${scope.projectName}`,
        response.status,
        response.status === 429 || response.status >= 500
      );
    }
  }

  for (const op of plan.deletes) {
    const existing = existingRecords.get(op.key);
    if (!existing) {
      throw new Error(
        `Refusing Vercel delete for '${op.key}': no eligible production-exclusive plaintext record found`
      );
    }
    await reverifyEligible('delete', op.key, existing.id);
    const response = await fetchWithRetry(
      `${itemBase}/${encodeURIComponent(existing.id)}${query}`,
      { method: 'DELETE', headers, redirect: 'manual' },
      deps.retry
    );
    if (!response.ok && response.status !== 404) {
      throw new RemoteApiError(
        `Vercel delete env '${op.key}' failed (${String(response.status)}) on ${scope.projectName}`,
        response.status,
        response.status === 429 || response.status >= 500
      );
    }
  }
}
