import { beforeEach, describe, expect, it, vi } from 'vitest';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';

import { type KeyboardInteractiveRequest } from '../../../../modules/kilo-ssh/src';
import { type LiveSession } from './live';
import { handlePrompts } from './server-requests';

type ConnectingSession = Pick<
  LiveSession,
  'attempt' | 'authEpoch' | 'connecting' | 'connectAttemptId' | 'prompts' | 'id' | 'nativeSessionId'
>;

const state = vi.hoisted(() => ({
  live: new Map<string, ConnectingSession>(),
  answerPrompts: vi.fn(),
  setPhase: vi.fn(),
}));

vi.mock('../native', () => ({
  sshPackage: () =>
    Promise.resolve({
      answerHostKey: vi.fn(),
      answerPrompts: state.answerPrompts,
    }),
}));
vi.mock('../store', () => ({ sshDatabase: vi.fn() }));
vi.mock('../known-hosts', () => ({ findKnownHosts: () => [], trustHostKey: vi.fn() }));
vi.mock('./fail', () => ({ fail: vi.fn() }));
vi.mock('./connection', () => ({ forgetSession: vi.fn() }));
vi.mock('./session-store', () => ({ patchSession: vi.fn(), sessionById: vi.fn() }));
vi.mock('./live', async importOriginal => {
  const actual = (await importOriginal()) as { live: typeof state.live };
  state.live = actual.live;
  return {
    ...actual,
    live: state.live,
    setPhase: state.setPhase,
  };
});

function connect(attemptId: string, authEpoch = currentAuthEpoch()): ConnectingSession {
  const entry: ConnectingSession = {
    id: attemptId,
    attempt: 1,
    authEpoch,
    connecting: true,
    connectAttemptId: attemptId,
    prompts: null,
    nativeSessionId: `native-${attemptId}`,
  };
  state.live.set(attemptId, entry);
  return entry;
}

const request = (
  prompts: KeyboardInteractiveRequest['prompts'],
  attemptId = 'attempt-1'
): KeyboardInteractiveRequest => ({
  sessionId: `native-${attemptId}`,
  attemptId,
  requestId: `prompts-${attemptId}`,
  name: '',
  instructions: '',
  prompts,
});

beforeEach(() => {
  vi.clearAllMocks();
  setSignOutActive(false);
  state.live.clear();
});

describe('keyboard-interactive rounds', () => {
  it('routes concurrent password prompts to the originating attempt', () => {
    const first = connect('first');
    const second = connect('second');
    const firstPrompts = [{ text: 'First password', echo: false }];
    const secondPrompts = [{ text: 'Second password', echo: false }];

    handlePrompts(request(secondPrompts, 'second'));
    handlePrompts(request(firstPrompts, 'first'));

    expect(second.prompts?.requestId).toBe('prompts-second');
    expect(second.prompts?.prompts).toEqual(secondPrompts);
    expect(first.prompts?.requestId).toBe('prompts-first');
    expect(first.prompts?.prompts).toEqual(firstPrompts);
    expect(state.answerPrompts).not.toHaveBeenCalled();
  });

  it('acknowledges the final empty PAM round without opening an empty sheet', async () => {
    const entry = connect('attempt-1');

    handlePrompts(request([]));

    await vi.waitFor(() => {
      expect(state.answerPrompts).toHaveBeenCalledWith('prompts-attempt-1', []);
    });
    expect(entry.prompts).toBeNull();
    expect(state.setPhase).not.toHaveBeenCalled();
  });

  it('still presents rounds that ask for an answer', () => {
    const entry = connect('attempt-1');
    const prompts = [{ text: 'Password', echo: false }];

    handlePrompts(request(prompts));

    expect(entry.prompts?.prompts).toEqual(prompts);
    expect(state.setPhase).toHaveBeenCalledWith(entry, {
      kind: 'awaiting-prompts',
      prompts: entry.prompts,
    });
    expect(state.answerPrompts).not.toHaveBeenCalled();
  });

  it.each(['', 'previous-attempt'])('cancels an unowned round %j', async attemptId => {
    const entry = connect('current');

    handlePrompts(request([{ text: 'Password', echo: false }], attemptId));

    await vi.waitFor(() => {
      expect(state.answerPrompts).toHaveBeenCalledWith(`prompts-${attemptId}`, null);
    });
    expect(entry.prompts).toBeNull();
  });

  it('cancels even an empty round when no connection owns it', async () => {
    handlePrompts(request([]));
    await vi.waitFor(() => {
      expect(state.answerPrompts).toHaveBeenCalledWith('prompts-attempt-1', null);
    });
  });

  it('cancels rounds exceeding prompt count or byte bounds without rendering them', async () => {
    const entry = connect('attempt-1');
    const oversized = 'x'.repeat(4097);
    const chunk = 'a'.repeat(4096);
    const single = [{ text: 'Password', echo: false }];
    const badRounds = [
      request(Array.from({ length: 17 }, (_, i) => ({ text: `Prompt ${i}`, echo: false }))),
      { ...request(single), name: oversized },
      { ...request(single), instructions: oversized },
      request([{ text: oversized, echo: false }]),
      request(Array.from({ length: 5 }, () => ({ text: chunk, echo: false }))),
      // 2049 two-byte UTF-8 chars: 2049 UTF-16 code units (<4096), 4098 UTF-8 bytes (>4096).
      request([{ text: 'é'.repeat(2049), echo: false }]),
    ];
    for (const round of badRounds) {
      handlePrompts(round);
    }
    await vi.waitFor(() => {
      expect(state.answerPrompts).toHaveBeenCalledTimes(badRounds.length);
    });
    for (let i = 1; i <= badRounds.length; i += 1) {
      expect(state.answerPrompts).toHaveBeenNthCalledWith(i, 'prompts-attempt-1', null);
    }
    expect(entry.prompts).toBeNull();
    expect(state.setPhase).not.toHaveBeenCalled();
  });

  it.each([
    ['non-empty', [{ text: 'Password', echo: false }]],
    ['empty PAM', []],
  ] as const)('cancels a %s round during sign-out', async (_label, prompts) => {
    const entry = connect('attempt-1');
    setSignOutActive(true);

    handlePrompts(request([...prompts]));

    await vi.waitFor(() => {
      expect(state.answerPrompts).toHaveBeenCalledWith('prompts-attempt-1', null);
    });
    expect(state.answerPrompts).toHaveBeenCalledTimes(1);
    expect(entry.prompts).toBeNull();
    expect(state.setPhase).not.toHaveBeenCalled();
  });

  it.each([
    ['non-empty', [{ text: 'Password', echo: false }]],
    ['empty PAM', []],
  ] as const)('cancels a %s round from a stale auth epoch', async (_label, prompts) => {
    const entry = connect('attempt-1', currentAuthEpoch() - 1);

    handlePrompts(request([...prompts]));

    await vi.waitFor(() => {
      expect(state.answerPrompts).toHaveBeenCalledWith('prompts-attempt-1', null);
    });
    expect(state.answerPrompts).toHaveBeenCalledTimes(1);
    expect(entry.prompts).toBeNull();
    expect(state.setPhase).not.toHaveBeenCalled();
  });
});
