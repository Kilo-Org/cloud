/**
 * Shared page-episode observation lifecycle.
 *
 * Both the SLO evaluator and the container capacity evaluator page through
 * this helper so transition handling, legacy page-marker seeding and
 * suppression, notification timing, and persistence order cannot drift.
 */

import { recordAlertFired, shouldSuppress } from './dedup';
import {
  readAlertEpisodeState,
  shouldRefreshActiveEpisodeTtl,
  transitionAlertEpisode,
  writeAlertEpisodeState,
  type AlertEpisodeDimension,
  type AlertEpisodeRead,
  type AlertEpisodeState,
  type EpisodeObservation,
} from './alert-episode';

export type PageEpisodeCallbacks = {
  /**
   * Synchronously claim the right to page once an observation would open a
   * page. Return false when a concurrent observation in the same tick already
   * owns it.
   */
  claimPage?: () => boolean;
  /**
   * Called once the page is known to be delivered: after the notification is
   * accepted, or immediately when the episode is already active or was seeded
   * from a legacy marker. Always runs before any episode or marker write.
   */
  onPageDelivered?: () => void;
  /** Called after an episode state write succeeds, e.g. to update a cache. */
  onStateWritten?: (state: AlertEpisodeState) => void;
};

export type ObservePageEpisodeOptions = PageEpisodeCallbacks & {
  /** Read the current episode, e.g. from a per-tick cache. Defaults to KV. */
  readEpisode?: () => Promise<AlertEpisodeRead>;
  /**
   * Check for a pre-episode page cooldown marker. Called only when no episode
   * record exists. Defaults to the page cooldown suppression check.
   */
  isLegacyPaged?: () => Promise<boolean>;
  /** Post the page. Required when the observation can open a page. */
  notify?: () => Promise<void>;
};

/** Scope shared by page episodes and their legacy cooldown markers. */
export function pageEpisodeScope(alertType: string): string {
  return `page:${alertType}`;
}

const SEEDED_ACTIVE_EPISODE: AlertEpisodeState = { active: true, consecutiveBelowCount: 0 };

export async function observePageEpisode(
  kv: KVNamespace,
  alertType: string,
  dimension: AlertEpisodeDimension,
  observation: EpisodeObservation,
  options: ObservePageEpisodeOptions = {}
): Promise<void> {
  const { provider, model, clientName } = dimension;
  const scope = pageEpisodeScope(alertType);
  const readEpisode =
    options.readEpisode ?? (() => readAlertEpisodeState(kv, scope, provider, model, clientName));
  const isLegacyPaged =
    options.isLegacyPaged ??
    (() => shouldSuppress(kv, 'page', alertType, provider, model, clientName));

  const current = await readEpisode();
  const rawTransition = transitionAlertEpisode(current.state, observation);

  if (rawTransition.page && options.claimPage && !options.claimPage()) return;

  let transition = rawTransition;
  if (current.absent && (await isLegacyPaged())) {
    // A pre-episode page marker with no episode record means that page's
    // episode is open. Seed it as active before applying this observation: an
    // above observation stays silent, and a below observation counts as the
    // first of the three clears that close the seeded episode.
    transition = {
      ...transitionAlertEpisode(SEEDED_ACTIVE_EPISODE, observation),
      stateChanged: true,
    };
  }

  if (transition.page) {
    if (!options.notify) {
      throw new Error(`page episode observation (${alertType}) requires a notification`);
    }
    await options.notify();
    // The page is delivered before any storage write, so a failed state or
    // marker write cannot let an alternate ticket repeat it.
    options.onPageDelivered?.();
    // Episode first: a failed marker write must not re-page the breach.
    await writeAlertEpisodeState(kv, scope, provider, model, clientName, transition.state);
    options.onStateWritten?.(transition.state);
    // Keep the cooldown marker so lower tiers stay suppressed for the
    // cooldown window, exactly as before episodes.
    await recordAlertFired(kv, 'page', alertType, provider, model, clientName);
    return;
  }

  options.onPageDelivered?.();
  // Unchanged ongoing episodes still refresh their bounded TTL periodically,
  // and legacy active records without a refresh timestamp migrate on the next
  // observation without re-paging or closing the episode.
  const refreshTtl = !transition.stateChanged && shouldRefreshActiveEpisodeTtl(current, Date.now());
  if (transition.stateChanged || refreshTtl) {
    await writeAlertEpisodeState(kv, scope, provider, model, clientName, transition.state);
    options.onStateWritten?.(transition.state);
  }
}
