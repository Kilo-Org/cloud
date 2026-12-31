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
 * model lock. With no `profileId`, the agents read asks the server to resolve
 * the context's effective default profile in the same request: personal
 * context uses the personal default; org context uses the effective default
 * with the personal default taking precedence when allowed. An explicit
 * `profileId` (the session's own recorded or bound profile) wins, so an
 * in-session role picker offers that profile's agents rather than the context
 * default's. A failed or missing profile degrades to empty custom options
 * (built-ins only), matching web.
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

  // With no explicit `profileId`, the agents procedure resolves the context's
  // effective default profile server-side, so a cold cache needs one request
  // rather than a profile-list round trip followed by an agents round trip.
  const targetProfileId = profileId === '' ? '' : (profileId ?? undefined);
  const agentsQuery = useAgentProfileAgents(targetProfileId, organizationId, {
    enabled,
    includePersonal: Boolean(organizationId),
  });

  // A held caller sees no profile agents until its scope resolves.
  const profileAgents = enabled ? visibleProfileAgents(agentsQuery.data ?? []) : [];
  const customOptions = dedupeCustomModeOptions(customModeOptionsFromProfileAgents(profileAgents));
  // True once the selected (or default) profile's agent list is known. A failed
  // read is not settled.
  const settled = enabled && agentsQuery.isSuccess;

  return {
    customOptions,
    profileAgents,
    isLoading: agentsQuery.isLoading,
    settled,
  };
}
