import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import {
  EXPORT_DISPATCH_TARGET_AUDIENCE,
  EXPORT_DISPATCH_TARGET_TTL_SECONDS,
  mintExportDispatchTarget,
  verifyExportDispatchTarget,
} from './export-dispatch-target';

const target = {
  kiloUserId: 'fixture-user',
  utsJti: 'fixture-bearer',
  exportId: 'f6ba5ce5-9061-4f7f-9ec6-76f047573f1c',
  generation: 7,
};
const verification = { ...target, secret: 'synthetic-dispatch-key', nowSeconds: 1_800_000_000 };

function signTarget(audience: string, lifetime: number) {
  return new SignJWT(target)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setAudience(audience)
    .setIssuedAt(verification.nowSeconds)
    .setExpirationTime(verification.nowSeconds + lifetime)
    .sign(new TextEncoder().encode(verification.secret));
}

describe('export dispatch target', () => {
  it('verifies a minted target only for its exact user, export and generation until expiry', async () => {
    const token = await mintExportDispatchTarget(verification);
    const exp = verification.nowSeconds + EXPORT_DISPATCH_TARGET_TTL_SECONDS;
    const input = { ...verification, token, nowSeconds: exp - 1 };

    await expect(verifyExportDispatchTarget(input)).resolves.toBe(true);
    for (const mismatch of [
      { kiloUserId: 'different-fixture-user' },
      { utsJti: 'different-fixture-bearer' },
      { exportId: '3f5f42d0-92e2-4c1e-a9a3-6b7e2adf1b77' },
      { generation: target.generation + 1 },
      { nowSeconds: exp },
    ]) {
      await expect(verifyExportDispatchTarget({ ...input, ...mismatch })).resolves.toBe(false);
    }
  });

  it('dual-verifies: accepts dedicated-signed and legacy-signed, refuses wrong-secret tokens', async () => {
    const dedicated = 'synthetic-dedicated-dispatch-key';
    const dual = { ...verification, secret: dedicated, fallbackSecret: verification.secret };
    const dedicatedToken = await mintExportDispatchTarget({
      ...target,
      secret: dedicated,
      nowSeconds: verification.nowSeconds,
    });
    const legacyToken = await mintExportDispatchTarget(verification);
    const wrongToken = await mintExportDispatchTarget({
      ...target,
      secret: 'wrong-key',
      nowSeconds: verification.nowSeconds,
    });

    await expect(verifyExportDispatchTarget({ ...dual, token: dedicatedToken })).resolves.toBe(
      true
    );
    await expect(verifyExportDispatchTarget({ ...dual, token: legacyToken })).resolves.toBe(true);
    await expect(verifyExportDispatchTarget({ ...dual, token: wrongToken })).resolves.toBe(false);
    // Without a fallback, the dedicated secret alone refuses the legacy token.
    await expect(
      verifyExportDispatchTarget({ ...verification, secret: dedicated, token: legacyToken })
    ).resolves.toBe(false);
  });

  it('rejects a correctly signed token for another audience', async () => {
    const token = await signTarget('user-data-export', EXPORT_DISPATCH_TARGET_TTL_SECONDS);
    await expect(verifyExportDispatchTarget({ ...verification, token })).resolves.toBe(false);
  });

  it('rejects a token with a lifetime longer than the cap', async () => {
    const token = await signTarget(
      EXPORT_DISPATCH_TARGET_AUDIENCE,
      EXPORT_DISPATCH_TARGET_TTL_SECONDS + 1
    );
    await expect(verifyExportDispatchTarget({ ...verification, token })).resolves.toBe(false);
  });

  it.each([
    [30, true],
    [31, false],
  ])('handles an issued-at time %i seconds ahead of the verifier', async (skew, accepted) => {
    const token = await mintExportDispatchTarget({
      ...verification,
      nowSeconds: verification.nowSeconds + skew,
    });
    await expect(verifyExportDispatchTarget({ ...verification, token })).resolves.toBe(accepted);
  });
});
