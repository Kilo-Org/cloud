import 'server-only';

import { AsyncLocalStorage } from 'node:async_hooks';

export type GitHubRuntimeAuthorizationScope = Map<string, Promise<unknown>>;

const runtimeAuthorizationScopeStorage = new AsyncLocalStorage<GitHubRuntimeAuthorizationScope>();

/**
 * Runs `fn` with a fresh request-scoped authorization memo. Every entry in the
 * map is created and discarded with the request, so there is no cross-request
 * state and no TTL or eviction bookkeeping.
 */
export function runWithGitHubRuntimeAuthorizationScope<T>(
  fn: (scope: GitHubRuntimeAuthorizationScope) => T
): T {
  const scope: GitHubRuntimeAuthorizationScope = new Map();
  return runtimeAuthorizationScopeStorage.run(scope, () => fn(scope));
}

export function runInGitHubRuntimeAuthorizationScope<T>(
  scope: GitHubRuntimeAuthorizationScope,
  fn: () => T
): T {
  return runtimeAuthorizationScopeStorage.run(scope, fn);
}

export function getGitHubRuntimeAuthorizationScope(): GitHubRuntimeAuthorizationScope | undefined {
  return runtimeAuthorizationScopeStorage.getStore();
}
