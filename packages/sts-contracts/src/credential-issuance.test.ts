import { describe, expect, it } from 'vitest';
import type { AuditEvent } from './audit';
import {
  CREDENTIAL_ISSUANCE_TYPE,
  WebCredentialIssuanceLabelsSchema,
  isCredentialIssuanceReceipt,
  utsCredentialIssuanceLabelsSchema,
  utsCredentialIssuanceReceipt,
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

const UTS_SCOPE = 'kilo-gateway:inference';
const isValidUtsScope = (scope: string): boolean => scope === UTS_SCOPE;

function utsLabels(overrides: Record<string, unknown> = {}) {
  return Object.fromEntries(
    Object.entries({
      producer: 'uts',
      route: 'oauth_token',
      version: '11111111-0022-4033-8044-555555555555',
      family: 'uts',
      kind: 'access',
      flow: 'authorization_code',
      change: 'created',
      scope: UTS_SCOPE,
      retry: 'initial',
      ...overrides,
    }).filter(([, value]) => value !== undefined)
  );
}

function utsReceipt(value: unknown): AuditEvent {
  return utsCredentialIssuanceReceipt({
    environment: 'development',
    labels: value,
    time: '2026-12-01T00:00:00.000Z',
    id: '00000000-0000-4000-8000-000000000001',
    isValidUtsScope,
  });
}

describe('UTS credential issuance receipts', () => {
  it('constructs and validates receipts with the injected scope predicate', () => {
    const created = utsReceipt(utsLabels());
    expect(created.source).toBe('kilo:credential-issuance:development');
    expect(created.data.actor).toEqual({ kind: 'system', id: 'uts' });
    expect(created.data.activityId).toBe(1);

    const refreshed = utsReceipt(
      utsLabels({
        kind: 'refresh',
        flow: 'refresh_token',
        change: 'created',
        scope: undefined,
        retry: undefined,
      })
    );
    expect(refreshed.data.activityId).toBe(1);

    const extended = utsReceipt(
      utsLabels({
        flow: 'refresh_token',
        change: 'validity_extended',
        retry: undefined,
      })
    );
    expect(extended.data.activityId).toBe(3);

    const device = utsReceipt(
      utsLabels({
        route: 'device_token',
        flow: 'device_code',
        retry: undefined,
      })
    );
    expect(device.data.activityId).toBe(1);

    expect(isCredentialIssuanceReceipt(extended, 'uts', isValidUtsScope)).toBe(true);
    expect(isCredentialIssuanceReceipt(extended, 'web', isValidUtsScope)).toBe(false);
    const wrongActor: AuditEvent = {
      ...created,
      data: { ...created.data, actor: { kind: 'system', id: 'web' } },
    };
    expect(isCredentialIssuanceReceipt(wrongActor, 'uts', isValidUtsScope)).toBe(false);
    const wrongActivity: AuditEvent = {
      ...created,
      data: { ...created.data, activityId: 3 },
    };
    expect(isCredentialIssuanceReceipt(wrongActivity, 'uts', isValidUtsScope)).toBe(false);
  });

  it('refuses UTS receipts that violate scope, route, retry, or change rules', () => {
    expect(() => utsReceipt(utsLabels({ scope: 'uts:invented' }))).toThrow();
    expect(() => utsReceipt(utsLabels({ scope: undefined }))).toThrow();
    expect(() =>
      utsReceipt(
        utsLabels({
          kind: 'refresh',
          flow: 'refresh_token',
          change: 'created',
          retry: undefined,
        })
      )
    ).toThrow();
    expect(() => utsReceipt(utsLabels({ retry: undefined }))).toThrow();
    expect(() =>
      utsReceipt(utsLabels({ flow: 'refresh_token', change: 'validity_extended' }))
    ).toThrow();
    expect(() =>
      utsReceipt(utsLabels({ route: 'device_token', flow: 'authorization_code', retry: 'initial' }))
    ).toThrow();
    expect(() => utsReceipt(utsLabels({ kind: 'refresh', change: 'validity_extended' }))).toThrow();
  });

  it('requires validity_extended for an access refresh-token receipt with retry omitted', () => {
    const withoutRetry = utsLabels({ flow: 'refresh_token', retry: undefined });
    expect(withoutRetry).not.toHaveProperty('retry');
    expect(utsReceipt({ ...withoutRetry, change: 'validity_extended' }).data.activityId).toBe(3);
    expect(() => utsReceipt({ ...withoutRetry, change: 'created' })).toThrow();
  });

  it('accepts an explicitly undefined retry and omits it from the built receipt', () => {
    const labels = {
      ...utsLabels({ flow: 'refresh_token', change: 'validity_extended', retry: undefined }),
      retry: undefined,
    };
    expect(labels).toHaveProperty('retry', undefined);
    expect(utsCredentialIssuanceLabelsSchema(isValidUtsScope).safeParse(labels).success).toBe(true);
    const receipt = utsReceipt(labels);
    expect(receipt.data.attributes).not.toHaveProperty('retry');
    expect(isCredentialIssuanceReceipt(receipt, 'uts', isValidUtsScope)).toBe(true);
  });
});
