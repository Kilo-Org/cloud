import { WORKER_CONNECT_RETRY_MIN_REMAINING_MS } from '@kilocode/web-shared/lib/worker-connect-retry';
import { PAGE_READ_RETRY_DELAY_MS, readPageWithRetry } from './control-plane-page-retry';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it('replays once and returns the second read', async () => {
  const read = jest
    .fn()
    .mockRejectedValueOnce(new Error('Session ingest messages page failed: 503'))
    .mockResolvedValueOnce('page');

  const pending = readPageWithRetry(read, Date.now() + 8_000, 'session-ingest');
  await jest.advanceTimersByTimeAsync(PAGE_READ_RETRY_DELAY_MS);

  await expect(pending).resolves.toBe('page');
  expect(read).toHaveBeenCalledTimes(2);
});

it('keeps the original error when the deadline has no runway for a replay', async () => {
  const original = new Error('Session ingest messages page failed: 503');
  const read = jest.fn().mockRejectedValue(original);
  const deadlineAt =
    Date.now() + PAGE_READ_RETRY_DELAY_MS + WORKER_CONNECT_RETRY_MIN_REMAINING_MS - 1;

  await expect(readPageWithRetry(read, deadlineAt, 'session-ingest')).rejects.toBe(original);
  expect(read).toHaveBeenCalledTimes(1);
});

it('keeps the original error when a late timer leaves the replay no runway', async () => {
  const original = new Error('Session ingest messages page failed: 503');
  const read = jest.fn().mockRejectedValue(original);
  const startedAt = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(startedAt);
  const deadlineAt = startedAt + PAGE_READ_RETRY_DELAY_MS + WORKER_CONNECT_RETRY_MIN_REMAINING_MS;

  const pending = readPageWithRetry(read, deadlineAt, 'session-ingest').catch(error => error);
  // Let the rejection pass the first check and schedule the pause, then move
  // the clock past it as a stalled event loop would.
  await jest.advanceTimersByTimeAsync(0);
  clock.mockReturnValue(startedAt + PAGE_READ_RETRY_DELAY_MS * 2);
  await jest.advanceTimersByTimeAsync(PAGE_READ_RETRY_DELAY_MS);

  await expect(pending).resolves.toBe(original);
  expect(read).toHaveBeenCalledTimes(1);
  clock.mockRestore();
});

it('records a replay that answered and one that failed', async () => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

  const answered = jest
    .fn()
    .mockRejectedValueOnce(new Error('Session ingest messages page failed: 503'))
    .mockResolvedValueOnce('page');
  const answeredPending = readPageWithRetry(answered, Date.now() + 8_000, 'session-ingest');
  await jest.advanceTimersByTimeAsync(PAGE_READ_RETRY_DELAY_MS);
  await expect(answeredPending).resolves.toBe('page');
  expect(log).toHaveBeenCalledWith(
    JSON.stringify({
      event: 'control_plane_page_read_replay',
      source: 'session-ingest',
      outcome: 'answered',
    })
  );

  log.mockClear();
  const failed = jest.fn().mockRejectedValue(new Error('Cloud Agent session read failed'));
  const failedPending = readPageWithRetry(failed, Date.now() + 8_000, 'cloud-agent').catch(
    error => error
  );
  await jest.advanceTimersByTimeAsync(PAGE_READ_RETRY_DELAY_MS);
  await expect(failedPending).resolves.toBeInstanceOf(Error);
  expect(log).toHaveBeenCalledWith(
    JSON.stringify({
      event: 'control_plane_page_read_replay',
      source: 'cloud-agent',
      outcome: 'failed',
    })
  );

  log.mockRestore();
});
