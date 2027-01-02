import { Effect, Option, Ref } from 'effect';
import type { CatalogError, ModelCatalogService, ModelFacts } from './catalog.js';
import type { FactsOutcome } from './model.js';

/** The part of a session the cache needs: its frozen model and its catalog. */
interface FactsCache {
  readonly model: string;
  readonly catalog: ModelCatalogService;
  readonly facts: Ref.Ref<Option.Option<FactsOutcome>>;
}

const outcomeOf = (outcome: FactsOutcome): Effect.Effect<ModelFacts, CatalogError> =>
  outcome.ok ? Effect.succeed(outcome.facts) : Effect.fail(outcome.error);

/**
 * Resolves the model's facts once and keeps the answer, success or failure, for
 * the rest of the question. The session clears the cache at every question
 * boundary so a live catalog change is observed by the next question.
 */
const factsOutcome = (cache: FactsCache): Effect.Effect<FactsOutcome> =>
  Effect.flatMap(Ref.get(cache.facts), held =>
    Option.match(held, {
      onSome: outcome => Effect.succeed(outcome),
      onNone: () =>
        Effect.match(cache.catalog.facts(cache.model), {
          onSuccess: (facts): FactsOutcome => ({ ok: true, facts }),
          onFailure: (error): FactsOutcome => ({ ok: false, error }),
        }).pipe(Effect.tap(outcome => Ref.set(cache.facts, Option.some(outcome)))),
    })
  );

const factsOf = (cache: FactsCache): Effect.Effect<ModelFacts, CatalogError> =>
  Effect.flatMap(factsOutcome(cache), outcomeOf);

const cachedFacts = (cache: FactsCache): Effect.Effect<Option.Option<FactsOutcome>> =>
  Ref.get(cache.facts);

const resetFacts = (cache: FactsCache): Effect.Effect<void> => Ref.set(cache.facts, Option.none());

export type { FactsCache, FactsOutcome };
export { cachedFacts, factsOf, factsOutcome, resetFacts };
