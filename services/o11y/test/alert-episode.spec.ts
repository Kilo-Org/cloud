import { describe, expect, it } from 'vitest';
import {
  CONSECUTIVE_BELOW_TO_RESOLVE,
  alertEpisodeKey,
  readAlertEpisodeState,
  transitionAlertEpisode,
  type AlertEpisodeState,
} from '../src/alerting/alert-episode';

function makeKv(entries?: Record<string, string>) {
  const store = new Map(Object.entries(entries ?? {}));
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    store,
  } as unknown as KVNamespace & { store: Map<string, string> };
}

function observe(
  state: AlertEpisodeState,
  observations: Array<'above' | 'below'>
): { state: AlertEpisodeState; pages: number } {
  let current = state;
  let pages = 0;
  for (const observation of observations) {
    const transition = transitionAlertEpisode(current, observation);
    current = transition.state;
    if (transition.page) pages += 1;
  }
  return { state: current, pages };
}

describe('transitionAlertEpisode', () => {
  it('opens an episode and pages on the first above observation', () => {
    const transition = transitionAlertEpisode({ active: false, consecutiveBelowCount: 0 }, 'above');
    expect(transition).toEqual({
      state: { active: true, consecutiveBelowCount: 0 },
      page: true,
      stateChanged: true,
    });
  });

  it('stays silent while the same episode holds', () => {
    const { pages } = observe({ active: true, consecutiveBelowCount: 0 }, [
      'above',
      'above',
      'above',
    ]);
    expect(pages).toBe(0);
  });

  it(`closes only after ${CONSECUTIVE_BELOW_TO_RESOLVE} consecutive below observations`, () => {
    const state: AlertEpisodeState = { active: true, consecutiveBelowCount: 0 };
    expect(observe(state, ['below', 'below']).state).toEqual({
      active: true,
      consecutiveBelowCount: 2,
    });
    expect(observe(state, ['below', 'below', 'below']).state).toEqual({
      active: false,
      consecutiveBelowCount: 0,
    });
    expect(observe(state, ['below', 'below', 'above']).state).toEqual({
      active: true,
      consecutiveBelowCount: 0,
    });
  });

  it('resets the recovery count when the condition returns', () => {
    const transition = transitionAlertEpisode({ active: true, consecutiveBelowCount: 2 }, 'above');
    expect(transition).toEqual({
      state: { active: true, consecutiveBelowCount: 0 },
      page: false,
      stateChanged: true,
    });
  });

  it('stays inactive on below observations while no episode is open', () => {
    const transition = transitionAlertEpisode({ active: false, consecutiveBelowCount: 0 }, 'below');
    expect(transition).toEqual({
      state: { active: false, consecutiveBelowCount: 0 },
      page: false,
      stateChanged: false,
    });
  });

  it('pages again after the episode closed', () => {
    const { state, pages } = observe({ active: false, consecutiveBelowCount: 0 }, [
      'above',
      'below',
      'below',
      'below',
      'above',
    ]);
    expect(pages).toBe(2);
    expect(state).toEqual({ active: true, consecutiveBelowCount: 0 });
  });
});

describe('alert episode state storage', () => {
  it('builds a queue-independent key', () => {
    expect(alertEpisodeKey('page:error_rate', 'openai', 'gpt-4', 'kilo-gateway')).toBe(
      'o11y:episode:page:error_rate:openai:gpt-4:kilo-gateway'
    );
  });

  it('returns the inactive state when nothing is stored', async () => {
    await expect(
      readAlertEpisodeState(makeKv(), 'page:error_rate', 'openai', 'gpt-4', 'kilo-gateway')
    ).resolves.toEqual({ active: false, consecutiveBelowCount: 0 });
  });

  it.each([
    ['not json', '{'],
    ['unknown shape', JSON.stringify({ active: 'yes' })],
    [
      'out-of-range recovery count',
      JSON.stringify({ active: true, consecutiveBelowCount: CONSECUTIVE_BELOW_TO_RESOLVE }),
    ],
  ])('recovers from %s', async (_label, raw) => {
    const kv = makeKv({ 'o11y:episode:page:error_rate:openai:gpt-4:kilo-gateway': raw });
    await expect(
      readAlertEpisodeState(kv, 'page:error_rate', 'openai', 'gpt-4', 'kilo-gateway')
    ).resolves.toEqual({ active: false, consecutiveBelowCount: 0 });
  });
});
