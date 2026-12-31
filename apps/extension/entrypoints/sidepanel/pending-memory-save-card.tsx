/* eslint-disable max-lines -- Dialog states for pending memory approval share one card component */
import { storage } from '#imports';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import { MAX_MEMORY_NOTE_LENGTH, sanitizeMemoryPageTitle } from '@/src/shared/agent-memories';
import type { PendingAgentMemoryDraft } from '@/src/shared/agent-memories';
import {
  loadPendingAgentMemoryDraft,
  watchPendingAgentMemoryDraft,
} from '@/src/shared/agent-memories-storage';
import {
  decidePendingApproval,
  isStoreFullApprovalOutcome,
  pendingApprovalAtom,
} from './pending-approval';
import {
  buildDraftSelectionPreview,
  deriveNoteCharacterCount,
  deriveSaveCardState,
  formatDraftSelectionHiddenNotice,
  shouldEnableMemorySubscription,
} from './pending-memory-save-card-state';
import { settingsDialogOpenAtom } from './settings-dialog-state';
import { useAgentMemories } from './use-agent-memories';
import { dismissLayer, useEscapeKey } from './use-dismiss';
const SAVE_ERROR_MESSAGE = "Couldn't save memory. Try again.";
const LOAD_ERROR_MESSAGE = "Couldn't load memories. Try again.";
const FULL_MESSAGE = 'Memory is full. Delete memories to save new ones.';
const TRUNCATION_NOTICE = 'Selection truncated to 8,000 characters';
const secondaryButtonClass =
  'type-label h-8 rounded-md border border-border bg-surface-overlay px-3 text-foreground-on-secondary transition hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-background disabled:cursor-not-allowed disabled:bg-surface-selected disabled:text-foreground-subtle';

const primaryButtonClass =
  'type-label h-8 rounded-md bg-brand-primary px-3 text-brand-primary-foreground transition hover:bg-brand-primary-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-background disabled:cursor-not-allowed disabled:bg-surface-selected disabled:text-foreground-subtle';

