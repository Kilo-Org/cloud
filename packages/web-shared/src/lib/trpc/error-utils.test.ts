jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import { logTRPCError } from '@kilocode/web-shared/lib/trpc/error-utils';

const mockedCaptureException = jest.mocked(captureException);

beforeEach(() => {
  mockedCaptureException.mockClear();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('logTRPCError', () => {
  it.each(['UNAUTHORIZED', 'NOT_FOUND'] as const)(
    'logs expected client %s refusals at warn without reporting them to Sentry',
    code => {
      const error = new TRPCError({ code });
      const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
      const warnLog = jest.spyOn(console, 'warn').mockImplementation(() => {});

      logTRPCError(error, { extra: { fixture: true } });

      expect(errorLog).not.toHaveBeenCalled();
      expect(warnLog).toHaveBeenCalledWith('tRPC Error occurred:', error);
      expect(mockedCaptureException).not.toHaveBeenCalled();
    }
  );

  it('keeps unexpected server errors at error level and reports them to Sentry', () => {
    const error = new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
    const hint = { extra: { fixture: true } };
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
    const warnLog = jest.spyOn(console, 'warn').mockImplementation(() => {});

    logTRPCError(error, hint);

    expect(warnLog).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith('tRPC Error occurred:', error);
    expect(mockedCaptureException).toHaveBeenCalledWith(error, hint);
  });
});
