import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { BrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import {
  browserSessionCheckOutcome,
  logBrowserSessionCheck,
  type BrowserSessionCheckOutcome,
} from './browser-session-check-log';
import { BROWSER_SESSION_CHECK_HEADER, STREAM_TICKET_REAUTH_CHECK } from './browser-session-check';

const SESSION_URL = 'http://localhost/api/auth/uts/session';

function markedRequest(reason = STREAM_TICKET_REAUTH_CHECK, signal?: AbortSignal) {
  return new Request(SESSION_URL, {
    headers: { [BROWSER_SESSION_CHECK_HEADER]: reason },
    ...(signal === undefined ? {} : { signal }),
  });
}

describe('browserSessionCheckOutcome', () => {
  it.each<[BrowserSessionState, BrowserSessionCheckOutcome]>([
    [
      { status: 'signed_in', family: 'uts', expires: '2026-12-06T00:00:00.000Z', isNewUser: false },
      'signed_in',
    ],
    [{ status: 'signed_out' }, 'signed_out'],
    [{ status: 'signed_out', retirement: 'none' }, 'ended'],
    [{ status: 'refused', httpStatus: 403 }, 'refused'],
    [{ status: 'unavailable', retryAfterSeconds: null }, 'unavailable'],
  ])('reports %o as %s', (state, outcome) => {
    expect(browserSessionCheckOutcome(state)).toBe(outcome);
  });
});

describe('logBrowserSessionCheck', () => {
  let warn: jest.SpiedFunction<typeof console.warn>;

  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it('writes one stable line for a marked check', () => {
    logBrowserSessionCheck(markedRequest(), 'unavailable');

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'browser_session_check',
        reason: STREAM_TICKET_REAUTH_CHECK,
        outcome: 'unavailable',
      })
    );
  });

  it('writes nothing for an unmarked check', () => {
    logBrowserSessionCheck(new Request(SESSION_URL), 'unavailable');

    expect(warn).not.toHaveBeenCalled();
  });

  it('writes nothing for an unknown reason', () => {
    logBrowserSessionCheck(markedRequest('not_a_reason'), 'unavailable');

    expect(warn).not.toHaveBeenCalled();
  });

  it('excludes a check the client canceled', () => {
    const controller = new AbortController();
    const request = markedRequest(STREAM_TICKET_REAUTH_CHECK, controller.signal);
    controller.abort();

    logBrowserSessionCheck(request, 'unavailable');

    expect(warn).not.toHaveBeenCalled();
  });
});
