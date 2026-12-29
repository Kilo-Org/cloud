/**
 * Unit tests for the batched PostHog flush helper. The shared request-scoped
 * client keeps its immediate-flush configuration; batches use an isolated
 * client with one explicit flush and no background capture flushes.
 */
const mockCapture = jest.fn();
const mockFlush = jest.fn();
const mockShutdown = jest.fn();
const mockOn = jest.fn();
let mockErrorListener: ((error: unknown) => void) | undefined;

jest.mock('posthog-node', () => ({
  PostHog: jest.fn(() => ({
    capture: mockCapture,
    flush: mockFlush,
    shutdown: mockShutdown,
    on: mockOn,
  })),
}));

jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: jest.fn(() => 'phc-test-key'),
}));

import type { PostHogBatchEvent } from '@kilocode/web-shared/lib/posthog';

// `workerSetup.ts` imports this module before the test file's mocks register, so
// load a fresh copy in an isolated registry to exercise `capturePostHogBatch`
// against the mocked `posthog-node` instead of the cached real client.
async function loadCapturePostHogBatch(): Promise<
  (events: readonly PostHogBatchEvent[]) => Promise<void>
> {
  let capturePostHogBatch!: (events: readonly PostHogBatchEvent[]) => Promise<void>;
  await jest.isolateModulesAsync(async () => {
    ({ capturePostHogBatch } = await import('@kilocode/web-shared/lib/posthog'));
  });
  return capturePostHogBatch;
}

const MockPostHog = (jest.requireMock('posthog-node') as { PostHog: jest.Mock }).PostHog;
const events = [
  {
    distinctId: 'user-1',
    event: 'session_create_settled',
    properties: { source: 'cron' },
    uuid: 'uuid-1',
  },
  {
    distinctId: 'user-2',
    event: 'session_create_settled',
    properties: { source: 'cron' },
    uuid: 'uuid-2',
  },
];

const originalNodeEnv = process.env.NODE_ENV;

function setNodeEnv(value: string | undefined): void {
  Object.defineProperty(process.env, 'NODE_ENV', {
    value,
    configurable: true,
    writable: true,
  });
}

describe('capturePostHogBatch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCapture.mockReset();
    mockFlush.mockReset();
    mockFlush.mockResolvedValue(undefined);
    mockShutdown.mockReset();
    mockShutdown.mockResolvedValue(undefined);
    mockOn.mockReset();
    mockOn.mockImplementation((event: string, listener: (error: unknown) => void) => {
      if (event === 'error') mockErrorListener = listener;
      return jest.fn();
    });
    mockErrorListener = undefined;
    MockPostHog.mockClear();
    setNodeEnv('production');
  });

  afterEach(() => {
    setNodeEnv(originalNodeEnv);
  });

  it('sends a batch through one isolated client that never auto-flushes on capture', async () => {
    const capturePostHogBatch = await loadCapturePostHogBatch();
    await capturePostHogBatch(events);

    expect(MockPostHog).toHaveBeenCalledTimes(1);
    const [key, options] = MockPostHog.mock.calls[0] as [string, Record<string, unknown>];
    expect(key).toBe('phc-test-key');
    expect(options).toMatchObject({
      host: 'https://us.i.posthog.com',
      flushInterval: 0,
      featureFlagsRequestTimeoutMs: 2_000,
    });
    expect(options.flushAt).toBeGreaterThan(events.length);
    expect(mockCapture).toHaveBeenCalledTimes(2);
    expect(mockCapture).toHaveBeenNthCalledWith(1, events[0]);
    expect(mockCapture).toHaveBeenNthCalledWith(2, events[1]);
    expect(mockFlush).toHaveBeenCalledTimes(1);
    expect(mockShutdown).toHaveBeenCalledTimes(1);
    expect(mockFlush.mock.invocationCallOrder[0]).toBeLessThan(
      mockShutdown.mock.invocationCallOrder[0]
    );
  });

  it('propagates a flush failure after shutting the isolated client down', async () => {
    mockFlush.mockRejectedValue(new Error('flush failed'));
    const capturePostHogBatch = await loadCapturePostHogBatch();

    await expect(capturePostHogBatch(events)).rejects.toThrow('flush failed');
    expect(mockShutdown).toHaveBeenCalledTimes(1);
  });

  it('propagates a delivery failure reported on the error event after shutdown', async () => {
    mockFlush.mockImplementation(async () => {
      mockErrorListener?.(new Error('delivery failed'));
    });
    const capturePostHogBatch = await loadCapturePostHogBatch();

    await expect(capturePostHogBatch(events)).rejects.toThrow('delivery failed');
    expect(mockOn).toHaveBeenCalledWith('error', expect.any(Function));
    expect(mockShutdown).toHaveBeenCalledTimes(1);
  });

  it('is a no-op outside production and for an empty batch', async () => {
    const capturePostHogBatch = await loadCapturePostHogBatch();
    setNodeEnv('test');
    await capturePostHogBatch(events);
    expect(MockPostHog).not.toHaveBeenCalled();

    setNodeEnv('production');
    await capturePostHogBatch([]);
    expect(MockPostHog).not.toHaveBeenCalled();
    expect(mockCapture).not.toHaveBeenCalled();
    expect(mockFlush).not.toHaveBeenCalled();
  });
});
