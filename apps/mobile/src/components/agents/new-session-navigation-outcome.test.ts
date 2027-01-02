import { describe, expect, it } from 'vitest';

import {
  awaitComposerTop,
  composerOnTop,
  isComposerRouteName,
  openComposerWithOutcome,
} from './new-session-navigation-outcome';

function stack(...names: string[]) {
  return { index: names.length - 1, routes: names.map(name => ({ name })) };
}

describe('isComposerRouteName', () => {
  it('names the composer by its route name or by a full href', () => {
    expect(isComposerRouteName('agent-chat/new')).toBe(true);
    expect(isComposerRouteName('/(app)/agent-chat/new')).toBe(true);
    expect(isComposerRouteName('/(app)/agent-chat/new?cloneFromKiloSessionId=ses_1')).toBe(true);
  });

  it('does not name the session route or a sibling agent route', () => {
    expect(isComposerRouteName('agent-chat/[session-id]')).toBe(false);
    expect(isComposerRouteName('/(app)/agent-chat/ses_000000000005PagedHistory01')).toBe(false);
    expect(isComposerRouteName('agent-chat/model-picker')).toBe(false);
    expect(isComposerRouteName(undefined)).toBe(false);
  });
});

describe('composerOnTop', () => {
  it('reads the route the stack reports at its own index', () => {
    expect(composerOnTop(stack('(tabs)', 'agent-chat/[session-id]', 'agent-chat/new'))).toBe(true);
    expect(composerOnTop(stack('(tabs)', 'agent-chat/[session-id]'))).toBe(false);
  });

  it('is false without a state to read', () => {
    expect(composerOnTop(undefined)).toBe(false);
  });
});

describe('awaitComposerTop', () => {
  function fakeClock() {
    let time = 0;
    return {
      now: () => time,
      advance: (ms: number) => {
        time += ms;
      },
    };
  }

  it('answers at once when the composer is already the top route', async () => {
    const clock = fakeClock();
    const delays: number[] = [];
    let reads = 0;
    const opened = await awaitComposerTop({
      readState: () => {
        reads += 1;
        return stack('(tabs)', 'agent-chat/new');
      },
      sleep: ms => {
        delays.push(ms);
        clock.advance(ms);
        return Promise.resolve();
      },
      now: clock.now,
    });
    expect(opened).toBe(true);
    expect(delays).toEqual([]);
    expect(reads).toBe(1);
  });

  it('re-checks while the navigator catches up, and stops when it lands', async () => {
    const clock = fakeClock();
    const states = [
      stack('(tabs)', 'agent-chat/[session-id]'),
      stack('(tabs)', 'agent-chat/[session-id]'),
      stack('(tabs)', 'agent-chat/[session-id]', 'agent-chat/new'),
    ];
    let read = 0;
    const delays: number[] = [];
    const opened = await awaitComposerTop({
      readState: () => {
        const state = states[Math.min(read, states.length - 1)];
        read += 1;
        return state;
      },
      sleep: ms => {
        delays.push(ms);
        clock.advance(ms);
        return Promise.resolve();
      },
      now: clock.now,
    });
    expect(opened).toBe(true);
    expect(delays).toEqual([250, 400]);
    expect(read).toBe(3);
  });

  it('reports a push that never landed', async () => {
    const clock = fakeClock();
    const delays: number[] = [];
    let reads = 0;
    const opened = await awaitComposerTop({
      readState: () => {
        reads += 1;
        return stack('(tabs)', 'agent-chat/[session-id]');
      },
      sleep: ms => {
        delays.push(ms);
        clock.advance(ms);
        return Promise.resolve();
      },
      now: clock.now,
    });
    expect(opened).toBe(false);
    expect(delays).toEqual([250, 400]);
    expect(reads).toBe(3);
  });

  it('does not extend past the final deadline when a sleep overshoots', async () => {
    const clock = fakeClock();
    const delays: number[] = [];
    let reads = 0;
    const opened = await awaitComposerTop({
      readState: () => {
        reads += 1;
        return stack('(tabs)', 'agent-chat/[session-id]');
      },
      sleep: ms => {
        delays.push(ms);
        clock.advance(Math.max(ms, 900));
        return Promise.resolve();
      },
      now: clock.now,
    });
    expect(opened).toBe(false);
    expect(delays).toEqual([250, 0]);
    expect(reads).toBe(3);
  });
});

describe('openComposerWithOutcome', () => {
  const neverSettles = () => Promise.resolve();

  it('reports the composer once the navigator shows it on top', async () => {
    const pushes: string[] = [];
    let state = stack('(tabs)', 'agent-chat/[session-id]');
    const outcome = await openComposerWithOutcome({
      claim: () => true,
      push: () => {
        pushes.push('new');
        state = stack('(tabs)', 'agent-chat/[session-id]', 'agent-chat/new');
      },
      readState: () => state,
      sleep: neverSettles,
    });

    expect(outcome).toBe('opened');
    expect(pushes).toEqual(['new']);
  });

  it('does not push when the single-push guard answers the press', async () => {
    // The press that owns the guard window is still landing; a second tap is
    // the same press and must not open a second composer.
    let pushes = 0;
    const outcome = await openComposerWithOutcome({
      claim: () => false,
      push: () => {
        pushes += 1;
      },
      readState: () => stack('(tabs)', 'agent-chat/[session-id]'),
      sleep: neverSettles,
    });

    expect(outcome).toBe('ignored');
    expect(pushes).toBe(0);
  });

  it('reports a dropped push as failed', async () => {
    const outcome = await openComposerWithOutcome({
      claim: () => true,
      push: () => undefined,
      readState: () => stack('(tabs)', 'agent-chat/[session-id]'),
      sleep: neverSettles,
    });

    expect(outcome).toBe('failed');
  });

  it('reports a push that throws as failed', async () => {
    const outcome = await openComposerWithOutcome({
      claim: () => true,
      push: () => {
        throw new Error('navigator not ready');
      },
      readState: () => stack('(tabs)', 'agent-chat/[session-id]'),
      sleep: neverSettles,
    });

    expect(outcome).toBe('failed');
  });
});
