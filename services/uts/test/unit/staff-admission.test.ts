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
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClient from '../../src/db/client';
import type * as RevokeStore from '../../src/keys/revoke-store';
import type * as Prefetch from '../../src/sso-authority/prefetch';
import type { UtsConfig } from '../../src/env';

const withIdentityStore = vi.hoisted(() => vi.fn());
const readStaffSession = vi.hoisted(() => vi.fn());
const browserSessionConnectionById = vi.hoisted(() => vi.fn());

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
    withIdentityStore.mockImplementation(
      async (
        _connectionString: string,
        _context: unknown,
        work: (store: { drizzle: (read: (db: unknown) => unknown) => unknown }) => Promise<unknown>
      ) => await work({ drizzle: read => read({}) })
    );
    browserSessionConnectionById.mockResolvedValue({ connection: null, organization: null });
  });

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
});
