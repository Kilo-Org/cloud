/**
 * Shared, pure resolution of which profile(s) apply to a session.
 *
 * Used by both the server-side merge (`mergeProfileConfiguration`) and the
 * client-side profile picker UI so the two always agree on what is applied.
 *
 * Conceptually there are up to two profile layers, applied bottom-up:
 *   - base: the repo-bound profile (when the session targets a repo with a
 *     binding). Always applied as the base when present.
 *   - top:  the user's explicit pick if they made one for this task,
 *     otherwise the effective default (personal default, falling back to the
 *     org default in an org context). The explicit pick *replaces* the
 *     default in this slot — it does not replace the repo base.
 *
 * If `top` would be the same profile as `base`, it is dropped to avoid
 * applying the same profile twice.
 */

import { normalizeRepositoryName } from '@kilocode/app-shared/git-url-project';
import type { RepositoryPlatform } from './types';

export {
  resolveProfileLayers,
  type ProfileLayer,
  type ProfileLayerSource,
  type ResolvedProfileLayers,
  type ResolveProfileLayersInput,
} from '@kilocode/app-shared/agent-profile';

/**
 * Whether repository bindings apply to a session. A multi-repository (V2)
 * environment has no single repository to bind, so bindings do not apply. Only
 * a V2 environment, in a session layer or an API response, carries
 * `repositories`. The implicit default profile is independent of the
 * environment version.
 */
export function appliesRepoBindings(
  environment: { repositories?: unknown } | null | undefined
): boolean {
  return environment?.repositories === undefined;
}

/** Canonical form used to compare repository full names across stored and live values. */
export function canonicalRepoFullName(repoFullName: string): string {
  return normalizeRepositoryName(repoFullName);
}

/** Only GitHub and GitLab repositories can have profile bindings. */
export function isSupportedRepoBindingPlatform(
  platform: string | null | undefined
): platform is RepositoryPlatform {
  return platform === 'github' || platform === 'gitlab';
}

export type RepoBindingContext = {
  environment?: { repositories?: unknown } | null;
  repoFullName?: string | null;
  platform?: string | null;
};

/**
 * Whether repository bindings can apply to this repository context: a V1
 * environment, a non-empty repository full name, and a supported platform.
 */
export function canApplyRepoBinding({
  environment,
  repoFullName,
  platform,
}: RepoBindingContext): boolean {
  return (
    appliesRepoBindings(environment) &&
    Boolean(repoFullName?.trim()) &&
    isSupportedRepoBindingPlatform(platform)
  );
}

export type RepoBindingCandidate = {
  repoFullName: string;
  platform: string;
  profileId: string;
};

export type ResolveRepoBindingProfileIdInput = RepoBindingContext & {
  bindings?: readonly RepoBindingCandidate[] | null;
};

/**
 * Find the profile bound to the given repository context. Binding lookups
 * require eligibility, an exact platform match, and canonical repo equality;
 * cached bindings are ignored whenever bindings cannot apply.
 */
export function resolveRepoBindingProfileId({
  bindings,
  environment,
  repoFullName,
  platform,
}: ResolveRepoBindingProfileIdInput): string | null {
  if (!bindings || !repoFullName || !canApplyRepoBinding({ environment, repoFullName, platform })) {
    return null;
  }
  const canonical = canonicalRepoFullName(repoFullName);
  const binding = bindings.find(
    candidate =>
      candidate.platform === platform && canonicalRepoFullName(candidate.repoFullName) === canonical
  );
  return binding?.profileId ?? null;
}
