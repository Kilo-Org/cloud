'use client';

import { useMemo } from 'react';
import {
  canApplyRepoBinding,
  resolveProfileLayers,
  resolveRepoBindingProfileId,
} from '@kilocode/cloud-agent-profile';
import {
  useCombinedProfileMetadata,
  useProfileMetadata,
  useProfileVars,
  useRepoBindings,
} from './useCloudAgentProfiles';

type EnvironmentProfileSummary = {
  id: string;
  name: string;
  vars: { key: string }[];
};

type ProfileSummary = { id: string; name: string };

function findSummary(
  summaries: readonly ProfileSummary[] | undefined,
  profileId: string | undefined
): ProfileSummary | undefined {
  return profileId ? summaries?.find(profile => profile.id === profileId) : undefined;
}

function summarizeLayer(
  profileId: string | undefined,
  summary: ProfileSummary | undefined,
  vars: readonly { key: string }[] | undefined
): EnvironmentProfileSummary | undefined {
  if (!profileId || !summary || vars === undefined) return undefined;
  return {
    id: profileId,
    name: summary.name,
    vars: vars.map(variable => ({ key: variable.key })),
  };
}

/** Load the same two layers as session creation, without copying their configuration. */
export function useEnvironmentProfiles({
  organizationId,
  repository,
  selectedProfileId,
  environment,
  enabled = true,
}: {
  organizationId?: string;
  repository?: { platform: string; fullName: string };
  selectedProfileId?: string | null;
  /** The environment being edited or used. A V2 environment skips the repo binding; the effective default still applies. */
  environment?: { repositories?: unknown } | null;
  enabled?: boolean;
}) {
  const personal = useProfileMetadata({ enabled: enabled && !organizationId });
  const combined = useCombinedProfileMetadata({
    organizationId: organizationId ?? '',
    enabled: enabled && !!organizationId,
  });
  const canApplyBindings =
    enabled &&
    canApplyRepoBinding({
      environment,
      repoFullName: repository?.fullName,
      platform: repository?.platform,
    });
  const bindings = useRepoBindings({ organizationId, enabled: canApplyBindings });
  const summaries = organizationId ? combined.data?.allProfiles : personal.data;
  const repoBindingProfileId = canApplyBindings
    ? resolveRepoBindingProfileId({
        bindings: bindings.data,
        environment,
        repoFullName: repository?.fullName,
        platform: repository?.platform,
      })
    : null;
  const layers = resolveProfileLayers({
    repoBindingProfileId,
    effectiveDefaultProfileId: organizationId
      ? (combined.data?.effectiveDefaultId ?? null)
      : (personal.data?.find(profile => profile.isDefault)?.id ?? null),
    explicitOverrideProfileId: selectedProfileId ?? null,
  });
  const ownerFor = (id: string | undefined) =>
    organizationId &&
    combined.data?.allProfiles.find(profile => profile.id === id)?.ownerType === 'organization'
      ? organizationId
      : undefined;
  const baseSummary = findSummary(summaries, layers.base?.profileId);
  const topSummary = findSummary(summaries, layers.top?.profileId);
  const base = useProfileVars(layers.base?.profileId ?? '', {
    organizationId: ownerFor(layers.base?.profileId),
    enabled: enabled && !!summaries,
  });
  const top = useProfileVars(layers.top?.profileId ?? '', {
    organizationId: ownerFor(layers.top?.profileId),
    enabled: enabled && !!summaries,
  });
  const queries = [
    organizationId ? combined : personal,
    ...(canApplyBindings ? [bindings] : []),
    ...(layers.base ? [base] : []),
    ...(layers.top ? [top] : []),
  ];
  const baseProfile = useMemo(
    () => summarizeLayer(layers.base?.profileId, baseSummary, base.data),
    [layers.base?.profileId, baseSummary, base.data]
  );
  const topProfile = useMemo(
    () => summarizeLayer(layers.top?.profileId, topSummary, top.data),
    [layers.top?.profileId, topSummary, top.data]
  );
  const profiles = useMemo(
    () => [baseProfile, topProfile].filter(profile => profile !== undefined),
    [baseProfile, topProfile]
  );
  return {
    profiles,
    isLoading: queries.some(query => query.isPending),
    isError: queries.some(query => query.isError),
    retry: () => Promise.all(queries.map(query => query.refetch())),
  };
}
