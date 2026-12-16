import { z } from 'zod';
import { ProtectedVarConflictError, type ReconcilePlan } from '../diff';
import { fetchWithRetry, RemoteApiError, type HttpRetryOptions } from './http';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const GITHUB_USER_AGENT = 'kilo-env-config';
/** GitHub Actions variables REST endpoints document a maximum page size of 30. */
const GITHUB_VARIABLES_PER_PAGE = 30;
const MAX_PAGES = 200;

const GithubVariablesPageSchema = z.object({
  total_count: z.number().int().nonnegative(),
  variables: z.array(
    z.object({
      name: z.string().min(1),
      value: z.string(),
    })
  ),
});

export type GithubAdapterDeps = {
  token: string;
  apiBase?: string;
  retry?: HttpRetryOptions;
};

export type GithubTargetScope =
  | { kind: 'github-repo'; repository: string }
  | { kind: 'github-env'; repository: string; environment: string };

function buildBaseUrl(scope: GithubTargetScope, apiBase: string): string {
  const [owner, repo] = scope.repository.split('/');
  if (!owner || !repo) {
    throw new Error(`Invalid GitHub repository '${scope.repository}'`);
  }
  const encodedOwner = encodeURIComponent(owner);
  const encodedRepo = encodeURIComponent(repo);
  if (scope.kind === 'github-repo') {
    return `${apiBase}/repos/${encodedOwner}/${encodedRepo}/actions/variables`;
  }
  return `${apiBase}/repos/${encodedOwner}/${encodedRepo}/environments/${encodeURIComponent(scope.environment)}/variables`;
}

function buildHeaders(token: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
    'User-Agent': GITHUB_USER_AGENT,
    'Content-Type': 'application/json',
  };
}

function parseNextLink(linkHeader: string | null, expectedOrigin: string): string | undefined {
  if (!linkHeader) return undefined;
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="next"/i.exec(part.trim());
    if (!match?.[1]) continue;
    const candidate = new URL(match[1]);
    if (candidate.origin !== expectedOrigin) {
      throw new Error('GitHub pagination Link header pointed to an unexpected origin');
    }
    return candidate.toString();
  }
  return undefined;
}

/**
 * Reads all non-secret GitHub Actions variables for a repo or environment using GitHub's
 * documented `per_page=30` limit and `Link: rel="next"` pagination.
 * Never touches `/actions/secrets`.
 */
export async function readGithubVariables(
  scope: GithubTargetScope,
  deps: GithubAdapterDeps
): Promise<Map<string, string>> {
  const apiBase = deps.apiBase ?? GITHUB_API_BASE;
  const baseUrl = buildBaseUrl(scope, apiBase);
  const expectedOrigin = new URL(baseUrl).origin;
  const headers = buildHeaders(deps.token);
  const variables = new Map<string, string>();

  let nextUrl: string | undefined =
    `${baseUrl}?per_page=${String(GITHUB_VARIABLES_PER_PAGE)}&page=1`;
  let pageCount = 0;

  while (nextUrl !== undefined) {
    pageCount++;
    if (pageCount > MAX_PAGES) {
      throw new Error(`GitHub variable pagination exceeded ${String(MAX_PAGES)} pages`);
    }
    const response = await fetchWithRetry(nextUrl, { method: 'GET', headers }, deps.retry);
    if (!response.ok) {
      throw new RemoteApiError(
        `GitHub list variables failed (${String(response.status)}) for ${scope.repository}`,
        response.status,
        response.status === 429 || response.status >= 500
      );
    }
    const body: unknown = await response.json();
    const parsed = GithubVariablesPageSchema.parse(body);
    for (const item of parsed.variables) {
      variables.set(item.name, item.value);
    }

    const headerNext = parseNextLink(response.headers.get('link'), expectedOrigin);
    if (headerNext !== undefined) {
      nextUrl = headerNext;
    } else if (parsed.variables.length > 0 && variables.size < parsed.total_count) {
      nextUrl = `${baseUrl}?per_page=${String(GITHUB_VARIABLES_PER_PAGE)}&page=${String(pageCount + 1)}`;
    } else {
      nextUrl = undefined;
    }
  }

  return variables;
}

