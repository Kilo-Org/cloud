function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether a text or reasoning part needs the empty-string text repair.
 *
 * The generated part types declare `text: string` on text and reasoning parts,
 * but persisted storage and the wire can both omit the field, and a textless
 * part stored verbatim crashes every reader that does `part.text.trim()`. A
 * text or reasoning part whose `text` is absent or not a string needs the
 * repair; every other part — a non-text part, or a part that already carries
 * string text — needs none.
 *
 * The rule is declared once here so the persisted and wire normalizers fill the
 * same parts with `''`.
 */
export function needsPartTextRepair(part: { type?: unknown; text?: unknown }): boolean {
  if (part.type !== 'text' && part.type !== 'reasoning') return false;
  return typeof part.text !== 'string';
}

/**
 * Repair a text or reasoning part whose `text` is absent or not a string by
 * filling `''`. Non-object inputs pass through unchanged, and so does every
 * part that needs no repair (identity-preserving), including valid and
 * whitespace-only text. Unknown passthrough fields are preserved.
 */
export function repairPartText<T>(part: T): T {
  if (!isRecord(part) || !needsPartTextRepair(part)) return part;
  return { ...part, text: '' };
}

/**
 * Whether a patch part needs the empty-array `files` repair. The generated
 * `Part` types declare `files: Array<string>` on patch parts, but the wire can
 * send the field absent, null, or as a non-array; every reader assumes a list.
 */
export function needsPartPatchFilesRepair(part: { type?: unknown; files?: unknown }): boolean {
  if (part.type !== 'patch') return false;
  return !Array.isArray(part.files);
}

/**
 * Repair a patch part whose `files` is absent or not an array by filling `[]`.
 * Non-object inputs pass through unchanged, and so does every part that needs
 * no repair (identity-preserving). Unknown passthrough fields are preserved.
 */
export function repairPartPatchFiles<T>(part: T): T {
  if (!isRecord(part) || !needsPartPatchFilesRepair(part)) return part;
  return { ...part, files: [] };
}

/**
 * Whether a completed tool part needs the empty-object `metadata` repair. The
 * schema requires a record on a completed tool state, but the wire can send
 * `metadata` absent, null, or as a non-record, which rejects the whole part on
 * the history path while live readers never checked it.
 */
export function needsCompletedToolMetadataRepair(part: {
  type?: unknown;
  state?: unknown;
}): boolean {
  if (part.type !== 'tool') return false;
  const state = part.state;
  if (!isRecord(state) || state['status'] !== 'completed') return false;
  return !isRecord(state['metadata']);
}

/**
 * Repair a completed tool part whose `metadata` is absent or not a record by
 * filling `{}`. Non-object inputs pass through unchanged, and so does every
 * part that needs no repair (identity-preserving). Unknown passthrough fields
 * on both the part and its state are preserved.
 */
export function repairCompletedToolMetadata<T>(part: T): T {
  if (!isRecord(part) || !needsCompletedToolMetadataRepair(part)) return part;
  const state = part['state'] as Record<string, unknown>;
  return { ...part, state: { ...state, metadata: {} } };
}
