import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';

import {
  customModeOptionsFromProfileAgents,
  dedupeCustomModeOptions,
  type ModeOption,
  visibleProfileAgents,
} from '@/components/agents/mode-normalize';
import { useAgentProfileAgents } from '@/lib/hooks/use-agent-profiles';
import { useTRPC } from '@/lib/trpc';

export type EffectiveProfileCustomModes = {
  customOptions: ModeOption[];
  profileAgents: ReturnType<typeof visibleProfileAgents>;
  isLoading: boolean;
  settled: boolean;
};

/**
 * Read a profile's visible custom agents for the new-session mode picker and
 * model lock. With no `profileId`, that is the effective default profile:
 * personal context uses the first `list` row with `isDefault`; org context uses
 * `listCombined.effectiveDefaultId`. An explicit `profileId` (the session's own
 * recorded or bound profile) wins, so an in-session role picker offers that
 * profile's agents rather than the context default's and reads them immediately
 * without the context lookup. A failed or missing profile degrades to empty
 * custom options (built-ins only), matching web.
 */
export function useEffectiveProfileCustomModes(
  organizationId?: string,
  profileId?: string | null,
  /**
   * `enabled: false` holds the context and agent reads until the caller's scope
   * is resolved, so neither the personal nor the organization read answers for a
   * scope the caller has not settled yet.
   */
  options: { enabled?: boolean } = {}
): EffectiveProfileCustomModes {
  const trpc = useTRPC();
  const enabled = options.enabled ?? true;

  // An explicit `profileId` already names the profile, so neither list read is
  // needed: the agents procedure verifies ownership and, in an organization
  // context, may also resolve the caller's personal profile in one request.
  const list = useQuery(
    trpc.agentProfiles.list.queryOptions({}, { enabled: enabled && !organizationId && !profileId })
  );
  const listCombined = useQuery(
    trpc.agentProfiles.listCombined.queryOptions(
      { organizationId: organizationId ?? '' },
      { enabled: enabled && Boolean(organizationId) && !profileId }
    )
  );

  const effectiveId = organizationId
    ? (listCombined.data?.effectiveDefaultId ?? null)
    : (list.data?.find(profile => profile.isDefault)?.id ?? null);
  const targetProfileId = profileId ?? effectiveId;

  const agentsQuery = useAgentProfileAgents(targetProfileId ?? '', organizationId, {
    enabled: enabled && Boolean(targetProfileId),
    includePersonal: Boolean(organizationId),
  });

  // A held caller sees no profile agents until its scope resolves, matching the
  // context read it also holds. Keep the projections stable across renders so
  // consumers' memoized role/model props do not change on unrelated publishes.
  const profileAgents = useMemo(
    () => (enabled ? visibleProfileAgents(agentsQuery.data ?? []) : []),
    [agentsQuery.data, enabled]
  );
  const customOptions = useMemo(
    () => dedupeCustomModeOptions(customModeOptionsFromProfileAgents(profileAgents)),
    [profileAgents]
  );
  // True once the selected profile's agent list is known. An explicit
  // `profileId` needs no context lookup; otherwise the context lookup answers
  // first. A failed read is not settled.
  const contextResolved =
    enabled && (Boolean(profileId) || (organizationId ? listCombined.isSuccess : list.isSuccess));
  const settled = contextResolved && (!targetProfileId || agentsQuery.isSuccess);

  return {
    customOptions,
    profileAgents,
    isLoading: agentsQuery.isLoading,
    settled,
  };
}
