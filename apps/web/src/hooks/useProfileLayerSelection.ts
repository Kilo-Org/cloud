'use client';

import { useMemo } from 'react';
import { appliesRepoBindings, resolveProfileLayers } from '@kilocode/cloud-agent-profile';
import { useRepoBindings } from './useCloudAgentProfiles';

type ProfileLayerSelectionInput = {
  organizationId?: string;
  repoFullName?: string;
  platform?: string;
  /** The session or environment. A V2 environment skips the repo binding; the effective default still applies. */
  environment?: { repositories?: unknown } | null;
  enabled?: boolean;
  combined?: { effectiveDefaultId?: string | null } | null;
  personalProfiles?: { id: string; isDefault?: boolean | null }[] | null;
  selectedProfileId?: string | null;
};

/**
 * Resolves the profile layers a session or environment applies, with the same
 * repo-binding rules as the server merge. Bindings only apply to GitHub and
 * GitLab repositories with a non-empty name.
 */
export function useProfileLayerSelection({
  organizationId,
  repoFullName,
  platform,
  environment,
  enabled = true,
  combined,
  personalProfiles,
  selectedProfileId,
}: ProfileLayerSelectionInput) {
  const normalizedRepoFullName = repoFullName?.trim() ?? '';
  const supportsRepoBindings = platform === 'github' || platform === 'gitlab';
  const canApplyBindings =
    enabled &&
    supportsRepoBindings &&
    appliesRepoBindings(environment) &&
    normalizedRepoFullName.length > 0;
  const bindingsQuery = useRepoBindings({ organizationId, enabled: canApplyBindings });
  const repoBindingProfileId =
    canApplyBindings && bindingsQuery.data
      ? (bindingsQuery.data.find(
          binding =>
            binding.platform === platform &&
            binding.repoFullName.trim().toLowerCase() === normalizedRepoFullName.toLowerCase()
        )?.profileId ?? null)
      : null;
  const effectiveDefaultProfileId = organizationId
    ? (combined?.effectiveDefaultId ?? null)
    : (personalProfiles?.find(profile => profile.isDefault)?.id ?? null);
  const explicitOverrideProfileId = selectedProfileId ?? null;
  const layers = useMemo(
    () =>
      resolveProfileLayers({
        repoBindingProfileId,
        effectiveDefaultProfileId,
        explicitOverrideProfileId,
      }),
    [repoBindingProfileId, effectiveDefaultProfileId, explicitOverrideProfileId]
  );
  return { layers, bindings: canApplyBindings ? bindingsQuery : null };
}
