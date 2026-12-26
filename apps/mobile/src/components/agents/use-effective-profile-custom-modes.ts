import {
  customModeOptionsFromProfileAgents,
  dedupeCustomModeOptions,
  type ModeOption,
  visibleProfileAgents,
} from '@/components/agents/mode-normalize';
import { useResolvedAgentProfileAgents } from '@/lib/hooks/use-agent-profiles';

export type EffectiveProfileCustomModes = {
  customOptions: ModeOption[];
  profileAgents: ReturnType<typeof visibleProfileAgents>;
  isLoading: boolean;
  settled: boolean;
};

/**
 * Read a profile's visible custom agents for the new-session mode picker and
 * model lock. The server resolves an explicit `profileId` (the session's own
 * recorded or bound profile) or the effective default profile in one read, so
 * the picker never needs the profile lists to learn ownership or the default.
 * A failed or missing profile degrades to empty custom options (built-ins only),
 * matching web.
 */
export function useEffectiveProfileCustomModes(
  organizationId?: string,
  profileId?: string | null,
  /**
   * `enabled: false` holds the server read until the caller's scope is
   * resolved, so the read does not answer for a scope the caller has not
   * settled yet.
   */
  options: { enabled?: boolean } = {}
): EffectiveProfileCustomModes {
  const enabled = options.enabled ?? true;

  const agentsQuery = useResolvedAgentProfileAgents(profileId, organizationId, enabled);

  // A held caller sees no profile agents until its scope resolves, matching the
  // server read it also holds.
  const profileAgents = enabled ? visibleProfileAgents(agentsQuery.data ?? []) : [];
  const customOptions = dedupeCustomModeOptions(customModeOptionsFromProfileAgents(profileAgents));
  // True once the profile's agent list is known. A held or failed read is not
  // settled.
  const settled = enabled && agentsQuery.isSuccess;

  return {
    customOptions,
    profileAgents,
    isLoading: enabled && agentsQuery.isLoading,
    settled,
  };
}
