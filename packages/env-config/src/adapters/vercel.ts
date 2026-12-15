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

export type VercelManagedRecord = {
  id: string;
  key: string;
  value: string;
  /** All built-in Vercel targets currently attached to this record. */
  targets: string[];
  /** Any custom Vercel environment IDs also attached to this record. */
  customEnvironmentIds: string[];
};

export type VercelReadResult = {
  current: Map<string, string>;
  records: Map<string, VercelManagedRecord>;
  /** Keys skipped because they are encrypted/sensitive/secret/system or branch-scoped. */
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
 * Reads ONLY `type === 'plain'` production environment variables from a Vercel project.
 * Any `encrypted`, `sensitive`, `secret`, `system`, non-production, or gitBranch-pinned record is
 * left untouched and never included in `current`.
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

    // Never touch encrypted/sensitive/secret/system vars or gitBranch-specific vars.
    if (item.type !== 'plain' || (item.gitBranch !== undefined && item.gitBranch !== null)) {
      skippedProtected.push(item.key);
      continue;
    }

    const value = item.value ?? '';
    current.set(item.key, value);
    records.set(item.key, {
      id: item.id,
      key: item.key,
      value,
      targets,
      customEnvironmentIds: item.customEnvironmentIds ?? [],
    });
  }

  return { current, records, skippedProtected };
}

type VercelPatchPayload = {
  value?: string;
  target: string[];
  customEnvironmentIds?: string[];
  type: 'plain';
};

/**
 * Applies a reconciliation plan to Vercel `plain` production environment variables.
 *
 * Multi-target & custom-environment safety:
 * - Refuses to write if `plan.conflicts` is non-empty (a desired key already exists as protected).
 * - If an existing plain record covers non-production targets or `customEnvironmentIds`, updating
 *   or deleting it for `production` detaches `'production'` while preserving all other targets and
 *   `customEnvironmentIds`.
 * - If creating the new production-only record fails after detaching `'production'`, rolls back the
 *   detached record to its original `targets` and `customEnvironmentIds` so production never loses
 *   the variable.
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
  const projectBase = `${apiBase}/v10/projects/${encodeURIComponent(scope.projectId)}/env`;
  const patchBase = `${apiBase}/v9/projects/${encodeURIComponent(scope.projectId)}/env`;

  const createProductionPlain = async (key: string, value: string): Promise<void> => {
    const response = await fetchWithRetry(
      `${projectBase}${query}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          key,
          value,
          type: 'plain',
          target: ['production'],
        }),
      },
      deps.retry
    );
    if (!response.ok) {
      throw new RemoteApiError(
        `Vercel create env '${key}' failed (${String(response.status)}) on ${scope.projectName}`,
        response.status,
        response.status === 429 || response.status >= 500
      );
    }
  };

  const patchRecord = async (
    id: string,
    key: string,
    payload: VercelPatchPayload
  ): Promise<void> => {
    const response = await fetchWithRetry(
      `${patchBase}/${encodeURIComponent(id)}${query}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify(payload),
      },
      deps.retry
    );
    if (!response.ok) {
      throw new RemoteApiError(
        `Vercel update env '${key}' failed (${String(response.status)}) on ${scope.projectName}`,
        response.status,
        response.status === 429 || response.status >= 500
      );
    }
  };

  for (const op of plan.creates) {
    await createProductionPlain(op.key, op.value);
  }

  for (const op of plan.updates) {
    const existing = existingRecords.get(op.key);
    if (!existing) {
      throw new Error(
        `Refusing Vercel update for '${op.key}': no eligible plaintext production record found`
      );
    }
    const otherTargets = existing.targets.filter(target => target !== 'production');
    const hasCustomEnvs = existing.customEnvironmentIds.length > 0;

    if (otherTargets.length === 0 && !hasCustomEnvs) {
      await patchRecord(existing.id, op.key, {
        value: op.after,
        target: ['production'],
        type: 'plain',
      });
    } else {
      const detachPayload: VercelPatchPayload = {
        target: otherTargets,
        type: 'plain',
        ...(hasCustomEnvs ? { customEnvironmentIds: existing.customEnvironmentIds } : {}),
      };
      await patchRecord(existing.id, op.key, detachPayload);
      try {
        await createProductionPlain(op.key, op.after);
      } catch (createError) {
        const restorePayload: VercelPatchPayload = {
          target: existing.targets,
          type: 'plain',
          ...(hasCustomEnvs ? { customEnvironmentIds: existing.customEnvironmentIds } : {}),
        };
        try {
          await patchRecord(existing.id, op.key, restorePayload);
        } catch (rollbackError) {
          const createMsg =
            createError instanceof Error ? createError.message : String(createError);
          const rollbackMsg =
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          throw new Error(
            `${createMsg}; rollback of detached Vercel record '${op.key}' also failed: ${rollbackMsg}`
          );
        }
        throw createError;
      }
    }
  }

  for (const op of plan.deletes) {
    const existing = existingRecords.get(op.key);
    if (!existing) continue;
    const otherTargets = existing.targets.filter(target => target !== 'production');
    const hasCustomEnvs = existing.customEnvironmentIds.length > 0;
    if (otherTargets.length > 0 || hasCustomEnvs) {
      await patchRecord(existing.id, op.key, {
        target: otherTargets,
        type: 'plain',
        ...(hasCustomEnvs ? { customEnvironmentIds: existing.customEnvironmentIds } : {}),
      });
    } else {
      const response = await fetchWithRetry(
        `${patchBase}/${encodeURIComponent(existing.id)}${query}`,
        { method: 'DELETE', headers },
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
}
