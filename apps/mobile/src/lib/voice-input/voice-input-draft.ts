import { isVoiceTranscriptWhitespace } from './voice-input-state';

export type VoiceInputSelection = { start: number; end: number };

type VoiceInputTextInput = {
  setNativeProps(props: { text: string; selection?: VoiceInputSelection }): void;
};

type ApplyVoiceDraftOptions = {
  draft: string;
  input: VoiceInputTextInput | null;
  maxLength?: number;
  onChangeText: (draft: string) => void;
};

function resolveDraftCapping(draft: string, maxLength: number | undefined): string {
  if (maxLength === undefined) {
    return draft;
  }
  const cap = Math.max(0, Math.floor(maxLength));
  return draft.slice(0, cap);
}

/**
 * Bridges an external voice-draft string into a controlled text input and a
 * sibling onChangeText callback. The native prop is updated before the change
 * callback fires so that the input is in sync by the time listeners observe
 * the new draft. When `input` is null, only the change path is taken (the
 * composer still learns the draft). When `maxLength` is provided the draft
 * is truncated to that many characters; negative values are normalized to
 * zero so neither the native prop nor the callback receives a negative
 * slice that would strip the tail of the draft.
 */
export function applyVoiceDraftToInput({
  draft,
  input,
  maxLength,
  onChangeText,
}: ApplyVoiceDraftOptions): void {
  const next = resolveDraftCapping(draft, maxLength);
  input?.setNativeProps({ text: next });
  onChangeText(next);
}

function clampSelection(value: number, max: number): number {
  return Number.isFinite(value) ? Math.min(Math.max(Math.floor(value), 0), max) : max;
}

/** Inputs for `prepareVoiceInsertion`. */
export type PrepareVoiceInsertionOptions = {
  baseDraft: string;
  baseSelection: VoiceInputSelection | null;
  maxLength?: number;
};

/**
 * The session-fixed pieces of a voice insertion: the base draft split around
 * the captured selection, the separator characters needed at each cut, and
 * the remaining transcript capacity. Preparing this once per voice session
 * lets every interim and final update reuse the cuts instead of re-slicing the
 * draft and recomputing separators and capacity.
 */
export type PreparedVoiceInsertion = {
  prefix: string;
  suffix: string;
  leading: string;
  trailing: string;
  room: number;
};

/**
 * Computes the insertion cuts, separators, and transcript room for a voice
 * session's base draft and captured selection. The selected range is replaced
 * (an empty selection inserts at the caret), and a single space is added on
 * each side where the transcript would otherwise touch a non-whitespace
 * character. The transcript never grows the draft past `maxLength`; the
 * surrounding text is never truncated. A null selection inserts at the
 * draft's end.
 */
export function prepareVoiceInsertion({
  baseDraft,
  baseSelection,
  maxLength,
}: PrepareVoiceInsertionOptions): PreparedVoiceInsertion {
  const fallback = { start: baseDraft.length, end: baseDraft.length };
  const reported = baseSelection ?? fallback;
  const start = clampSelection(reported.start, baseDraft.length);
  const end = clampSelection(reported.end, baseDraft.length);
  const insertStart = Math.min(start, end);
  const insertEnd = Math.max(start, end);
  const prefix = baseDraft.slice(0, insertStart);
  const suffix = baseDraft.slice(insertEnd);
  const leading = prefix.length > 0 && !isVoiceTranscriptWhitespace(prefix.at(-1)) ? ' ' : '';
  const trailing = suffix.length > 0 && !isVoiceTranscriptWhitespace(suffix.at(0)) ? ' ' : '';
  const separators = leading.length + trailing.length;
  const capacity =
    maxLength === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(0, Math.floor(maxLength) - prefix.length - suffix.length);
  const room =
    capacity === Number.POSITIVE_INFINITY ? capacity : Math.max(0, capacity - separators);
  return { prefix, suffix, leading, trailing, room };
}

export type ResolvedVoiceInsertion = {
  draft: string;
  selection: VoiceInputSelection;
};

/**
 * Splices `transcript` into a prepared insertion without re-slicing the base
 * draft. The returned caret sits just after the inserted text; an empty
 * insert never pads the draft with orphan separators.
 */
export function resolvePreparedVoiceInsertion(
  prepared: PreparedVoiceInsertion,
  transcript: string
): ResolvedVoiceInsertion {
  const { prefix, suffix, leading, trailing, room } = prepared;
  const inserted = room > 0 ? transcript.slice(0, room) : '';
  // An empty insert never pads the draft with orphan separators.
  const attachedLeading = inserted.length > 0 ? leading : '';
  const attachedTrailing = inserted.length > 0 ? trailing : '';
  const caretOffset = prefix.length + attachedLeading.length + inserted.length;
  return {
    draft: prefix + attachedLeading + inserted + attachedTrailing + suffix,
    selection: { start: caretOffset, end: caretOffset },
  };
}

/** Inputs for `resolveVoiceInsertion`. */
export type ResolveVoiceInsertionOptions = {
  baseDraft: string;
  baseSelection: VoiceInputSelection | null;
  transcript: string;
  maxLength?: number;
};

/**
 * One-shot form of `prepareVoiceInsertion` + `resolvePreparedVoiceInsertion`
 * for callers that splice a single transcript.
 */
export function resolveVoiceInsertion(
  options: ResolveVoiceInsertionOptions
): ResolvedVoiceInsertion {
  return resolvePreparedVoiceInsertion(prepareVoiceInsertion(options), options.transcript);
}

export type ApplyVoiceDraftAtSelectionOptions = {
  /** Session-fixed insertion cuts prepared when the voice session started. */
  preparedInsertion: PreparedVoiceInsertion;
  /** The live text currently in the input. */
  currentDraft: string;
  /** The last draft this helper produced; the base draft on the first result. */
  expectedDraft: string;
  /** Cumulative transcript carried by this recognition result. */
  transcript: string;
  input: VoiceInputTextInput | null;
  onChangeText: (draft: string) => void;
};

export type ApplyVoiceDraftAtSelectionResult =
  | { kind: 'inserted'; draft: string; selection: VoiceInputSelection }
  | { kind: 'aborted' };

/**
 * Selection-aware dictation path used by the agent composers: interim and
 * final speech splice into the caret captured at session start instead of
 * replacing the whole draft. If the live draft no longer matches the draft
 * this helper last produced (the user edited the speech range), the input is
 * left untouched and `aborted` is returned so the caller can stop recognition
 * and keep the user's text.
 */
export function applyVoiceDraftAtSelection({
  preparedInsertion,
  currentDraft,
  expectedDraft,
  transcript,
  input,
  onChangeText,
}: ApplyVoiceDraftAtSelectionOptions): ApplyVoiceDraftAtSelectionResult {
  if (currentDraft !== expectedDraft) {
    return { kind: 'aborted' };
  }
  const next = resolvePreparedVoiceInsertion(preparedInsertion, transcript);
  input?.setNativeProps({ text: next.draft, selection: next.selection });
  onChangeText(next.draft);
  return { kind: 'inserted', draft: next.draft, selection: next.selection };
}
