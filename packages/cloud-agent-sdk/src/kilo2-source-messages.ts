import { z } from 'zod';
import type { Part, SessionSnapshot, TextPart } from './types';
import { projectKilo2Notification } from './kilo2-notification';
import {
  KILO2_ERROR_BODY_MAX_LENGTH,
  KILO2_IDENTIFIER_MAX_LENGTH,
  MESSAGE_ID_PREFIX,
  kilo2FileContentSchema,
  kilo2PartFileId,
  kilo2PartId,
  kilo2SummaryPartId,
  NATIVE_PART_ID_POSITION_WIDTH,
  NATIVE_PART_ID_SUFFIX_PATTERN,
  TOOL_DETAIL_MARKER_FIELD,
  type Kilo2Message,
  type Kilo2Session,
} from '@kilocode/session-ingest-contracts';
export type ProjectedKilo2Message = SessionSnapshot['messages'][number];

export function isCompactionSummaryPart(
  part: Part
): part is TextPart & { metadata: { compactionSummary: true } } {
  return part.type === 'text' && part.metadata?.['compactionSummary'] === true;
}

/** Inline bytes are the only URI a display may build without authorization. */
function isInlineDataUri(uri: string): boolean {
  return uri.startsWith('data:');
}

export type Kilo2ContentLayout = { positions: Map<string, number>; next: number };

/** The only spelling of a native content-layout key. */
export function kilo2ContentLayoutKey(kind: string, ordinal: number): string {
  return `${kind}:${ordinal}`;
}

export type Kilo2ProjectionOptions = {
  /** Authorized bytes, keyed by kilo2AssetKey; never credential-bearing URLs. */
  assetURLs?: Readonly<Record<string, string>> | undefined;
  /**
   * Keys, in kilo2AssetKey form, that no authorization can ever bind: the authoritative
   * snapshot found no mapping for them. Their file part is withheld while the rest of the
   * message still displays.
   */
  unavailable?: ReadonlySet<string> | undefined;
};

/** Stable identity for a file returned inside one native tool content part. */
export function kilo2ToolFileId(
  messageID: string,
  contentIndex: number,
  fileIndex: number
): string {
  return kilo2PartFileId(messageID, contentIndex, fileIndex);
}

/**
 * Recovers the native content position from a display part id built by `kilo2PartId`
 * (or `kilo2ToolFileId`); the single decoder for that format.
 */
export function kilo2PartPosition(messageId: string, partId: string): number | undefined {
  const prefix = `${messageId}_`;
  if (!partId.startsWith(prefix)) return undefined;
  const suffix = partId.slice(prefix.length);
  if (!NATIVE_PART_ID_SUFFIX_PATTERN.test(suffix)) return undefined;
  return Number(suffix.slice(0, NATIVE_PART_ID_POSITION_WIDTH));
}

/** Display id of the file attachment at `fileIndex` of a user/synthetic message. */
export function kilo2MessageFileId(messageID: string, fileIndex: number): string {
  return kilo2PartId(messageID, fileIndex + 1);
}

/** Bind resolved bytes to both display identity and the exact native reference. */
export function kilo2AssetKey(fileID: string, uri: string, mime: string): string {
  return JSON.stringify([fileID, uri, mime]);
}

export type Kilo2FileReference = {
  id: string;
  uri: string;
  mime: string;
  fileIndex: number;
  contentIndex?: number;
};

/**
 * A compaction message reserves content position 0 for its marker, so its native
 * content starts at 1. Every id and layout derived from native content reads this.
 */
export function nativeContentOffset(message: Kilo2Message): 0 | 1 {
  return message.type === 'compaction' ? 1 : 0;
}

type Kilo2NativeContent = NonNullable<Kilo2Message['content']>[number];

/** The fields of one native tool-result file that display needs. */
type Kilo2ToolFile = { uri: string; mime: string; name: string | undefined };

/**
 * The files one native tool content part yields for display. Only a settled call
 * (`completed`/`error`) carries results, and content that does not parse as a file is
 * not an attachment.
 */
