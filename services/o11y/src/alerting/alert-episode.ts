/**
 * KV-backed alert episode tracking.
 *
 * A page posts once when a condition crosses its paging threshold and stays
 * silent while that same episode persists. The episode closes after three
 * consecutive observations that show the condition cleared, so the next
 * crossing pages again. An observation with no data never advances the
 * episode, which keeps an unresolved page open across a telemetry gap.
 *
 * KV is eventually consistent, so two ticks can both read an inactive episode
 * and page twice; a failed state write after a successful post has the same
 * effect. Do not describe this as exactly once. The state also stores no start
 * time, so a page cannot say how long the breach has held; the absence of
 * earlier pages is not evidence of a short episode.
 */

import { z } from 'zod';

export const CONSECUTIVE_BELOW_TO_RESOLVE = 3;

const EpisodeStateSchema = z.discriminatedUnion('active', [
  z.object({
    active: z.literal(false),
    consecutiveBelowCount: z.literal(0),
  }),
  z.object({
    active: z.literal(true),
    consecutiveBelowCount: z
      .number()
      .int()
      .min(0)
      .max(CONSECUTIVE_BELOW_TO_RESOLVE - 1),
  }),
]);

export type AlertEpisodeState = z.infer<typeof EpisodeStateSchema>;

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

export async function readAlertEpisodeState(
  kv: KVNamespace,
  scope: string,
  provider: string,
  model: string,
  clientName: string
): Promise<AlertEpisodeState> {
  const raw = await kv.get(alertEpisodeKey(scope, provider, model, clientName));
  if (raw === null) return INACTIVE;

  try {
    const parsed = EpisodeStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : INACTIVE;
  } catch {
    return INACTIVE;
  }
}

export async function writeAlertEpisodeState(
  kv: KVNamespace,
  scope: string,
  provider: string,
  model: string,
  clientName: string,
  state: AlertEpisodeState
): Promise<void> {
  await kv.put(alertEpisodeKey(scope, provider, model, clientName), JSON.stringify(state));
}
