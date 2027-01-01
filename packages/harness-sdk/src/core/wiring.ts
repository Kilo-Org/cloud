import { type Deferred, Effect, Option, PubSub, Ref, type Scope } from 'effect';
import type { SessionBusyError } from './ask.js';
import { ModelCatalog, type ModelCatalogService } from './catalog.js';
import { EntropySource, type EntropySourceService } from './entropy.js';
import {
  type FactsOutcome,
  ModelClient,
  type ModelClientService,
  type ModelError,
  type ModelUsage,
  zeroUsage,
} from './model.js';
import { PromptAssembler, type PromptAssemblerService } from './prompt.js';
import { type Continued, makePending, type Pending } from './queue.js';
import type { Session } from './session.js';
import {
  onStore,
  SessionStore,
  type SessionOptions,
  type SessionStoreService,
  type StoreError,
} from './storage.js';
import { resolveTools, type Tool, type ToolCall, type ToolMissingError } from './tool.js';

/**
 * Everything one session holds. Every plugin here is already resolved, and so
 * is every tool: the options name them and this holds the code behind them.
 */
interface Wiring extends Omit<SessionOptions, 'tools'> {
  readonly id: string;
  readonly catalog: ModelCatalogService;
  /** The model's catalog answer for the current question, success or failure. */
  readonly facts: Ref.Ref<Option.Option<FactsOutcome>>;
  readonly entropy: EntropySourceService;
  readonly assembler: PromptAssemblerService;
  readonly client: ModelClientService;
  readonly store: Option.Option<SessionStoreService>;
  readonly state: Ref.Ref<Session>;
  readonly totals: Ref.Ref<ModelUsage>;
  readonly modelTotals: Ref.Ref<ReadonlyMap<string, ModelUsage>>;
  /** What the last request put in front of the model. Drives compaction. */
  readonly prompted: Ref.Ref<number>;
  /**
   * How many tool-calling rounds the current turn has completed. It survives
   * background tool-result continuations so `maxRounds` bounds the whole turn,
   * and a new caller question resets it.
   */
  readonly rounds: Ref.Ref<number>;
  /**
   * Who holds the session while a question is streaming, with the token that
   * wakes everyone waiting for it to end. See `SessionBusyError`.
   */
  readonly busy: Ref.Ref<Option.Option<Deferred.Deferred<boolean>>>;
  /**
   * The tools this session offers, resolved once, in the order it named them.
   * Empty when it named none, which is the only test anything makes.
   */
  readonly tools: readonly Tool[];
  /**
   * The calls the model is waiting on right now, by identifier. A call is here
   * from the moment it starts until the model stops waiting for it, whether
   * that is because it answered, because the deadline passed, or because
   * somebody sent it to the background.
   */
  readonly running: Ref.Ref<ReadonlyMap<string, Running>>;
  /**
   * The session's own scope. Work that has to outlive the question that started
   * it is forked here: a backgrounded tool, and the thing that drives what it
   * eventually says. Closing the session stops all of it.
   */
  readonly scope: Scope.Scope;
  /**
   * What the session has been given to say and has not said yet: the messages a
   * caller queued, and the results of tools the model stopped waiting for. See
   * `queue.ts` and `background.ts`.
   */
  readonly pending: Pending;
  /**
   * What the session did without being asked, for a caller that wants to show
   * it. Values are dropped rather than held when nobody is listening: these are
   * for display, and the transcript is the record.
   */
  readonly continued: PubSub.PubSub<Continued>;
}

/**
 * A call the model is still waiting on, and the way to stop it waiting.
 *
 * The deadline is not the only thing that can end the waiting. A person
 * watching a call take too long, or an agent that decides it has waited enough,
 * completes `release`, and the model is moved on at once. The work itself is
 * untouched either way: it keeps running, and what it says arrives in a round
 * of its own.
 */
interface Running {
  readonly call: ToolCall;
  /** When the call started, from the session's clock. */
  readonly since: number;
  readonly release: Deferred.Deferred<boolean>;
}

/**
 * Why a round the session started on its own did not happen. `SessionBusyError`
 * is here because such a round waits for the question in flight, and gives up
 * rather than waiting forever on a session that never goes quiet.
 */
type ContinuedError = ModelError | StoreError | SessionBusyError;

/**
 * How many events of unwatched rounds the session keeps before it drops the
 * oldest. It is a display buffer, not a log, so it is small and it slides rather
 * than blocking the round that is publishing.
 *
 * The same number is the replay window, so a caller that queues a message and
 * only then reads `continued` still sees the answer. Without it the order of
 * two lines of a caller's own code would decide whether they see anything at
 * all, and the round can start before the subscription does.
 */
const continuedCapacity = 256;

/** Everything a session needs from its context, whether it is new or resumed. */
type SessionContext = PromptAssembler | ModelClient | ModelCatalog | EntropySource | Scope.Scope;

/** What a resumed session knows before its wiring is built. */
interface WiringSettings {
  /**
   * What the session's last request put in front of the model. A new session
   * has made none, and a resumed one takes what the store recorded: without it
   * a full conversation would go back out whole before anything compacts.
   */
  readonly prompted?: number;
  /**
   * Tools the caller already resolved for these options, in the session's
   * order. A caller that must validate them before loading history supplies
   * them here so the registry is not read twice.
   */
  readonly tools?: readonly Tool[];
}

/**
 * Bridges to every plugin and resolves each one once, so the handle carries no
 * requirement of its own. What each plugin then does is the plugin's decision.
 *
 * The session is scoped. Closing the scope tells the store to write whatever it
 * still holds.
 */
const wiringFor = (
  options: SessionOptions,
  session: Session,
  /**
   * What the session's last request put in front of the model, or that count
   * and the tools the caller already resolved for these options.
   */
  settings: number | WiringSettings = 0
): Effect.Effect<Wiring, ToolMissingError, SessionContext> => {
  const prompted = typeof settings === 'number' ? settings : (settings.prompted ?? 0);
  const supplied = typeof settings === 'number' ? undefined : settings.tools;
  return Effect.gen(function* () {
    const tools = supplied ?? (yield* resolveTools(options.tools ?? []));
    const wiring: Wiring = {
      ...options,
      id: session.id,
      entropy: yield* EntropySource,
      assembler: yield* PromptAssembler,
      client: yield* ModelClient,
      catalog: yield* ModelCatalog,
      facts: yield* Ref.make<Option.Option<FactsOutcome>>(Option.none()),
      store: yield* Effect.serviceOption(SessionStore),
      state: yield* Ref.make(session),
      totals: yield* Ref.make(zeroUsage),
      modelTotals: yield* Ref.make<ReadonlyMap<string, ModelUsage>>(new Map()),
      prompted: yield* Ref.make(prompted),
      rounds: yield* Ref.make(0),
      busy: yield* Ref.make<Option.Option<Deferred.Deferred<boolean>>>(Option.none()),
      tools,
      running: yield* Ref.make<ReadonlyMap<string, Running>>(new Map()),
      scope: yield* Effect.scope,
      pending: yield* makePending(yield* EntropySource),
      continued: yield* PubSub.sliding<Continued>({
        capacity: continuedCapacity,
        replay: continuedCapacity,
      }),
    };
    yield* Effect.addFinalizer(() =>
      Effect.ignore(onStore(wiring.store, plugin => plugin.flush()))
    );
    return wiring;
  });
};

export type { ContinuedError, Running, SessionContext, SessionOptions, Wiring };
export { wiringFor };
