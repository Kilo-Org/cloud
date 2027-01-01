import {
  customModeOptionsFromProfileAgents,
  dedupeCustomModeOptions,
  type ModeOption,
  visibleProfileAgents,
} from '@/components/agents/mode-normalize';
import { useAgentProfileAgents } from '@/lib/hooks/use-agent-profiles';

export type EffectiveProfileCustomModes = {
  customOptions: ModeOption[];
  profileAgents: ReturnType<typeof visibleProfileAgents>;
  isLoading: boolean;
  settled: boolean;
};

/**
 * Read a profile's visible custom agents for the new-session mode picker and
 * model lock. With no `profileId`, the server resolves the effective default
 * profile and returns only its agents in the same single request, so this hook
 * never waits on a profile listing. An explicit `profileId` (the session's own
 * recorded or bound profile) wins, so an in-session role picker offers that
 * profile's agents rather than the context default's. A failed or missing
 * profile degrades to empty custom options (built-ins only), matching web.
 */
export function useEffectiveProfileCustomModes(
  organizationId?: string,
  profileId?: string | null,
  /**
   * `enabled: false` holds the agent read until the caller's scope is resolved,
   * so neither the personal nor the organization read answers for a scope the
   * caller has not settled yet.
   */
  options: { enabled?: boolean } = {}
): EffectiveProfileCustomModes {
  const enabled = options.enabled ?? true;

  const agentsQuery = useAgentProfileAgents(profileId ?? undefined, organizationId, {
    enabled,
    includePersonal: Boolean(organizationId),
  });

  // A held caller sees no profile agents until its scope resolves, matching the
  // context read it also holds.
  const profileAgents = enabled ? visibleProfileAgents(agentsQuery.data ?? []) : [];
  const customOptions = dedupeCustomModeOptions(customModeOptionsFromProfileAgents(profileAgents));
  // True once the selected or server-resolved default profile's agents are
  // known. A failed read is not settled.
  const settled = enabled && agentsQuery.isSuccess;

  return {
    customOptions,
    profileAgents,
    isLoading: agentsQuery.isLoading,
    settled,
  };
}
