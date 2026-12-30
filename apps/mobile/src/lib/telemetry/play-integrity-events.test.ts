import { afterEach, describe, expect, it } from 'vitest';

import {
  isPlayIntegrityUnavailableError,
  projectPlayIntegrityFailureEvent,
  recordPlayIntegrityRecoveryBreadcrumb,
  reportPlayIntegrityFailure,
} from '@/lib/telemetry/play-integrity-events';
import {
  setBreadcrumbSink,
  setTelemetrySink,
  type TelemetryBreadcrumb,
  type TelemetryEvent,
} from '@/lib/telemetry/error-sink';

afterEach(() => {
  setTelemetrySink(null);
  setBreadcrumbSink(null);
});

function installSinks() {
  const events: TelemetryEvent[] = [];
  const breadcrumbs: TelemetryBreadcrumb[] = [];
  setTelemetrySink(event => {
    events.push(event);
  });
  setBreadcrumbSink(breadcrumb => {
    breadcrumbs.push(breadcrumb);
  });
  return { events, breadcrumbs };
}

function integrityError(code: string): Error {
  return Object.assign(new Error(`[ExpoAppIntegrity]: ${code}`), { code });
}

function eventAt(events: TelemetryEvent[], index: number): TelemetryEvent {
  const event = events[index];
  if (event === undefined) {
    throw new Error(`expected an event at index ${index}`);
  }
  return event;
}

function project(event: TelemetryEvent) {
  return projectPlayIntegrityFailureEvent({
    event_id: 'event-1',
    level: event.level,
    message: event.message,
    tags: event.tags,
  });
}

describe('reportPlayIntegrityFailure levels', () => {
  it('files transient network, Google server, rate-limit, and cancelled failures at warning level', () => {
    const { events } = installSinks();

    reportPlayIntegrityFailure(
      'prepareProvider',
      integrityError('ERR_APP_INTEGRITY_GOOGLE_SERVER_UNAVAILABLE')
    );
    reportPlayIntegrityFailure(
      'requestIntegrityCheck',
      integrityError('ERR_APP_INTEGRITY_NETWORK_ERROR')
    );
    reportPlayIntegrityFailure(
      'requestIntegrityCheck',
      integrityError('ERR_APP_INTEGRITY_CLIENT_TRANSIENT_ERROR')
    );
    reportPlayIntegrityFailure(
      'requestIntegrityCheck',
      integrityError('ERR_APP_INTEGRITY_TOO_MANY_REQUESTS')
    );
    reportPlayIntegrityFailure('prepareProvider', integrityError('ERR_APP_INTEGRITY_CANCELLED'));

    expect(events.map(event => event.level)).toEqual([
      'warning',
      'warning',
      'warning',
      'warning',
      'warning',
    ]);
    expect(project(eventAt(events, 0))).toEqual({
      event_id: 'event-1',
      level: 'warning',
      message: 'Play Integrity failure',
      tags: {
        'play_integrity.step': 'prepareProvider',
        'play_integrity.error_domain': 'expo_app_integrity',
        'play_integrity.error_code': 'ERR_APP_INTEGRITY_GOOGLE_SERVER_UNAVAILABLE',
      },
    });
  });

  it('keeps missing Play Services, missing Play Store, unrecovered provider, and uncoded failures at error level', () => {
    const { events } = installSinks();

    reportPlayIntegrityFailure(
      'prepareProvider',
      integrityError('ERR_APP_INTEGRITY_PLAY_SERVICES_NOT_FOUND')
    );
    reportPlayIntegrityFailure(
      'prepareProvider',
      integrityError('ERR_APP_INTEGRITY_PLAY_STORE_NOT_FOUND')
    );
    reportPlayIntegrityFailure(
      'requestIntegrityCheck',
      integrityError('ERR_APP_INTEGRITY_PROVIDER_INVALID')
    );
    reportPlayIntegrityFailure('requestIntegrityCheck', new TypeError('Unexpected rejection'));
    reportPlayIntegrityFailure('requestIntegrityCheck', integrityError('ERR_ARBITRARY_SECRET'));

    expect(events.map(event => event.level)).toEqual(['error', 'error', 'error', 'error', 'error']);
    expect(events.map(event => event.tags)).toEqual([
      {
        'play_integrity.step': 'prepareProvider',
        'play_integrity.error_domain': 'expo_app_integrity',
        'play_integrity.error_code': 'ERR_APP_INTEGRITY_PLAY_SERVICES_NOT_FOUND',
      },
      {
        'play_integrity.step': 'prepareProvider',
        'play_integrity.error_domain': 'expo_app_integrity',
        'play_integrity.error_code': 'ERR_APP_INTEGRITY_PLAY_STORE_NOT_FOUND',
      },
      {
        'play_integrity.step': 'requestIntegrityCheck',
        'play_integrity.error_domain': 'expo_app_integrity',
        'play_integrity.error_code': 'ERR_APP_INTEGRITY_PROVIDER_INVALID',
      },
      { 'play_integrity.step': 'requestIntegrityCheck' },
      { 'play_integrity.step': 'requestIntegrityCheck' },
    ]);
    for (let index = 0; index < events.length; index += 1) {
      expect(project(eventAt(events, index))).not.toBeNull();
    }
  });
});

