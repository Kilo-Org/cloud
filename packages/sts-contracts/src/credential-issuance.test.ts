import { describe, expect, it } from 'vitest';
import type { AuditEvent } from './audit';
import {
  CREDENTIAL_ISSUANCE_TYPE,
  WebCredentialIssuanceLabelsSchema,
  webCredentialIssuanceReceipt,
} from './credential-issuance';

const VERSION = 'dpl_0123456789abcdefGHIJKLMNOP';

function labels(overrides: Record<string, unknown>) {
  return WebCredentialIssuanceLabelsSchema.parse({
    producer: 'web',
    route: 'device_auth_token',
    version: VERSION,
    family: 'legacy',
    kind: 'access',
    flow: 'device_code',
    change: 'created',
    ...overrides,
  });
}

const receipt = (value: unknown): AuditEvent =>
  webCredentialIssuanceReceipt({
    environment: 'development',
    labels: value,
    time: '2026-12-01T00:00:00.000Z',
    id: '00000000-0000-4000-8000-000000000000',
  });

describe('Web credential issuance labels', () => {
  it('accepts every C4.5/C4.6 combination with a matching activity', () => {
    const deviceAccess = receipt(labels({}));
    const deviceRefresh = receipt(labels({ kind: 'refresh' }));
    const nativeSignIn = receipt(
      labels({ route: 'native_token', flow: 'native_sign_in', kind: 'refresh' })
    );
    const legacyPoll = receipt(labels({ route: 'device_auth_codes', flow: 'device_code' }));
    const nativeExchange = receipt(labels({ route: 'native_exchange', flow: 'native_exchange' }));
    const refreshedAccess = receipt(
      labels({ route: 'native_refresh', flow: 'refresh_token', change: 'validity_extended' })
    );
    const refreshedRefresh = receipt(
      labels({ route: 'native_refresh', flow: 'refresh_token', kind: 'refresh' })
    );
    const session = receipt(
      labels({
        route: 'uts_bff_browser',
        family: 'uts',
        kind: 'browser_session',
        flow: 'sign_in',
      })
    );

    for (const event of [
      deviceAccess,
      deviceRefresh,
      legacyPoll,
      nativeSignIn,
      nativeExchange,
      refreshedAccess,
      refreshedRefresh,
      session,
    ]) {
      expect(event.type).toBe(CREDENTIAL_ISSUANCE_TYPE);
      expect(event.data.actor).toEqual({ kind: 'system', id: 'web' });
      expect(event.source).toBe('kilo:credential-issuance:development');
    }
    expect(deviceAccess.data.activityId).toBe(1);
    expect(legacyPoll.data.attributes).toMatchObject({
      route: 'device_auth_codes',
      kind: 'access',
      flow: 'device_code',
      change: 'created',
    });
    expect(refreshedAccess.data.activityId).toBe(3);
    expect(refreshedAccess.data.attributes.change).toBe('validity_extended');
  });

  it('refuses a label that disagrees with its route, flow or change', () => {
    expect(() => receipt(labels({ route: 'native_refresh', flow: 'refresh_token' }))).toThrow();
    expect(() =>
      receipt(
        labels({
          route: 'native_refresh',
          flow: 'refresh_token',
          kind: 'refresh',
          change: 'validity_extended',
        })
      )
    ).toThrow();
    expect(() => receipt(labels({ route: 'native_token', flow: 'device_code' }))).toThrow();
    expect(() => receipt(labels({ route: 'device_auth_codes', kind: 'refresh' }))).toThrow();
    expect(() =>
      receipt(labels({ route: 'device_auth_codes', change: 'validity_extended' }))
    ).toThrow();
    expect(() =>
      receipt(
        labels({
          route: 'nextauth_session',
          family: 'uts',
          kind: 'browser_session',
          flow: 'sign_in',
        })
      )
    ).toThrow();
    expect(() =>
      receipt(
        labels({
          route: 'uts_bff_browser',
          family: 'legacy',
          kind: 'browser_session',
          flow: 'renewal',
        })
      )
    ).toThrow();
    expect(() =>
      receipt(
        labels({
          route: 'nextauth_session',
          kind: 'browser_session',
          flow: 'sign_in',
          change: 'validity_extended',
        })
      )
    ).toThrow();
  });

  it('refuses a receipt that claims another producer or an unsupported version', () => {
    expect(() => receipt({ ...labels({}), producer: 'uts' })).toThrow();
    expect(() => labels({ version: 'local' })).toThrow();
    expect(() => labels({ family: 'uts' })).toThrow();
    expect(() =>
      labels({ route: 'native_exchange', flow: 'native_exchange', family: 'uts' })
    ).toThrow();
  });
});
