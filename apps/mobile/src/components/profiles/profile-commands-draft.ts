import { nonBlankCommands, sameCommands } from '@/components/profiles/profile-commands-model';
import { clearFormDraft, readFormDraft } from '@/lib/form-draft';

/**
 * Drop a scope's stored draft when a save that outlived its screen succeeded
 * for the still-stored list. A newer draft for the same scope stays untouched.
 */
export function clearSavedCommandsDraft(
  scope: string,
  saved: boolean,
  requested: readonly string[]
): void {
  if (!saved) {
    return;
  }
  const stored = readFormDraft<string[] | undefined>(scope, 'commands', undefined);
  if (stored !== undefined && sameCommands(nonBlankCommands(stored), requested)) {
    clearFormDraft(scope);
  }
}
