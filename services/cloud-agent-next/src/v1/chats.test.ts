import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AnswerAdmissionModule from '../session/answer-admission.js';
import { answerWithAdmission, type AnswerAdmissionOutcome } from '../session/answer-admission.js';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import { replyInteraction, rejectInteraction, type ChatHandle } from './chats.js';
import { V1Failure } from './errors.js';

vi.mock('../session/answer-admission.js', async importOriginal => ({
  ...(await importOriginal<typeof AnswerAdmissionModule>()),
  answerWithAdmission: vi.fn(),
}));

const env = {} as unknown as Env;
const auth = {
  principal: { userId: 'user-1', orgId: null },
  token: 'worker-internal-bearer',
} as unknown as V1Auth;

function chat(kind: 'question' | 'permission'): ChatHandle {
  return {
    sessionId: 'ses-1',
    cloudAgentSessionId: 'workspace-1',
    worktreeId: 'worktree-1',
    stub: {
      getPendingInteractions: async () =>
        kind === 'question'
          ? { questions: [{ id: 'i-1' }], permissions: [] }
          : { questions: [], permissions: [{ id: 'i-1' }] },
    },
  } as unknown as ChatHandle;
}

beforeEach(() => {
  vi.mocked(answerWithAdmission).mockReset();
});

describe('a /v1 interaction reply', () => {
  it('admits the answer with the caller identity and the resolved payer', async () => {
    vi.mocked(answerWithAdmission).mockResolvedValue({ outcome: 'sent' });
    await expect(
      replyInteraction(env, auth, chat('question'), 'i-1', [['yes']])
    ).resolves.toBeUndefined();
    expect(answerWithAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        authToken: 'worker-internal-bearer',
        cloudAgentSessionId: 'workspace-1',
        resolvedPayer: { organizationId: null },
        reply: { action: 'answer', questionId: 'i-1', answers: [['yes']] },
      })
    );
  });

  it('maps a permission answer to one permission decision', async () => {
    vi.mocked(answerWithAdmission).mockResolvedValue({ outcome: 'sent' });
    await replyInteraction(env, auth, chat('permission'), 'i-1', [['yes']]);
    expect(answerWithAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        reply: { action: 'permission', permissionId: 'i-1', response: 'once' },
      })
    );
    // A reply already runs the route's entitlement check; it adds no continuation gate.
    expect(vi.mocked(answerWithAdmission).mock.calls[0]?.[0].beforeContinuation).toBeUndefined();
  });

  const refusals: Array<{
    outcome: Exclude<AnswerAdmissionOutcome, { outcome: 'sent' }>;
    status: number;
    code: string;
    retryable: boolean;
  }> = [
    { outcome: { outcome: 'queue-full' }, status: 429, code: 'queue_full', retryable: true },
    {
      outcome: { outcome: 'retryable' },
      status: 503,
      code: 'interaction_retry',
      retryable: true,
    },
    {
      outcome: { outcome: 'not_pending' },
      status: 400,
      code: 'interaction_not_accepted',
      retryable: false,
    },
    {
      outcome: { outcome: 'invalid' },
      status: 400,
      code: 'interaction_invalid',
      retryable: false,
    },
    {
      outcome: { outcome: 'balance', status: 402, message: 'Insufficient credits' },
      status: 402,
      code: 'insufficient_credits',
      retryable: false,
    },
    {
      outcome: { outcome: 'balance', status: 500, message: 'Failed to verify balance' },
      status: 503,
      code: 'balance_unavailable',
      retryable: true,
    },
    {
      outcome: { outcome: 'unavailable' },
      status: 503,
      code: 'prompt_admission_unavailable',
      retryable: true,
    },
  ];

  it.each(refusals)(
    'answers a $outcome.outcome outcome as $status $code instead of a success',
    async ({ outcome, status, code, retryable }) => {
      vi.mocked(answerWithAdmission).mockResolvedValue(outcome);
      const failure = await replyInteraction(env, auth, chat('question'), 'i-1', [['yes']]).catch(
        (error: unknown) => error
      );
      expect(failure).toBeInstanceOf(V1Failure);
      expect(failure).toMatchObject({ status, code });
      expect((failure as V1Failure).options.retryable ?? false).toBe(retryable);
    }
  );

  it('refuses an answer to an interaction the chat no longer waits on', async () => {
    const failure = await replyInteraction(env, auth, chat('question'), 'unknown', [['yes']]).catch(
      (error: unknown) => error
    );
    expect(failure).toMatchObject({ status: 404, code: 'not_found' });
    expect(answerWithAdmission).not.toHaveBeenCalled();
  });

  it('maps a settled question rejection through the same admission', async () => {
    vi.mocked(answerWithAdmission).mockResolvedValue({ outcome: 'invalid' });
    const failure = await rejectInteraction(env, auth, chat('question'), 'i-1').catch(
      (error: unknown) => error
    );
    expect(failure).toMatchObject({ status: 400, code: 'interaction_not_accepted' });
    expect(answerWithAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        reply: { action: 'reject', questionId: 'i-1' },
        beforeContinuation: expect.any(Function),
      })
    );
  });
});
