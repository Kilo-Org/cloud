import { afterEach, describe, expect, it } from 'vitest';

import {
  projectAppAttestFailureEvent,
  recordAppAttestRecoveryBreadcrumb,
  reportAppAttestFailure,
  reportAppAttestPostFailure,
} from '@/lib/telemetry/app-attest-events';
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
  return projectAppAttestFailureEvent({
    event_id: 'event-1',
    level: event.level,
    message: event.message,
    tags: event.tags,
  });
}

describe('reportAppAttestFailure levels', () => {
  it('files Apple server unavailability at warning level and projects it', () => {
    const { events } = installSinks();

    reportAppAttestFailure('attestKey', integrityError('ERR_APP_INTEGRITY_SERVER_UNAVAILABLE'));

    expect(events).toHaveLength(1);
    expect(events[0]?.level).toBe('warning');
    expect(events[0]?.message).toBe('App Attest failure');
    expect(events[0]?.tags).toEqual({
      'app_attest.step': 'attestKey',
      'app_attest.error_domain': 'DCErrorDomain',
      'app_attest.error_code': 4,
    });
    expect(project(eventAt(events, 0))).toEqual({
      event_id: 'event-1',
      level: 'warning',
      message: 'App Attest failure',
      tags: {
        'app_attest.step': 'attestKey',
        'app_attest.error_domain': 'DCErrorDomain',
        'app_attest.error_code': 4,
      },
    });
  });

  it('keeps an unknown system failure at error level', () => {
    const { events } = installSinks();

    reportAppAttestFailure('generateKey', integrityError('ERR_APP_INTEGRITY_SYSTEM_FAILURE'));

    expect(events.map(event => event.level)).toEqual(['error']);
    expect(events[0]?.tags).toEqual({
      'app_attest.step': 'generateKey',
      'app_attest.error_domain': 'DCErrorDomain',
      'app_attest.error_code': 0,
    });
    const projected = project(eventAt(events, 0));
    expect(projected).not.toBeNull();
    if (projected === null) {
      return;
    }
    expect(projected.level).toBe('error');
  });

  it('keeps unrecovered DeviceCheck and Expo-unknown failures at error level', () => {
    const { events } = installSinks();

    reportAppAttestFailure('generateAssertion', integrityError('ERR_APP_INTEGRITY_INVALID_INPUT'));
    reportAppAttestFailure('generateAssertion', integrityError('ERR_APP_INTEGRITY_INVALID_KEY'));
    reportAppAttestFailure('generateAssertion', integrityError('ERR_APP_INTEGRITY_UNKNOWN'));
    reportAppAttestFailure('generateAssertion', new TypeError('Network request failed'));

    expect(events.map(event => event.level)).toEqual(['error', 'error', 'error', 'error']);
    expect(events.map(event => event.tags)).toEqual([
      {
        'app_attest.step': 'generateAssertion',
        'app_attest.error_domain': 'DCErrorDomain',
        'app_attest.error_code': 2,
      },
      {
        'app_attest.step': 'generateAssertion',
        'app_attest.error_domain': 'DCErrorDomain',
        'app_attest.error_code': 3,
      },
      {
        'app_attest.step': 'generateAssertion',
        'app_attest.error_domain': 'expo_app_integrity',
        'app_attest.error_code': 'ERR_APP_INTEGRITY_UNKNOWN',
      },
      { 'app_attest.step': 'generateAssertion' },
    ]);
  });
});

describe('reportAppAttestPostFailure levels', () => {
  it('files network and timeout transport failures at warning level and projects them', () => {
    const { events } = installSinks();

    reportAppAttestPostFailure('network');
    reportAppAttestPostFailure('timeout');

    expect(events.map(event => event.level)).toEqual(['warning', 'warning']);
    expect(events.map(event => event.message)).toEqual([
      'App Attest failure',
      'App Attest failure',
    ]);
    expect(events.map(event => event.tags)).toEqual([
      {
        'app_attest.step': 'post',
        'app_attest.error_domain': 'js_transport',
        'app_attest.error_code': 'network',
      },
      {
        'app_attest.step': 'post',
        'app_attest.error_domain': 'js_transport',
        'app_attest.error_code': 'timeout',
      },
    ]);
    expect(project(eventAt(events, 0))).toEqual({
      event_id: 'event-1',
      level: 'warning',
      message: 'App Attest failure',
      tags: {
        'app_attest.step': 'post',
        'app_attest.error_domain': 'js_transport',
        'app_attest.error_code': 'network',
      },
    });
    const projectedTimeout = project(eventAt(events, 1));
    expect(projectedTimeout).not.toBeNull();
    if (projectedTimeout === null) {
      return;
    }
    expect(projectedTimeout.level).toBe('warning');
  });
});

describe('recordAppAttestRecoveryBreadcrumb', () => {
  it('records only the step and the closed-set native error', () => {
    const { events, breadcrumbs } = installSinks();

    recordAppAttestRecoveryBreadcrumb(
      'generateAssertion',
      integrityError('ERR_APP_INTEGRITY_INVALID_INPUT')
    );

    expect(events).toEqual([]);
    expect(breadcrumbs).toEqual([
      {
        category: 'auth',
        message: 'App Attest key recovery',
        level: 'warning',
        data: {
          'app_attest.step': 'generateAssertion',
          'app_attest.error_domain': 'DCErrorDomain',
          'app_attest.error_code': 2,
        },
      },
    ]);
  });
});
