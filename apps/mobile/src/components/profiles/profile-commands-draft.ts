import { useCallback, useEffect, useRef, useState } from 'react';

import { nonBlankCommands, sameCommands } from '@/components/profiles/profile-commands-model';
import { clearFormDraft, readFormDraft, writeFormDraft } from '@/lib/form-draft';

/** One draft record for a profile's Setup commands. */
export type ProfileCommandsDraft = Readonly<{
  /** The rendered list, including a blank row added for editing. */
  commands: string[];
  /** The last list known to be persisted on the server. */
  baseline: string[];
  /** The last server list observed for this scope. */
  server: string[];
  /** Bumped when a reorder or accepted server change remounts the fields. */
  generation: number;
}>;

export type ProfileCommandsDraftController = Readonly<{
  draft: ProfileCommandsDraft;
  current: () => ProfileCommandsDraft;
  update: (updater: (draft: ProfileCommandsDraft) => ProfileCommandsDraft) => void;
  setBaseline: (baseline: readonly string[], requested: readonly string[]) => void;
}>;

const COMMANDS_DRAFT_FIELD = 'draft';

function createCommandsDraft(serverCommands: readonly string[]): ProfileCommandsDraft {
  return {
    commands: [...serverCommands],
    baseline: [...serverCommands],
    server: [...serverCommands],
    generation: 0,
  };
}

function readCommandsDraft(scope: string): ProfileCommandsDraft | undefined {
  return readFormDraft<ProfileCommandsDraft | undefined>(scope, COMMANDS_DRAFT_FIELD, undefined);
}

function writeCommandsDraft(scope: string, draft: ProfileCommandsDraft): void {
  writeFormDraft(scope, COMMANDS_DRAFT_FIELD, draft);
}

/**
 * Own the draft, persisted baseline, last server snapshot and field generation
 * as one record per scope. The record lives in a stable box so saves queued
 * behind an earlier write read the baseline immediately, while a render tick
 * mirrors changes onto the screen.
 */
export function useProfileCommandsDraft(
  scope: string,
  initialServerCommands: readonly string[]
): ProfileCommandsDraftController {
  const [recordBox] = useState<{ record: ProfileCommandsDraft }>(() => ({
    record: readCommandsDraft(scope) ?? createCommandsDraft(initialServerCommands),
  }));
  const record = recordBox.record;
  const mountedRef = useRef(false);
  const [, requestRender] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const current = useCallback(() => recordBox.record, [recordBox]);

  const update = useCallback(
    (updater: (draft: ProfileCommandsDraft) => ProfileCommandsDraft) => {
      const previous = recordBox.record;
      const next = updater(previous);
      if (next === previous) {
        return;
      }
      recordBox.record = next;
      if (mountedRef.current) {
        writeCommandsDraft(scope, next);
        requestRender(value => value + 1);
      }
    },
    [recordBox, scope, requestRender]
  );

  const setBaseline = useCallback(
    (baseline: readonly string[], requested: readonly string[]) => {
      const previous = recordBox.record;
      if (sameCommands(previous.baseline, baseline)) {
        return;
      }
      const next = { ...previous, baseline: [...baseline] };
      recordBox.record = next;
      if (mountedRef.current) {
        writeCommandsDraft(scope, next);
        requestRender(value => value + 1);
        return;
      }
      // A write settling after the screen unmounted may only update the
      // stored draft while it still holds the list that write sent, so a newer
      // draft for the same scope stays untouched.
      const stored = readCommandsDraft(scope);
      if (stored !== undefined && sameCommands(nonBlankCommands(stored.commands), requested)) {
        writeCommandsDraft(scope, { ...stored, baseline: [...baseline] });
      }
    },
    [recordBox, scope, requestRender]
  );

  return { draft: record, current, update, setBaseline } as const;
}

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
  const stored = readCommandsDraft(scope);
  if (stored !== undefined && sameCommands(nonBlankCommands(stored.commands), requested)) {
    clearFormDraft(scope);
  }
}
