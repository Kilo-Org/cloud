import { useTranslation } from 'react-i18next';

import {
  readStoredCommandsDraft,
  updateStoredCommandsDraft,
  useCommandsDraftSaving,
} from '@/components/profiles/profile-commands-draft';
import { nonBlankCommands, sameCommands } from '@/components/profiles/profile-commands-model';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { AccountChangedError, coalesceAccountSave } from '@/lib/hooks/account-save-chain';
import { useAgentProfileMutations } from '@/lib/hooks/use-agent-profiles';
import { hasUsableMessage } from '@/lib/usable-error-message';

type ProfileCommandsSaveQueue = Readonly<{
  /** True from enqueue until the last queued write settles. */
  isSaving: boolean;
  /** Persist the whole list after any earlier write. */
  save: (commands: readonly string[]) => Promise<boolean>;
}>;

type SaveOutcome = 'saved' | 'skipped' | 'failed';

/**
 * Serialized whole-list saves for one profile's Setup commands. `setCommands`
 * replaces every command, so overlapping writes could land out of order and
 * resurrect a superseded list; `coalesceAccountSave` keeps one write in flight
 * per profile and collapses waiting writes to the latest list, while dropping
 * any write still waiting when the account leaves. The canonical draft record
 * owns the baseline these writes advance on success and the pending count every
 * consumer sees while a write is in flight.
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
  const isSaving = useCommandsDraftSaving(draftScope);
  const chainKey = `profile-commands:${organizationId ?? 'personal'}:${profileId}`;

  const send = async (nextCommands: string[]): Promise<SaveOutcome> => {
    const current = readStoredCommandsDraft(draftScope);
    // A missing record means the account boundary cleared it or the list is
    // already server truth; never seed one back from an empty fallback.
    if (current === undefined) {
      return 'failed';
    }
    // An unchanged list — a reverted edit, or a moved draft row with no
    // text — has nothing to send.
    if (sameCommands(nextCommands, current.baseline)) {
      return 'skipped';
    }
    const epoch = currentAuthEpoch();
    try {
      await saveCommands.mutateAsync({ profileId, commands: nextCommands });
      if (!isCurrentAuthEpoch(epoch)) {
        return 'skipped';
      }
      // Advance the baseline only once the server confirms this payload, so a
      // remounted consumer keeps seeing unsaved work until the write settles.
      // The record may already be cleared by a completed account boundary, in
      // which case there is no draft left to update.
      const updated = updateStoredCommandsDraft(draftScope, draft => ({
        ...draft,
        baseline: nextCommands,
      }));
      return updated === undefined ? 'skipped' : 'saved';
    } catch (error) {
      // The account boundary may have cleared the session while the write was
      // in flight: do not recreate its draft or toast into the next account.
      if (!isCurrentAuthEpoch(epoch) || isSignOutActive()) {
        return 'failed';
      }
      if (readStoredCommandsDraft(draftScope) === undefined) {
        return 'failed';
      }
      if (!hasUsableMessage(error)) {
        announcingToast.error(t('profiles.commandsSaveFailed'));
      }
      return 'failed';
    }
  };

  const write = async (nextCommands: string[]): Promise<SaveOutcome> => {
    try {
      const result = await coalesceAccountSave(chainKey, () => send(nextCommands));
      return result.kind === 'superseded' ? 'skipped' : result.value;
    } catch (error) {
      // The person who edited the list has left, so nobody reads a failure.
      if (error instanceof AccountChangedError) {
        return 'failed';
      }
      throw error;
    }
  };

  const save = async (commands: readonly string[]): Promise<boolean> => {
    const nextCommands = nonBlankCommands(commands);
    const current = readStoredCommandsDraft(draftScope);
    // No stored record means there is no unsaved draft to persist.
    if (current === undefined) {
      return true;
    }
    // While an earlier write is still in flight its baseline has not advanced
    // yet, so a list matching the old baseline may be a revert that must queue
    // behind that write; send() rechecks the baseline when it runs.
    if (current.pendingSaves === 0 && sameCommands(nextCommands, current.baseline)) {
      return true;
    }
    const epoch = currentAuthEpoch();
    updateStoredCommandsDraft(draftScope, draft => ({
      ...draft,
      pendingSaves: draft.pendingSaves + 1,
    }));
    let outcome: SaveOutcome = 'failed';
    try {
      outcome = await write(nextCommands);
      return outcome !== 'failed';
    } finally {
      // The auth epoch is the durable account fence: a transient sign-out or
      // sign-in fence that aborts keeps the epoch, so the record still belongs
      // to the active session and the pending count must settle. A completed
      // boundary advances the epoch and clears the record, so a late save
      // cannot touch the next account's draft.
      if (isCurrentAuthEpoch(epoch)) {
        updateStoredCommandsDraft(draftScope, draft => {
          const pendingSaves = Math.max(0, draft.pendingSaves - 1);
          // A snapshot observed while the write was pending may predate the
          // write that succeeded, so mark the latest one observed rather than
          // letting reconciliation roll the saved list back. A failed or
          // skipped write leaves the snapshot for reconciliation to apply.
          const next =
            outcome === 'saved' && draft.pendingServer !== null
              ? {
                  ...draft,
                  observedServer: draft.pendingServer,
                  observedServerUpdatedAt: draft.pendingServerUpdatedAt,
                }
              : draft;
          if (pendingSaves > 0) {
            return { ...next, pendingSaves };
          }
          return {
            ...next,
            pendingSaves,
            pendingServer: null,
            pendingServerUpdatedAt: undefined,
          };
        });
      }
    }
  };

  return { isSaving, save };
}