function kilo2ToolContentFiles(
  part: Kilo2NativeContent
): { fileIndex: number; file: Kilo2ToolFile }[] {
  if (
    part.type !== 'tool' ||
    !part.state ||
    (part.state.status !== 'completed' && part.state.status !== 'error')
  )
    return [];
  const files: { fileIndex: number; file: Kilo2ToolFile }[] = [];
  for (const [fileIndex, content] of (part.state.content ?? []).entries()) {
    if (typeof content !== 'object' || content === null || Reflect.get(content, 'type') !== 'file')
      continue;
    const file = kilo2FileContentSchema.safeParse(content);
    if (!file.success) continue;
    files.push({
      fileIndex,
      file: { uri: file.data.uri, mime: file.data.mime, name: file.data.name },
    });
  }
  return files;
}

function kilo2ToolContentReferences(
  message: Pick<Kilo2Message, 'id'>,
  contentIndex: number,
  part: Kilo2NativeContent,
  offset: 0 | 1
): Kilo2FileReference[] {
  return kilo2ToolContentFiles(part).map(({ fileIndex, file }) => ({
    id: kilo2ToolFileId(message.id, contentIndex + offset, fileIndex),
    uri: file.uri,
    mime: file.mime,
    fileIndex,
    contentIndex,
  }));
}

export type Kilo2AssetDependency = {
  key: string;
  resolvedURL: string | undefined;
  unavailable: boolean;
};

export type Kilo2ReferenceClassification = {
  dependencies: Kilo2AssetDependency[];
  unresolved: boolean;
  incomplete: boolean;
};

export type Kilo2MessageAssetClassification = Kilo2ReferenceClassification & {
  references: Kilo2FileReference[];
};

/** Authoritative native attachment positions, never lookalike tool input/metadata. */
export function parseKilo2FileReferences(message: Kilo2Message): Kilo2FileReference[] {
  const result: Kilo2FileReference[] = [];
  if (message.type === 'user' || message.type === 'synthetic') {
    for (const [fileIndex, file] of (message.files ?? []).entries()) {
      // Empty bytes are absent bytes, so such a file is still a reference position.
      // A file with inline bytes is not: `readKilo2Messages` renders those bytes
      // directly, so no authorization — and no reference — is needed for them.
      const hasBytes = typeof file.data === 'string' && file.data !== '';
      if (hasBytes || typeof file.uri !== 'string') continue;
      result.push({
        id: kilo2MessageFileId(message.id, fileIndex),
        uri: file.uri,
        mime: file.mime,
        fileIndex,
      });
    }
  }
  const offset = nativeContentOffset(message);
  for (const [contentIndex, part] of (message.content ?? []).entries()) {
    for (const reference of kilo2ToolContentReferences(message, contentIndex, part, offset)) {
      result.push(reference);
    }
  }
  return result;
}

export function readKilo2FileReferences(message: Kilo2Message): Kilo2FileReference[] {
  return parseKilo2FileReferences(message);
}

type ResolvedKilo2FileReference = Kilo2AssetDependency & {
  unresolved: boolean;
  incomplete: boolean;
};

function resolveKilo2FileReference(
  file: Kilo2FileReference,
  assetURLs?: Readonly<Record<string, string>>,
  unavailable?: ReadonlySet<string>
): ResolvedKilo2FileReference | undefined {
  // Inline bytes need neither an asset key nor an authorization lookup.
  if (isInlineDataUri(file.uri)) return undefined;
  const key = kilo2AssetKey(file.id, file.uri, file.mime);
  const resolvedURL = assetURLs?.[key];
  const isUnavailable = unavailable?.has(key) === true;
  if (resolvedURL !== undefined)
    return { key, resolvedURL, unavailable: isUnavailable, unresolved: false, incomplete: false };
  const http = /^https?:\/\//.test(file.uri);
  return {
    key,
    resolvedURL,
    unavailable: isUnavailable,
    unresolved: !http && !isUnavailable,
    incomplete: !http || isUnavailable,
  };
}

