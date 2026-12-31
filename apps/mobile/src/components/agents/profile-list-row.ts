import {
  type ProfileSelectorOwnerType,
  type ProfileSelectorProfile,
} from '@/components/agents/profile-selector-model';
import { type AgentProfileListItem } from '@/lib/hooks/agent-profile-types';

/**
 * One list row as the selector renders it. A row from the combined read carries
 * its own owner, so the personal bucket inside an organization context keeps
 * saying `user`; the scope's owner is only the fallback for a row without one.
 */
export function toSelectorProfile(
  profile: AgentProfileListItem,
  fallbackOwnerType: ProfileSelectorOwnerType
): ProfileSelectorProfile {
  return {
    id: profile.id,
    name: profile.name,
    varCount: profile.varCount,
    commandCount: profile.commandCount,
    isDefault: profile.isDefault,
    ownerType: profile.ownerType ?? fallbackOwnerType,
  };
}
