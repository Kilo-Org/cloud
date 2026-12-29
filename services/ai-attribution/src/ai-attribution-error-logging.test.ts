jest.mock('cloudflare:workers', () => ({ DurableObject: class {} }), { virtual: true });
jest.mock('cloudflare:durable-objects', () => ({ retryable: jest.fn() }), { virtual: true });
jest.mock('../drizzle/migrations', () => ({
  default: { journal: { entries: [] }, migrations: {} },
}));

jest.mock('./util/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import app from './ai-attribution.worker';
import { logger } from './util/logger';

const loggerError = logger.error as jest.Mock;

type LogPayload = {
  route?: string;
  method?: string;
  status?: number;
  errorClass?: string;
  errorCode?: string;
  error?: string;
  stack?: string;
};

const trackedFailure = Object.assign(new TypeError('tracker unavailable'), {
  code: 'TRACKER_UNAVAILABLE',
});

app.all('/__test/error-log/:id', () => {
  throw trackedFailure;
});
app.get('/__test/bounded/:id', () => {
  throw new Error('unhandled');
});
app.get('/__test/no-code', () => {
  throw new Error('plain failure');
});
app.get('/__test/numeric-code', () => {
  throw Object.assign(new Error('numeric code'), { code: 42 });
});

function captureErrorLog(): LogPayload {
  expect(loggerError).toHaveBeenCalledTimes(1);
  expect(loggerError).toHaveBeenCalledWith('Unhandled error', expect.any(Object));
  return loggerError.mock.calls[0][1] as LogPayload;
}

describe('app.onError structured logging', () => {
  beforeEach(() => {
    loggerError.mockClear();
  });

  it('logs the matched route pattern, method, status, error class and code', async () => {
    const response = await app.request('https://example.test/__test/error-log/42', {
      method: 'POST',
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ success: false, error: 'Internal server error' });

    const payload = captureErrorLog();
    expect(payload).toEqual({
      route: '/__test/error-log/:id',
      method: 'POST',
      status: 500,
      errorClass: 'TypeError',
      errorCode: 'TRACKER_UNAVAILABLE',
      error: 'tracker unavailable',
      stack: trackedFailure.stack,
    });
  });

  it('keeps the route pattern bounded across distinct request paths', async () => {
    await app.request('https://example.test/__test/bounded/first');
    await app.request('https://example.test/__test/bounded/second');

    expect(loggerError).toHaveBeenCalledTimes(2);
    for (const call of loggerError.mock.calls) {
      expect((call[1] as LogPayload).route).toBe('/__test/bounded/:id');
    }
  });

  it('omits errorCode when absent and classifies the error', async () => {
    await app.request('https://example.test/__test/no-code');

    const payload = captureErrorLog();
    expect(payload.errorClass).toBe('Error');
    expect(payload).not.toHaveProperty('errorCode');
    expect(payload.route).toBe('/__test/no-code');
    expect(payload.method).toBe('GET');
    expect(payload.status).toBe(500);
  });

  it('omits non-string error codes', async () => {
    await app.request('https://example.test/__test/numeric-code');

    const payload = captureErrorLog();
    expect(payload.errorClass).toBe('Error');
    expect(payload).not.toHaveProperty('errorCode');
  });
});
