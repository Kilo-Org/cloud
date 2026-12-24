import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type KeyboardInteractiveRequest } from '../../../../modules/kilo-ssh/src';
import { type LiveSession } from './live';
import { handlePrompts } from './server-requests';

type ConnectingSession = Pick<
  LiveSession,
  'attempt' | 'connecting' | 'connectAttemptId' | 'prompts' | 'id' | 'nativeSessionId'
>;

const state = vi.hoisted(() => ({
  live: new Map<string, ConnectingSession>(),
  answerPrompts: vi.fn(),
  setPhase: vi.fn(),
  stillOpen: vi.fn<() => boolean>(),
  signOutActive: false,
  canProceedWithSessionWork: vi.fn<() => boolean>(),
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
vi.mock('./live', () => ({
  live: state.live,
  setPhase: state.setPhase,
  stillOpen: state.stillOpen,
  canProceedWithSessionWork: state.canProceedWithSessionWork,
}));

function connect(attemptId: string): ConnectingSession {
  const entry: ConnectingSession = {
    id: attemptId,
    attempt: 1,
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
  state.live.clear();
  state.signOutActive = false;
  state.stillOpen.mockReturnValue(true);
  state.canProceedWithSessionWork.mockImplementation(
    () => state.stillOpen() && !state.signOutActive
  );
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

  it.each(['non-empty', 'empty'] as const)(
    'cancels a %s round during sign-out without presenting it',
    async kind => {
      const entry = connect('attempt-1');
      const prompts = kind === 'non-empty' ? [{ text: 'Password', echo: false }] : [];
      state.signOutActive = true;

      handlePrompts(request(prompts));

      await vi.waitFor(() => {
        expect(state.answerPrompts).toHaveBeenCalledWith('prompts-attempt-1', null);
      });
      expect(entry.prompts).toBeNull();
      expect(state.setPhase).not.toHaveBeenCalled();
    }
  );

  it.each(['non-empty', 'empty'] as const)(
    'cancels a %s round when the session is stale in the current auth epoch',
    async kind => {
      const entry = connect('attempt-1');
      const prompts = kind === 'non-empty' ? [{ text: 'Password', echo: false }] : [];
      state.stillOpen.mockReturnValue(false);

      handlePrompts(request(prompts));

      await vi.waitFor(() => {
        expect(state.answerPrompts).toHaveBeenCalledWith('prompts-attempt-1', null);
      });
      expect(entry.prompts).toBeNull();
      expect(state.setPhase).not.toHaveBeenCalled();
    }
  );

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
});
