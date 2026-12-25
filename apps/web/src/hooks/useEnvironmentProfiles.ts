'use client';

import { useMemo } from 'react';
import {
  useCombinedProfileMetadata,
  useProfile,
  useProfileMetadata,
} from './useCloudAgentProfiles';
import { useProfileLayerSelection } from './useProfileLayerSelection';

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
  const { layers, bindings } = useProfileLayerSelection({
    organizationId,
    repoFullName: repository?.fullName,
    platform: repository?.platform,
    environment,
    enabled,
    combined: combined.data,
    personalProfiles: personal.data,
    selectedProfileId,
  });
  const summaries = organizationId ? combined.data?.allProfiles : personal.data;
  const ownerFor = (id: string | undefined) =>
    organizationId &&
    combined.data?.allProfiles.find(profile => profile.id === id)?.ownerType === 'organization'
      ? organizationId
      : undefined;
  const base = useProfile(layers.base?.profileId ?? '', {
    organizationId: ownerFor(layers.base?.profileId),
    enabled: enabled && !!summaries,
  });
  const top = useProfile(layers.top?.profileId ?? '', {
    organizationId: ownerFor(layers.top?.profileId),
    enabled: enabled && !!summaries,
  });
  const queries = [
    organizationId ? combined : personal,
    ...(bindings ? [bindings] : []),
    ...(layers.base ? [base] : []),
    ...(layers.top ? [top] : []),
  ];
  const profiles = useMemo(
    () => [base.data, top.data].filter(profile => profile !== undefined),
    [base.data, top.data]
  );
  return {
    profiles,
    isLoading: queries.some(query => query.isPending),
    isError: queries.some(query => query.isError),
    retry: () => Promise.all(queries.map(query => query.refetch())),
  };
}
