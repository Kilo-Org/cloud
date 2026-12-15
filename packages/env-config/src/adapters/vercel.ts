import { z } from 'zod';
import type { ReconcilePlan } from '../diff';
import { fetchWithRetry, RemoteApiError, type HttpRetryOptions } from './http';

const VERCEL_API_BASE = 'https://api.vercel.com';
const VERCEL_USER_AGENT = 'kilo-env-config';

const VercelEnvRecordSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  value: z.string().optional(),
  type: z.string().min(1),
  target: z.union([z.array(z.string()), z.string()]).optional(),
  gitBranch: z.string().nullable().optional(),
});

const VercelEnvListResponseSchema = z.object({
  envs: z.array(VercelEnvRecordSchema),
});

export type VercelManagedRecord = {
  id: string;
  key: string;
  value: string;
  /** All Vercel targets currently attached to this record (e.g. `['production']` or `['production', 'preview']`). */
  targets: string[];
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
    });
  }

  return { current, records, skippedProtected };
}

/**
 * Applies a reconciliation plan to Vercel `plain` production environment variables.
 *
 * Multi-target safety: if an existing plain record covers `['production', 'preview']`, updating or
 * deleting it for `production` detaches `'production'` from that record (leaving `'preview'`
 * untouched) rather than modifying or deleting the shared record in place.
 */
export async function applyVercelPlan(
  scope: VercelTargetScope,
  plan: ReconcilePlan,
  existingRecords: ReadonlyMap<string, VercelManagedRecord>,
  deps: VercelAdapterDeps
): Promise<void> {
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
    payload: { value?: string; target: string[]; type: 'plain' }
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
      await createProductionPlain(op.key, op.after);
      continue;
    }
    const otherTargets = existing.targets.filter(target => target !== 'production');
    if (otherTargets.length === 0) {
      await patchRecord(existing.id, op.key, {
        value: op.after,
        target: ['production'],
        type: 'plain',
      });
    } else {
      // Split out production without touching preview/development targets.
      await patchRecord(existing.id, op.key, {
        target: otherTargets,
        type: 'plain',
      });
      await createProductionPlain(op.key, op.after);
    }
  }

  for (const op of plan.deletes) {
    const existing = existingRecords.get(op.key);
    if (!existing) continue;
    const otherTargets = existing.targets.filter(target => target !== 'production');
    if (otherTargets.length > 0) {
      await patchRecord(existing.id, op.key, {
        target: otherTargets,
        type: 'plain',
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
