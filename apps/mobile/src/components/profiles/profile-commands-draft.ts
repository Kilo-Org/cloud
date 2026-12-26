import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { nonBlankCommands, sameCommands } from '@/components/profiles/profile-commands-model';
import { readFormDraft, writeFormDraft } from '@/lib/form-draft';

/**
 * The one per-scope Setup commands draft.
 *
 * It owns the displayed list (including blank draft rows), the list last
 * reconciled with the server or persisted, the field generation that remounts
 * uncontrolled inputs, and the last server snapshot observed. Edits, saves,
 * server reconciliation, remount restoration and clearing all go through this
 * record, so a save that settles after unmount advances or restores the same
 * baseline the next mount reads.
 */
type CommandsDraftRecord = Readonly<{
  /** The rows on screen, blank draft rows included. */
  commands: readonly string[];
  /** The last server truth or saved command list this draft was reconciled with. */
  baseline: readonly string[];
  /** Bumped whenever rows must remount their uncontrolled fields. */
  generation: number;
  /** The last query snapshot already reconciled, so a stale copy cannot roll back the baseline. */
  observedServer: readonly string[] | null;
}>;

const RECORD_NAME = 'record';

export const EMPTY_COMMANDS_DRAFT: CommandsDraftRecord = {
  commands: [],
  baseline: [],
  generation: 0,
  observedServer: null,
};

const listenersByScope = new Map<string, Set<() => void>>();

function notify(scope: string): void {
  const listeners = listenersByScope.get(scope);
  if (listeners === undefined) {
    return;
  }
  for (const listener of listeners) {
    listener();
  }
}

function subscribeCommandsDraft(scope: string, listener: () => void): () => void {
  const listeners = listenersByScope.get(scope) ?? new Set<() => void>();
  listeners.add(listener);
  listenersByScope.set(scope, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      listenersByScope.delete(scope);
    }
  };
}

/** Seed a fresh draft from the server snapshot, when the query already has one. */
function createCommandsDraft(server: readonly string[] | null): CommandsDraftRecord {
  const commands = server === null ? [] : [...server];
  return {
    commands,
    baseline: [...commands],
    generation: 0,
    observedServer: server === null ? null : [...commands],
  };
}

/** Read the canonical record for one scope, falling back only when none exists. */
export function readCommandsDraft(
  scope: string,
  fallback: CommandsDraftRecord
): CommandsDraftRecord {
  return readFormDraft<CommandsDraftRecord | undefined>(scope, RECORD_NAME, undefined) ?? fallback;
}

/** Write the canonical record synchronously and wake every mounted reader of the scope. */
function writeCommandsDraft(scope: string, draft: CommandsDraftRecord): void {
  writeFormDraft(scope, RECORD_NAME, draft);
  notify(scope);
}

/** Apply one transition to the canonical record, writing only when it changed. */
export function updateCommandsDraft(
  scope: string,
  fallback: CommandsDraftRecord,
  update: (current: CommandsDraftRecord) => CommandsDraftRecord
): CommandsDraftRecord {
  const current = readCommandsDraft(scope, fallback);
  const next = update(current);
  if (next !== current) {
    writeCommandsDraft(scope, next);
  }
  return next;
}

/**
 * Reconcile the draft with a new server snapshot. A snapshot already observed
 * is stale for this draft and changes nothing. Otherwise, a clean draft takes
 * the server list (blank draft rows included), while unsaved edits stay on
 * screen and only the baseline advances to server truth so a later revert is
 * recognized as clean.
 */
function reconcileCommandsDraft(
  draft: CommandsDraftRecord,
  server: readonly string[]
): CommandsDraftRecord {
  if (draft.observedServer !== null && sameCommands(draft.observedServer, server)) {
    return draft;
  }
  const clean = sameCommands(nonBlankCommands(draft.commands), draft.baseline);
  const replaceCommands = clean && !sameCommands(draft.commands, server);
  return {
    commands: replaceCommands ? [...server] : draft.commands,
    baseline: [...server],
    generation: replaceCommands ? draft.generation + 1 : draft.generation,
    observedServer: [...server],
  };
}

/**
 * Mount the canonical commands draft for one scope. The first read seeds the
 * record from the server snapshot when nothing is stored, and every later
 * writer (edits, the save queue, reconciliation) updates that same record.
 */
export function useCommandsDraft(
  scope: string,
  server: readonly string[] | null,
  isSaving: boolean
): readonly [
  CommandsDraftRecord,
  (update: (current: CommandsDraftRecord) => CommandsDraftRecord) => void,
] {
  const initial = useMemo(() => createCommandsDraft(server), [server]);
  const fallbackRef = useRef(initial);
  fallbackRef.current = initial;
  const [draft, setDraft] = useState<CommandsDraftRecord>(() => {
    const stored = readFormDraft<CommandsDraftRecord | undefined>(scope, RECORD_NAME, undefined);
    if (stored !== undefined) {
      return stored;
    }
    writeFormDraft(scope, RECORD_NAME, initial);
    return initial;
  });

  useEffect(() => {
    const sync = () => {
      setDraft(readCommandsDraft(scope, fallbackRef.current));
    };
    sync();
    return subscribeCommandsDraft(scope, sync);
  }, [scope]);

  useEffect(() => {
    if (isSaving || server === null) {
      return;
    }
    const current = readCommandsDraft(scope, fallbackRef.current);
    const next = reconcileCommandsDraft(current, server);
    if (next !== current) {
      writeCommandsDraft(scope, next);
    }
  }, [isSaving, scope, server]);

  const update = useCallback(
    (transition: (current: CommandsDraftRecord) => CommandsDraftRecord) => {
      updateCommandsDraft(scope, fallbackRef.current, transition);
    },
    [scope]
  );

  return [draft, update] as const;
}
