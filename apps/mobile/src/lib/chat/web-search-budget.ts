import { WEB_SEARCH_MAX_SEARCHES_PER_QUESTION } from '@kilocode/app-shared/tool-detail';
import { Context } from 'effect';

/**
 * How many web searches one question may spend. Each search Kilo answers draws
 * on the account's allowance, so a model that keeps searching is stopped here,
 * as the extension's tool stops it. An attempt that produced no answer, because
 * the device was offline, the person was signed out, the proxy was unreachable,
 * the proxy refused, or the attempt timed out, costs nothing.
 *
 * A timed-out attempt stays uncharged on purpose. The app cannot tell whether
 * Kilo ran the search before the 15-second deadline, and its account-side charge
 * is settled by the proxy either way. Charging the timeout here would bring back
 * the exhausted-budget stop for a transient stall. When every search stalls, the
 * attempt cap bounds the question instead.
 */
export const MAX_SEARCHES_PER_QUESTION = WEB_SEARCH_MAX_SEARCHES_PER_QUESTION;

/**
 * How many web searches one question may send, answered or not. A model whose
 * searches keep failing would otherwise retry until the chat loop's round
 * ceiling, and every attempt costs a round trip. A failed attempt spends a
 * fraction here but nothing of the answered-search allowance.
 *
 * The answered-search slot is reserved together with this one, before the
 * search leaves the device, so a turn that issues all its calls at once is
 * bounded by whichever cap it reaches first. One call after another still
 * reaches this higher bound.
 */
export const MAX_ATTEMPTS_PER_QUESTION = 15;

/*
 * The three counts describe one question's searches from two angles. `used` is
 * the answered-search cap's view: a slot reserved before the search leaves the
 * device, given back when Kilo did not answer. `answered` is the settled view,
 * which the attempt cap's stop text reads, because only a search whose result
 * came back lets the model's reply read as if the web was searched. A reserved
 * slot is due in both, so `answered <= used` always holds.
 */
export type QuestionSearches = {
  /** Searches Kilo answered, which draw on the account's allowance, including reserved ones. */
  used: number;
  /** Searches sent, answered or not. */
  attempts: number;
  /** Searches Kilo answered whose result already came back, which the stop text reads. */
  answered: number;
};

/**
 * The question budgets a session has had, with the one currently answering.
 *
 * Tools are shared by every chat and are told nothing about the session that
 * calls them, but each session carries this holder for its question budget.
 * Starting a question swaps in a fresh counter rather than clearing the old
 * one, so a backgrounded call from an earlier exchange keeps the counts it
 * reserved while a retry or a follow-up question starts from zero.
 */
export type QuestionSearchBudget = {
  /** The counter for the question currently being answered. */
  readonly current: QuestionSearches;
  /** Starts a question on a fresh counter and returns it. */
  start(): QuestionSearches;
};

export function questionSearchBudget(): QuestionSearchBudget {
  let current: QuestionSearches = { used: 0, attempts: 0, answered: 0 };
  return {
    get current() {
      return current;
    },
    start() {
      current = { used: 0, attempts: 0, answered: 0 };
      return current;
    },
  };
}

export const questionSearches = Context.Reference<QuestionSearchBudget | undefined>(
  'kilo/questionSearches',
  { defaultValue: () => undefined }
);