/** Classify already-parsed references without re-reading tool file content. */
export function classifyKilo2FileReferences(
  references: readonly Kilo2FileReference[],
  assetURLs?: Readonly<Record<string, string>>,
  unavailable?: ReadonlySet<string>
): Kilo2ReferenceClassification {
  const dependencies: Kilo2AssetDependency[] = [];
  let unresolved = false;
  let incomplete = false;
  for (const file of references) {
    const resolved = resolveKilo2FileReference(file, assetURLs, unavailable);
    if (!resolved) continue;
    dependencies.push({
      key: resolved.key,
      resolvedURL: resolved.resolvedURL,
      unavailable: resolved.unavailable,
    });
    if (resolved.unresolved) unresolved = true;
    if (resolved.incomplete) incomplete = true;
  }
  return { dependencies, unresolved, incomplete };
}

export function classifyKilo2MessageAssets(
  message: Kilo2Message,
  assetURLs?: Readonly<Record<string, string>>,
  unavailable?: ReadonlySet<string>
): Kilo2MessageAssetClassification {
  const references = parseKilo2FileReferences(message);
  return { references, ...classifyKilo2FileReferences(references, assetURLs, unavailable) };
}

/**
 * A reference no authorization can ever bind: an absolute `http(s)` reference, which
 * never receives a mapping, or a key the authoritative snapshot reported as unmapped.
 */
export function isPermanentKilo2Asset(
  file: Kilo2FileReference,
  unavailable?: ReadonlySet<string>
): boolean {
  return (
    /^https?:\/\//.test(file.uri) ||
    unavailable?.has(kilo2AssetKey(file.id, file.uri, file.mime)) === true
  );
}

/**
 * The recovery queue: references a later snapshot can still authorize, so recovery
 * keeps waiting on them. Only `media:` and workspace-relative references qualify —
 * inline bytes already display, and a permanent reference (see
 * `isPermanentKilo2Asset`) never receives a mapping, so recovery must not chase it.
 */
export function hasUnresolvedKilo2Assets(
  message: Kilo2Message,
  assetURLs?: Readonly<Record<string, string>>,
  unavailable?: ReadonlySet<string>
): boolean {
  for (const file of parseKilo2FileReferences(message)) {
    if (resolveKilo2FileReference(file, assetURLs, unavailable)?.unresolved) return true;
  }
  return false;
}

/**
 * The incomplete-reporting gate: this message holds a reference with no authorized entry,
 * no inline bytes, and one the content store was expected to provide — a `media:` or
 * workspace-relative reference — plus any key the snapshot declared unavailable, even
 * when its URI is an absolute `http(s)` one. Contrast `hasUnresolvedKilo2Assets`, the
 * recovery queue: every reference in that queue is also reported, while this set
 * additionally holds references no authorization can ever bind.
 *
 * A bare absolute `http(s)` reference is never fetched on purpose, so it is withheld from
 * the display but never reported as missing content unless the snapshot declared that key
 * unavailable.
 */
export function hasIncompleteKilo2Assets(
  message: Kilo2Message,
  assetURLs?: Readonly<Record<string, string>>,
  unavailable?: ReadonlySet<string>
): boolean {
  for (const file of parseKilo2FileReferences(message)) {
    if (resolveKilo2FileReference(file, assetURLs, unavailable)?.incomplete) return true;
  }
  return false;
}

/**
 * Content positions of one native message, keyed `kind:ordinal`. Text and reasoning
 * events report a per-kind ordinal; the position orders the part in the message.
 */
export function readKilo2ContentLayout(message: Kilo2Message): Kilo2ContentLayout {
  const offset = nativeContentOffset(message);
  const ordinals = new Map<string, number>();
  const positions = new Map<string, number>();
  for (const [index, item] of (message.content ?? []).entries()) {
    const ordinal = ordinals.get(item.type) ?? 0;
    ordinals.set(item.type, ordinal + 1);
    positions.set(kilo2ContentLayoutKey(item.type, ordinal), index + offset);
  }
  return { positions, next: (message.content?.length ?? 0) + offset };
}

