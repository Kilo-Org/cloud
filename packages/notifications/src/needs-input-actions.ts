/**
 * Shared needs-input notification contract.
 *
 * The server and the mobile app must agree byte for byte on these ids: the
 * server derives the per-raise category id and sends it in the push payload,
 * while the mobile app registers the OS notification categories on launch (from
 * `needsInputCategoryDescriptors()`) and dispatches button actions on the action
 * id. Neither side may derive an id from user copy, and no id may change with a
 * translation.
 */

/** Action ids attached to a needs-input notification button. */
export const NEEDS_INPUT_ACTION_IDS = {
  approve: 'kilo:approve',
  reply: 'kilo:reply',
  openPr: 'kilo:open-pr',
  openSession: 'kilo:open-session',
} as const;
export type NeedsInputActionId =
  (typeof NEEDS_INPUT_ACTION_IDS)[keyof typeof NEEDS_INPUT_ACTION_IDS];

/** The kinds a producer may attach to a needs-input raise. */
export const NEEDS_INPUT_ATTENTION_KINDS = ['question', 'permission'] as const;
export type NeedsInputAttentionKind = (typeof NEEDS_INPUT_ATTENTION_KINDS)[number];

const NEEDS_INPUT_ATTENTION_KIND_SET: ReadonlySet<string> = new Set(NEEDS_INPUT_ATTENTION_KINDS);

/** True when `value` is one of the producer-classified attention kinds. */
export function isNeedsInputAttentionKind(
  value: string | null | undefined
): value is NeedsInputAttentionKind {
  return value != null && NEEDS_INPUT_ATTENTION_KIND_SET.has(value);
}

/**
 * The attention kind a stored session status names, or `fallback` (null by
 * default) when the status is not a classified attention kind. Reads the
 * canonical kind list so every surface classifies a status identically.
 */
export function needsInputAttentionKindForStatus(
  status: string | null | undefined
): NeedsInputAttentionKind | null;
export function needsInputAttentionKindForStatus(
  status: string | null | undefined,
  fallback: NeedsInputAttentionKind
): NeedsInputAttentionKind;
export function needsInputAttentionKindForStatus(
  status: string | null | undefined,
  fallback: NeedsInputAttentionKind | null | undefined
): NeedsInputAttentionKind | null;
export function needsInputAttentionKindForStatus(
  status: string | null | undefined,
  fallback: NeedsInputAttentionKind | null = null
): NeedsInputAttentionKind | null {
  for (const kind of NEEDS_INPUT_ATTENTION_KINDS) {
    if (status === kind) {
      return kind;
    }
  }
  return fallback;
}

/** The app-side default for a producer that did not classify the raise. */
export const NEEDS_INPUT_UNKNOWN_KIND = 'unknown' as const;

/**
 * The full kind vocabulary. `unknown` is the app-side default for a producer
 * that did not classify the raise; it offers both answer actions because the
 * app cannot tell which one applies.
 */
export const NEEDS_INPUT_KINDS = [
  ...NEEDS_INPUT_ATTENTION_KINDS,
  NEEDS_INPUT_UNKNOWN_KIND,
] as const;
export type NeedsInputKind = NeedsInputAttentionKind | typeof NEEDS_INPUT_UNKNOWN_KIND;

const NEEDS_INPUT_CATEGORY_PREFIX = 'kilo-needs-input';

export type NeedsInputCategoryId =
  `${typeof NEEDS_INPUT_CATEGORY_PREFIX}:${NeedsInputKind}${'' | '-pr'}`;

/**
 * The per-raise category id. `hasPr` adds the `-pr` suffix so a raise that can
 * open a pull request gets a category carrying the Open PR button.
 */
export function needsInputCategoryId({
  kind,
  hasPr,
}: {
  kind: NeedsInputKind;
  hasPr: boolean;
}): NeedsInputCategoryId {
  return `${NEEDS_INPUT_CATEGORY_PREFIX}:${kind}${hasPr ? '-pr' : ''}`;
}

export interface NeedsInputCategoryDescriptor {
  readonly id: NeedsInputCategoryId;
  readonly actionIds: readonly NeedsInputActionId[];
}

// Never register a button that cannot act: a question has nothing to approve,
// a permission has no text to reply with, and Open PR needs a pull request.
const NEEDS_INPUT_ACTIONS_BY_KIND: Record<NeedsInputKind, readonly NeedsInputActionId[]> = {
  question: [NEEDS_INPUT_ACTION_IDS.reply, NEEDS_INPUT_ACTION_IDS.openSession],
  permission: [NEEDS_INPUT_ACTION_IDS.approve, NEEDS_INPUT_ACTION_IDS.openSession],
  unknown: [
    NEEDS_INPUT_ACTION_IDS.approve,
    NEEDS_INPUT_ACTION_IDS.reply,
    NEEDS_INPUT_ACTION_IDS.openSession,
  ],
};

/**
 * The full category registry: one descriptor per (kind × hasPr) pair, each with
 * the exact id and ordered action ids the mobile app registers on launch.
 */
export function needsInputCategoryDescriptors(): readonly NeedsInputCategoryDescriptor[] {
  return NEEDS_INPUT_KINDS.flatMap(kind =>
    [false, true].map(hasPr => ({
      id: needsInputCategoryId({ kind, hasPr }),
      actionIds: hasPr
        ? [...NEEDS_INPUT_ACTIONS_BY_KIND[kind], NEEDS_INPUT_ACTION_IDS.openPr]
        : NEEDS_INPUT_ACTIONS_BY_KIND[kind],
    }))
  );
}
