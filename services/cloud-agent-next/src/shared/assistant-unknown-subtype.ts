import { z } from 'zod';

/**
 * The closed set of native runtime error types that the assistant classifier
 * cannot attribute, so they settle as `assistant_unknown`. A native type that is
 * not listed maps to `other`: the value stays bounded and a new runtime type is
 * visible as `other` until this list names it on purpose.
 *
 * The values are native runtime tokens, not a second failure vocabulary. Do not
 * add a value that the classifier already attributes.
 */
export const ASSISTANT_UNKNOWN_SUBTYPES = [
  'aborted',
  'compaction.failed',
  'compaction.interrupted',
  'compaction.unavailable',
  'permission.rejected',
  'provider.future-error',
  'provider.no-route',
  'tool.execution',
  'tool.input-incomplete',
  'tool.input-json',
  'unknown',
  'other',
] as const;

export type AssistantUnknownSubtype = (typeof ASSISTANT_UNKNOWN_SUBTYPES)[number];

export const AssistantUnknownSubtypeSchema = z.enum(ASSISTANT_UNKNOWN_SUBTYPES);

function isKnownSubtype(value: string): value is AssistantUnknownSubtype {
  return (ASSISTANT_UNKNOWN_SUBTYPES as readonly string[]).includes(value);
}

/** Maps one native error type to the closed subtype; an absent type has none. */
export function assistantUnknownSubtype(value: unknown): AssistantUnknownSubtype | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return isKnownSubtype(value) ? value : 'other';
}

/**
 * Reads the subtype the native error adapter attached to an assistant error.
 * The adapter keeps it beside the safe message so the settlement path can log
 * it; a classifier that names the failure already makes it unnecessary.
 */
export function readAssistantUnknownSubtype(source: unknown): AssistantUnknownSubtype | undefined {
  if (typeof source !== 'object' || source === null || !('data' in source)) return undefined;
  const data = source.data;
  if (typeof data !== 'object' || data === null || !('nativeType' in data)) return undefined;
  return assistantUnknownSubtype(data.nativeType);
}
