import { Effect } from 'effect';
import { pickKind } from './api-kind.js';
import {
  type ApiKind,
  CatalogError,
  type ModelCatalogService,
  type ModelFacts,
} from '../../core/catalog.js';
import { type FactsOutcome, ModelError } from '../../core/model.js';
import { completionsWire } from './wire/completions.js';
import { messagesWire } from './wire/messages.js';
import { responsesWire } from './wire/responses.js';
import type { Wire } from './wire/wire.js';

/** Keyed by `ApiKind`, so picking a kind always finds a wire. */
const wires: Readonly<Record<ApiKind, Wire>> = {
  messages: messagesWire,
  responses: responsesWire,
  chat_completions: completionsWire,
};

/** A catalog that cannot answer is a model the package must not guess at. */
const asModelError = (error: CatalogError | ModelError): ModelError =>
  error instanceof CatalogError
    ? new ModelError({ reason: 'unsupported', cause: error.cause })
    : error;

/**
 * Asks the catalog what the model speaks and returns the best wire for it.
 * When the session has already resolved the facts for this question, reuses
 * that answer, including a cached failure, without asking the catalog again.
 */
const resolvedFacts = (
  catalog: ModelCatalogService,
  model: string,
  outcome: FactsOutcome | undefined
): Effect.Effect<ModelFacts, ModelError> => {
  if (outcome === undefined) {
    return catalog.facts(model).pipe(Effect.mapError(asModelError));
  }
  return outcome.ok ? Effect.succeed(outcome.facts) : Effect.fail(asModelError(outcome.error));
};

const wireFor = (
  catalog: ModelCatalogService,
  model: string,
  outcome?: FactsOutcome
): Effect.Effect<Wire, ModelError> =>
  resolvedFacts(catalog, model, outcome).pipe(
    Effect.flatMap(facts => {
      const kind = pickKind(facts.apiKinds);
      return kind === undefined
        ? Effect.fail(new ModelError({ reason: 'unsupported', cause: model }))
        : Effect.succeed(wires[kind]);
    })
  );

export { wireFor, wires };
