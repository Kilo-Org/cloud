import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from 'react';

import { nonBlankCommands, sameCommands } from '@/components/profiles/profile-commands-model';
import { clearFormDraft, readFormDraft, writeFormDraft } from '@/lib/form-draft';

/**
 * The one per-scope Setup commands draft.
 *
 * It owns the displayed list (including blank draft rows), the stable row ids
 * that key those rows across edits so untouched uncontrolled inputs stay
 * mounted, the list last reconciled with the server or persisted, the last
 * server snapshot observed (contents and query update timestamp, so a genuine
 * remote revert is not mistaken for a cached copy), the number of saves
 * currently queued or in flight, and the latest server snapshot seen while a
 * save was pending. Edits, saves, server reconciliation, remount restoration
 * and clearing all go through this record, so a save that settles after
 * unmount advances the same baseline the next mount reads and a remount still
 * sees the pending write.
 */
type CommandsDraftRecord = Readonly<{
  /** The rows on screen, blank draft rows included. */
  commands: readonly string[];
  /** Stable identity per row, parallel to `commands`, so rows travel through edits. */
  rowIds: readonly number[];
  /** Next id to allocate; monotonic within a record so ids are never reused. */
  nextRowId: number;
  /** The last server truth or saved command list this draft was reconciled with. */
  baseline: readonly string[];
  /** The last query snapshot already reconciled, so a stale copy cannot roll back the baseline. */
  observedServer: readonly string[] | null;
  /** The query's update timestamp for `observedServer`; a new fetch gets a new timestamp. */
  observedServerUpdatedAt: number | undefined;
  /** Saves queued or in flight for this scope, shared so every consumer sees them. */
  pendingSaves: number;
  /**
   * The latest server snapshot seen while a save was queued or in flight. A
   * successful write may have committed after it was fetched, so the write
   * marks it observed instead of reconciling it; a failed write leaves it for
   * the next reconciliation to apply.
   */
  pendingServer: readonly string[] | null;
  pendingServerUpdatedAt: number | undefined;
}>;

/** The persisted shape; older records predate row ids and are normalized on read. */
type StoredCommandsDraftShape = Readonly<{
  commands: readonly string[];
  rowIds?: readonly number[];
  nextRowId?: number;
  baseline: readonly string[];
  observedServer: readonly string[] | null;
  observedServerUpdatedAt: number | undefined;
  pendingSaves: number;
  pendingServer: readonly string[] | null;
  pendingServerUpdatedAt: number | undefined;
}>;

const RECORD_NAME = 'record';

const listenersByScope = new Map<string, Set<() => void>>();
const normalizedDrafts = new WeakMap<object, CommandsDraftRecord>();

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

/** Fresh row ids for `count` rows, starting at `start`. */
function allocateRowIds(count: number, start: number): readonly number[] {
  return Array.from({ length: count }, (_, index) => start + index);
}

/** Seed a fresh draft from the server snapshot, when the query already has one. */
function createCommandsDraft(
  server: readonly string[] | null,
  serverUpdatedAt: number | undefined
): CommandsDraftRecord {
  const commands = server === null ? [] : [...server];
  return {
    commands,
    rowIds: allocateRowIds(commands.length, 0),
    nextRowId: commands.length,
    baseline: [...commands],
    observedServer: server === null ? null : [...commands],
    observedServerUpdatedAt: serverUpdatedAt,
    pendingSaves: 0,
    pendingServer: null,
    pendingServerUpdatedAt: undefined,
  };
}

/** Fill row identity onto a record persisted before row ids existed. */
function normalizeStoredCommandsDraft(stored: StoredCommandsDraftShape): CommandsDraftRecord {
  if (
    Array.isArray(stored.rowIds) &&
    stored.rowIds.length === stored.commands.length &&
    stored.nextRowId !== undefined &&
    Number.isInteger(stored.nextRowId)
  ) {
    return stored as CommandsDraftRecord;
  }
  const cached = normalizedDrafts.get(stored);
  if (cached !== undefined) {
    return cached;
  }
  const normalized: CommandsDraftRecord = {
    commands: stored.commands,
    rowIds: allocateRowIds(stored.commands.length, 0),
    nextRowId: stored.commands.length,
    baseline: stored.baseline,
    observedServer: stored.observedServer,
    observedServerUpdatedAt: stored.observedServerUpdatedAt,
    pendingSaves: stored.pendingSaves,
    pendingServer: stored.pendingServer,
    pendingServerUpdatedAt: stored.pendingServerUpdatedAt,
  };
  normalizedDrafts.set(stored, normalized);
  return normalized;
}