function kilo2FileURL(
  file: Kilo2FileReference,
  options: Kilo2ProjectionOptions
): string | undefined {
  if (isInlineDataUri(file.uri)) return file.uri;
  const resolved = options.assetURLs?.[kilo2AssetKey(file.id, file.uri, file.mime)];
  if (resolved !== undefined) return resolved;
  // A permanent reference has no display in any context, so its file part is withheld and
  // the rest of the message still renders. A recoverable one keeps the throwing contract:
  // every call site gates the message before it reaches here.
  if (isPermanentKilo2Asset(file, options.unavailable)) return undefined;
  throw Object.assign(
    new Error(`Native attachment ${file.id} requires authorized asset resolution`),
    { code: 'native_asset_unresolved' }
  );
}

function readToolFileName(content: unknown): string | undefined {
  if (typeof content !== 'object' || content === null) return undefined;
  const name = Reflect.get(content, 'name');
  return typeof name === 'string' ? name : undefined;
}

function groupToolReferences(
  references: readonly Kilo2FileReference[]
): Map<number, Kilo2FileReference[]> | undefined {
  let grouped: Map<number, Kilo2FileReference[]> | undefined;
  for (const reference of references) {
    if (reference.contentIndex === undefined) continue;
    const existing = grouped?.get(reference.contentIndex);
    if (existing) existing.push(reference);
    else {
      grouped ??= new Map<number, Kilo2FileReference[]>();
      grouped.set(reference.contentIndex, [reference]);
    }
  }
  return grouped;
}

const kilo2DetailErrorSchema = z.object({
  type: z.string(),
  message: z.string(),
  status: z.number().optional(),
  response: z
    .object({ body: z.string().max(KILO2_ERROR_BODY_MAX_LENGTH) })
    .optional()
    .catch(() => undefined),
});

const kilo2DetailContentSchema = z.union([
  kilo2FileContentSchema,
  z
    .object({ type: z.string(), text: z.string().optional() })
    .passthrough()
    .refine(value => value.type !== 'file', 'File content requires URI and MIME'),
]);

const kilo2DetailEnvelopeSchema = z
  .object({
    id: z.string().startsWith(MESSAGE_ID_PREFIX).max(KILO2_IDENTIFIER_MAX_LENGTH),
    type: z.string(),
    time: z
      .object({ created: z.number().finite(), completed: z.number().finite().optional() })
      .passthrough(),
  })
  .passthrough();

const kilo2DetailToolEntrySchema = z
  .object({
    type: z.literal('tool'),
    id: z.string().min(1),
    name: z.string().min(1),
    state: z
      .object({
        status: z.enum(['streaming', 'running', 'completed', 'error']),
        input: z.union([z.string(), z.record(z.string(), z.unknown())]),
        content: z.array(kilo2DetailContentSchema).optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
        error: kilo2DetailErrorSchema.optional(),
      })
      .passthrough(),
    time: z
      .object({
        created: z.number().finite(),
        ran: z.number().finite().optional(),
        completed: z.number().finite().optional(),
      })
      .optional(),
  })
  .passthrough();

