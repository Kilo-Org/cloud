jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsCallerToken: jest.fn(),
  StsCallerConfigError: class StsCallerConfigError extends Error {},
}));
jest.mock('@kilocode/web-shared/lib/user/uts-environment-transport', () => ({
  utsDeploymentEnvironment: jest.fn(() => 'development'),
}));

import { afterEach, describe, expect, it } from '@jest/globals';
import { stsCallerToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { DiscordRunStreamError, issueDiscordRunStreamTicket } from './discord-run-stream';

const mint = jest.mocked(stsCallerToken);

function refusedResponse(status: number, cancel: () => Promise<void>): Response {
  const body = new ReadableStream<Uint8Array>();
  jest.spyOn(body, 'cancel').mockImplementation(cancel);
  return new Response(body, { status });
}

afterEach(() => {
  jest.restoreAllMocks();
  mint.mockReset();
});

describe('issueDiscordRunStreamTicket', () => {
  it.each([
    [429, true],
    [500, true],
    [400, false],
  ])(
    'cancels the unread body on %i responses and keeps retryability=%s',
    async (status, retryable) => {
      mint.mockResolvedValue('synthetic-service-token');
      const cancel = jest.fn(async () => undefined);
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(refusedResponse(status, cancel));

      const error = await issueDiscordRunStreamTicket('reference').catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(DiscordRunStreamError);
      expect((error as DiscordRunStreamError).retryable).toBe(retryable);
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  );

  it('surfaces the upstream error even if cancelling the body fails', async () => {
    mint.mockResolvedValue('synthetic-service-token');
    const cancel = jest.fn(async () => {
      throw new Error('cancel failed');
    });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(refusedResponse(503, cancel));

    const error = await issueDiscordRunStreamTicket('reference').catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(DiscordRunStreamError);
    expect((error as DiscordRunStreamError).retryable).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
