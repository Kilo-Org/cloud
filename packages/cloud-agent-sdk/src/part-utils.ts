import {
  repairCompletedToolMetadata,
  repairPartPatchFiles,
  repairPartText,
  storedSessionIdSchema,
} from '@kilocode/session-ingest-contracts';
import type { Part, FilePart, KiloSessionId, StepFinishPart, ToolPart, ToolState } from './types';

function isFilePart(part: Part): part is FilePart {
  return part.type === 'file';
}

function isToolPart(part: Part): part is ToolPart {
  return part.type === 'tool';
}

/**
 * CLI snapshot-init progress injected as a synthetic text part. The single
 * source of truth for web, mobile and extension transcript paths.
 */
export function isSnapshotProgressPart(part: Part): boolean {
  return (
    part.type === 'text' && part.synthetic === true && part.text.includes('Initializing snapshot')
  );
}

/**
 * A tool part's `state`, validated well enough to read. The live part-event
 * and snapshot schemas require a `state` object with a non-empty string
 * `status`, but a stored-page replay hands parts straight to the sink with no
 * event schema in front of them, so `state` can be absent, null, a non-object,
 * or carry a `status` that is not a string even though the generated `ToolPart`
 * declares a full `ToolState`. Returns `null` for all of those, so callers skip
 * a part they cannot read.
 *
 * The declared union cannot be recovered by narrowing (`in`/`typeof` give an
 * object with unknown members); it is then trusted only for the members each
 * reader validates for itself — `status`, `Array.isArray(attachments)`, and a
 * numeric `time.end`.
 */
export function toolStateOf(part: ToolPart): ToolState | null {
  const state: unknown = part.state;
  if (typeof state !== 'object' || state === null || Array.isArray(state)) {
    return null;
  }
  if (!('status' in state) || typeof state.status !== 'string' || state.status.length === 0) {
    return null;
  }
  const validated: ToolState = state as ToolState;
  return validated;
}

/**
 * A tool attachment entry the chat pipeline can read. `mime` is passed to
 * `startsWith` and `url` is the data URL handed to the attachment sink, so the
 * predicate checks both; anything else the entry carries is a file part's field
 * on the wire and is preserved when the stored part is written back, but is not
 * claimed here.
 */
type ReadableToolAttachment = { mime: string; url: string } & Partial<FilePart>;

function isToolAttachment(attachment: unknown): attachment is ReadableToolAttachment {
  if (typeof attachment !== 'object' || attachment === null || Array.isArray(attachment)) {
    return false;
  }
  if (!('mime' in attachment) || typeof attachment.mime !== 'string') return false;
  if (!('url' in attachment) || typeof attachment.url !== 'string') return false;
  return true;
}

/**
 * The stored form of one file part (top-level or a completed tool's
 * attachment): the bytes (`url`) and the source text are blanked; every other
 * field is kept, including the `synthetic` placeholder marker the storage
 * merge reads to drop optimistic placeholders.
 *
 * A source without a readable `text` field (malformed wire data) gains an
 * empty `text: { value: '' }` — one policy for top-level parts and
 * attachments alike.
 */
function stripFilePartContent(part: FilePart): FilePart {
  const stripped: FilePart = { ...part, url: '' };
  if (part.source) {
    stripped.source = {
      ...part.source,
      text: {
        ...part.source.text,
        value: '',
      },
    };
  }
  return stripped;
}

/**
 * Whether a completed tool part's attachment is retained by the chat pipeline
 * and the surfaces that mirror it: every image, plus non-images from
 * `send_file`.
 */
export function shouldEmitToolAttachment(tool: string, mime: string): boolean {
  return mime.startsWith('image/') || tool === 'send_file';
}

/**
 * The attachments of a completed tool part that downstream consumers can use,
 * or an empty list.
 */
export function toolPartAttachments(part: Part): readonly ReadableToolAttachment[] {
  if (!isToolPart(part)) return [];
  const state = toolStateOf(part);
  if (state === null || state.status !== 'completed' || !Array.isArray(state.attachments)) {
    return [];
  }
  return state.attachments.filter(isToolAttachment);
}

