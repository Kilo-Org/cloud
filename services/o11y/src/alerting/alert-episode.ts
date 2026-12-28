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
import { dimensionKeyVariants } from './alert-keys';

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
  const legacyByCanonical = new Map<string, string | null>();
  for (const dimension of dimensions) {
    const { canonical, legacy } = alertEpisodeKeyVariants(
      scope,
      dimension.provider,
      dimension.model,
      dimension.clientName
    );
    if (!legacyByCanonical.has(canonical)) legacyByCanonical.set(canonical, legacy);
  }

  const fetchKeys: string[] = [];
  const seen = new Set<string>();
  for (const [canonical, legacy] of legacyByCanonical) {
    for (const key of legacy ? [canonical, legacy] : [canonical]) {
      if (seen.has(key)) continue;
      seen.add(key);
      fetchKeys.push(key);
    }
  }

  const rawValues = new Map<string, string | null>();
  for (let offset = 0; offset < fetchKeys.length; offset += KV_BULK_GET_LIMIT) {
    const chunk = fetchKeys.slice(offset, offset + KV_BULK_GET_LIMIT);
    const values = await kv.get(chunk);
    for (const key of chunk) rawValues.set(key, values.get(key) ?? null);
  }

  const reads = new Map<string, AlertEpisodeRead>();
  for (const [canonical, legacy] of legacyByCanonical) {
    let raw = rawValues.get(canonical) ?? null;
    if (raw === null && legacy) raw = rawValues.get(legacy) ?? null;
    reads.set(canonical, parseAlertEpisodeRaw(raw));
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
  const { canonical, legacy } = alertEpisodeKeyVariants(scope, provider, model, clientName);
  const serialized = JSON.stringify(state);
  if (!state.active) {
    // Keep the explicit closed record for the page cooldown so the next
    // crossing is not seeded from an old marker; it expires with that marker.
    await kv.put(canonical, serialized, { expirationTtl: PAGE_COOLDOWN_SECONDS });
  } else {
    await kv.put(canonical, serialized);
  }
  if (legacy) {
    // Remove the unambiguous pre-migration fallback once canonical state
    // exists. A legacy active episode has no TTL, so leaving it behind would
    // resurrect a closed episode after the canonical cooldown record expires.
    await kv.delete(legacy);
  }
}
