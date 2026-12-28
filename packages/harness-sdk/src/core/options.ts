import type { Duration } from 'effect';
import type { Effort } from './model.js';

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

export type { SessionOptions };
