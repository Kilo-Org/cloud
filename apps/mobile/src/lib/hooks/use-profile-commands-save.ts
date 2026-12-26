import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner-native';

import { nonBlankCommands, sameCommands } from '@/components/profiles/profile-commands-model';
import { AccountChangedError, chainAccountSave } from '@/lib/hooks/account-save-chain';
import { useAgentProfileMutations } from '@/lib/hooks/use-agent-profiles';

export type ProfileCommandsSaveQueue = Readonly<{
  /** True from enqueue until the last queued write settles. */
  isSaving: boolean;
  /** Persist the whole list after any earlier write. */
  save: (commands: readonly string[]) => Promise<boolean>;
}>;

function hasUsableMessage(error: unknown): boolean {
  return error instanceof Error && error.message.trim().length > 0;
}

/**
 * Serialized whole-list saves for one profile's Setup commands. `setCommands`
 * replaces every command, so overlapping writes could land out of order and
 * resurrect a superseded list; `chainAccountSave` keeps them FIFO per
 * profile and drops the ones still waiting when the account leaves.
 */
export function useProfileCommandsSave({
  profileId,
  organizationId,
  getBaseline,
  setBaseline,
}: Readonly<{
  profileId: string;
  organizationId?: string;
  getBaseline: () => readonly string[];
  setBaseline: (baseline: readonly string[], requested: readonly string[]) => void;
}>): ProfileCommandsSaveQueue {
  const { t } = useTranslation();
  const { setCommands: saveCommands } = useAgentProfileMutations(organizationId);
  const pendingRef = useRef(0);
  const [isSaving, setIsSaving] = useState(false);
  const chainKey = `profile-commands:${organizationId ?? 'personal'}:${profileId}`;

  const send = async (payload: string[]): Promise<boolean> => {
    // An unchanged payload — a reverted edit, or a moved draft row with no
    // text — has nothing to send.
    if (sameCommands(payload, getBaseline())) {
      return true;
    }
    const previous = getBaseline();
    setBaseline(payload, payload);
    try {
      await saveCommands.mutateAsync({ profileId, commands: payload });
      return true;
    } catch (error) {
      setBaseline(previous, payload);
      if (!hasUsableMessage(error)) {
        toast.error(t('profiles.commandsSaveFailed'));
      }
      return false;
    }
  };

  const write = async (payload: string[]): Promise<boolean> => {
    try {
      return await chainAccountSave(chainKey, async () => {
        const sent = await send(payload);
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
