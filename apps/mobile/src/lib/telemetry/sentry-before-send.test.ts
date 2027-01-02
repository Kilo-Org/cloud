import { describe, expect, it } from 'vitest';

import { ProtectedDataUnavailableError } from '@/lib/protected-data';

import { E2eInjectedFaultError } from './e2e-fault';
import { beforeSendScrubbedEvent } from './sentry-before-send';

describe('beforeSendScrubbedEvent', () => {
  it('drops a harness-injected E2E fault instead of filing a product issue', () => {
    const error = new E2eInjectedFaultError(
      'E2E secure-store fault window is open: read of gateway-transcription-model rejected'
    );
    const event = { exception: { values: [{ type: 'Error', value: error.message }] } };

    expect(beforeSendScrubbedEvent(event, { originalException: error })).toBeNull();
  });

  it('drops the fault even when the error reached the hint as a plain error carrying the marker', () => {
    const error = Object.assign(new Error('read rejected'), { name: 'E2eInjectedFaultError' });

    expect(beforeSendScrubbedEvent({ event_id: 'abc' }, { originalException: error })).toBeNull();
  });

  it('drops a keychain call skipped on a locked device', () => {
    const error = new ProtectedDataUnavailableError();

    expect(beforeSendScrubbedEvent({ event_id: 'abc' }, { originalException: error })).toBeNull();
  });

  it('keeps a real error and still scrubs it', () => {
    const error = new Error('keychain unavailable');
    const event = {
      request: { url: 'https://api.example.com/trpc/getUser?input=%7B%22id%22%3A%221%22%7D' },
      extra: { token: 'Bearer abcdefghijklmnopqrstuvwxyz012345' },
    };

    const result = beforeSendScrubbedEvent(event, { originalException: error });

    expect(result).not.toBeNull();
    expect(result?.request.url).toBe('https://api.example.com/trpc/getUser');
    expect(result?.extra.token).toBe('[redacted]');
  });

  it('keeps and scrubs the event when no hint is supplied', () => {
    const event = { request: { url: 'https://api.example.com/page?q=1' } };

    const result = beforeSendScrubbedEvent(event);

    expect(result?.request.url).toBe('https://api.example.com/page');
  });

  describe('App Attest diagnostic', () => {
    /**
     * What the SDK hands `beforeSend` for the App Attest message once it has
     * applied the scope: the app's identity, global tags, breadcrumbs, the
     * network reporter's context and the token POST's own request data.
     */
    function sdkPreparedEvent() {
      return {
        event_id: 'event-1',
        timestamp: 1_700_000_000,
        platform: 'javascript',
        level: 'error',
        release: '1.0.16 (823)',
        dist: '823',
        environment: 'production',
        sdk: { name: 'sentry.javascript.react-native', version: '8.34.0' },
        message: 'App Attest failure',
        tags: {
          'app_attest.step': 'attestKey',
          'app_attest.error_domain': 'DCErrorDomain',
          'app_attest.error_code': 4,
          'app.auth_state': 'signed_in',
          'app.telemetry_mode': 'mandatory',
        },
        user: { id: 'user-1', email: 'person@example.com', ip_address: '203.0.113.9' },
        request: {
          url: 'https://api.kilo.ai/api/auth/native/token',
          headers: { authorization: 'Bearer token-value' },
          data: { admission: { challenge: 'challenge-value', keyId: 'key-value' } },
        },
        breadcrumbs: [{ category: 'http', message: 'POST admission-challenge' }],
        contexts: {
          device: { model: 'iPhone16,1', name: 'iPhone' },
          app: { app_version: '1.0.16', build: '823' },
        },
        extra: { keyId: 'key-value' },
        exception: { values: [{ type: 'Error', value: 'Server unavailable' }] },
      };
    }

    it('projects the SDK-prepared event to its allowlisted fields', () => {
      const result = beforeSendScrubbedEvent(sdkPreparedEvent());

      expect(result).toEqual({
        event_id: 'event-1',
        timestamp: 1_700_000_000,
        platform: 'javascript',
        level: 'error',
        release: '1.0.16 (823)',
        dist: '823',
        environment: 'production',
        sdk: { name: 'sentry.javascript.react-native', version: '8.34.0' },
        message: 'App Attest failure',
        tags: {
          'app_attest.step': 'attestKey',
          'app_attest.error_domain': 'DCErrorDomain',
          'app_attest.error_code': 4,
        },
      });
    });

    it('cannot forward SDK context, identity, breadcrumbs or request data', () => {
      const result = beforeSendScrubbedEvent(sdkPreparedEvent());
      const text = JSON.stringify(result);

      for (const forbidden of [
        'person@example.com',
        'user-1',
        '203.0.113.9',
        'token-value',
        'challenge-value',
        'key-value',
        'iPhone16,1',
        'admission-challenge',
        'signed_in',
        'Server unavailable',
      ]) {
        expect(text).not.toContain(forbidden);
      }
    });

    it('drops the event when its tags are not a producer shape', () => {
      const event = {
        message: 'App Attest failure',
        tags: { 'app_attest.step': 'generateKey', 'app_attest.error_domain': 'DCErrorDomain' },
      };

      expect(beforeSendScrubbedEvent(event)).toBeNull();
    });

    it('projects by the fixed message, not by its tag set', () => {
      // The scope adds tags of its own. A tag-set discriminator would miss the
      // diagnostic here and let the general scrub keep `user` and `contexts`.
      const event = {
        ...sdkPreparedEvent(),
        tags: { 'app_attest.step': 'attestKey', 'app.auth_state': 'signed_in' },
      };

      const result = beforeSendScrubbedEvent(event);

      expect(result).not.toBeNull();
      expect(result).not.toHaveProperty('user');
      expect(result).not.toHaveProperty('contexts');
      expect(result?.tags).toEqual({ 'app_attest.step': 'attestKey' });
    });

    it('leaves an unrelated error event on the ordinary scrub path', () => {
      const event = {
        message: 'Something else',
        tags: { 'app_attest.step': 'generateKey' },
        extra: { token: 'Bearer abcdefghijklmnopqrstuvwxyz012345' },
      };

      const result = beforeSendScrubbedEvent(event);

      expect(result?.extra.token).toBe('[redacted]');
    });
  });

  it('scrubs native breadcrumbs that the SDK merged into the event', () => {
    const fakeSignature = 'fake-signed-query-0000';
    const event = {
      exception: { values: [{ type: 'Error', value: 'native request failed' }] },
      breadcrumbs: [
        {
          type: 'http',
          category: 'http',
          data: {
            url: `https://api.kilo.ai/api/export?sig=${fakeSignature}`,
            method: 'GET',
            status_code: 200,
            'http.query': `sig=${fakeSignature}`,
            'http.fragment': fakeSignature,
          },
        },
        { category: 'console', message: `retry with ${fakeSignature}` },
      ],
    };

    const result = beforeSendScrubbedEvent(event);

    expect(result?.breadcrumbs).toHaveLength(1);
    expect(result?.breadcrumbs[0]?.data).not.toHaveProperty('http.query');
    expect(result?.breadcrumbs[0]?.data).not.toHaveProperty('http.fragment');
    expect(JSON.stringify(result)).not.toContain(fakeSignature);
  });

  describe('roster refresh storm', () => {
    /**
     * What the SDK hands `beforeSend` for the storm message once it has applied
     * the scope: the app's identity, global tags, breadcrumbs, the device
     * contexts and the network reporter's request data.
     */
    function sdkPreparedEvent() {
      return {
        event_id: 'event-2',
        timestamp: 1_700_000_001,
        platform: 'javascript',
        level: 'warning',
        release: '1.0.16 (823)',
        dist: '823',
        environment: 'production',
        sdk: { name: 'sentry.javascript.react-native', version: '8.34.0' },
        message: 'Active sessions refresh storm',
        fingerprint: ['active-sessions-refresh-storm'],
        tags: {
          'app.auth_state': 'signed_in',
          'app.telemetry_mode': 'mandatory',
        },
        user: { id: 'user-1', email: 'person@example.com', ip_address: '203.0.113.9' },
        request: {
          url: 'https://api.kilo.ai/api/trpc/activeSessions.list',
          headers: { authorization: 'Bearer token-value' },
        },
        breadcrumbs: [{ category: 'http', message: 'POST activeSessions.list' }],
        contexts: {
          device: { model: 'iPhone16,1', name: 'iPhone' },
          app: { app_version: '1.0.16', build: '823' },
        },
        extra: {
          triggers: 150,
          coalesced: 149,
          replacements: 1,
          'app.telemetry_mode': 'mandatory',
          reasons: {
            enrichment: 0,
            'cli-connected': 30,
            'cli-disconnected': 30,
            reconnect: 30,
            manual: 30,
            foreground: 30,
            reconcile: 0,
          },
        },
      };
    }

    it('projects the SDK-prepared event to its allowlisted fields', () => {
      const result = beforeSendScrubbedEvent(sdkPreparedEvent());

      expect(result).toEqual({
        event_id: 'event-2',
        timestamp: 1_700_000_001,
        platform: 'javascript',
        level: 'warning',
        release: '1.0.16 (823)',
        dist: '823',
        environment: 'production',
        sdk: { name: 'sentry.javascript.react-native', version: '8.34.0' },
        message: 'Active sessions refresh storm',
        fingerprint: ['active-sessions-refresh-storm'],
        extra: {
          triggers: 150,
          coalesced: 149,
          replacements: 1,
          reasons: {
            enrichment: 0,
            'cli-connected': 30,
            'cli-disconnected': 30,
            reconnect: 30,
            manual: 30,
            foreground: 30,
            reconcile: 0,
          },
        },
      });
    });

    it('cannot forward scope identity, tags, contexts, breadcrumbs or request data', () => {
      const result = beforeSendScrubbedEvent(sdkPreparedEvent());
      const text = JSON.stringify(result);

      for (const forbidden of [
        'person@example.com',
        'user-1',
        '203.0.113.9',
        'token-value',
        'iPhone16,1',
        'activeSessions.list',
        'signed_in',
        'mandatory',
      ]) {
        expect(text).not.toContain(forbidden);
      }
    });

    it('drops the event when its counts are not a producer shape', () => {
      const event = {
        message: 'Active sessions refresh storm',
        extra: { triggers: 150, coalesced: 149, replacements: 1, reasons: { foreground: 150 } },
      };

      expect(beforeSendScrubbedEvent(event)).toBeNull();
    });
  });

  describe('Play Integrity diagnostic', () => {
    it('projects allowlisted fields, strips scope data, and drops malformed tag shapes', () => {
      const projected = beforeSendScrubbedEvent({
        event_id: 'event-3',
        level: 'error',
        message: 'Play Integrity failure',
        tags: {
          'play_integrity.step': 'prepareProvider',
          'play_integrity.error_domain': 'expo_app_integrity',
          'play_integrity.error_code': 'ERR_APP_INTEGRITY_PLAY_SERVICES_NOT_FOUND',
          'app.auth_state': 'signed_out',
        },
        user: { id: 'user-1', email: 'person@example.com' },
        request: { url: 'https://uts.kiloapps.io/token', data: { attestation: 'integrity-token' } },
        breadcrumbs: [{ category: 'http', message: 'POST /signin/native/challenge' }],
        contexts: { device: { model: 'Pixel 7a' } },
        extra: { challenge: 'challenge-value' },
      });

      expect(projected).toEqual({
        event_id: 'event-3',
        level: 'error',
        message: 'Play Integrity failure',
        tags: {
          'play_integrity.step': 'prepareProvider',
          'play_integrity.error_domain': 'expo_app_integrity',
          'play_integrity.error_code': 'ERR_APP_INTEGRITY_PLAY_SERVICES_NOT_FOUND',
        },
      });
      expect(
        beforeSendScrubbedEvent({
          message: 'Play Integrity failure',
          tags: {
            'play_integrity.step': 'prepareProvider',
            'play_integrity.error_domain': 'expo_app_integrity',
            'play_integrity.error_code': 'UNRECOGNIZED_CODE',
          },
        })
      ).toBeNull();
    });
  });
});
