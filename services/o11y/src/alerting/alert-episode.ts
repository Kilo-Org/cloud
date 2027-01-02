/**
 * KV-backed alert episode tracking.
 *
 * A page posts once when a condition crosses its paging threshold and stays
 * silent while that same episode persists. The episode closes after three
 * consecutive observations that show the condition cleared, so the next
 * crossing pages again. An observation with no data never advances the
 * episode, which keeps an unresolved page open across a telemetry gap.
 *
 * A closed episode is written as an explicit inactive state with a TTL of the
 * legacy page cooldown, not deleted and not kept forever. Readers must tell a
 * missing key from that explicit state: only a missing key may adopt an old
 * page cooldown marker as evidence that the dimension was already paged
 * before episodes existed. An explicit inactive state means the episode
 * closed, so the next crossing pages immediately even if a marker from the
 * previous page has not expired. The state stores no start time, so a page
 * cannot say how long the breach has held; the absence of earlier pages is
 * not evidence of a short episode.
 *
 * KV is eventually consistent, so two ticks can both read an inactive episode
 * and page twice; a failed state write after a successful post has the same
 * effect. Do not describe this as exactly once.
 */

import { CONSECUTIVE_BELOW_TO_RESOLVE } from '@kilocode/app-shared/observability';
import { z } from 'zod';
import { PAGE_COOLDOWN_SECONDS } from './slo-config';
import { dimensionKeyVariants, readDimensionKeysBulk } from './alert-keys';

export { CONSECUTIVE_BELOW_TO_RESOLVE };

export const InactiveEpisodeStateSchema = z.object({
  active: z.literal(false),
  consecutiveBelowCount: z.literal(0),
});

export const ActiveEpisodeStateSchema = z.object({
  active: z.literal(true),
  consecutiveBelowCount: z
    .number()
    .int()
    .min(0)
    .max(CONSECUTIVE_BELOW_TO_RESOLVE - 1),
});

export const EpisodeStateSchema = z.discriminatedUnion('active', [
  InactiveEpisodeStateSchema,
  ActiveEpisodeStateSchema,
]);

export type AlertEpisodeState = z.infer<typeof EpisodeStateSchema>;

/**
 * Active episode records expire after seven days without an observation. An
 * ongoing episode refreshes its TTL at most once per day, so retired or churned
 * dimensions cannot retain their KV keys forever while active episodes stay
 * open across telemetry gaps shorter than the TTL.
 */
export const ACTIVE_EPISODE_TTL_SECONDS = 7 * 24 * 60 * 60;
export const ACTIVE_EPISODE_TTL_REFRESH_SECONDS = 24 * 60 * 60;
const ACTIVE_EPISODE_TTL_REFRESH_MS = ACTIVE_EPISODE_TTL_REFRESH_SECONDS * 1000;

const StoredActiveEpisodeStateSchema = ActiveEpisodeStateSchema.extend({
  ttlRefreshedAt: z.number().int().nonnegative().optional(),
});

const StoredEpisodeStateSchema = z.discriminatedUnion('active', [
  InactiveEpisodeStateSchema,
  StoredActiveEpisodeStateSchema,
]);

export type AlertEpisodeRead = {
  state: AlertEpisodeState;
  /** True when no value is stored: no episode has been recorded for this key. */
  absent: boolean;
  /**
   * Epoch milliseconds when the active episode's TTL was last refreshed.
   * Omitted for inactive, absent, and legacy active records without it.
   */
  ttlRefreshedAt?: number;
};

export type AlertEpisodeDimension = {
  provider: string;
  model: string;
  clientName: string;
};

/** `above` means the paging condition held; `below` means it was observed clear. */
export type EpisodeObservation = 'above' | 'below';

export type EpisodeTransition = {
  state: AlertEpisodeState;
  /** True when this observation opens a new episode, so the caller must page. */
  page: boolean;
  stateChanged: boolean;
};

const INACTIVE: AlertEpisodeState = { active: false, consecutiveBelowCount: 0 };

function alertEpisodeKeyVariants(
  scope: string,
  provider: string,
  model: string,
  clientName: string
) {
  return dimensionKeyVariants(`o11y:episode:${scope}`, provider, model, clientName);
}

export function alertEpisodeKey(
  scope: string,
  provider: string,
  model: string,
  clientName: string
): string {
  return alertEpisodeKeyVariants(scope, provider, model, clientName).canonical;
}