/** Read the canonical record for one scope, or `undefined` when none is stored. */
export function readStoredCommandsDraft(scope: string): CommandsDraftRecord | undefined {
  const stored = readFormDraft<StoredCommandsDraftShape | undefined>(scope, RECORD_NAME, undefined);
  return stored === undefined ? undefined : normalizeStoredCommandsDraft(stored);
}

/** Read the canonical record for one scope, falling back only when none exists. */
export function readCommandsDraft(
  scope: string,
  fallback: CommandsDraftRecord
): CommandsDraftRecord {
  return readStoredCommandsDraft(scope) ?? fallback;
}

/** Write the canonical record synchronously and wake every mounted reader of the scope. */
function writeCommandsDraft(scope: string, draft: CommandsDraftRecord): void {
  writeFormDraft(scope, RECORD_NAME, draft);
  notify(scope);
}

/** Drop the canonical record synchronously and wake every mounted reader of the scope. */
function clearCommandsDraft(scope: string): void {
  clearFormDraft(scope);
  notify(scope);
}

/** Apply one transition to the canonical record, writing only when it changed. */
function updateCommandsDraft(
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
 * Apply one transition only when the scope already holds a record. A cleared
 * account boundary leaves no record, so a late save transition must not seed
 * one back from a fallback.
 */
export function updateStoredCommandsDraft(
  scope: string,
  update: (current: CommandsDraftRecord) => CommandsDraftRecord
): CommandsDraftRecord | undefined {
  const current = readStoredCommandsDraft(scope);
  if (current === undefined) {
    return undefined;
  }
  const next = update(current);
  if (next !== current) {
    writeCommandsDraft(scope, next);
  }
  return next;
}

type ObservedServerSnapshot = Readonly<{
  commands: readonly string[] | null;
  updatedAt: number | undefined;
}>;

/** Whether a query snapshot matches the contents and update timestamp already seen. */
function sameServerSnapshot(
  observed: ObservedServerSnapshot,
  server: readonly string[],
  serverUpdatedAt: number | undefined
): boolean {
  return (
    observed.commands !== null &&
    observed.updatedAt === serverUpdatedAt &&
    sameCommands(observed.commands, server)
  );
}

/**
 * Reconcile the draft with a new server snapshot. A snapshot already observed
 * — same contents and same query update timestamp — is stale for this draft
 * and changes nothing; a genuine remote revert has a newer timestamp and is
 * accepted. Otherwise, a clean draft takes the server list (blank draft rows
 * included) when the non-blank commands differ, allocating fresh row ids so
 * uncontrolled fields reseed, while unsaved edits stay on screen and only the
 * baseline advances to server truth so a later revert is recognized as clean.
 * A refetch with unchanged commands keeps the rows and their ids mounted.
 */
function reconcileCommandsDraft(
  draft: CommandsDraftRecord,
  server: readonly string[],
  serverUpdatedAt: number | undefined
): CommandsDraftRecord {
  if (
    sameServerSnapshot(
      { commands: draft.observedServer, updatedAt: draft.observedServerUpdatedAt },
      server,
      serverUpdatedAt
    )
  ) {
    return draft;
  }
  const draftCommands = nonBlankCommands(draft.commands);
  const clean = sameCommands(draftCommands, draft.baseline);
  const replaceCommands = clean && !sameCommands(draftCommands, server);
  return {
    ...draft,
    commands: replaceCommands ? [...server] : draft.commands,
    rowIds: replaceCommands ? allocateRowIds(server.length, draft.nextRowId) : draft.rowIds,
    nextRowId: replaceCommands ? draft.nextRowId + server.length : draft.nextRowId,
    baseline: [...server],
    observedServer: [...server],
    observedServerUpdatedAt: serverUpdatedAt,
  };
}

/** A clean draft that already matches the confirmed server list needs no stored record. */
function isConfirmedSavedList(draft: CommandsDraftRecord, server: readonly string[]): boolean {
  return (
    draft.pendingSaves === 0 &&
    sameCommands(draft.commands, server) &&
    sameCommands(draft.baseline, server)
  );
}

/** Whether this scope has a save queued or in flight, shared across consumers. */
export function useCommandsDraftSaving(scope: string): boolean {
  const subscribe = useCallback(
    (listener: () => void) => subscribeCommandsDraft(scope, listener),
    [scope]
  );
  const getSnapshot = useCallback(
    () => (readStoredCommandsDraft(scope)?.pendingSaves ?? 0) > 0,
    [scope]
  );
  return useSyncExternalStore(subscribe, getSnapshot);
}

/**
 * Mount the canonical commands draft for one scope. The stored record is the
 * source of truth for edits and saves; a clean server list with no stored
 * record is derived from the query snapshot during render, so a freshly
 * arrived list replaces the rows without an empty-state flash. Reconciliation
 * and eviction run in a layout effect so both finish before paint, and only a
 * stored record is ever rewritten — a record cleared at an account boundary
 * stays cleared.
 */
export function useCommandsDraft(
  scope: string,
  server: readonly string[] | null,
  serverUpdatedAt: number | undefined
): readonly [
  CommandsDraftRecord,
  (update: (current: CommandsDraftRecord) => CommandsDraftRecord) => void,
] {
  const subscribe = useCallback(
    (listener: () => void) => subscribeCommandsDraft(scope, listener),
    [scope]
  );
  const getSnapshot = useCallback(() => readStoredCommandsDraft(scope), [scope]);
  const stored = useSyncExternalStore(subscribe, getSnapshot);
  const lastViewRef = useRef<CommandsDraftRecord | null>(null);

  let draft: CommandsDraftRecord = stored ?? createCommandsDraft(server, serverUpdatedAt);
  if (stored !== undefined) {
    draft =
      server !== null && stored.pendingSaves === 0
        ? reconcileCommandsDraft(stored, server, serverUpdatedAt)
        : stored;
  } else if (server !== null && lastViewRef.current !== null) {
    const previous = lastViewRef.current;
    const sameRows = sameCommands(previous.commands, draft.commands);
    draft = sameRows
      ? { ...draft, rowIds: previous.rowIds, nextRowId: previous.nextRowId }
      : {
          ...draft,
          rowIds: allocateRowIds(draft.commands.length, previous.nextRowId),
          nextRowId: previous.nextRowId + draft.commands.length,
        };
  }
  lastViewRef.current = draft;

  useLayoutEffect(() => {
    if (server === null) {
      return;
    }
    const record = readStoredCommandsDraft(scope);
    if (record === undefined) {
      return;
    }
    if (record.pendingSaves > 0) {
      if (
        !sameServerSnapshot(
          { commands: record.pendingServer, updatedAt: record.pendingServerUpdatedAt },
          server,
          serverUpdatedAt
        )
      ) {
        writeCommandsDraft(scope, {
          ...record,
          pendingServer: [...server],
          pendingServerUpdatedAt: serverUpdatedAt,
        });
      }
      return;
    }
    const next = reconcileCommandsDraft(record, server, serverUpdatedAt);
    if (isConfirmedSavedList(next, server)) {
      clearCommandsDraft(scope);
      return;
    }
    if (next !== record) {
      writeCommandsDraft(scope, next);
    }
  }, [scope, server, serverUpdatedAt, stored]);

  const update = useCallback(
    (transition: (current: CommandsDraftRecord) => CommandsDraftRecord) => {
      const fallback = lastViewRef.current ?? createCommandsDraft(null, undefined);
      updateCommandsDraft(scope, fallback, transition);
    },
    [scope]
  );

  return [draft, update] as const;
}
