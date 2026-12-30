import {
  customModeOptionsFromProfileAgents,
  dedupeCustomModeOptions,
  type ModeOption,
  visibleProfileAgents,
} from '@/components/agents/mode-normalize';
import {
  useAgentProfileAgents,
  useEffectiveDefaultProfileAgents,
} from '@/lib/hooks/use-agent-profiles';

export type EffectiveProfileCustomModes = {
  customOptions: ModeOption[];
  profileAgents: ReturnType<typeof visibleProfileAgents>;
  isLoading: boolean;
  settled: boolean;
};

/**
 * Read a profile's visible custom agents for the new-session mode picker and
 * model lock. With no `profileId`, that is the effective default profile, read
 * directly through one `effectiveDefaultAgents` query (personal default over
 * organization default unless the credential is organization-delegated). An
 * explicit `profileId` (the session's own recorded or bound profile) wins, so
 * an in-session role picker offers that profile's agents rather than the
 * context default's and reads them immediately without the context lookup. A
 * failed or missing profile degrades to empty custom options (built-ins only),
 * matching web.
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
  const enabled = options.enabled ?? true;
  const hasExplicitProfile = Boolean(profileId);

  const explicitAgents = useAgentProfileAgents(profileId ?? '', organizationId, {
    enabled: enabled && hasExplicitProfile,
    includePersonal: Boolean(organizationId),
  });
  const effectiveDefaultAgents = useEffectiveDefaultProfileAgents(organizationId, {
    enabled: enabled && !hasExplicitProfile,
  });
  const agentsQuery = hasExplicitProfile ? explicitAgents : effectiveDefaultAgents;

  // A held caller sees no profile agents until its scope resolves, matching the
  // context read it also holds.
  const profileAgents = enabled ? visibleProfileAgents(agentsQuery.data ?? []) : [];
  const customOptions = dedupeCustomModeOptions(customModeOptionsFromProfileAgents(profileAgents));
  // True once the selected profile's agent list is known. An explicit
  // `profileId` reads that profile's agents directly; otherwise the effective
  // default read answers with the default profile's agents (or none). A failed
  // read is not settled.
  const settled = enabled && agentsQuery.isSuccess;

  return {
    customOptions,
    profileAgents,
    isLoading: agentsQuery.isLoading,
    settled,
  };
}
