import {
  KILO_WEB_CLIENT_ID,
  STS_SECRET_CRUD_APPROVE_SCOPE,
  UTS_ACCOUNT_AUDIENCE,
  UTS_ENDPOINTS,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_RECOVERY_CLEAR_SCOPE,
  tokenKid,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError } from '../../src/db/client';
import type * as DbClient from '../../src/db/client';
import type * as RevokeStore from '../../src/keys/revoke-store';
import type * as Prefetch from '../../src/sso-authority/prefetch';
import type { SsoAuthority } from '../../src/sso-authority/ports';
import type { UtsConfig } from '../../src/env';
import type * as AccountAuth from '../../src/account/bearer';

const withIdentityStore = vi.hoisted(() => vi.fn());
const readStaffSession = vi.hoisted(() => vi.fn());
const browserSessionConnectionById = vi.hoisted(() => vi.fn());
type RealAccountCheck = (typeof AccountAuth)['checkAccountBearer'];
const accountCheck = vi.hoisted(() => vi.fn());
const realAccountCheck = vi.hoisted(() => ({
  fn: undefined as RealAccountCheck | undefined,
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return { ...actual, withIdentityStore };
});
vi.mock('../../src/keys/revoke-store', async importOriginal => {
  const actual = await importOriginal<typeof RevokeStore>();
  return { ...actual, readStaffSession };
});
vi.mock('../../src/sso-authority/prefetch', async importOriginal => {
  const actual = await importOriginal<typeof Prefetch>();
  return { ...actual, browserSessionConnectionById };
});
vi.mock('../../src/account/bearer', async importOriginal => {
  const actual = await importOriginal<typeof AccountAuth>();
  realAccountCheck.fn = actual.checkAccountBearer;
  return { ...actual, checkAccountBearer: accountCheck };
});

import { staffAdmission } from '../../src/operator/staff';
import {
  STAFF_STEP_UP_PURPOSES,
  STAFF_STEP_UP_PURPOSE_METADATA,
  staffStepUpPolicy,
  staffStepUpPurposeForAdminPath,
  staffStepUpPurposeForScope,
} from '../../src/signin/passkey/step-up-purpose';

const ACCOUNT = 'staff-account';
const NOW = Math.floor(Date.now() / 1000);
const RECOVERY_BINDING = {
  action: 'recovery_clear' as const,
  subject: 'oauth/quarantined-1',
  operation_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
};

const config: UtsConfig = {
  environment: 'production',
  endpoints: UTS_ENDPOINTS.production,
  jurisdiction: 'eu',
  relyingParty: { rpId: 'app.kilo.ai', origins: ['https://uts.kiloapps.io'] },
  staffAccountIds: new Set([ACCOUNT]),
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

describe('staff admission step-up purpose wiring', () => {
  let kid: string;
  let publicKey: Awaited<ReturnType<typeof generateKeyPair>>['publicKey'];
  let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

  beforeAll(async () => {
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    publicKey = pair.publicKey;
    privateKey = pair.privateKey;
    const jwk = await exportJWK(publicKey);
    kid = tokenKid(0, await calculateJwkThumbprint(jwk, 'sha256'));
  });

  async function accessToken(
    scope: string,
    sid: string,
    decisionBinding?:
      | { action: 'revoke_kid'; kid: string }
      | { action: 'recovery_clear'; subject: string; operation_id: string }
  ): Promise<string> {
    return await new SignJWT({
      iss: config.endpoints.issuer,
      aud: UTS_ACCOUNT_AUDIENCE,
      sub: ACCOUNT,
      client_id: KILO_WEB_CLIENT_ID,
      iat: NOW,
      exp: NOW + 600,
      jti: crypto.randomUUID(),
      sid,
      scope,
      env: config.environment,
      ...(decisionBinding === undefined ? {} : { decision_binding: decisionBinding }),
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
      .sign(privateKey);
  }

  const keys = async (requested: string) => {
    if (requested !== kid) return { status: 'unknown' as const };
    const jwk = await exportJWK(publicKey);
    return {
      status: 'found' as const,
      key: {
        kty: 'OKP' as const,
        crv: 'Ed25519' as const,
        x: jwk.x!,
        kid,
        alg: 'EdDSA' as const,
        use: 'sig' as const,
      },
    };
  };

  const context = { waitUntil: () => undefined };
  const sso = async () => {
    throw new Error('unexpected SSO authority read for a session without a connection');
  };

  beforeEach(() => {
    withIdentityStore.mockReset();
    readStaffSession.mockReset();
    browserSessionConnectionById.mockReset();
    accountCheck.mockReset();
    const realCheck = realAccountCheck.fn;
    if (realCheck === undefined) throw new Error('account auth module was not loaded');
    accountCheck.mockImplementation(realCheck);
    withIdentityStore.mockImplementation(
      async (
        _connectionString: string,
        _context: unknown,
        work: (store: { drizzle: (read: (db: unknown) => unknown) => unknown }) => Promise<unknown>
      ) => await work({ drizzle: read => read({}) })
    );
    browserSessionConnectionById.mockResolvedValue({ connection: null, organization: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function admission(
    scope: string = UTS_RECOVERY_CLEAR_SCOPE,
    ssoImpl: SsoAuthority = sso
  ): Promise<ReturnType<typeof staffAdmission>> {
    return staffAdmission({
      config,
      context,
      connectionString: 'postgres://identity-store-secret',
      keys,
      scope,
      sso: ssoImpl,
    });
  }

  function captureFailureLog() {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    return {
      entries: () => {
        expect(errorSpy).toHaveBeenCalledTimes(1);
        const raw = String(errorSpy.mock.calls[0]?.[0]);
        return { raw, parsed: JSON.parse(raw) as Record<string, unknown> };
      },
    };
  }

  it('enforces step_up_required for revoke-kid and forwards its scope-bound purpose', async () => {
    const sessionId = crypto.randomUUID();
    readStaffSession.mockResolvedValue({ accountId: ACCOUNT, stepUpSatisfied: false });
    const admit = staffAdmission({
      config,
      context,
      connectionString: 'postgres://identity-store',
      keys,
      scope: UTS_KEYS_REVOKE_KID_SCOPE,
      sso,
    });
    const unbound = await accessToken(UTS_KEYS_REVOKE_KID_SCOPE, sessionId);
    await expect(admit(`Bearer ${unbound}`)).resolves.toEqual({ status: 'invalid' });
    expect(readStaffSession).not.toHaveBeenCalled();

    const binding = { action: 'revoke_kid' as const, kid };
    const token = await accessToken(UTS_KEYS_REVOKE_KID_SCOPE, sessionId, binding);

    await expect(admit(`Bearer ${token}`)).resolves.toEqual({ status: 'step_up_required' });
    expect(readStaffSession).toHaveBeenCalledWith(
      expect.anything(),
      sessionId,
      kid,
      null,
      'staff:uts:keys.revoke-kid'
    );

    readStaffSession.mockResolvedValue({ accountId: ACCOUNT, stepUpSatisfied: true });
    await expect(admit(`Bearer ${token}`)).resolves.toEqual({
      status: 'ok',
      accountId: ACCOUNT,
      sessionId,
      decisionBinding: binding,
    });
    expect(readStaffSession).toHaveBeenLastCalledWith(
      expect.anything(),
      sessionId,
      kid,
      null,
      'staff:uts:keys.revoke-kid'
    );
  });

  it('passes null expected purpose and admits a non-step-up staff scope without a step-up', async () => {
    const sessionId = crypto.randomUUID();
    readStaffSession.mockResolvedValue({ accountId: ACCOUNT, stepUpSatisfied: false });
    const admit = staffAdmission({
      config,
      context,
      connectionString: 'postgres://identity-store',
      keys,
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      sso,
    });
    const unbound = await accessToken(UTS_RECOVERY_CLEAR_SCOPE, sessionId);
    await expect(admit(`Bearer ${unbound}`)).resolves.toEqual({ status: 'invalid' });
    expect(readStaffSession).not.toHaveBeenCalled();

    const binding = {
      action: 'recovery_clear' as const,
      subject: 'oauth/quarantined-1',
      operation_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
    };
    const token = await accessToken(UTS_RECOVERY_CLEAR_SCOPE, sessionId, binding);

    await expect(admit(`Bearer ${token}`)).resolves.toEqual({
      status: 'ok',
      accountId: ACCOUNT,
      sessionId,
      decisionBinding: binding,
    });
    expect(readStaffSession).toHaveBeenCalledWith(expect.anything(), sessionId, kid, null, null);
  });

  it('refuses a bound token whose proof was not recorded', async () => {
    const admit = await admission();
    accountCheck.mockResolvedValueOnce({
      status: 'ok',
      caller: {
        accountId: ACCOUNT,
        grantId: crypto.randomUUID(),
        orgId: null,
        kid: tokenKid(0, 'G'.repeat(43)),
      },
      dpop: { jkt: 'A'.repeat(43), jti: 'staff-dpop-proof-0001', iat: NOW },
    });
    const token = await accessToken(UTS_RECOVERY_CLEAR_SCOPE, crypto.randomUUID());
    await expect(admit(`DPoP ${token}`)).resolves.toEqual({ status: 'unavailable' });
    expect(withIdentityStore).not.toHaveBeenCalled();
    expect(readStaffSession).not.toHaveBeenCalled();
  });

  it('keeps step-up policy and purpose metadata aligned with the scope registry', () => {
    for (const purpose of STAFF_STEP_UP_PURPOSES) {
      const metadata = STAFF_STEP_UP_PURPOSE_METADATA[purpose];
      expect(utsScopeEntry(metadata.scope)?.stepUp).toBe(true);
      expect(staffStepUpPurposeForScope(metadata.scope)).toBe(purpose);
      expect(staffStepUpPurposeForAdminPath(metadata.adminPath)).toBe(purpose);
      expect(staffStepUpPurposeForAdminPath(`${metadata.adminPath}/nested`)).toBe(purpose);
      expect(staffStepUpPolicy(metadata.scope)).toEqual({
        required: true,
        expectedPurpose: purpose,
      });
    }
    expect(staffStepUpPolicy(UTS_KEYS_REVOKE_KID_SCOPE)).toEqual({
      required: true,
      expectedPurpose: 'staff:uts:keys.revoke-kid',
    });
    expect(staffStepUpPolicy(UTS_RECOVERY_CLEAR_SCOPE)).toEqual({
      required: false,
      expectedPurpose: null,
    });
    expect(staffStepUpPurposeForScope(UTS_RECOVERY_CLEAR_SCOPE)).toBeNull();
    expect(staffStepUpPolicy(STS_SECRET_CRUD_APPROVE_SCOPE)).toEqual({
      required: true,
      expectedPurpose: null,
    });
  });

  it('logs bounded identity-store failure fields when the store rejects', async () => {
    const log = captureFailureLog();
    withIdentityStore.mockRejectedValue(
      new IdentityStoreError('retryable', {
        sqlState: '08006',
        constraint: undefined,
        table: undefined,
        systemCode: 'ECONNREFUSED',
      })
    );
    const admit = await admission();

    await expect(
      admit(
        `Bearer ${await accessToken(UTS_RECOVERY_CLEAR_SCOPE, crypto.randomUUID(), RECOVERY_BINDING)}`
      )
    ).resolves.toEqual({ status: 'unavailable' });

    const { parsed, raw } = log.entries();
    expect(parsed).toEqual({
      event: 'uts.staff.admission_failed',
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      stage: 'identity_store',
      error: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '08006',
      systemCode: 'ECONNREFUSED',
    });
    expect(raw).not.toContain('identity-store-secret');
  });

  it('logs only the error name for a generic rejection without raw messages', async () => {
    const log = captureFailureLog();
    const sessionId = crypto.randomUUID();
    withIdentityStore.mockRejectedValue(
      new Error(`raw failure postgres://identity-store-secret ${sessionId} ${ACCOUNT}`)
    );
    const admit = await admission();

    await expect(
      admit(`Bearer ${await accessToken(UTS_RECOVERY_CLEAR_SCOPE, sessionId, RECOVERY_BINDING)}`)
    ).resolves.toEqual({ status: 'unavailable' });

    const { parsed, raw } = log.entries();
    expect(parsed).toEqual({
      event: 'uts.staff.admission_failed',
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      stage: 'identity_store',
      error: 'Error',
    });
    expect(raw).not.toContain('raw failure');
    expect(raw).not.toContain('identity-store-secret');
    expect(raw).not.toContain(sessionId);
    expect(raw).not.toContain(ACCOUNT);
  });

  it('logs unknown for a non-Error rejection without raw values', async () => {
    const log = captureFailureLog();
    withIdentityStore.mockRejectedValue('raw rejection postgres://identity-store-secret');
    const admit = await admission();

    await expect(
      admit(
        `Bearer ${await accessToken(UTS_RECOVERY_CLEAR_SCOPE, crypto.randomUUID(), RECOVERY_BINDING)}`
      )
    ).resolves.toEqual({ status: 'unavailable' });

    const { parsed, raw } = log.entries();
    expect(parsed).toEqual({
      event: 'uts.staff.admission_failed',
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      stage: 'identity_store',
      error: 'unknown',
    });
    expect(raw).not.toContain('raw rejection');
    expect(raw).not.toContain('identity-store-secret');
  });

  it('attributes SSO authority lookup exceptions without leaking connection identifiers', async () => {
    const log = captureFailureLog();
    browserSessionConnectionById.mockResolvedValue({
      connection: 'workos-connection-secret',
      organization: 'workos-organization-secret',
    });
    const admit = await admission(UTS_RECOVERY_CLEAR_SCOPE, async () => {
      throw new Error('raw sso failure workos-connection-secret workos-organization-secret');
    });

    await expect(
      admit(
        `Bearer ${await accessToken(UTS_RECOVERY_CLEAR_SCOPE, crypto.randomUUID(), RECOVERY_BINDING)}`
      )
    ).resolves.toEqual({ status: 'unavailable' });

    const { parsed, raw } = log.entries();
    expect(parsed).toEqual({
      event: 'uts.staff.admission_failed',
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      stage: 'sso_authority',
      error: 'Error',
    });
    expect(raw).not.toContain('raw sso failure');
    expect(raw).not.toContain('workos-connection-secret');
    expect(raw).not.toContain('workos-organization-secret');
    expect(raw).not.toContain('identity-store-secret');
  });

  it('logs unavailable SSO authority with the staff-session stage and still reads the session', async () => {
    const log = captureFailureLog();
    const sessionId = crypto.randomUUID();
    browserSessionConnectionById.mockResolvedValue({
      connection: 'workos-connection-secret',
      organization: 'workos-organization-secret',
    });
    const admit = await admission(UTS_RECOVERY_CLEAR_SCOPE, async () => ({ outcome: 'retry' }));

    // A revoked/missing staff session still resolves invalid while SSO authority is unavailable.
    readStaffSession.mockResolvedValueOnce(null);
    await expect(
      admit(`Bearer ${await accessToken(UTS_RECOVERY_CLEAR_SCOPE, sessionId, RECOVERY_BINDING)}`)
    ).resolves.toEqual({ status: 'invalid' });
    expect(readStaffSession).toHaveBeenCalledTimes(1);

    readStaffSession.mockRejectedValueOnce(
      new IdentityStoreError('retryable', {
        sqlState: '40001',
        constraint: undefined,
        table: undefined,
        systemCode: undefined,
      })
    );
    await expect(
      admit(`Bearer ${await accessToken(UTS_RECOVERY_CLEAR_SCOPE, sessionId, RECOVERY_BINDING)}`)
    ).resolves.toEqual({ status: 'unavailable' });

    const { parsed, raw } = log.entries();
    expect(parsed).toEqual({
      event: 'uts.staff.admission_failed',
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      stage: 'staff_session',
      ssoUnavailable: true,
      error: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(raw).not.toContain(sessionId);
    expect(raw).not.toContain(ACCOUNT);
    expect(raw).not.toContain('workos-connection-secret');
    expect(raw).not.toContain('identity-store-secret');
  });

  it('attributes permanent staff-session read failures with bounded SQL fields', async () => {
    const log = captureFailureLog();
    readStaffSession.mockRejectedValue(
      new IdentityStoreError('permanent', {
        sqlState: '42P01',
        constraint: 'browser_sessions_pkey',
        table: 'browser_sessions',
        systemCode: undefined,
      })
    );
    const admit = await admission();

    await expect(
      admit(
        `Bearer ${await accessToken(UTS_RECOVERY_CLEAR_SCOPE, crypto.randomUUID(), RECOVERY_BINDING)}`
      )
    ).resolves.toEqual({ status: 'unavailable' });

    const { parsed, raw } = log.entries();
    expect(parsed).toEqual({
      event: 'uts.staff.admission_failed',
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      stage: 'staff_session',
      error: 'IdentityStoreError',
      failure: 'permanent',
      sqlState: '42P01',
      constraint: 'browser_sessions_pkey',
      table: 'browser_sessions',
    });
    expect(raw).not.toContain('identity-store-secret');
  });
});
