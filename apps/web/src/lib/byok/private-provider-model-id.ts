import {
  BYOK_PRIVATE_MODEL_ID_MAX_LENGTH,
  ByokPrivateModelIdSchema,
} from '@kilocode/db/schema-types';

/**
 * A public model id for an upstream id: lowercase, with every character the gateway does not
 * allow in model ids replaced by `-`. Returns null when nothing usable is left.
 */
export function toByokPrivateModelId(internalId: string): string | null {
  const id = internalId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .slice(0, BYOK_PRIVATE_MODEL_ID_MAX_LENGTH)
    .replace(/^[-/]+|[-/]+$/g, '');
  return ByokPrivateModelIdSchema.safeParse(id).success ? id : null;
}

/** `id`, or `id` with the first free `-2`, `-3`, … suffix when `taken` has it. */
export function uniqueModelId(id: string, taken: ReadonlySet<string>): string {
  if (!taken.has(id)) return id;
  for (let suffix = 2; ; suffix++) {
    const candidate = `${id.slice(0, BYOK_PRIVATE_MODEL_ID_MAX_LENGTH - String(suffix).length - 1)}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}
