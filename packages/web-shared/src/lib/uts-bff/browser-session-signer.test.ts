import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import {
  REPORT_WINDOW_MS,
  resetReportWindowsForTest,
} from '@kilocode/web-shared/lib/ai-gateway/report-window';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  markStsTransportLoadFailure,
  stsSecretReadFailureReason,
} from '@kilocode/web-shared/lib/sts-secret-read-failure';
import type * as StsSecretReadFailure from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { SessionCheckUnavailableError } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  BROWSER_SESSION_SIGNER_RETRY_AFTER_SECONDS,
  createBrowserSessionSigner,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-signer';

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

function logged(): Record<string, unknown> {
  const [line] = warn.mock.calls[warn.mock.calls.length - 1];
  return JSON.parse(String(line)) as Record<string, unknown>;
}

function loggedText(): string {
  return warn.mock.calls.map(([line]) => String(line)).join('\n');
}

/** The installed read of this process, selected from STS, restored by the returned function. */
function installSelectedRead(read: () => Promise<string>): () => void {
  const prior = globalThis.__kilocodeServerSecretRead;
  installServerSecretRead(Object.assign(() => read(), { fromSts: () => true }));
  return () => {
    globalThis.__kilocodeServerSecretRead = prior;
  };
}

describe('browser-session signer', () => {
  test('answers the signer the read returns and reports nothing', async () => {
    const signer = createBrowserSessionSigner({
      read: async () => 'signer-a',
      now: () => clock,
    });

    await expect(signer()).resolves.toBe('signer-a');
    expect(warn).not.toHaveBeenCalled();
  });

  test('answers an unavailable session with the retry of the read that failed', async () => {
    const signer = createBrowserSessionSigner({
      read: () => Promise.reject(new Error('signer read failed')),
      now: () => clock,
    });

    const failure: unknown = await signer().catch(error => error);
    expect(failure).toBeInstanceOf(SessionCheckUnavailableError);
    expect(failure).toMatchObject({
      retryAfterSeconds: BROWSER_SESSION_SIGNER_RETRY_AFTER_SECONDS,
    });
    expect(logged()).toEqual({
      event: 'browser_session_signer_unavailable',
      route: 'browser_session',
      reason: 'transport',
    });
  });

  test('carries a configured retry instead of the default', async () => {
    const signer = createBrowserSessionSigner({
      read: () => Promise.reject(new Error('signer read failed')),
      retryAfterSeconds: 7,
      now: () => clock,
    });

    const failure: unknown = await signer().catch(error => error);
    expect(failure).toMatchObject({ retryAfterSeconds: 7 });
  });

  test('reports one line per reason per report window', async () => {
    const signer = createBrowserSessionSigner({
      read: async () => Promise.reject(new Error('signer read failed')),
      now: () => clock,
    });

    await expect(signer()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    await expect(signer()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    expect(warn).toHaveBeenCalledTimes(1);

    clock += REPORT_WINDOW_MS;
    await expect(signer()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test('carries no secret and no read text in its diagnostic line', async () => {
    const signer = createBrowserSessionSigner({
      read: async () => Promise.reject(new Error('the bundle named signer-a is unreadable')),
      now: () => clock,
    });

    await expect(signer()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
    expect(loggedText()).not.toContain('signer-a');
    expect(loggedText()).not.toContain('the bundle named');
  });
});

describe('browser-session signer reasons through readNextAuthSecret', () => {
  const cases: [string, () => Promise<string>][] = [
    ['unavailable', () => Promise.reject(new SecretUnavailableError('unavailable'))],
    ['denied', () => Promise.reject(new SecretUnavailableError('denied'))],
    ['missing', async () => '   '],
    [
      'load',
      () => {
        const failure = new Error('The STS secret transport did not load in time');
        markStsTransportLoadFailure(failure);
        return Promise.reject(failure);
      },
    ],
    ['transport', () => Promise.reject(new Error('unclassified read failure'))],
  ];

  test.each(cases)('keeps the %s reason and reports it', async (reason, read) => {
    const restore = installSelectedRead(read);
    const signer = createBrowserSessionSigner({ read: readNextAuthSecret, now: () => clock });
    try {
      await expect(signer()).rejects.toBeInstanceOf(SessionCheckUnavailableError);
      expect(logged()).toEqual({
        event: 'browser_session_signer_unavailable',
        route: 'browser_session',
        reason,
      });
      expect(loggedText()).not.toContain('unclassified read failure');
    } finally {
      restore();
    }
  });

  test('keeps the replacement message of a refused or unclassified read', async () => {
    const restore = installSelectedRead(() => Promise.reject(new SecretUnavailableError('denied')));
    try {
      await expect(readNextAuthSecret()).rejects.toMatchObject({
        name: 'SecretUnavailableError',
        reason: 'denied',
      });
    } finally {
      restore();
    }

    const restorePlain = installSelectedRead(() => Promise.reject(new Error('raw read text')));
    try {
      await expect(readNextAuthSecret()).rejects.toThrow(
        /^The Web token signer is not configured$/
      );
    } finally {
      restorePlain();
    }
  });
});

describe('browser-session signer failure marks', () => {
  test('are shared with another module instance of the reader', async () => {
    let other: typeof StsSecretReadFailure | undefined;
    // Next.js loads the instrumentation and a route as separate module instances.
    await jest.isolateModulesAsync(async () => {
      other = await import('@kilocode/web-shared/lib/sts-secret-read-failure');
    });
    if (other === undefined) throw new Error('Expected an isolated module instance');

    const loaded = new Error('The STS secret transport did not load in time');
    markStsTransportLoadFailure(loaded);
    expect(other.stsSecretReadFailureReason(loaded)).toBe('load');

    const replaced = new Error('The Web token signer is not configured');
    other.markStsSecretReadFailure(replaced, 'config');
    expect(stsSecretReadFailureReason(replaced)).toBe('config');

    // A config error from the other layer's own class instance is classified without instanceof.
    const misconfigured = new other.StsSecretReadConfigError('no STS environment for this build');
    expect(stsSecretReadFailureReason(misconfigured)).toBe('config');
  });
});
