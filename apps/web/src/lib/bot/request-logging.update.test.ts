const mockWhere = jest.fn<Promise<unknown>, [unknown]>();
const mockSet = jest.fn((values: unknown) => ({ where: mockWhere }));
const mockUpdate = jest.fn(() => ({ set: mockSet }));
const mockCaptureException = jest.fn();
const mockAfter = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { update: () => mockUpdate() },
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));
jest.mock('next/server', () => ({
  after: (callback: () => unknown) => mockAfter(callback),
}));

import { updateBotRequest } from '@/lib/bot/request-logging';

const requestId = '00000000-0000-4000-8000-000000000001';
const otherRequestId = '00000000-0000-4000-8000-000000000002';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function runScheduledAfterCallbacks() {
  const callbacks = mockAfter.mock.calls.map(([callback]) => callback);
  mockAfter.mockClear();
  await Promise.all(callbacks.map(callback => callback()));
}

describe('updateBotRequest', () => {
  beforeEach(() => {
    mockWhere.mockReset();
    mockWhere.mockResolvedValue(undefined);
    mockSet.mockClear();
    mockUpdate.mockClear();
    mockCaptureException.mockClear();
    mockAfter.mockReset();
  });

  it('coalesces multiple patches for one request into a single update', async () => {
    updateBotRequest(requestId, { modelUsed: 'gpt-5' });
    updateBotRequest(requestId, { steps: [] });
    updateBotRequest(requestId, { status: 'completed', responseTimeMs: 42 });

    expect(mockAfter).toHaveBeenCalledTimes(1);

    await runScheduledAfterCallbacks();

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockSet).toHaveBeenCalledWith({
      status: 'completed',
      model_used: 'gpt-5',
      steps: [],
      response_time_ms: 42,
    });
  });

  it('keeps previously buffered defined fields when later patches pass undefined', async () => {
    updateBotRequest(requestId, { modelUsed: 'gpt-5', status: 'pending' });
    updateBotRequest(requestId, { modelUsed: undefined, errorMessage: 'failed' });

    await runScheduledAfterCallbacks();

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockSet).toHaveBeenCalledWith({
      status: 'pending',
      model_used: 'gpt-5',
      error_message: 'failed',
    });
  });

  it('coalesces distinct request IDs independently', async () => {
    updateBotRequest(requestId, { modelUsed: 'gpt-5' });
    updateBotRequest(otherRequestId, { modelUsed: 'claude' });
    updateBotRequest(requestId, { status: 'completed' });

    expect(mockAfter).toHaveBeenCalledTimes(2);

    await runScheduledAfterCallbacks();

    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(mockSet).toHaveBeenNthCalledWith(1, {
      status: 'completed',
      model_used: 'gpt-5',
    });
    expect(mockSet).toHaveBeenNthCalledWith(2, { model_used: 'claude' });
  });

  it('serializes patches arriving during an in-flight update and drains them', async () => {
    const firstUpdate = deferred<unknown>();
    mockWhere.mockImplementationOnce(() => firstUpdate.promise);

    updateBotRequest(requestId, { modelUsed: 'gpt-5' });
    const [callback] = mockAfter.mock.calls.map(([cb]) => cb);
    mockAfter.mockClear();
    const flushPromise = callback();

    expect(mockUpdate).toHaveBeenCalledTimes(1);

    updateBotRequest(requestId, { steps: [] });
    updateBotRequest(requestId, { status: 'completed' });

    expect(mockAfter).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledTimes(1);

    firstUpdate.resolve(undefined);
    await flushPromise;

    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(mockSet).toHaveBeenNthCalledWith(1, { model_used: 'gpt-5' });
    expect(mockSet).toHaveBeenNthCalledWith(2, { status: 'completed', steps: [] });
  });

  it('captures update errors without stranding pending state', async () => {
    const error = new Error('database unavailable');
    mockWhere.mockRejectedValueOnce(error);

    updateBotRequest(requestId, { modelUsed: 'gpt-5' });
    await runScheduledAfterCallbacks();

    expect(mockCaptureException).toHaveBeenCalledWith(
      error,
      expect.objectContaining({ tags: { component: 'bot-request-log', op: 'update' } })
    );

    updateBotRequest(requestId, { status: 'error' });
    expect(mockAfter).toHaveBeenCalledTimes(1);
    await runScheduledAfterCallbacks();

    expect(mockSet).toHaveBeenLastCalledWith({ status: 'error' });
  });

  it('cleans up pending state when after() throws synchronously', async () => {
    mockAfter.mockImplementationOnce(() => {
      throw new Error('after unavailable');
    });

    expect(() => updateBotRequest(requestId, { modelUsed: 'gpt-5' })).toThrow('after unavailable');

    mockAfter.mockClear();
    updateBotRequest(requestId, { status: 'completed' });
    expect(mockAfter).toHaveBeenCalledTimes(1);
    await runScheduledAfterCallbacks();

    expect(mockSet).toHaveBeenCalledTimes(1);
    expect(mockSet).toHaveBeenCalledWith({ status: 'completed' });
  });
});
