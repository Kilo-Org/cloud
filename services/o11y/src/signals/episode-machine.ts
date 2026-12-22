/**
 * Pure signal-episode state machine (Phase 1.2), extending the hysteresis of
 * `alert-episode.ts`: an episode resolves only after
 * `CONSECUTIVE_BELOW_TO_RESOLVE` consecutive clean observations, and a
 * no-data observation never advances the state, so a telemetry gap can
 * neither resolve nor worsen an episode.
 *
 * Anti-flap on top of that baseline: reopens inside the trailing 24-hour
 * flap window never re-notify, the third cycle inside the window promotes
 * the episode to `chronic`, and any episode still above threshold after 24
 * hours open promotes to `chronic` too. A chronic episode emits zero repeat
 * notifications; it still resolves through the same 3-clean-window rule.
 */
import {
  EpisodeStateSchema,
  MAX_MUTE_MS,
  type EpisodeState,
} from '@kilocode/app-shared/observability';

import { CONSECUTIVE_BELOW_TO_RESOLVE } from '../alerting/alert-episode';

export { CONSECUTIVE_BELOW_TO_RESOLVE, MAX_MUTE_MS };

export const FLAP_WINDOW_MS = 24 * 60 * 60 * 1000;
export const CHRONIC_CYCLES_IN_WINDOW = 3;
export const CHRONIC_OPEN_MS = 24 * 60 * 60 * 1000;
/**
 * A baseline-seeded chronic episode has never notified (`dispatchedOpen === false`) and carries
 * only its single seed cycle. A flap-promoted chronic episode carries more cycles (its first
 * cycle already notified), so only length === 1 owes one delivery once the source baseline
 * completes; it then stays silent as chronic.
 */
export function chronicNotificationOwed(episode: EpisodeState, dispatchedOpen: boolean): boolean {
  return episode.state === 'chronic' && !dispatchedOpen && episode.cycleTimestampsMs.length === 1;
}
/** Must match the `cycleTimestampsMs` cap in `EpisodeStateSchema`. */
export const MAX_CYCLE_TIMESTAMPS = 64;

export type SignalObservation = {
  kind: 'above' | 'below' | 'no_data';
  atMs: number;
  /** Caller-observed evidence that an above-threshold episode is accelerating. */
  worsening?: boolean;
};

export type SignalEpisodeTransition = {
  state: EpisodeState;
  /** True exactly once per fresh episode (outside the flap window): the caller must notify. */
  notify: boolean;
  stateChanged: boolean;
  /** Named transition for logs and tests, e.g. `closed->open`. */
  transition: string;
};

export function createClosedEpisode(): EpisodeState {
  return { state: 'closed', consecutiveBelowCount: 0, cycleTimestampsMs: [] };
}

function cyclesWithinWindow(cycles: readonly number[], atMs: number): number[] {
  // Keep only the most recent entries so sustained flapping can never build
  // a state the 64-entry schema cap would reject.
  return cycles.filter(cycle => atMs - cycle <= FLAP_WINDOW_MS).slice(-MAX_CYCLE_TIMESTAMPS);
}

function cappedCycles(cycles: readonly number[]): number[] {
  return cycles.slice(-MAX_CYCLE_TIMESTAMPS);
}

function closedFrom(
  cycles: readonly number[],
  atMs: number
): Extract<EpisodeState, { state: 'closed' }> {
  return {
    state: 'closed',
    consecutiveBelowCount: 0,
    cycleTimestampsMs: cyclesWithinWindow(cycles, atMs),
  };
}

function openFromClosed(
  closed: Extract<EpisodeState, { state: 'closed' }>,
  observation: SignalObservation
): SignalEpisodeTransition {
  const priorCycles = cyclesWithinWindow(closed.cycleTimestampsMs, observation.atMs);
  const cycles = cappedCycles([...priorCycles, observation.atMs]);
  if (cycles.length >= CHRONIC_CYCLES_IN_WINDOW) {
    return {
      state: {
        state: 'chronic',
        openedAtMs: observation.atMs,
        consecutiveBelowCount: 0,
        cycleTimestampsMs: cycles,
      },
      notify: false,
      stateChanged: true,
      transition: 'closed->chronic',
    };
  }
  return {
    state: {
      state: observation.worsening === true ? 'worsening' : 'open',
      openedAtMs: observation.atMs,
      consecutiveBelowCount: 0,
      cycleTimestampsMs: cycles,
    },
    // A reopen inside the flap window is the same flapping incident: the one
    // notification from the first cycle already reached a human.
    notify: priorCycles.length === 0,
    stateChanged: true,
    transition: observation.worsening === true ? 'closed->worsening' : 'closed->open',
  };
}

