/** Resolves the profile layers a new session applies, with the same rules as the server merge. */
'use client';

import { useMemo } from 'react';
import {
  useCombinedProfiles,
  useProfiles,
  type ProfileSummaryWithOwner,
} from '@/hooks/useCloudAgentProfiles';
import { useProfileLayerSelection } from './useProfileLayerSelection';

type SessionProfileLayersInput = {
  organizationId?: string;
  selectedOverrideProfileId: string | null;
  repoFullName?: string;
  platform?: 'github' | 'gitlab';
  /** The session's environment. A V2 environment skips the repo binding; the effective default still applies. */
  environment?: { repositories?: unknown } | null;
};

export function useSessionProfileLayers({
  organizationId,
  selectedOverrideProfileId,
  repoFullName,
  platform,
  environment,
}: SessionProfileLayersInput) {
  const {
    data: combinedData,
    isLoading: combinedProfilesLoading,
    error: combinedProfilesError,
    refetch: refetchCombinedProfiles,
  } = useCombinedProfiles({
    organizationId: organizationId ?? '',
    enabled: !!organizationId,
  });
  const {
    data: personalProfilesData,
    isLoading: personalProfilesLoading,
    error: personalProfilesError,
    refetch: refetchPersonalProfiles,
  } = useProfiles({
    organizationId: undefined,
    enabled: !organizationId,
  });
  const profilesLoading = organizationId ? combinedProfilesLoading : personalProfilesLoading;
  const profilesError = organizationId ? combinedProfilesError : personalProfilesError;
  // React Query keeps `error` set while retaining `data` when a background
  // refetch fails (a window-focus refetch, or the invalidation refetch a profile
  // mutation triggers). Only surface the retry state when there is nothing
  // cached to show, so a transient failure never blanks a working picker.
  const profilesData = organizationId ? combinedData : personalProfilesData;
  const refetchProfiles = organizationId ? refetchCombinedProfiles : refetchPersonalProfiles;

  const allProfiles: ProfileSummaryWithOwner[] = useMemo(
    () =>
      organizationId
        ? (combinedData?.allProfiles ?? [])
        : (personalProfilesData ?? []).map(p => ({ ...p, ownerType: 'user' as const })),
    [organizationId, combinedData, personalProfilesData]
  );

  const { layers } = useProfileLayerSelection({
    organizationId,
    repoFullName,
    platform,
    environment,
    enabled: true,
    combined: combinedData,
    personalProfiles: personalProfilesData,
    selectedProfileId: selectedOverrideProfileId,
  });

  const baseProfile = useMemo(
    () => (layers.base ? (allProfiles.find(p => p.id === layers.base?.profileId) ?? null) : null),
    [allProfiles, layers.base]
  );

  const topProfile = useMemo(
    () => (layers.top ? (allProfiles.find(p => p.id === layers.top?.profileId) ?? null) : null),
    [allProfiles, layers.top]
  );

  return {
    allProfiles,
    profilesData,
    profilesLoading,
    profilesError,
    refetchProfiles,
    layers,
    baseProfile,
    topProfile,
  };
}
