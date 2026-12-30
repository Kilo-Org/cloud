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
 * profile and returns its agents in one query: personal context uses the
 * user's default; org context prefers the personal default (unless the
 * credential is organization-delegated) over the org default. An explicit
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

  // The agents read resolves the effective default profile server-side when
  // `profileId` is omitted, so there is no profile-list round trip to wait on.
  const agentsQuery = useAgentProfileAgents(profileId ?? undefined, organizationId, {
    enabled,
    includePersonal: Boolean(organizationId),
  });

  // A held caller sees no profile agents until its scope resolves.
  const profileAgents = enabled ? visibleProfileAgents(agentsQuery.data ?? []) : [];
  const customOptions = dedupeCustomModeOptions(customModeOptionsFromProfileAgents(profileAgents));
  // True once the targeted (or effective default) profile's agent list is
  // known. A failed read is not settled.
  const settled = enabled && agentsQuery.isSuccess;

  return {
    customOptions,
    profileAgents,
    isLoading: agentsQuery.isLoading,
    settled,
  };
}