type ActiveEpisode = Extract<
  EpisodeState,
  { state: 'open' | 'worsening' | 'resolving' | 'chronic' }
>;

function transitionActive(
  episode: ActiveEpisode,
  observation: SignalObservation
): SignalEpisodeTransition {
  if (observation.kind === 'above') {
    if (episode.state !== 'chronic' && observation.atMs - episode.openedAtMs > CHRONIC_OPEN_MS) {
      return {
        state: {
          state: 'chronic',
          openedAtMs: episode.openedAtMs,
          consecutiveBelowCount: 0,
          cycleTimestampsMs: episode.cycleTimestampsMs,
        },
        notify: false,
        stateChanged: true,
        transition: `${episode.state}->chronic`,
      };
    }
    if (episode.state === 'resolving') {
      return {
        state: {
          state: observation.worsening === true ? 'worsening' : 'open',
          openedAtMs: episode.openedAtMs,
          consecutiveBelowCount: 0,
          cycleTimestampsMs: episode.cycleTimestampsMs,
        },
        notify: false,
        stateChanged: true,
        transition: observation.worsening === true ? 'resolving->worsening' : 'resolving->open',
      };
    }
    if (episode.state === 'open' && observation.worsening === true) {
      return {
        state: { ...episode, state: 'worsening' },
        notify: false,
        stateChanged: true,
        transition: 'open->worsening',
      };
    }
    if (episode.state === 'chronic' && episode.consecutiveBelowCount > 0) {
      return {
        state: { ...episode, consecutiveBelowCount: 0 },
        notify: false,
        stateChanged: true,
        transition: 'chronic->chronic',
      };
    }
    return {
      state: episode,
      notify: false,
      stateChanged: false,
      transition: `${episode.state}->${episode.state}`,
    };
  }

  // observation.kind === 'below'
  const consecutiveBelowCount = episode.consecutiveBelowCount + 1;
  if (consecutiveBelowCount >= CONSECUTIVE_BELOW_TO_RESOLVE) {
    return {
      state: closedFrom(episode.cycleTimestampsMs, observation.atMs),
      notify: false,
      stateChanged: true,
      transition: `${episode.state}->closed`,
    };
  }
  if (episode.state === 'chronic') {
    return {
      state: { ...episode, consecutiveBelowCount },
      notify: false,
      stateChanged: true,
      transition: 'chronic->chronic',
    };
  }
  return {
    state: {
      state: 'resolving',
      openedAtMs: episode.openedAtMs,
      consecutiveBelowCount,
      cycleTimestampsMs: episode.cycleTimestampsMs,
    },
    notify: false,
    stateChanged: true,
    transition: `${episode.state}->resolving`,
  };
}

/** Rebuild the active episode a mute suspended. Legacy muted states without `activeState` resume as `open`. */
function resumedActiveEpisode(
  muted: Extract<EpisodeState, { state: 'muted' }>,
  openedAtMs: number
): ActiveEpisode {
  const cycleTimestampsMs = cappedCycles(muted.cycleTimestampsMs);
  const below = muted.consecutiveBelowCount ?? 0;
  switch (muted.activeState) {
    case 'worsening':
      return {
        state: 'worsening',
        openedAtMs,
        consecutiveBelowCount: 0,
        cycleTimestampsMs,
      };
    case 'resolving':
      return {
        state: 'resolving',
        openedAtMs,
        consecutiveBelowCount: below >= 1 ? below : 1,
        cycleTimestampsMs,
      };
    case 'chronic':
      return {
        state: 'chronic',
        openedAtMs,
        consecutiveBelowCount: below,
        cycleTimestampsMs,
      };
    case 'open':
    case undefined:
      return {
        state: 'open',
        openedAtMs,
        consecutiveBelowCount: 0,
        cycleTimestampsMs,
      };
  }
}

