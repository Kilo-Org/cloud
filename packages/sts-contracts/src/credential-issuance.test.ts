import { describe, expect, it } from 'vitest';
import type { AuditEvent } from './audit';
import {
  CREDENTIAL_ISSUANCE_TYPE,
  WebCredentialIssuanceLabelsSchema,
  credentialIssuanceActivityId,
  credentialIssuanceReceiptSchema,
  credentialIssuanceSource,
  utsCredentialIssuanceLabelsSchema,
  utsCredentialIssuanceReceipt,
  utsCredentialIssuanceReceiptSchema,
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

const isKnownScope = (scope: string) => scope === 'kilo-gateway:inference';

function utsLabels(overrides: Record<string, unknown>) {
  return utsCredentialIssuanceLabelsSchema(isKnownScope).parse({
    producer: 'uts',
    route: 'oauth_token',
    version: '11111111-0022-4033-8044-555555555555',
    family: 'uts',
    kind: 'access',
    flow: 'authorization_code',
    change: 'created',
    retry: 'initial',
    scope: 'kilo-gateway:inference',
    ...overrides,
  });
}

const utsReceipt = (value: unknown): AuditEvent =>
  utsCredentialIssuanceReceipt({
    environment: 'development',
    labels: value,
    time: '2026-12-01T00:00:00.000Z',
    id: '11111111-1111-4111-8111-111111111111',
    isKnownScope,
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

describe('UTS credential issuance receipts', () => {
  it('maps creation and validity extension to the canonical activity ids for both producers', () => {
    expect(credentialIssuanceActivityId('created')).toBe(1);
    expect(credentialIssuanceActivityId('validity_extended')).toBe(3);
    expect(credentialIssuanceSource('development')).toBe('kilo:credential-issuance:development');

    const webCreated = receipt(labels({}));
    const webExtended = receipt(
      labels({ route: 'native_refresh', flow: 'refresh_token', change: 'validity_extended' })
    );
    const utsCreated = utsReceipt(utsLabels({}));
    const utsExtended = utsReceipt(
      utsLabels({
        flow: 'refresh_token',
        change: 'validity_extended',
        retry: undefined,
      })
    );
    const utsRefresh = utsReceipt(
      utsLabels({
        flow: 'refresh_token',
        kind: 'refresh',
        change: 'created',
        retry: undefined,
        scope: undefined,
      })
    );

    expect(webCreated.data.activityId).toBe(1);
    expect(webExtended.data.activityId).toBe(3);
    expect(utsCreated.data.activityId).toBe(1);
    expect(utsExtended.data.activityId).toBe(3);
    expect(utsRefresh.data.activityId).toBe(1);
    expect(utsCreated).toMatchObject({
      source: 'kilo:credential-issuance:development',
      type: CREDENTIAL_ISSUANCE_TYPE,
      data: {
        classUid: 6003,
        outcome: 'success',
        actor: { kind: 'system', id: 'uts' },
      },
    });
  });

  it('keeps route, flow, scope and retry invariants in the shared UTS schema', () => {
    const schema = utsCredentialIssuanceLabelsSchema(isKnownScope);
    const base = {
      producer: 'uts',
      route: 'oauth_token',
      version: '11111111-0022-4033-8044-555555555555',
      family: 'uts',
      kind: 'access',
      flow: 'authorization_code',
      change: 'created',
      retry: 'initial',
      scope: 'kilo-gateway:inference',
    };
    expect(schema.safeParse(base).success).toBe(true);
    expect(
      schema.safeParse({
        ...base,
        flow: 'device_code',
        route: 'device_token',
        retry: undefined,
      }).success
    ).toBe(true);
    expect(schema.safeParse({ ...base, route: 'device_token' }).success).toBe(false);
    expect(schema.safeParse({ ...base, scope: 'uts:invented' }).success).toBe(false);
    expect(schema.safeParse({ ...base, scope: undefined }).success).toBe(false);
    expect(schema.safeParse({ ...base, retry: undefined }).success).toBe(false);
    expect(schema.safeParse({ ...base, kind: 'refresh' }).success).toBe(false);
    expect(
      schema.safeParse({
        ...base,
        flow: 'refresh_token',
        change: 'created',
        scope: 'kilo-gateway:inference',
      }).success
    ).toBe(false);
    expect(
      schema.safeParse({ ...base, kind: 'refresh', scope: undefined, extra: 'label' }).success
    ).toBe(false);
  });

  it('validates both producers through the shared receipt schema', () => {
    const schema = credentialIssuanceReceiptSchema({ isKnownScope });
    const web = receipt(labels({}));
    const uts = utsReceipt(utsLabels({}));
    const utsSchema = utsCredentialIssuanceReceiptSchema({ isKnownScope });
    const developmentSchema = credentialIssuanceReceiptSchema({
      isKnownScope,
      environment: 'development',
    });
    const wrongSource = { ...uts, source: credentialIssuanceSource('production') };
    expect(schema.safeParse(web).success).toBe(true);
    expect(schema.safeParse(uts).success).toBe(true);
    expect(utsSchema.safeParse(uts).success).toBe(true);
    expect(developmentSchema.safeParse(uts).success).toBe(true);
    expect(developmentSchema.safeParse(wrongSource).success).toBe(false);
    expect(
      schema.safeParse({
        ...uts,
        data: { ...uts.data, actor: { kind: 'system', id: 'web' } },
      }).success
    ).toBe(false);
    expect(
      schema.safeParse({
        ...uts,
        data: { ...uts.data, activityId: 3 },
      }).success
    ).toBe(false);
  });
});
