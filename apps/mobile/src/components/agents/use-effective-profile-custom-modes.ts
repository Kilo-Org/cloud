import {
  customModeOptionsFromProfileAgents,
  dedupeCustomModeOptions,
  type ModeOption,
  visibleProfileAgents,
} from '@/components/agents/mode-normalize';
import { useEffectiveAgentProfileAgents } from '@/lib/hooks/use-agent-profiles';

export type EffectiveProfileCustomModes = {
  customOptions: ModeOption[];
  profileAgents: ReturnType<typeof visibleProfileAgents>;
  isLoading: boolean;
  settled: boolean;
};

/**
 * Read a profile's visible custom agents for the new-session mode picker and
 * model lock. With no `profileId`, the server resolves the effective default
 * profile (personal default over the organization default unless the credential
 * is organization-scoped); an explicit `profileId` (the session's own recorded
 * or bound profile) wins, so an in-session role picker offers that profile's
 * agents rather than the context default's. A failed or missing profile
 * degrades to empty custom options (built-ins only), matching web.
 */
export function useEffectiveProfileCustomModes(
  organizationId?: string,
  profileId?: string | null,
  /**
   * `enabled: false` holds the effective-profile read until the caller's scope
   * is resolved, so neither the personal nor the organization read answers for
   * a scope the caller has not settled yet.
   */
  options: { enabled?: boolean } = {}
): EffectiveProfileCustomModes {
  const enabled = options.enabled ?? true;
  const agentsQuery = useEffectiveAgentProfileAgents(
    profileId ?? undefined,
    organizationId,
    enabled
  );

  // A held caller sees no profile agents until its scope resolves.
  const profileAgents = enabled ? visibleProfileAgents(agentsQuery.data?.agents ?? []) : [];
  const customOptions = dedupeCustomModeOptions(customModeOptionsFromProfileAgents(profileAgents));
  // True once the profile and its agent list are known. A failed or still
  // pending read is not settled; a successful result with no default profile is.
  const settled = enabled && agentsQuery.isSuccess;

  return {
    customOptions,
    profileAgents,
    isLoading: agentsQuery.isLoading,
    settled,
  };
}