/**
 * Apply one observation. `no_data` preserves the state bit-for-bit in every
 * branch (including an expired mute: expiry is only applied on a real
 * observation, never inferred from missing telemetry).
 */
export function transitionSignalEpisode(
  episode: EpisodeState,
  observation: SignalObservation
): SignalEpisodeTransition {
  if (observation.kind === 'no_data') {
    return {
      state: episode,
      notify: false,
      stateChanged: false,
      transition: `${episode.state}->${episode.state}`,
    };
  }

  switch (episode.state) {
    case 'muted': {
      if (observation.atMs < episode.untilMs) {
        return { state: episode, notify: false, stateChanged: false, transition: 'muted->muted' };
      }
      // Resume the suspended active episode with its original `openedAtMs`
      // and below-count intact, then apply this observation to it, so mute
      // expiry neither restarts the chronic clock nor discards clean-window
      // progress made before the mute.
      if (episode.openedAtMs !== undefined) {
        const resumed = resumedActiveEpisode(episode, episode.openedAtMs);
        const transition = transitionActive(resumed, observation);
        return {
          ...transition,
          stateChanged: true,
          transition: `muted->${transition.state.state}`,
        };
      }
      const expired = closedFrom(episode.cycleTimestampsMs, observation.atMs);
      if (observation.kind === 'below') {
        return { state: expired, notify: false, stateChanged: true, transition: 'muted->closed' };
      }
      const reopened = openFromClosed(expired, observation);
      return { ...reopened, transition: `muted->${reopened.state.state}` };
    }
    case 'closed': {
      if (observation.kind === 'below') {
        const pruned = closedFrom(episode.cycleTimestampsMs, observation.atMs);
        const changed = pruned.cycleTimestampsMs.length !== episode.cycleTimestampsMs.length;
        return {
          state: changed ? pruned : episode,
          notify: false,
          stateChanged: changed,
          transition: 'closed->closed',
        };
      }
      return openFromClosed(episode, observation);
    }
    case 'open':
    case 'worsening':
    case 'resolving':
    case 'chronic':
      return transitionActive(episode, observation);
  }
}

/**
 * Record an above-threshold observation made while the baseline is still
 * being collected. A closed episode becomes `chronic` at once instead of
 * `open`, so a failure that already persists when signals go live never
 * notifies while it lasts; it notifies only after it resolves and later
 * reopens outside the flap window. Active and muted episodes take the
 * ordinary transition with its notification discarded.
 */
export function seedBaselineEpisode(episode: EpisodeState, atMs: number): EpisodeState {
  if (episode.state !== 'closed')
    return transitionSignalEpisode(episode, { kind: 'above', atMs }).state;
  return {
    state: 'chronic',
    openedAtMs: atMs,
    consecutiveBelowCount: 0,
    cycleTimestampsMs: cappedCycles([...cyclesWithinWindow(episode.cycleTimestampsMs, atMs), atMs]),
  };
}

/**
 * Mute an episode. The resulting state is validated against
 * `EpisodeStateSchema`, so a mute longer than 30 days (or ending before it
 * starts) throws instead of being stored.
 */
export function muteSignalEpisode(
  episode: EpisodeState,
  args: { mutedAtMs: number; untilMs: number; reason: string }
): EpisodeState {
  const openedAtMs =
    episode.state === 'closed'
      ? undefined
      : episode.state === 'muted'
        ? episode.openedAtMs
        : episode.openedAtMs;
  const activeState =
    episode.state === 'closed'
      ? undefined
      : episode.state === 'muted'
        ? episode.activeState
        : episode.state;
  const consecutiveBelowCount =
    episode.state === 'closed'
      ? undefined
      : episode.state === 'muted'
        ? episode.consecutiveBelowCount
        : episode.consecutiveBelowCount;
  return EpisodeStateSchema.parse({
    state: 'muted',
    mutedAtMs: args.mutedAtMs,
    untilMs: args.untilMs,
    reason: args.reason,
    ...(openedAtMs === undefined ? {} : { openedAtMs }),
    ...(activeState === undefined ? {} : { activeState }),
    ...(consecutiveBelowCount === undefined ? {} : { consecutiveBelowCount }),
    cycleTimestampsMs: cappedCycles(episode.cycleTimestampsMs),
  });
}