function projectKilo2ContentItem(
  session: Kilo2Session,
  message: Pick<Kilo2Message, 'id' | 'type' | 'time'>,
  item: Kilo2NativeContent,
  index: number,
  offset: 0 | 1,
  references: readonly Kilo2FileReference[] | undefined,
  options: Kilo2ProjectionOptions
): Part[] {
  const base = { id: message.id, sessionID: session.id };
  const identity = {
    id: kilo2PartId(message.id, index + offset),
    messageID: message.id,
    sessionID: session.id,
  };
  if (item.type === 'text') return [{ ...identity, type: 'text', text: item.text ?? '' }];
  if (item.type === 'reasoning')
    return [
      {
        ...identity,
        type: 'reasoning',
        text: item.text ?? '',
        time: {
          start: item.time?.created ?? message.time.created,
          ...(item.time?.completed === undefined ? {} : { end: item.time.completed }),
        },
      },
    ];
  if (!(item.type === 'tool' && item.id && item.name && item.state)) return [];
  const state = item.state;
  const start = item.time?.ran ?? item.time?.created ?? message.time.created;
  const nativeInput = typeof state.input === 'string' ? {} : state.input;
  const nativeMetadata = state.metadata ?? {};
  // The shared task card uses v1 field names. Keep these aliases in the
  // display model so native messages remain intact for history and replay.
  const input =
    item.name === 'subagent' && typeof nativeInput['agent'] === 'string'
      ? { ...nativeInput, subagent_type: nativeInput['agent'] }
      : nativeInput;
  const metadata =
    item.name === 'subagent' && typeof nativeMetadata['sessionID'] === 'string'
      ? { ...nativeMetadata, sessionId: nativeMetadata['sessionID'] }
      : nativeMetadata;
  const tool = {
    ...identity,
    type: 'tool' as const,
    callID: item.id,
    tool: item.name === 'shell' ? 'bash' : item.name === 'subagent' ? 'task' : item.name,
  };
  const attachments = (references ?? []).flatMap(reference => {
    const url = kilo2FileURL(reference, options);
    // The tool card keeps its state and output; only the unusable file is withheld.
    if (url === undefined) return [];
    const name = readToolFileName((state.content ?? [])[reference.fileIndex]);
    return [
      {
        ...base,
        id: reference.id,
        messageID: message.id,
        type: 'file' as const,
        mime: reference.mime,
        url,
        ...(name === undefined ? {} : { filename: name }),
      },
    ];
  });
  const parts: Part[] = [];
  if (state.status === 'streaming')
    parts.push({
      ...tool,
      state: {
        status: 'pending',
        input,
        raw: typeof state.input === 'string' ? state.input : '',
      },
    });
  else if (state.status === 'running')
    parts.push({ ...tool, state: { status: 'running', input, metadata, time: { start } } });
  else if (state.status === 'completed')
    parts.push({
      ...tool,
      // A Cloud preview marks its shortened native entry; keep the marker on
      // the display part so the complete call can be read on expansion.
      ...(item[TOOL_DETAIL_MARKER_FIELD] === undefined
        ? {}
        : { [TOOL_DETAIL_MARKER_FIELD]: item[TOOL_DETAIL_MARKER_FIELD] }),
      state: {
        status: 'completed',
        input,
        metadata,
        title: item.name,
        output: (state.content ?? [])
          .flatMap(part => (part.text === undefined ? [] : [part.text]))
          .join('\n'),
        time: { start, end: item.time?.completed ?? start },
      },
    });
  else
    parts.push({
      ...tool,
      state: {
        status: 'error',
        input,
        metadata,
        error: state.error?.message ?? 'Tool failed',
        time: { start, end: item.time?.completed ?? start },
      },
    });
  // One display authority for native files: specialized tool cards need
  // not handle attachments, and ordinary FileParts avoid duplicate images.
  parts.push(...attachments);
  return parts;
}

