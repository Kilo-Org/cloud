import type { AgentMemory, PendingAgentMemoryDraft } from '@/src/shared/agent-memories';
import { MAX_MEMORY_COUNT, MAX_MEMORY_NOTE_LENGTH } from '@/src/shared/agent-memories';
import { AgentMemoryStoreFullError } from '@/src/shared/agent-memories-storage';

export const MEMORY_DELETE_PREVIEW_LENGTH = 40;
export const MEMORY_DRAFT_PREVIEW_LINE_COUNT = 3;

export type SaveCardView =
  | { kind: 'hidden' }
  | { kind: 'loadError' }
  | { kind: 'full' }
  | { kind: 'saveError'; message: string }
  | { kind: 'draft' };

export type SaveErrorClassification = 'full' | 'retryable';

const collapseWhitespace = (value: string): string => value.trim().replaceAll(/\s+/g, ' ');

export interface DraftSelectionPreview {
  preview: string;
  isTruncated: boolean;
  totalLines: number;
  hiddenLines: number;
  hiddenChars: number;
}

/** First ~3 lines of selection text plus metadata about hidden content. */
export const buildDraftSelectionPreview = (text: string): DraftSelectionPreview => {
  const lines = text.split(/\r?\n/);
  if (lines.length > MEMORY_DRAFT_PREVIEW_LINE_COUNT && lines.at(-1) === '') {
    lines.pop();
  }
  const visibleLines = lines.slice(0, MEMORY_DRAFT_PREVIEW_LINE_COUNT);
  const hiddenLines = lines.slice(MEMORY_DRAFT_PREVIEW_LINE_COUNT);

  let visibleChars = 0;
  for (let index = 0; index < visibleLines.length; index += 1) {
    visibleChars += visibleLines[index]?.length ?? 0;
    if (index < visibleLines.length - 1) {
      visibleChars += text[visibleChars] === '\r' ? 2 : 1;
    }
  }

  return {
    hiddenChars: hiddenLines.length > 0 ? text.length - visibleChars : 0,
    hiddenLines: hiddenLines.length,
    isTruncated: hiddenLines.length > 0,
    preview: visibleLines.join('\n'),
    totalLines: lines.length,
  };
};

/** Formats the hidden-content notice for truncated selection previews. */
export const formatDraftSelectionHiddenNotice = ({
  hiddenChars,
  hiddenLines,
}: Pick<DraftSelectionPreview, 'hiddenChars' | 'hiddenLines'>): string => {
  const lineLabel = hiddenLines === 1 ? 'line' : 'lines';
  const charLabel = hiddenChars === 1 ? 'character' : 'characters';
  return (
    `${hiddenLines} more ${lineLabel} (${hiddenChars} ${charLabel}) hidden. ` +
    'Show full selection to review all saved text.'
  );
};

/** First ~40 chars of note-or-text for delete accessible names and list rows. */
export const buildMemoryPreviewLabel = (memory: {
  note?: string | undefined;
  text: string;
}): string => {
  const source =
    memory.note !== undefined && memory.note.trim().length > 0 ? memory.note : memory.text;
  const collapsed = collapseWhitespace(source);
  if (collapsed.length <= MEMORY_DELETE_PREVIEW_LENGTH) {
    return collapsed;
  }

  return collapsed.slice(0, MEMORY_DELETE_PREVIEW_LENGTH);
};

export const buildDeleteMemoryAriaLabel = (memory: {
  note?: string | undefined;
  text: string;
}): string => `Delete memory "${buildMemoryPreviewLabel(memory)}"`;

export const deriveNoteCharacterCount = (note: string) => ({
  count: note.length,
  max: MAX_MEMORY_NOTE_LENGTH,
});

export const classifySaveError = (error: unknown): SaveErrorClassification => {
  if (error instanceof AgentMemoryStoreFullError) {
    return 'full';
  }
  if (error instanceof Error && error.name === 'AgentMemoryStoreFullError') {
    return 'full';
  }
  return 'retryable';
};

export const deriveSaveCardState = ({
  isLoaded,
  loadError,
  memories,
  pendingDraft,
  saveError,
  fullOutcome,
}: {
  isLoaded: boolean;
  loadError: boolean;
  memories: readonly AgentMemory[];
  pendingDraft: PendingAgentMemoryDraft | undefined;
  saveError: string | undefined;
  fullOutcome: boolean;
}): SaveCardView => {
  if (!isLoaded) {
    return { kind: 'hidden' };
  }

  if (pendingDraft === undefined) {
    return { kind: 'hidden' };
  }

  if (loadError && pendingDraft !== undefined) {
    return { kind: 'loadError' };
  }

  if (!loadError && pendingDraft !== undefined && memories.length >= MAX_MEMORY_COUNT) {
    return { kind: 'full' };
  }

  if (!loadError && pendingDraft !== undefined && fullOutcome) {
    return { kind: 'full' };
  }

  if (saveError !== undefined) {
    return { kind: 'saveError', message: saveError };
  }

  return { kind: 'draft' };
};
