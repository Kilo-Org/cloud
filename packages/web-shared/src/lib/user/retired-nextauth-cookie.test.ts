import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  REPORT_WINDOW_MS,
  resetReportWindowsForTest,
} from '@kilocode/web-shared/lib/ai-gateway/report-window';
import {
  reportRetiredNextAuthCookieIgnored,
  resetRetiredNextAuthCookieReportForTest,
} from '@kilocode/web-shared/lib/user/retired-nextauth-cookie';

let warn: jest.SpiedFunction<typeof console.warn>;
let clock: number;

beforeEach(() => {
  resetReportWindowsForTest();
  resetRetiredNextAuthCookieReportForTest();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  clock = 1_000_000;
});

afterEach(() => {
  warn.mockRestore();
});

function logged(): unknown[] {
  return warn.mock.calls.map(([line]) => JSON.parse(String(line)));
}

/** Distinct keys hold distinct requests; one key holds every read of one request. */
function request(): object {
  return {};
}

describe('retired NextAuth cookie report', () => {
  test('reports one line per report window and counts the requests it held back', () => {
    reportRetiredNextAuthCookieIgnored(request(), clock);
    reportRetiredNextAuthCookieIgnored(request(), clock);
    reportRetiredNextAuthCookieIgnored(request(), clock);
    expect(logged()).toEqual([{ event: 'retired_nextauth_cookie_ignored', count: 1 }]);

    clock += REPORT_WINDOW_MS - 1;
    reportRetiredNextAuthCookieIgnored(request(), clock);
    expect(warn).toHaveBeenCalledTimes(1);

    clock += 1;
    reportRetiredNextAuthCookieIgnored(request(), clock);
    expect(logged()).toEqual([
      { event: 'retired_nextauth_cookie_ignored', count: 1 },
      { event: 'retired_nextauth_cookie_ignored', count: 4 },
    ]);
  });

  test('counts one request once, however many times it reads the session', () => {
    const oneRequest = request();

    reportRetiredNextAuthCookieIgnored(oneRequest, clock);
    reportRetiredNextAuthCookieIgnored(oneRequest, clock);
    expect(logged()).toEqual([{ event: 'retired_nextauth_cookie_ignored', count: 1 }]);

    clock += REPORT_WINDOW_MS;
    reportRetiredNextAuthCookieIgnored(oneRequest, clock);
    expect(warn).toHaveBeenCalledTimes(1);

    reportRetiredNextAuthCookieIgnored(request(), clock);
    expect(logged()).toEqual([
      { event: 'retired_nextauth_cookie_ignored', count: 1 },
      { event: 'retired_nextauth_cookie_ignored', count: 1 },
    ]);
  });
});
