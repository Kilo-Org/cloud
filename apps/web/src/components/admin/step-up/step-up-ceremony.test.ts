import { describe, expect, it, jest } from '@jest/globals';
import { runStepUpCeremony } from './step-up-ceremony';
import { StepUpRequestQueue } from './step-up-requests';

describe('runStepUpCeremony', () => {
  const options = { challenge: 'stored-challenge' };
  const verified = { ok: true as const };
  it('verifies once with the minted options', async () => {
    const submitAssertion = jest.fn(async (_challengeId: string, _response: unknown) => verified);

    const result = await runStepUpCeremony({
      requestOptions: async () => ({ ok: true, challengeId: 'c1', options }),
      startAuthentication: async () => ({ id: 'assertion' }),
      submitAssertion,
    });

    expect(result).toEqual({ ok: true });
    expect(submitAssertion).toHaveBeenCalledWith('c1', { id: 'assertion' });
  });

  it('hands an account without a passkey back to the caller to enroll', async () => {
    const startAuthentication = jest.fn(async () => ({}));

    const result = await runStepUpCeremony({
      requestOptions: async () => ({ ok: false, code: 'NOT_ENROLLED' }),
      startAuthentication,
      submitAssertion: async () => verified,
    });

    expect(result).toEqual({ ok: false, code: 'NOT_ENROLLED' });
    expect(startAuthentication).not.toHaveBeenCalled();
  });

  it('treats a cancelled passkey sheet as terminal and does not retry', async () => {
    const requestOptions = jest.fn(async () => ({ ok: true as const, challengeId: 'c1', options }));
    const submitAssertion = jest.fn(async (_challengeId: string, _response: unknown) => verified);

    const result = await runStepUpCeremony({
      requestOptions,
      startAuthentication: async () => {
        throw Object.assign(new Error('user dismissed'), { name: 'NotAllowedError' });
      },
      submitAssertion,
    });

    expect(result).toEqual({ ok: false, code: 'CANCELLED' });
    expect(requestOptions).toHaveBeenCalledTimes(1);
    expect(submitAssertion).not.toHaveBeenCalled();
  });

  it('reports a non-cancellation browser error as a verification failure', async () => {
    const result = await runStepUpCeremony({
      requestOptions: async () => ({ ok: true, challengeId: 'c1', options }),
      startAuthentication: async () => {
        throw Object.assign(new Error('authenticator unavailable'), { name: 'InvalidStateError' });
      },
      submitAssertion: async () => verified,
    });

    expect(result).toEqual({ ok: false, code: 'VERIFICATION_FAILED' });
  });

  it('surfaces a refusal code without retrying', async () => {
    const result = await runStepUpCeremony({
      requestOptions: async () => ({ ok: false, code: 'SESSION_UNBOUND' }),
      startAuthentication: async () => ({}),
      submitAssertion: async () => verified,
    });

    expect(result).toEqual({ ok: false, code: 'SESSION_UNBOUND' });
  });

  it('carries the verification refusal code to the caller', async () => {
    const result = await runStepUpCeremony({
      requestOptions: async () => ({ ok: true, challengeId: 'c1', options }),
      startAuthentication: async () => ({ id: 'assertion' }),
      submitAssertion: async () => ({ ok: false, code: 'SESSION_UNBOUND' }),
    });

    expect(result).toEqual({ ok: false, code: 'SESSION_UNBOUND' });
  });
});

describe('StepUpRequestQueue', () => {
  it('returns the same pending promise to concurrent callers', async () => {
    const queue = new StepUpRequestQueue();
    const first = queue.begin();
    const second = queue.begin();
    expect(second).toBe(first);

    queue.settle(true);
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
  });

  it('starts a new promise after the previous one settles', async () => {
    const queue = new StepUpRequestQueue();
    const first = queue.begin();
    queue.settle(false);
    const second = queue.begin();

    expect(second).not.toBe(first);
    queue.settle(true);
    await expect(second).resolves.toBe(true);
  });
});