describe('recordPlayIntegrityRecoveryBreadcrumb', () => {
  it('records a warning breadcrumb with only the step and closed-set code', () => {
    const { events, breadcrumbs } = installSinks();

    recordPlayIntegrityRecoveryBreadcrumb(
      'requestIntegrityCheck',
      integrityError('ERR_APP_INTEGRITY_PROVIDER_INVALID')
    );

    expect(events).toEqual([]);
    expect(breadcrumbs).toEqual([
      {
        category: 'auth',
        message: 'Play Integrity provider retry',
        level: 'warning',
        data: {
          'play_integrity.step': 'requestIntegrityCheck',
          'play_integrity.error_domain': 'expo_app_integrity',
          'play_integrity.error_code': 'ERR_APP_INTEGRITY_PROVIDER_INVALID',
        },
      },
    ]);
  });
});

describe('projectPlayIntegrityFailureEvent', () => {
  it('drops events with mismatched message, unknown step, or unpaired domain/code tags', () => {
    expect(
      projectPlayIntegrityFailureEvent({
        message: 'Other failure',
        tags: { 'play_integrity.step': 'prepareProvider' },
      })
    ).toBeNull();
    expect(
      projectPlayIntegrityFailureEvent({
        message: 'Play Integrity failure',
        tags: { 'play_integrity.step': 'unknownStep' },
      })
    ).toBeNull();
    expect(
      projectPlayIntegrityFailureEvent({
        message: 'Play Integrity failure',
        tags: {
          'play_integrity.step': 'prepareProvider',
          'play_integrity.error_domain': 'expo_app_integrity',
        },
      })
    ).toBeNull();
    expect(
      projectPlayIntegrityFailureEvent({
        message: 'Play Integrity failure',
        tags: {
          'play_integrity.step': 'prepareProvider',
          'play_integrity.error_domain': 'other_domain',
          'play_integrity.error_code': 'ERR_APP_INTEGRITY_UNKNOWN',
        },
      })
    ).toBeNull();
  });
});

describe('isPlayIntegrityUnavailableError', () => {
  it('classifies permanent Play Integrity runtime unavailability separately from transient errors', () => {
    expect(
      isPlayIntegrityUnavailableError(integrityError('ERR_APP_INTEGRITY_PLAY_SERVICES_NOT_FOUND'))
    ).toBe(true);
    expect(
      isPlayIntegrityUnavailableError(integrityError('ERR_APP_INTEGRITY_PLAY_STORE_NOT_FOUND'))
    ).toBe(true);
    expect(
      isPlayIntegrityUnavailableError(integrityError('ERR_APP_INTEGRITY_API_NOT_AVAILABLE'))
    ).toBe(true);
    expect(
      isPlayIntegrityUnavailableError(integrityError('ERR_APP_INTEGRITY_CANNOT_BIND_SERVICE'))
    ).toBe(false);
    expect(
      isPlayIntegrityUnavailableError(integrityError('ERR_APP_INTEGRITY_PLAY_SERVICES_OUTDATED'))
    ).toBe(false);
    expect(
      isPlayIntegrityUnavailableError(integrityError('ERR_APP_INTEGRITY_PLAY_STORE_OUTDATED'))
    ).toBe(false);
    expect(isPlayIntegrityUnavailableError(integrityError('ERR_APP_INTEGRITY_NETWORK_ERROR'))).toBe(
      false
    );
    expect(
      isPlayIntegrityUnavailableError(integrityError('ERR_APP_INTEGRITY_GOOGLE_SERVER_UNAVAILABLE'))
    ).toBe(false);
    expect(
      isPlayIntegrityUnavailableError(integrityError('ERR_APP_INTEGRITY_TOO_MANY_REQUESTS'))
    ).toBe(false);
    expect(
      isPlayIntegrityUnavailableError(integrityError('ERR_APP_INTEGRITY_CLIENT_TRANSIENT_ERROR'))
    ).toBe(false);
    expect(isPlayIntegrityUnavailableError(integrityError('ERR_APP_INTEGRITY_CANCELLED'))).toBe(
      false
    );
    expect(isPlayIntegrityUnavailableError(new Error('unknown'))).toBe(false);
  });
});