/** Project one native message without the cross-message guards. */
export function projectSingleKilo2Message(
  session: Kilo2Session,
  nativeMessage: Kilo2Message,
  parentID = '',
  options: Kilo2ProjectionOptions = {},
  references?: readonly Kilo2FileReference[]
): ProjectedKilo2Message | undefined {
  const message = projectKilo2Notification(nativeMessage);
  const base = { id: message.id, sessionID: session.id };
  const model = message.model ?? session.model;
  const agent = message.agent ?? session.agent ?? 'build';
  if (message.type === 'user' || message.type === 'synthetic') {
    return {
      info: {
        ...base,
        role: 'user',
        time: message.time,
        agent,
        model: { providerID: model?.providerID ?? 'kilo', modelID: model?.id ?? '' },
        ...(model?.variant === undefined ? {} : { variant: model.variant }),
      },
      parts: [
        {
          ...base,
          id: kilo2PartId(message.id, 0),
          messageID: message.id,
          type: 'text',
          text: message.text ?? '',
          ...(message.type === 'synthetic' ? { synthetic: true } : {}),
        },
        ...(message.files ?? []).flatMap((file, index): Part[] => {
          const id = kilo2MessageFileId(message.id, index);
          // Empty bytes are absent bytes: a `data:` url of nothing would be a
          // zero-byte file. Bytes win; then an inline source uri; then a reference
          // the authorization gate may still accept; otherwise emit no part.
          // This diverges from `readKilo2FileReferences` on purpose: that enumerator
          // lists only references that need authorization, so a file with inline
          // bytes is no reference there, while this projection still renders it.
          const uri =
            typeof file.data === 'string' && file.data !== ''
              ? `data:${file.mime};base64,${file.data}`
              : file.source.type === 'uri' && isInlineDataUri(file.source.uri)
                ? file.source.uri
                : typeof file.uri === 'string'
                  ? file.uri
                  : undefined;
          if (uri === undefined) return [];
          // Empty bytes are absent bytes: a `data:` url of nothing would be a zero-byte
          // file, so such a file renders only from an inline source uri or its authorized
          // mapping, and otherwise emits no part. A file with real bytes falls through to
          // the reference rules below.
          const url =
            file.data === ''
              ? isInlineDataUri(uri)
                ? uri
                : options.assetURLs?.[kilo2AssetKey(id, uri, file.mime)]
              : kilo2FileURL({ id, uri, mime: file.mime, fileIndex: index }, options);
          if (url === undefined) return [];
          return [
            {
              ...base,
              id,
              messageID: message.id,
              type: 'file',
              mime: file.mime,
              url,
              ...(file.name === undefined ? {} : { filename: file.name }),
            },
          ];
        }),
      ],
    };
  }
  const compaction = message.type === 'compaction';
  if (message.type !== 'assistant' && !compaction) return undefined;
  const compactionEnded =
    compaction && (message.status === 'completed' || message.status === 'failed');
  const error =
    message.error ??
    (compaction && message.status === 'failed'
      ? { type: 'unknown', message: 'Context compaction failed' }
      : undefined);
  const info: SessionSnapshot['messages'][number]['info'] = {
    ...base,
    role: 'assistant',
    time: {
      created: message.time.created,
      ...(compactionEnded || message.time.completed !== undefined
        ? { completed: message.time.completed ?? message.time.created }
        : {}),
    },
    parentID,
    agent,
    mode: agent,
    modelID: model?.id ?? '',
    providerID: model?.providerID ?? 'kilo',
    ...(model?.variant === undefined ? {} : { variant: model.variant }),
    path: { cwd: session.location.directory, root: session.location.directory },
    cost: message.cost ?? 0,
    tokens: message.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...(message.finish ? { finish: message.finish } : {}),
    ...(compaction ? { summary: true } : {}),
    // A stopped turn is an interruption, not a failure, as v1 reports it.
    ...(error
      ? {
          error: {
            name: error.type === 'aborted' ? 'MessageAbortedError' : 'UnknownError',
            data: { message: error.message },
          } as const,
        }
      : {}),
  };
  const parts: Part[] = [];
  if (compaction) {
    parts.push({
      id: kilo2PartId(message.id, 0),
      messageID: message.id,
      sessionID: session.id,
      type: 'compaction',
      auto: message['reason'] === 'auto',
    });
    // The summary is outside native content; do not shift streamed content IDs.
    // Use the same completion signal as the transcript's completed state.
    if (info.time.completed !== undefined && !error && message.summary?.trim())
      parts.push({
        id: kilo2SummaryPartId(message.id),
        messageID: message.id,
        sessionID: session.id,
        type: 'text',
        text: message.summary,
        metadata: { compactionSummary: true },
      });
  }
  const offset = nativeContentOffset(message);
  const parsedReferences =
    references && message === nativeMessage ? references : parseKilo2FileReferences(message);
  const referencesByContent = groupToolReferences(parsedReferences);
  for (const [index, item] of (message.content ?? []).entries()) {
    parts.push(
      ...projectKilo2ContentItem(
        session,
        message,
        item,
        index,
        offset,
        referencesByContent?.get(index),
        options
      )
    );
  }
  return { info, parts };
}