export function transitionAlertEpisode(
  state: AlertEpisodeState,
  observation: EpisodeObservation
): EpisodeTransition {
  if (observation === 'above') {
    if (!state.active) {
      return {
        state: { active: true, consecutiveBelowCount: 0 },
        page: true,
        stateChanged: true,
      };
    }

    if (state.consecutiveBelowCount > 0) {
      return {
        state: { active: true, consecutiveBelowCount: 0 },
        page: false,
        stateChanged: true,
      };
    }

    return { state, page: false, stateChanged: false };
  }

  if (!state.active) return { state, page: false, stateChanged: false };

  const consecutiveBelowCount = state.consecutiveBelowCount + 1;
  if (consecutiveBelowCount >= CONSECUTIVE_BELOW_TO_RESOLVE) {
    return { state: INACTIVE, page: false, stateChanged: true };
  }

  return {
    state: { active: true, consecutiveBelowCount },
    page: false,
    stateChanged: true,
  };
}

function parseAlertEpisodeRaw(raw: string | null | undefined): AlertEpisodeRead {
  if (raw === null || raw === undefined) return { state: INACTIVE, absent: true };

  try {
    const parsed = StoredEpisodeStateSchema.safeParse(JSON.parse(raw));
    // Unreadable state is treated as absent: there is no episode record to
    // trust, and an old page marker may still describe this dimension.
    if (!parsed.success) return { state: INACTIVE, absent: true };
    if (!parsed.data.active) return { state: parsed.data, absent: false };

    const { ttlRefreshedAt, ...state } = parsed.data;
    return ttlRefreshedAt === undefined
      ? { state, absent: false }
      : { state, absent: false, ttlRefreshedAt };
  } catch {
    return { state: INACTIVE, absent: true };
  }
}

/**
 * True when an ongoing active episode needs its KV TTL refreshed. Legacy active
 * records without a refresh timestamp migrate on their next observation.
 */
export function shouldRefreshActiveEpisodeTtl(read: AlertEpisodeRead, nowMs: number): boolean {
  if (!read.state.active) return false;
  if (read.ttlRefreshedAt === undefined) return true;
  return nowMs - read.ttlRefreshedAt >= ACTIVE_EPISODE_TTL_REFRESH_MS;
}

export async function readAlertEpisodeState(
  kv: KVNamespace,
  scope: string,
  provider: string,
  model: string,
  clientName: string
): Promise<AlertEpisodeRead> {
  const { canonical, legacy } = alertEpisodeKeyVariants(scope, provider, model, clientName);
  const raw = await kv.get(canonical);
  if ((raw === null || raw === undefined) && legacy) {
    return parseAlertEpisodeRaw(await kv.get(legacy));
  }
  return parseAlertEpisodeRaw(raw);
}

/**
 * Read episodes for many dimensions in bounded KV multi-get batches. The map is
 * keyed by `alertEpisodeKey`; absent and unreadable values preserve the same
 * absent semantics as the single-key reader.
 */
export async function readAlertEpisodeStates(
  kv: KVNamespace,
  scope: string,
  dimensions: Iterable<AlertEpisodeDimension>
): Promise<Map<string, AlertEpisodeRead>> {
  return readDimensionKeysBulk(
    kv,
    Array.from(dimensions, dimension =>
      alertEpisodeKeyVariants(scope, dimension.provider, dimension.model, dimension.clientName)
    ),
    parseAlertEpisodeRaw
  );
}

export async function writeAlertEpisodeState(
  kv: KVNamespace,
  scope: string,
  provider: string,
  model: string,
  clientName: string,
  state: AlertEpisodeState,
  nowMs = Date.now()
): Promise<void> {
  const { canonical, legacy } = alertEpisodeKeyVariants(scope, provider, model, clientName);
  if (!state.active) {
    // Keep the explicit closed record for the page cooldown so the next
    // crossing is not seeded from an old marker; it expires with that marker.
    await kv.put(canonical, JSON.stringify(state), { expirationTtl: PAGE_COOLDOWN_SECONDS });
  } else {
    // Bound active key retention while recording when the TTL was last
    // refreshed so ongoing observations only extend it periodically.
    await kv.put(canonical, JSON.stringify({ ...state, ttlRefreshedAt: nowMs }), {
      expirationTtl: ACTIVE_EPISODE_TTL_SECONDS,
    });
  }
  if (legacy) {
    // Remove the unambiguous pre-migration fallback once canonical state
    // exists. A legacy active episode has no TTL, so leaving it behind would
    // resurrect a closed episode after the canonical cooldown record expires.
    await kv.delete(legacy);
  }
}
