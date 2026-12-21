import * as z from 'zod';

// The routing effort bands. The catalog variant vocabulary adds its own controls on top of
// these; it takes the bands from here rather than restating them.
export const REASONING_EFFORT_BANDS = ['minimal', 'low', 'medium', 'high'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORT_BANDS)[number];

export const ReasoningEffortSchema = z.enum(REASONING_EFFORT_BANDS);

// The canonical catalog variant key every reasoning-identity field shares: a trimmed,
// non-empty string or null. Leaf-module rule so the field schemas that carry it (package root,
// routing table, benchmark contracts and custom-router eval contracts) state the base rule once.
export const VariantSchema = z.string().trim().min(1).nullable();

// Reasoning-complexity bands the classifier emits and the routing table keys its effort map by.
// One declaration: a band exists exactly once for both vocabularies.
export const ReasoningComplexitySchema = z.enum(['low', 'medium', 'high']);
export type ReasoningComplexity = z.infer<typeof ReasoningComplexitySchema>;

// The two fields that carry a model's reasoning identity. Their schema types
// differ (a canonical variant key is a string, the legacy effort is an enum
// value), so this rule reads only whether each one is set.
type VariantExclusiveFields = {
  readonly variant?: unknown;
  readonly reasoningEffort?: unknown;
};

type VariantIdentityFields = {
  readonly variant?: string | null;
  readonly reasoningEffort?: string | null;
};

/**
 * Canonical variant identity rule shared by every routing reader, writer, and
 * storage boundary: a non-null `variant` wins; a nullish `variant` falls back
 * to a non-null legacy `reasoningEffort`; otherwise the identity is null.
 */
export function resolveVariantIdentity(fields: VariantIdentityFields): string | null {
  if (fields.variant != null) return fields.variant;
  if (fields.reasoningEffort != null) return fields.reasoningEffort;
  return null;
}

/**
 * Reader precedence for model variant identity: prefer `variant`; when absent,
 * a valid legacy `reasoningEffort` string may be interpreted as the legacy
 * variant key. New writers emit `variant` only; old writers emitted
 * `reasoningEffort` only. Both non-null is malformed.
 *
 * Every schema that carries the two fields calls this function, so a change to
 * the condition, the issue path, or the issue code cannot leave one schema
 * behind. `subject` is the only per-schema part: it names the row in the
 * message.
 */
export function refineVariantExclusivity(
  value: VariantExclusiveFields,
  ctx: z.RefinementCtx,
  subject: string
): void {
  if (value.variant != null && value.reasoningEffort != null) {
    ctx.addIssue({
      code: 'custom',
      path: ['variant'],
      message: `${subject} must not set both variant and reasoningEffort; emit variant only`,
    });
  }
}
