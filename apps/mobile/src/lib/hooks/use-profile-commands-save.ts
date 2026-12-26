import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner-native';

import {
  EMPTY_COMMANDS_DRAFT,
  readCommandsDraft,
  updateCommandsDraft,
} from '@/components/profiles/profile-commands-draft';
import { nonBlankCommands, sameCommands } from '@/components/profiles/profile-commands-model';
import { AccountChangedError, chainAccountSave } from '@/lib/hooks/account-save-chain';
import { useAgentProfileMutations } from '@/lib/hooks/use-agent-profiles';
import { hasUsableMessage } from '@/lib/usable-error-message';

export type ProfileCommandsSaveQueue = Readonly<{
  /** True from enqueue until the last queued write settles. */
  isSaving: boolean;
  /** Persist the whole list after any earlier write. */
  save: (commands: readonly string[]) => Promise<boolean>;
}>;

/**
 * Serialized whole-list saves for one profile's Setup commands. `setCommands`
 * replaces every command, so overlapping writes could land out of order and
 * resurrect a superseded list; `chainAccountSave` keeps them FIFO per
 * profile and drops the ones still waiting when the account leaves. The
 * canonical draft record owns the baseline these writes advance and roll back.
 */
export function useProfileCommandsSave({
  profileId,
  organizationId,
  draftScope,
}: Readonly<{
  profileId: string;
  organizationId?: string;
  draftScope: string;
}>): ProfileCommandsSaveQueue {
  const { t } = useTranslation();
  const { setCommands: saveCommands } = useAgentProfileMutations(organizationId);
  const pendingRef = useRef(0);
  const [isSaving, setIsSaving] = useState(false);
  const chainKey = `profile-commands:${organizationId ?? 'personal'}:${profileId}`;

  const send = async (nextCommands: string[]): Promise<boolean> => {
    const current = readCommandsDraft(draftScope, EMPTY_COMMANDS_DRAFT);
    // An unchanged list — a reverted edit, or a moved draft row with no
    // text — has nothing to send.
    if (sameCommands(nextCommands, current.baseline)) {
      return true;
    }
    const previous = current.baseline;
    updateCommandsDraft(draftScope, EMPTY_COMMANDS_DRAFT, draft => ({
      ...draft,
      baseline: nextCommands,
    }));
    try {
      await saveCommands.mutateAsync({ profileId, commands: nextCommands });
      return true;
    } catch (error) {
      updateCommandsDraft(draftScope, EMPTY_COMMANDS_DRAFT, draft => ({
        ...draft,
        baseline: previous,
      }));
      if (!hasUsableMessage(error)) {
        toast.error(t('profiles.commandsSaveFailed'));
      }
      return false;
    }
  };

  const write = async (nextCommands: string[]): Promise<boolean> => {
    try {
      return await chainAccountSave(chainKey, async () => {
        const sent = await send(nextCommands);
        return sent;
      });
    } catch (error) {
      // The person who edited the list has left, so nobody reads a failure.
      if (error instanceof AccountChangedError) {
        return false;
      }
      throw error;
    }
  };

  const save = async (commands: readonly string[]): Promise<boolean> => {
    const saved = write(nonBlankCommands(commands));
    pendingRef.current += 1;
    setIsSaving(true);
    try {
      return await saved;
    } finally {
      pendingRef.current -= 1;
      if (pendingRef.current === 0) {
        setIsSaving(false);
      }
    }
  };

  return { isSaving, save };
}
