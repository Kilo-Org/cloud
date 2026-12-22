import { Context, Data, Duration, Effect, Option } from 'effect';
import type { Effort } from './model.js';
import type { Turn } from './turn.js';

/** A store failed to read or to write. */
class StoreError extends Data.TaggedError('harness/StoreError')<{
  readonly operation: 'create' | 'read' | 'append' | 'load' | 'flush';
  readonly cause: unknown;
}> {}

/**
 * What a session is opened with. Every value is frozen for the life of the
 * session, and for the same reason: the system prompt is the front of the
 * cached prefix, a cache belongs to one model, and effort is part of the key.
 * Changing any of them mid-session throws the cache away.
 *
 * A store records these, so a session that is continued later is reopened with
 * the same ones rather than with whatever the caller passes the second time.
 */
interface SessionOptions {
  readonly system: string;
  readonly model: string;
  /**
   * The default ceiling on one answer. Without one the catalog's output limit
   * decides. One question may raise or lower it either way.
   */
  readonly maxTokens?: number;
  /** How hard the model should think. Frozen: a change invalidates the cache. */
  readonly effort?: Effort;
  /**
   * The share of the model's context window a session may fill before it
   * compacts itself. `0.8` by default. A catalog that names no window for the
   * model never compacts, whatever this says.
   *
   * A share above 1 never compacts, and the session ends when the provider
   * refuses the request. A share at or below 0 compacts before every question,
   * which costs a summary call each time. Neither is checked: both are what
   * the number asks for, and the range is 0 to 1.
   */
  readonly compactAt?: number;
  /** The ceiling on one summary. 2048 by default. */
  readonly summaryTokens?: number;
  /**
   * The tools this session offers, by name, in the order the model sees them.
   * Frozen for the same reason as the system prompt: they sit in front of every
   * message, so a change to the set or to the order moves the whole prefix.
   *
   * The names are resolved against the `ToolRegistry` when the session opens. A
   * name the registry does not hold fails there rather than at the first
   * question, and a session that names none never mentions tools at all.
   */
  readonly tools?: readonly string[];
  /**
   * How long the model waits for a tool before the call goes to the background.
   * 30 seconds by default. A tool may name its own, and its own wins.
   */
  readonly inlineFor?: Duration.Input;
  /**
   * How many times one question may go back to the model before the loop stops
   * offering tools and asks for an answer in words. 24 by default.
   */
  readonly maxRounds?: number;
}

/**
 * The part of `SessionOptions` the store holds, in the shape it holds it.
 *
 * Every field is derived from `SessionOptions` rather than restated, so a new
 * option cannot be silently dropped on resume or clone. `inlineFor` is the one
 * whose stored shape differs: a caller may name a Duration, a string, or
 * milliseconds, and the store keeps the millisecond count so the deadline
 * survives a round trip.
 */
interface StoredSessionOptions extends Omit<SessionOptions, 'inlineFor'> {
  readonly inlineFor?: number;
}

/**
 * Everything the store must give back for a session to be reopened as it stood.
 *
 * Most of it is what `SessionOptions` freezes, stored because a continued
 * session must be opened with the same values. Resuming under a system prompt
 * that differs by one byte drops the whole cached prefix, so the store
 * remembers rather than trusting the caller to pass them again.
 *
 * `prompted` is the exception: it changes with every answer. It is the
 * provider's own count of the last request, and it is what decides whether the
 * next question compacts first. Absent means no request has been recorded yet,
 * which is a new session, or one written before this package stored the count.
 */
interface StoredSession extends StoredSessionOptions {
  readonly id: string;
  readonly prompted?: number;
}

/**
 * Turns what a session was opened with into what the store holds.
 *
 * Every option is carried across, so adding one to `SessionOptions` cannot
 * leave it out of a resumed or cloned session. `inlineFor` is normalized to
 * milliseconds because that is the one value whose input shape varies. Absent
 * fields stay absent; a zero the caller named is kept. A stored session passed
 * back in as options keeps its options but never its old `id` or `prompted`.
 */
const storedSessionOf = (id: string, options: SessionOptions, prompted?: number): StoredSession => {
  const {
    inlineFor,
    id: _id,
    prompted: _prompted,
    ...rest
  } = options as SessionOptions & Partial<Pick<StoredSession, 'id' | 'prompted'>>;
  return {
    ...rest,
    id,
    ...(inlineFor === undefined
      ? {}
      : { inlineFor: Duration.toMillis(Duration.fromInputUnsafe(inlineFor)) }),
    ...(prompted === undefined ? {} : { prompted }),
  };
};

/**
 * The options a stored session was opened with, as `wiringFor` wants them.
 *
 * Derived by omitting what is not an option, so a field added to
 * `SessionOptions` cannot be left behind on resume or clone.
 */
const optionsOf = (stored: StoredSession): SessionOptions => {
  const { id: _id, prompted: _prompted, ...options } = stored;
  return options;
};

/**
 * One completed exchange, as the store takes it.
 *
 * The turns and the count go together because they describe the same request:
 * a store that wrote the turns and lost the count would hand back a session
 * that does not know how full it is, and a store that wrote the count without
 * the turns would hand back one that thinks it is fuller than it is.
 */
interface StoredExchange {
  /** The session this belongs to, named as every other method here names it. */
  readonly sessionId: string;
  /**
   * The turns to record. It is a list because the store must never hold a
   * question with no answer: such a question goes back out with every later
   * request, so the caller pays for it again each time and the model may answer
   * it late.
   */
  readonly turns: readonly Turn[];
  /**
   * What the request that produced them put in front of the model, from the
   * provider's own count. A compaction records zero: the next request starts
   * from the summary, so what the last one cost says nothing about it.
   */
  readonly prompted: number;
}

/**
 * Holds the sessions and their turns. The plugin has two jobs: take what it is
 * given and store it, and read it back and parse it. Every read must validate
 * what it finds, because a store is an edge.
 *
 * The session notifies the plugin on every change and on close. When to write,
 * whether to batch, and how to recover is the plugin's decision.
 *
 * A store is optional. A session with no `SessionStore` in its context keeps
 * its turns in memory only, and cannot be continued or cloned.
 */
interface SessionStoreService {
  /** Records a new session. The session calls this once, at open. */
  readonly create: (session: StoredSession) => Effect.Effect<void, StoreError>;
  /** `None` when the store has never heard of the identifier. */
  readonly read: (sessionId: string) => Effect.Effect<Option.Option<StoredSession>, StoreError>;
  /** Records one completed exchange, turns and count together, or neither. */
  readonly append: (exchange: StoredExchange) => Effect.Effect<void, StoreError>;
  /** The turns of one session, oldest first. */
  readonly load: (sessionId: string) => Effect.Effect<readonly Turn[], StoreError>;
  /** Writes whatever the plugin still holds. The session calls this on close. */
  readonly flush: () => Effect.Effect<void, StoreError>;
}

class SessionStore extends Context.Service<SessionStore, SessionStoreService>()(
  'harness/SessionStore'
) {}

/** Runs the work when there is a store, and does nothing when there is not. */
const onStore = (
  store: Option.Option<SessionStoreService>,
  use: (plugin: SessionStoreService) => Effect.Effect<void, StoreError>
): Effect.Effect<void, StoreError> =>
  Option.match(store, { onNone: () => Effect.void, onSome: use });

export type {
  SessionOptions,
  SessionStoreService,
  StoredExchange,
  StoredSession,
  StoredSessionOptions,
};
export { onStore, optionsOf, SessionStore, StoreError, storedSessionOf };
