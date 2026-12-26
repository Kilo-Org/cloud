import { Effect, Ref } from 'effect';
import { createIs, type tags } from 'typia';
import { type ModelUsage, zeroUsage } from './model.js';
import type { Wiring } from './wiring.js';

/**
 * The cost of two parts together. A part that reported none adds nothing, and
 * the sum stays absent only when neither reported one: a caller has to be able
 * to tell a session nobody priced from a session that cost nothing.
 */
const costOf = (held: number | undefined, part: number | undefined): { readonly cost?: number } =>
  held === undefined && part === undefined ? {} : { cost: (held ?? 0) + (part ?? 0) };

const addUsage = (held: ModelUsage, part: ModelUsage): ModelUsage => ({
  inputTokens: held.inputTokens + part.inputTokens,
  outputTokens: held.outputTokens + part.outputTokens,
  cacheReadTokens: held.cacheReadTokens + part.cacheReadTokens,
  cacheWriteTokens: held.cacheWriteTokens + part.cacheWriteTokens,
  ...costOf(held.cost, part.cost),
});

const add = addUsage;

const subtractUsage = (now: ModelUsage, counted: ModelUsage): ModelUsage => ({
  inputTokens: now.inputTokens - counted.inputTokens,
  outputTokens: now.outputTokens - counted.outputTokens,
  cacheReadTokens: now.cacheReadTokens - counted.cacheReadTokens,
  cacheWriteTokens: now.cacheWriteTokens - counted.cacheWriteTokens,
  ...(now.cost === undefined ? {} : { cost: now.cost - (counted.cost ?? 0) }),
});

const isZeroUsage = (usage: ModelUsage): boolean =>
  usage.inputTokens === 0 &&
  usage.outputTokens === 0 &&
  usage.cacheReadTokens === 0 &&
  usage.cacheWriteTokens === 0 &&
  (usage.cost ?? 0) === 0;

/** A stored count as this app writes it: a number that is not negative. */
type StoredCount = number & tags.Minimum<0>;

interface StoredUsage {
  readonly inputTokens: StoredCount;
  readonly outputTokens: StoredCount;
  readonly cacheReadTokens: StoredCount;
  readonly cacheWriteTokens: StoredCount;
  readonly cost?: StoredCount;
}

const isStoredUsage = createIs<StoredUsage>();

/**
 * Reads one stored entry, or nothing when any count is missing, negative, or
 * not finite. typia checks the shape and the sign; its number check accepts
 * `Infinity`, which `JSON.parse` turns an overflowing literal into.
 */
const parseUsage = (value: unknown): ModelUsage | undefined => {
  if (!isStoredUsage(value)) {
    return undefined;
  }
  if (
    !Number.isFinite(value.inputTokens) ||
    !Number.isFinite(value.outputTokens) ||
    !Number.isFinite(value.cacheReadTokens) ||
    !Number.isFinite(value.cacheWriteTokens) ||
    (value.cost !== undefined && !Number.isFinite(value.cost))
  ) {
    return undefined;
  }
  return {
    inputTokens: value.inputTokens,
    outputTokens: value.outputTokens,
    cacheReadTokens: value.cacheReadTokens,
    cacheWriteTokens: value.cacheWriteTokens,
    ...(value.cost === undefined ? {} : { cost: value.cost }),
  };
};

const countUsage = (
  wiring: Wiring,
  call: { readonly usage: ModelUsage; readonly model?: string }
): Effect.Effect<void> =>
  Effect.andThen(
    Ref.update(wiring.totals, held => addUsage(held, call.usage)),
    Ref.update(wiring.modelTotals, held => {
      const model = call.model ?? wiring.model;
      return new Map(held).set(model, addUsage(held.get(model) ?? zeroUsage, call.usage));
    })
  );

/**
 * Folds one frame's counts into what this reply has reported so far.
 *
 * Every shape reports the counts of the whole reply in each frame, not the
 * counts of that frame. So a count only ever rises, and a later zero says
 * nothing rather than correcting an earlier number. Overwriting instead of
 * raising loses the input counts to any provider that echoes zeros in its
 * last frame, which reads as a cache hit ratio of exactly zero. The cost is
 * the reply's too, so it is raised the same way.
 */
const raise = (held: ModelUsage, part: Partial<ModelUsage>): ModelUsage => {
  const cost = part.cost === undefined ? held.cost : Math.max(held.cost ?? 0, part.cost);
  return {
    inputTokens: Math.max(held.inputTokens, part.inputTokens ?? 0),
    outputTokens: Math.max(held.outputTokens, part.outputTokens ?? 0),
    cacheReadTokens: Math.max(held.cacheReadTokens, part.cacheReadTokens ?? 0),
    cacheWriteTokens: Math.max(held.cacheWriteTokens, part.cacheWriteTokens ?? 0),
    ...(cost === undefined ? {} : { cost }),
  };
};

/**
 * The share of the input that came from the cache. Returns zero when nothing has
 * been read yet.
 *
 * There is no floor to hold this to, and one used to be written here. The
 * number is partly the provider's: the same prompt through the same code read
 * 0.79 on one run and 0.99 on the next, and the model run spans 0.28 to 0.9997
 * across providers. A live run asserts `cacheReadTokens > 0` instead — see
 * "Many models, a longer conversation" in AGENTS.md.
 */
const hitRatio = (usage: ModelUsage): number => {
  const total = usage.cacheReadTokens + usage.inputTokens;
  return total === 0 ? 0 : usage.cacheReadTokens / total;
};

export { add, addUsage, countUsage, hitRatio, isZeroUsage, parseUsage, raise, subtractUsage };
