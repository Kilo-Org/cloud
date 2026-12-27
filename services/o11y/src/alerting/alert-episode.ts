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

export type AlertEpisodeRead = {
  state: AlertEpisodeState;
  /** True when no value is stored: no episode has been recorded for this key. */
  absent: boolean;
};

export type AlertEpisodeDimension = {
  provider: string;
  model: string;
  clientName: string;
};

const KV_BULK_GET_LIMIT = 100;

/** `above` means the paging condition held; `below` means it was observed clear. */
export type EpisodeObservation = 'above' | 'below';

export type EpisodeTransition = {
  state: AlertEpisodeState;
  /** True when this observation opens a new episode, so the caller must page. */
  page: boolean;
  stateChanged: boolean;
};

const INACTIVE: AlertEpisodeState = { active: false, consecutiveBelowCount: 0 };

export function alertEpisodeKey(
  scope: string,
  provider: string,
  model: string,
  clientName: string
): string {
  return `o11y:episode:${scope}:${provider}:${model}:${clientName}`;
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
    const parsed = EpisodeStateSchema.safeParse(JSON.parse(raw));
    // Unreadable state is treated as absent: there is no episode record to
    // trust, and an old page marker may still describe this dimension.
    return parsed.success
      ? { state: parsed.data, absent: false }
      : { state: INACTIVE, absent: true };
  } catch {
    return { state: INACTIVE, absent: true };
  }
}

export async function readAlertEpisodeState(
  kv: KVNamespace,
  scope: string,
  provider: string,
  model: string,
  clientName: string
): Promise<AlertEpisodeRead> {
  const raw = await kv.get(alertEpisodeKey(scope, provider, model, clientName));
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
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const dimension of dimensions) {
    const key = alertEpisodeKey(scope, dimension.provider, dimension.model, dimension.clientName);
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }

  const reads = new Map<string, AlertEpisodeRead>();
  for (let offset = 0; offset < keys.length; offset += KV_BULK_GET_LIMIT) {
    const chunk = keys.slice(offset, offset + KV_BULK_GET_LIMIT);
    const rawValues = await kv.get(chunk);
    for (const key of chunk) {
      reads.set(key, parseAlertEpisodeRaw(rawValues.get(key)));
    }
  }
  return reads;
}

export async function writeAlertEpisodeState(
  kv: KVNamespace,
  scope: string,
  provider: string,
  model: string,
  clientName: string,
  state: AlertEpisodeState
): Promise<void> {
  const key = alertEpisodeKey(scope, provider, model, clientName);
  if (!state.active) {
    // Keep the explicit closed record for the legacy page cooldown so the next
    // crossing is not seeded from an old marker; it expires with that marker.
    await kv.put(key, JSON.stringify(state), { expirationTtl: PAGE_COOLDOWN_SECONDS });
    return;
  }
  await kv.put(key, JSON.stringify(state));
}
