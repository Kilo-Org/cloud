import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  REPORT_WINDOW_MS,
  resetReportWindowsForTest,
} from '@kilocode/web-shared/lib/ai-gateway/report-window';
import { SessionCheckUnavailableError } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  BROWSER_SESSION_SIGNER_GRACE_MS,
  BROWSER_SESSION_SIGNER_RETRY_AFTER_SECONDS,
  createBrowserSessionSigner,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-signer';

/** The client's retryable failure: STS answered no usable bundle. */
function stsUnavailable(): Error {
  return Object.assign(new Error('STS did not return a usable bundle'), { reason: 'unavailable' });
}

/** A refusal the caller must not paper over. */
function stsDenied(): Error {
  return Object.assign(new Error('STS denied the bundle request'), { reason: 'denied' });
}

let warn: jest.SpiedFunction<typeof console.warn>;
let clock: number;

beforeEach(() => {
  resetReportWindowsForTest();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  clock = 1_000_000;
});

afterEach(() => {
  warn.mockRestore();
});

function readerWith(reads: readonly (string | Error)[]) {
  let index = 0;
  return async (): Promise<string> => {
    if (index >= reads.length) throw new Error('unexpected secret read');
    const outcome = reads[index++];
    if (typeof outcome === 'string') return outcome;
    throw outcome;
  };
}

function logged(): Record<string, unknown> {
  const [line] = warn.mock.calls[warn.mock.calls.length - 1];
  return JSON.parse(String(line)) as Record<string, unknown>;
}

describe('browser-session signer', () => {
  test('serves the signer this process last read while the STS read fails', async () => {
    const read = readerWith(['signer-a', stsUnavailable()]);
    const signer = createBrowserSessionSigner({ read, now: () => clock });

    await expect(signer()).resolves.toBe('signer-a');
    clock += 5_000;
    await expect(signer()).resolves.toBe('signer-a');
    expect(logged()).toEqual({
      event: 'browser_session_signer_unavailable',
      route: 'browser_session',
      reason: 'unavailable',
      served: 'last_good',
      lastGoodAgeMs: 5_000,
    });
  });

  test('fails closed when this process never read a signer', async () => {
    const read = readerWith([stsUnavailable()]);
    const signer = createBrowserSessionSigner({ read, now: () => clock });

    const failure = await signer().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SessionCheckUnavailableError);
    expect((failure as SessionCheckUnavailableError).retryAfterSeconds).toBe(
      BROWSER_SESSION_SIGNER_RETRY_AFTER_SECONDS
    );
    expect(logged()).toMatchObject({ reason: 'unavailable', served: 'none', lastGoodAgeMs: null });
  });

  test('stops serving the last signer once the grace ends', async () => {
    const read = readerWith(['signer-a', stsUnavailable()]);
    const signer = createBrowserSessionSigner({ read, now: () => clock });

    await expect(signer()).resolves.toBe('signer-a');
    clock += BROWSER_SESSION_SIGNER_GRACE_MS;
    await expect(signer()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    expect(logged()).toMatchObject({
      served: 'none',
      lastGoodAgeMs: BROWSER_SESSION_SIGNER_GRACE_MS,
    });
  });

  test.each([
    ['a refusal', stsDenied(), 'denied'],
    ['an unclassified failure', new Error('The Web token signer is not configured'), 'transport'],
  ])('never replays a signer after %s', async (_label, failure, reason) => {
    const read = readerWith(['signer-a', failure]);
    const signer = createBrowserSessionSigner({ read, now: () => clock });

    await expect(signer()).resolves.toBe('signer-a');
    await expect(signer()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    expect(logged()).toMatchObject({ reason, served: 'none', lastGoodAgeMs: 0 });
  });

  test('replaces the served signer with the next successful read', async () => {
    const read = readerWith(['signer-a', 'signer-b', stsUnavailable()]);
    const signer = createBrowserSessionSigner({ read, now: () => clock });

    await expect(signer()).resolves.toBe('signer-a');
    await expect(signer()).resolves.toBe('signer-b');
    await expect(signer()).resolves.toBe('signer-b');
  });

  test('carries no secret in its diagnostic line', async () => {
    const read = readerWith(['signer-a', stsUnavailable()]);
    const signer = createBrowserSessionSigner({ read, now: () => clock });

    await signer();
    await signer();
    expect(String(warn.mock.calls[0][0])).not.toContain('signer-a');
  });

  test('reports one line per reason and outcome per window', async () => {
    const read = readerWith([stsUnavailable(), stsUnavailable(), stsUnavailable()]);
    const signer = createBrowserSessionSigner({ read, now: () => clock });

    await expect(signer()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    await expect(signer()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    expect(warn).toHaveBeenCalledTimes(1);

    clock += REPORT_WINDOW_MS;
    await expect(signer()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