export function stripPartContentIfFile(part: Part): Part {
  if (isFilePart(part)) {
    return stripFilePartContent(part);
  }
  if (isToolPart(part)) {
    const state = toolStateOf(part);
    if (state !== null && state.status === 'completed' && Array.isArray(state.attachments)) {
      const strippedAttachments = state.attachments
        .filter(isToolAttachment)
        .map(stripFilePartContent);
      return {
        ...part,
        state: {
          ...state,
          attachments: strippedAttachments,
        },
      };
    }
  }
  return part;
}

/**
 * The generated `Part` types declare `text: string` on text and reasoning
 * parts, but the wire can omit the field (the per-event schemas are
 * `.passthrough()`), and a textless part stored verbatim crashes every mobile
 * reader (`part.text.trim()` — Sentry KILO-APP-99). Normalize once at the
 * chat-processor seam — the single funnel every part write goes through — so
 * all downstream readers see a string.
 *
 * Identity-preserving: when nothing needs fixing the SAME object is returned
 * so memoized stored messages keep their reference. Whitespace-only text is
 * left untouched; only absent or non-string text is filled with `''`. The rule
 * and repair live once in `@kilocode/session-ingest-contracts` (`repairPartText`),
 * shared with schema preprocessing.
 */
export function normalizeMissingPartText(part: Part): Part {
  return repairPartText(part);
}

/**
 * Settle time a stored tool part carries into the lifecycle merge. Snapshot,
 * history and cached-transcript replays deliver bare parts with no wire event
 * time, so a settled tool state is ordered by the `time.end` it stamped when it
 * settled. An unsettled part carries no ordering evidence.
 *
 * The state is read defensively at every level: a part arriving from the wire
 * or a replay can carry no usable `state` at all, and ingest-frame compaction
 * (`services/cloud-agent-next/src/shared/ingest-frame.ts`
 * `slimPersistedKilocodeEvent`/`omitExpensivePart`) drops expensive fields
 * (snapshot, patch, metadata contents, data-URL bodies, source content) while
 * retaining cheap fields including `state.status` and `state.time`, so a
 * terminal part can still arrive with no numeric `time.end`. Either case
 * carries no ordering evidence.
 *
 * The caller's `part` is not guaranteed to be a part at all: a replay hands a
 * stored page's rows to readers with no event schema in front of them, so a
 * page can carry a null entry or a value with no `type`. Such a value carries
 * no ordering evidence either. It is read defensively here, so the report that
 * follows belongs to the replay's per-event boundary rather than escaping it.
 */
export function partSettledAt(part: Part): number | undefined {
  if (typeof part !== 'object' || part === null) return undefined;
  if (part.type !== 'tool') return undefined;
  const state = toolStateOf(part);
  if (state === null) return undefined;
  if (state.status === 'completed' || state.status === 'error') {
    const end = state.time?.end;
    return typeof end === 'number' ? end : undefined;
  }
  return undefined;
}

/**
 * The generated `Part` types declare `files: Array<string>` on patch parts, but
 * the wire can omit the field (the per-event schemas are `.passthrough()`), and
 * a files-less part stored verbatim crashes every mobile reader
 * (`part.files.length` — Sentry KILO-APP-BZ). Normalize once at the
 * chat-processor seam — the single funnel every part write goes through — so
 * all downstream readers see an array. A missing list and an empty one mean the
 * same thing to a reader: the standalone patch part carries only file paths, so
 * there is nothing to draw.
 *
 * Identity-preserving: when nothing needs fixing the SAME object is returned
 * so memoized stored messages keep their reference.
 */
export function normalizeMissingPatchFiles(part: Part): Part {
  return repairPartPatchFiles(part);
}

