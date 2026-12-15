import { z } from 'zod';
import type { ReconcilePlan } from '../diff';
import { fetchWithRetry, RemoteApiError, type HttpRetryOptions } from './http';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const GITHUB_USER_AGENT = 'kilo-env-config';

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

/**
 * Reads all non-secret GitHub Actions variables for a repo or environment.
 * Never touches `/actions/secrets`.
 */
export async function readGithubVariables(
  scope: GithubTargetScope,
  deps: GithubAdapterDeps
): Promise<Map<string, string>> {
  const apiBase = deps.apiBase ?? GITHUB_API_BASE;
  const baseUrl = buildBaseUrl(scope, apiBase);
  const headers = buildHeaders(deps.token);
  const variables = new Map<string, string>();

  for (let page = 1; page <= 100; page++) {
    const url = `${baseUrl}?per_page=100&page=${String(page)}`;
    const response = await fetchWithRetry(url, { method: 'GET', headers }, deps.retry);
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
    if (parsed.variables.length < 100 || variables.size >= parsed.total_count) {
      break;
    }
  }

  return variables;
}

/**
 * Applies a reconciliation plan to GitHub Actions variables (creates, updates, deletes).
 * Never touches `/actions/secrets`.
 */
export async function applyGithubPlan(
  scope: GithubTargetScope,
  plan: ReconcilePlan,
  deps: GithubAdapterDeps
): Promise<void> {
  const apiBase = deps.apiBase ?? GITHUB_API_BASE;
  const baseUrl = buildBaseUrl(scope, apiBase);
  const headers = buildHeaders(deps.token);

  for (const op of plan.creates) {
    const response = await fetchWithRetry(
      baseUrl,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: op.key, value: op.value }),
      },
      deps.retry
    );
    if (!response.ok) {
      throw new RemoteApiError(
        `GitHub create variable '${op.key}' failed (${String(response.status)})`,
        response.status,
        response.status === 429 || response.status >= 500
      );
    }
  }

  for (const op of plan.updates) {
    const response = await fetchWithRetry(
      `${baseUrl}/${encodeURIComponent(op.key)}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ name: op.key, value: op.after }),
      },
      deps.retry
    );
    if (!response.ok) {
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
      },
      deps.retry
    );
    if (!response.ok && response.status !== 404) {
      throw new RemoteApiError(
        `GitHub delete variable '${op.key}' failed (${String(response.status)})`,
        response.status,
        response.status === 429 || response.status >= 500
      );
    }
  }
}