/**
 * Applies a reconciliation plan to GitHub Actions variables.
 * Order: updates, then deletes, then creates — so replacing a stale variable with a new one at
 * GitHub's 500-repo / 100-env variable cap converges without hitting quota errors.
 * Never touches `/actions/secrets`.
 */
function assertValidGithubVariable(name: string, value: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name.length > 100) {
    throw new Error(`Invalid GitHub Actions variable name '${name}'`);
  }
  if (name.toUpperCase().startsWith('GITHUB_')) {
    throw new Error(`GitHub Actions variable '${name}' cannot start with 'GITHUB_'`);
  }
  if (value.length === 0) {
    throw new Error(`GitHub Actions variable '${name}' cannot have an empty string value`);
  }
  if (Buffer.byteLength(value, 'utf8') > 49_152) {
    throw new Error(`GitHub Actions variable '${name}' exceeds GitHub's 48 KiB value limit`);
  }
}

/**
 * Validates GitHub variable constraints and quota (500 repo / 100 env) during preflight before
 * any target mutation executes.
 */
export function validateGithubPlan(scope: GithubTargetScope, plan: ReconcilePlan): void {
  if (plan.conflicts.length > 0) {
    throw new ProtectedVarConflictError(plan.targetId, plan.conflicts);
  }
  const quotaCap = scope.kind === 'github-repo' ? 500 : 100;
  const finalCount =
    plan.unchanged.length + plan.updates.length + plan.creates.length + plan.skippedManual.length;
  if (finalCount > quotaCap) {
    throw new Error(
      `GitHub target '${plan.targetId}' final variable count (${String(finalCount)}) exceeds GitHub's ${String(quotaCap)}-variable quota`
    );
  }
  for (const op of plan.updates) {
    assertValidGithubVariable(op.key, op.after);
  }
  for (const op of plan.creates) {
    assertValidGithubVariable(op.key, op.value);
  }
}

export async function applyGithubPlan(
  scope: GithubTargetScope,
  plan: ReconcilePlan,
  deps: GithubAdapterDeps
): Promise<void> {
  validateGithubPlan(scope, plan);

  const apiBase = deps.apiBase ?? GITHUB_API_BASE;
  const baseUrl = buildBaseUrl(scope, apiBase);
  const headers = buildHeaders(deps.token);

  for (const op of plan.updates) {
    const response = await fetchWithRetry(
      `${baseUrl}/${encodeURIComponent(op.key)}`,
      {
        method: 'PATCH',
        headers,
        redirect: 'manual',
        body: JSON.stringify({ name: op.key, value: op.after }),
      },
      deps.retry
    );
    if (response.status !== 204 && response.status !== 200) {
      throw new RemoteApiError(
        `GitHub update variable '${op.key}' failed (${String(response.status)})`,
        response.status,
        response.status === 429 || response.status >= 500
      );
    }
  }

  for (const op of plan.deletes) {
    const response = await fetchWithRetry(
      `${baseUrl}/${encodeURIComponent(op.key)}`,
      {
        method: 'DELETE',
        headers,
        redirect: 'manual',
      },
      deps.retry
    );
    if (response.status !== 204 && response.status !== 404) {
      throw new RemoteApiError(
        `GitHub delete variable '${op.key}' failed (${String(response.status)})`,
        response.status,
        response.status === 429 || response.status >= 500
      );
    }
  }

  for (const op of plan.creates) {
    const response = await fetchWithRetry(
      baseUrl,
      {
        method: 'POST',
        headers,
        redirect: 'manual',
        body: JSON.stringify({ name: op.key, value: op.value }),
      },
      deps.retry
    );
    if (response.status !== 201) {
      throw new RemoteApiError(
        `GitHub create variable '${op.key}' failed (${String(response.status)})`,
        response.status,
        response.status === 429 || response.status >= 500
      );
    }
  }
}