/** Project native v2 messages once, for both Cloud history and live observation. */
export function readKilo2Messages(
  session: Kilo2Session,
  messages: Kilo2Message[],
  options: Kilo2ProjectionOptions = {}
): ProjectedKilo2Message[] {
  const result: ProjectedKilo2Message[] = [];
  let parentID = '';
  for (const nativeMessage of messages) {
    const projected = projectSingleKilo2Message(session, nativeMessage, parentID, options);
    if (!projected) continue;
    result.push(projected);
    if (projected.info.role === 'user') parentID = projected.info.id;
  }
  return result;
}

/**
 * Project one native message for display, with the guard both the live reader and the
 * history page need: a message whose authorization is still missing returns nothing, and
 * a projection failure degrades this message instead of failing the surrounding batch or
 * page. A reference no authorization can ever bind is withheld from the message, which
 * still displays its text, reasoning and tool output.
 */
export function projectKilo2Message(
  session: Kilo2Session,
  message: Kilo2Message,
  parentID?: string,
  options: Kilo2ProjectionOptions = {}
): ProjectedKilo2Message | undefined {
  if (hasUnresolvedKilo2Assets(message, options.assetURLs, options.unavailable)) return undefined;
  let display: ProjectedKilo2Message | undefined;
  try {
    display = projectSingleKilo2Message(session, message, parentID ?? '', options);
  } catch (error) {
    console.error(`[ConversationSource] Native message ${message.id} projection failed:`, error);
  }
  if (display?.info.role === 'assistant' && parentID !== undefined)
    display.info.parentID = parentID;
  return display;
}

/**
 * Projects the single native tool entry addressed by a detail preview. Only the
 * message envelope and that target entry are validated, and asset gating is
 * scoped to the target's own references, so unrelated sibling content cannot
 * block a requested tool card.
 */
export function projectKilo2ToolDetailPart(
  session: Kilo2Session,
  message: unknown,
  preview: Part,
  options: Kilo2ProjectionOptions = {}
): Part | undefined {
  const envelope = kilo2DetailEnvelopeSchema.safeParse(message);
  if (!envelope.success) return undefined;
  const native = envelope.data;
  if (native.id !== preview.messageID) return undefined;
  if (native.type !== 'assistant' && native.type !== 'compaction') return undefined;
  const position = kilo2PartPosition(native.id, preview.id);
  if (position === undefined) return undefined;
  const offset: 0 | 1 = native.type === 'compaction' ? 1 : 0;
  const contentIndex = position - offset;
  if (contentIndex < 0) return undefined;
  const content: unknown = Reflect.get(native, 'content');
  if (!Array.isArray(content) || contentIndex >= content.length) return undefined;
  const entry = kilo2DetailToolEntrySchema.safeParse(content[contentIndex]);
  if (!entry.success) return undefined;
  const target = entry.data as unknown as Kilo2NativeContent;
  const references = kilo2ToolContentReferences(native, contentIndex, target, offset);
  if (
    references.some(
      reference =>
        resolveKilo2FileReference(reference, options.assetURLs, options.unavailable)?.unresolved
    )
  )
    return undefined;
  try {
    return projectKilo2ContentItem(
      session,
      native,
      target,
      contentIndex,
      offset,
      references,
      options
    ).find(part => part.id === preview.id);
  } catch (error) {
    console.error(`[ConversationSource] Native tool detail ${native.id} projection failed:`, error);
    return undefined;
  }
}