/**
 * A tool part's `state` decides how every reader treats the part: the stored
 * lifecycle merge ranks `state.status`, the transcript renders the completed
 * output, and the attachment sink reads `state.attachments[].mime`. The live
 * event schemas require only a non-empty string `status`, and a stored-page
 * replay runs no event schema at all, so a part can arrive with no `state`, a
 * null one, or a `status` that is not a string; a reader must validate each
 * member it uses instead of trusting the declared `ToolState`.
 *
 * Such a part is DROPPED (returns `null`): nothing renderable is lost, no state
 * is invented for it, and skipping the write leaves any previously stored good
 * version of the same part id in place instead of replacing it with an
 * unreadable one. A part with a usable `status` is kept, with
 * `state.attachments` reduced to the entries downstream consumers can read.
 *
 * Identity-preserving: when nothing needs fixing the SAME object is returned
 * so memoized stored messages keep their reference.
 */
export function normalizeToolPartState(part: Part): Part | null {
  if (!isToolPart(part)) {
    return part;
  }
  const state = toolStateOf(part);
  if (state === null) {
    return null;
  }
  if (state.status !== 'completed') {
    return part;
  }
  // Repair absent/non-record metadata and unreadable attachments together so
  // live rendering accepts the same malformed completed tool states the schema
  // preprocessing does.
  const repaired = repairCompletedToolMetadata(part);
  const repairedState = toolStateOf(repaired);
  if (repairedState === null || repairedState.status !== 'completed') {
    return repaired;
  }
  const attachments = repairedState.attachments;
  if (attachments === undefined) {
    return repaired;
  }
  if (!Array.isArray(attachments)) {
    return { ...repaired, state: { ...repairedState, attachments: [] } };
  }
  const conforming = attachments.filter(isToolAttachment);
  if (conforming.length === attachments.length) {
    return repaired;
  }
  return { ...repaired, state: { ...repairedState, attachments: conforming } };
}

/**
 * The concrete routed model stamped by the CLI onto step-finish parts for
 * kilo-auto turns (`{ providerID, modelID }`). Preserved at runtime on both
 * the live-stream path (`messagePartUpdatedDataSchema` uses `.passthrough()`)
 * and the history-load path (mirrored in `kiloSdkPartSchema` step-finish
 * variant). Absent from the externally generated `StepFinishPart` type
 * (`packages/app-shared/src/opencode.gen.ts` cannot be regenerated in-repo), so
 * read the field through {@link getStepFinishRoutedModel}.
 */
export type RoutedModelRef = { providerID: string; modelID: string };

/**
 * Read the concrete routed model off a step-finish part if present and
 * well-formed. Returns `undefined` when the field is absent, null, or
 * malformed (non-string or empty `providerID` / `modelID`), so callers never
 * receive a partial object. The single documented cast is confined to this
 * function: the field exists on the wire and in the Zod contract but is not
 * declared on the generated `StepFinishPart` type alias (type-alias members
 * of a union cannot be merged via module augmentation).
 */
export function getStepFinishRoutedModel(part: StepFinishPart): RoutedModelRef | undefined {
  const model = (part as { model?: unknown }).model;
  if (!model || typeof model !== 'object') return undefined;
  const { providerID, modelID } = model as { providerID?: unknown; modelID?: unknown };
  if (typeof providerID !== 'string' || providerID.length === 0) return undefined;
  if (typeof modelID !== 'string' || modelID.length === 0) return undefined;
  return { providerID, modelID };
}

/**
 * Extract the child session ID from a task tool part's
 * `state.metadata.sessionId`. Shared by web and mobile so both surfaces accept
 * the same statuses (`running`, `completed`, `error`) and storage-safe IDs
 * (including legacy short IDs) while rejecting malformed metadata.
 */
export function getTaskToolSessionId(part: ToolPart): KiloSessionId | undefined {
  if (part.tool !== 'task') return undefined;
  const { state } = part;
  if (state.status !== 'running' && state.status !== 'completed' && state.status !== 'error') {
    return undefined;
  }
  const metadata = state.metadata;
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    return undefined;
  }
  const sessionId = (metadata as Record<string, unknown>)['sessionId'];
  if (typeof sessionId !== 'string') return undefined;
  return storedSessionIdSchema.safeParse(sessionId).success
    ? (sessionId as KiloSessionId)
    : undefined;
}
