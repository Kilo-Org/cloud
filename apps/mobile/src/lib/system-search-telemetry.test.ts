import { beforeEach, describe, expect, it, vi } from 'vitest';

const telemetryMock = vi.hoisted(() => ({
  captureTelemetry: vi.fn(),
  addTelemetryBreadcrumb: vi.fn(),
}));

vi.mock('@/lib/telemetry/error-sink', () => telemetryMock);

/* eslint-disable import/first */
// vi.mock is hoisted by Vitest before the real import resolves.
import { reportSystemSearchFailure } from './system-search-telemetry';
/* eslint-enable import/first */

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

beforeEach(() => {
  telemetryMock.captureTelemetry.mockReset();
  telemetryMock.addTelemetryBreadcrumb.mockReset();
});

describe('reportSystemSearchFailure', () => {
  it('does not report an iOS index timeout', () => {
    // CoreSpotlight did not call its completion handler within the bound.
    const timeout = codedError(
      'ERR_SYSTEM_SEARCH_TIMEOUT: The system search index did not respond.',
      'ERR_SYSTEM_SEARCH_TIMEOUT'
    );

    reportSystemSearchFailure('clear', timeout);

    expect(telemetryMock.captureTelemetry).not.toHaveBeenCalled();
  });

  it('does not report an Android index timeout wrapped as a rejected call', () => {
    // Expo wraps the AppSearch timeout and keeps the code of its cause.
    const timeout = codedError(
      "Call to function 'KiloSystemSearch.indexedFingerprints' has been rejected.\n→ Caused by: The system search index did not respond.",
      'ERR_SYSTEM_SEARCH_TIMEOUT'
    );

    reportSystemSearchFailure('sync', timeout);

    expect(telemetryMock.captureTelemetry).not.toHaveBeenCalled();
  });

  it('reports any other rejection with the operation tag', () => {
    const failure = codedError(
      "Call to function 'KiloSystemSearch.applyUpdate' has been rejected.\n→ Caused by: The system search index rejected a document.",
      'ERR_CODED'
    );

    reportSystemSearchFailure('sync', failure);

    expect(telemetryMock.captureTelemetry).toHaveBeenCalledExactlyOnceWith({
      error: failure,
      level: 'warning',
      tags: { 'error.subsystem': 'system-search', 'error.operation': 'sync' },
      fingerprint: ['system-search', 'sync'],
    });
  });

  it('reports a rejection that carries no code', () => {
    const failure = new Error('The system search index did not respond.');

    reportSystemSearchFailure('clear', failure);

    expect(telemetryMock.captureTelemetry).toHaveBeenCalledExactlyOnceWith({
      error: failure,
      level: 'warning',
      tags: { 'error.subsystem': 'system-search', 'error.operation': 'clear' },
      fingerprint: ['system-search', 'clear'],
    });
  });

  it.each([
    ['English', '(CSIndexErrorDomain error -1000.)'],
    ['Russian', '(CSIndexErrorDomain, ошибка -1000)'],
    ['Spanish', '(Error de CSIndexErrorDomain -1000)'],
    ['wrapped', 'wrapper'],
  ])('records only a breadcrumb for a localized CoreSpotlight -1000 (%s)', (_label, message) => {
    const failure =
      message === 'wrapper'
        ? new Error('rejected', {
            cause: new Error(
              'The operation couldn’t be completed. (CSIndexErrorDomain error -1000.)'
            ),
          })
        : new Error(`Call has been rejected. ${message}`);

    reportSystemSearchFailure('sync', failure);

    expect(telemetryMock.captureTelemetry).not.toHaveBeenCalled();
    expect(telemetryMock.addTelemetryBreadcrumb).toHaveBeenCalledExactlyOnceWith({
      category: 'system-search',
      level: 'warning',
      message: 'CoreSpotlight index unavailable',
      data: { operation: 'sync' },
    });
  });

  it('still reports another CoreSpotlight code under the stable fingerprint', () => {
    const failure = new Error(
      'The operation couldn’t be completed. (CSIndexErrorDomain error -1003.)'
    );

    reportSystemSearchFailure('sync', failure);

    expect(telemetryMock.addTelemetryBreadcrumb).not.toHaveBeenCalled();
    expect(telemetryMock.captureTelemetry).toHaveBeenCalledExactlyOnceWith({
      error: failure,
      level: 'warning',
      tags: { 'error.subsystem': 'system-search', 'error.operation': 'sync' },
      fingerprint: ['system-search', 'sync'],
    });
  });
});