export const PendingMemorySaveCard = (): JSX.Element | null => {
  const approvalEntry = useAtomValue(pendingApprovalAtom);
  const hasMemoryApproval = approvalEntry?.kind === 'memory';
  const [hasRecoveredDraft, setHasRecoveredDraft] = useState(false);
  const [hasObservedDraft, setHasObservedDraft] = useState(false);
  const enabled = shouldEnableMemorySubscription({
    hasMemoryApproval,
    hasObservedDraft,
    hasRecoveredDraft,
  });
  const { isLoaded, loadError, memories, pendingDraft, reload } = useAgentMemories({
    enabled,
  });
  const store = useStore();
  const settingsDialogOpen = useAtomValue(settingsDialogOpenAtom);
  const setSettingsOpen = useSetAtom(settingsDialogOpenAtom);
  const [saveError, setSaveError] = useState<string | undefined>();
  const [note, setNote] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [isSelectionExpanded, setIsSelectionExpanded] = useState(false);
  const lastDraftKeyRef = useRef<string | null>(null);
  const noteTextareaRef = useRef<HTMLTextAreaElement>(null);
  const focusedDraftKeyRef = useRef<string | null>(null);
  const hasSeenMemoryApprovalRef = useRef(false);
  const initialDraftCheckAttemptedRef = useRef(false);

  useEffect(() => {
    if (hasMemoryApproval) {
      hasSeenMemoryApprovalRef.current = true;
      return;
    }

    if (enabled) {
      return;
    }

    // Read the persisted draft once, then watch the draft key while disabled.
    let cancelled = false;
    let initialCheckFinished = false;
    const checkStoredDraft = async (): Promise<void> => {
      try {
        const storedDraft = await loadPendingAgentMemoryDraft(storage);
        if (!cancelled && storedDraft !== undefined) {
          setHasRecoveredDraft(true);
        }
      } catch {
        // A failed persisted-draft check keeps the card hidden.
      }
    };

    const runInitialCheck = async (): Promise<void> => {
      await checkStoredDraft();
      initialCheckFinished = true;
    };

    const shouldRunInitialCheck =
      !hasSeenMemoryApprovalRef.current && !initialDraftCheckAttemptedRef.current;
    if (shouldRunInitialCheck) {
      initialDraftCheckAttemptedRef.current = true;
      void runInitialCheck();
    }

    const unwatch = watchPendingAgentMemoryDraft(storage, () => {
      void checkStoredDraft();
    });

    return () => {
      cancelled = true;
      unwatch();
      if (shouldRunInitialCheck && !initialCheckFinished) {
        // StrictMode unmount/remount must still perform the initial check.
        initialDraftCheckAttemptedRef.current = false;
      }
    };
  }, [enabled, hasMemoryApproval]);

  useEffect(() => {
    if (pendingDraft !== undefined) {
      setHasObservedDraft(true);
      return;
    }

    if (isLoaded && !hasMemoryApproval) {
      setHasObservedDraft(false);
      setHasRecoveredDraft(false);
    }
  }, [hasMemoryApproval, isLoaded, pendingDraft]);

  useEffect(() => {
    if (pendingDraft === undefined) {
      lastDraftKeyRef.current = null;
      focusedDraftKeyRef.current = null;
      setIsSelectionExpanded(false);
      return;
    }

    const draftKey = `${pendingDraft.createdAt}:${pendingDraft.text}`;
    if (lastDraftKeyRef.current !== draftKey) {
      setSaveError(undefined);
      setNote(pendingDraft.note ?? '');
      setIsSelectionExpanded(false);
    }

    lastDraftKeyRef.current = draftKey;
  }, [pendingDraft]);

  const view = deriveSaveCardState({
    isLoaded,
    loadError,
    memories,
    pendingDraft,
    saveError,
  });

  const showsDraftForm =
    pendingDraft !== undefined &&
    (view.kind === 'draft' || view.kind === 'full' || view.kind === 'saveError');

  useEffect(() => {
    if (!showsDraftForm || pendingDraft === undefined) {
      return;
    }

    const draftKey = `${pendingDraft.createdAt}:${pendingDraft.text}`;
    if (focusedDraftKeyRef.current === draftKey) {
      return;
    }

    focusedDraftKeyRef.current = draftKey;
    noteTextareaRef.current?.focus();
  }, [pendingDraft, showsDraftForm]);

  const handleCancel = (): void => {
    setSaveError(undefined);
    setNote('');
    setIsSelectionExpanded(false);
    const activeEntry = store.get(pendingApprovalAtom);
    const draft = pendingDraft ?? (activeEntry?.kind === 'memory' ? activeEntry.draft : undefined);
    void (async () => {
      if (draft !== undefined) {
        await decidePendingApproval(store, storage, 'memory', draft, false);
      }
      reload();
    })();
  };

  useEscapeKey(!settingsDialogOpen && view.kind !== 'hidden', handleCancel, dismissLayer.card);

  if (view.kind === 'hidden') {
    return null;
  }

  const handleSave = async (): Promise<void> => {
    if (pendingDraft === undefined || isSaving) {
      return;
    }

    setIsSaving(true);
    setIsSelectionExpanded(false);
    try {
      const trimmedNote = note.trim();
      const finalDraft: PendingAgentMemoryDraft = {
        ...pendingDraft,
        note: trimmedNote.length > 0 ? trimmedNote : undefined,
      };

      const outcome = await decidePendingApproval(store, storage, 'memory', finalDraft, true);

      if (outcome.status === 'approved') {
        setSaveError(undefined);
        setNote('');
        reload();
        return;
      }

      if (outcome.status === 'aborted') {
        // Abort settlement already owns draft cleanup; do not surface a save error.
        return;
      }

      if (outcome.status === 'failed') {
        // The draft stays in storage, but the tool caller needs the failure.
        // Store-full capacity is derived from the canonical memories after reload.
        if (isStoreFullApprovalOutcome(outcome)) {
          setSaveError(undefined);
          reload();
          return;
        }

        setSaveError(SAVE_ERROR_MESSAGE);
      }
    } finally {
      setIsSaving(false);
    }
  };

  const noteCount = deriveNoteCharacterCount(note);
  const selectionPreview =
    pendingDraft === undefined ? undefined : buildDraftSelectionPreview(pendingDraft.text);
  const pageTitle =
    pendingDraft === undefined ? '' : sanitizeMemoryPageTitle(pendingDraft.pageTitle);

  return (
    <div
      aria-label="Add to memory"
      aria-modal="true"
      className="fixed inset-0 z-[25] flex items-center justify-center bg-black/50 p-4"
      role="dialog"
    >
      <div className="flex max-h-full w-full max-w-sm flex-col rounded-xl border border-border bg-surface-raised p-3 shadow-lg shadow-black/50">
        {view.kind === 'loadError' ? (
          <div className="flex flex-col gap-3">
            <p className="type-body text-status-red-400">{LOAD_ERROR_MESSAGE}</p>
            <div className="flex justify-end">
              <button className={primaryButtonClass} onClick={reload} type="button">
                Retry
              </button>
            </div>
          </div>
        ) : null}
        {view.kind === 'full' || view.kind === 'saveError' || view.kind === 'draft' ? (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="flex flex-col gap-3">
                {view.kind === 'full' ? (
                  <div className="flex flex-col gap-2">
                    <p className="type-body text-foreground">{FULL_MESSAGE}</p>
                    <div className="flex justify-end">
                      <button
                        className={secondaryButtonClass}
                        onClick={() => {
                          setSettingsOpen(true);
                        }}
                        type="button"
                      >
                        Manage memories
                      </button>
                    </div>
                  </div>
                ) : null}
                {view.kind === 'saveError' ? (
                  <div className="flex flex-col gap-2">
                    <p className="type-body text-status-red-400">{view.message}</p>
                    <div className="flex justify-end">
                      <button
                        className={primaryButtonClass}
                        disabled={isSaving}
                        onClick={() => {
                          void handleSave();
                        }}
                        type="button"
                      >
                        Retry
                      </button>
                    </div>
                  </div>
                ) : null}

                {pendingDraft === undefined || selectionPreview === undefined ? null : (
                  <>
                    {pageTitle === '' ? null : (
                      <div className="space-y-1">
                        <p className="type-label text-foreground-muted">Page title</p>
                        <p className="type-body break-words text-foreground">{pageTitle}</p>
                      </div>
                    )}
                    <div className="space-y-1">
                      <p className="type-label text-foreground-muted">Selection</p>
                      <p className="type-body whitespace-pre-wrap break-words text-foreground">
                        {isSelectionExpanded ? pendingDraft.text : selectionPreview.preview}
                      </p>
                      {selectionPreview.isTruncated ? (
                        <>
                          {isSelectionExpanded ? null : (
                            <p className="type-label text-foreground-muted">
                              {formatDraftSelectionHiddenNotice(selectionPreview)}
                            </p>
                          )}
                          <button
                            aria-expanded={isSelectionExpanded}
                            className={`${secondaryButtonClass} self-start`}
                            onClick={() => {
                              setIsSelectionExpanded(expanded => !expanded);
                            }}
                            type="button"
                          >
                            {isSelectionExpanded ? 'Show less' : 'Show full selection'}
                          </button>
                        </>
                      ) : null}
                      {pendingDraft.truncated === true ? (
                        <p className="type-label text-foreground-muted">{TRUNCATION_NOTICE}</p>
                      ) : null}
                    </div>

                    <div className="flex flex-col gap-1">
                      <label className="type-label text-foreground-muted" htmlFor="memory-note">
                        Note (optional)
                      </label>
                      <textarea
                        aria-label="Memory note (optional)"
                        className="type-body min-h-16 w-full resize-y rounded-md border border-border-strong bg-input-bg px-2 py-1.5 text-foreground outline-none transition focus-visible:ring-2 focus-visible:ring-brand-primary-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-background"
                        id="memory-note"
                        maxLength={MAX_MEMORY_NOTE_LENGTH}
                        onChange={event => {
                          setNote(event.target.value);
                        }}
                        ref={noteTextareaRef}
                        value={note}
                      />
                      <p className="type-label text-right text-foreground-muted">
                        {noteCount.count}/{noteCount.max}
                      </p>
                    </div>
                  </>
                )}
              </div>
            </div>

            {pendingDraft === undefined || selectionPreview === undefined ? null : (
              <div className="mt-3 flex shrink-0 justify-end gap-2">
                <button className={secondaryButtonClass} onClick={handleCancel} type="button">
                  Cancel
                </button>
                <button
                  className={primaryButtonClass}
                  disabled={isSaving}
                  onClick={() => {
                    void handleSave();
                  }}
                  type="button"
                >
                  Save memory
                </button>
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
};
