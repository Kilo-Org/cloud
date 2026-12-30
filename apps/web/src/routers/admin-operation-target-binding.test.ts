const mockMint = jest.fn();
const mockSecretCrud = jest.fn();

jest.mock('@/lib/internal-read-proxy/client', () => ({
  ...jest.requireActual('@/lib/internal-read-proxy/client'),
  mintInternalReadProxyToken: (...args: unknown[]) => mockMint(...args),
}));

jest.mock('@/lib/admin-secrets/sts-secret-crud-client', () => ({
  ...jest.requireActual('@/lib/admin-secrets/sts-secret-crud-client'),
  callStsSecretCrud: (...args: unknown[]) => mockSecretCrud(...args),
}));

import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { passkey_credentials, session_step_up_proofs } from '@kilocode/db/schema';
import type {
  PrivilegedActionClass,
  PrivilegedTarget,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import { derivedTargetForAdminProcedure } from '@kilocode/web-shared/lib/admin/privileged-inventory';
import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createSessionCallerForUser } from '@/routers/test-utils';
import { withAdminStepUpEnabled } from '@/tests/helpers/admin-network.helper';

beforeEach(() => {
  mockMint.mockReset();
  mockSecretCrud.mockReset();
});

/** One operation proof for exactly this procedure and target, as the step-up dialog mints it. */
async function proofFor(params: {
  operatorId: string;
  sessionId: string;
  actionClass: PrivilegedActionClass;
  route: string;
  target: PrivilegedTarget;
}): Promise<string> {
  const [credential] = await db
    .insert(passkey_credentials)
    .values({
      kilo_user_id: params.operatorId,
      credential_id: `target-binding-${crypto.randomUUID()}`,
      public_key: 'unused',
    })
    .returning({ id: passkey_credentials.id });
  if (!credential) throw new Error('Passkey credential insert returned no row');
  const now = new Date();
  const [proof] = await db
    .insert(session_step_up_proofs)
    .values({
      kilo_user_id: params.operatorId,
      session_id_hash: hashWebSessionId(params.sessionId),
      method: 'webauthn_uv',
      passkey_credential_id: credential.id,
      purpose: 'operation',
      action_binding_hash: hashStepUpBinding(params.actionClass, {
        surface: 'trpc',
        route: params.route,
        method: 'mutation',
        target: params.target,
      }),
      verified_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 5 * 60_000).toISOString(),
    })
    .returning({ id: session_step_up_proofs.id });
  if (!proof) throw new Error('Proof insert returned no row');
  return proof.id;
}

async function consumedAt(proofId: string) {
  const [row] = await db
    .select({ consumedAt: session_step_up_proofs.consumed_at })
    .from(session_step_up_proofs)
    .where(eq(session_step_up_proofs.id, proofId));
  return row?.consumedAt ?? null;
}

describe.each([
  'codingPlans.adminReplaceInventoryCredential',
  'codingPlans.adminReplaceRevocationCredential',
] as const)('%s operation proof', route => {
  it('refuses a proof minted for another inventory key without spending it', async () => {
    await withAdminStepUpEnabled(async () => {
      const sessionId = crypto.randomUUID();
      const operator = await insertTestUser({ is_admin: true });
      const caller = await createSessionCallerForUser(operator.id, { webSessionId: sessionId });
      const confirmedKey = crypto.randomUUID();
      const otherKey = crypto.randomUUID();
      const proofId = await proofFor({
        operatorId: operator.id,
        sessionId,
        actionClass: 'sensitive_write',
        route,
        target: { kind: 'none', id: confirmedKey },
      });
      const replace =
        route === 'codingPlans.adminReplaceInventoryCredential'
          ? caller.codingPlans.adminReplaceInventoryCredential
          : caller.codingPlans.adminReplaceRevocationCredential;

      await expect(
        replace({ inventoryKeyId: otherKey, apiKey: 'sk-replacement' })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ code: 'MFA_REQUIRED' }),
      });
      expect(await consumedAt(proofId)).toBeNull();

      // The confirmed key passes the guard and spends the proof; the resolver then answers for
      // a key that does not exist.
      const confirmed = await replace({
        inventoryKeyId: confirmedKey,
        apiKey: 'sk-replacement',
      }).catch((error: unknown) => error);
      expect(confirmed instanceof TRPCError && confirmed.code === 'FORBIDDEN').toBe(false);
      expect(await consumedAt(proofId)).not.toBeNull();
    });
  });
});

describe('admin.readProxy.mintToken operation proof', () => {
  it('refuses a proof minted for another service or bucket set without minting', async () => {
    await withAdminStepUpEnabled(async () => {
      const sessionId = crypto.randomUUID();
      const operator = await insertTestUser({
        is_admin: true,
        can_use_internal_read_proxy: true,
      });
      const caller = await createSessionCallerForUser(operator.id, { webSessionId: sessionId });
      const proofId = await proofFor({
        operatorId: operator.id,
        sessionId,
        actionClass: 'worker_admin',
        route: 'admin.readProxy.mintToken',
        target: { kind: 'service', id: 'r2:cloud-agent-runtime;ttl=7d' },
      });

      for (const input of [
        { service: 'db' as const, name: 'debug', ttlDays: 7 as const },
        {
          service: 'r2' as const,
          name: 'debug',
          ttlDays: 30 as const,
          allowedBuckets: ['cloud-agent-runtime' as const],
        },
        {
          service: 'r2' as const,
          name: 'debug',
          ttlDays: 7 as const,
          allowedBuckets: ['cloud-agent-runtime' as const, 'kilocode-sessions' as const],
        },
        {
          service: 'r2' as const,
          name: 'debug',
          ttlDays: 7 as const,
          allowedGrants: [{ bucket: 'cloud-agent-runtime' as const, prefixes: ['releases/'] }],
        },
      ]) {
        await expect(caller.admin.readProxy.mintToken(input)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          cause: expect.objectContaining({ code: 'MFA_REQUIRED' }),
        });
      }
      expect(await consumedAt(proofId)).toBeNull();
      expect(mockMint).not.toHaveBeenCalled();
    });
  });

  it('refuses a proof minted for a 1-day token when the request asks for 30 days', async () => {
    await withAdminStepUpEnabled(async () => {
      const sessionId = crypto.randomUUID();
      const operator = await insertTestUser({
        is_admin: true,
        can_use_internal_read_proxy: true,
      });
      const caller = await createSessionCallerForUser(operator.id, { webSessionId: sessionId });
      const proofId = await proofFor({
        operatorId: operator.id,
        sessionId,
        actionClass: 'worker_admin',
        route: 'admin.readProxy.mintToken',
        target: { kind: 'service', id: 'db;ttl=1d' },
      });

      await expect(
        caller.admin.readProxy.mintToken({ service: 'db', name: 'debug', ttlDays: 30 })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ code: 'MFA_REQUIRED' }),
      });
      expect(await consumedAt(proofId)).toBeNull();
      expect(mockMint).not.toHaveBeenCalled();

      // The lifetime the proof confirmed passes the guard and spends it.
      mockMint.mockRejectedValueOnce(new Error('mint stub'));
      const confirmed = await caller.admin.readProxy
        .mintToken({ service: 'db', name: 'debug', ttlDays: 1 })
        .catch((error: unknown) => error);
      expect(confirmed instanceof TRPCError && confirmed.code === 'FORBIDDEN').toBe(false);
      expect(await consumedAt(proofId)).not.toBeNull();
    });
  });

  it('binds allowedGrants buckets and prefixes into the operation proof', async () => {
    await withAdminStepUpEnabled(async () => {
      const sessionId = crypto.randomUUID();
      const operator = await insertTestUser({
        is_admin: true,
        can_use_internal_read_proxy: true,
      });
      const caller = await createSessionCallerForUser(operator.id, { webSessionId: sessionId });
      const derived = derivedTargetForAdminProcedure('admin.readProxy.mintToken');
      const confirmedGrants = [
        { bucket: 'kilocode-sessions' as const, prefixes: ['sessions/org-1/', 'sessions/shared/'] },
        { bucket: 'cloud-agent-runtime' as const, prefixes: ['releases/'] },
      ];
      const confirmedInput = {
        service: 'r2' as const,
        name: 'debug',
        ttlDays: 7 as const,
        allowedGrants: confirmedGrants,
      };
      const targetId = derived?.id(confirmedInput);
      if (!targetId) throw new Error('expected a derived target id for an R2 grant scope');
      expect(targetId.length).toBeLessThanOrEqual(200);
      expect(
        derived?.id({
          ...confirmedInput,
          allowedGrants: [...confirmedGrants].reverse().map(grant => ({
            ...grant,
            prefixes: [...grant.prefixes].reverse(),
          })),
        })
      ).toBe(targetId);
      expect(
        derived?.id({
          ...confirmedInput,
          allowedGrants: [
            { bucket: 'kilocode-sessions', prefixes: ['sessions/org-2/'] },
            { bucket: 'cloud-agent-runtime', prefixes: ['releases/'] },
          ],
        })
      ).not.toBe(targetId);
      expect(
        derived?.id({
          ...confirmedInput,
          allowedBuckets: ['cloud-agent-runtime'],
        })
      ).toBeNull();
      expect(
        derived?.id({
          ...confirmedInput,
          service: 'db',
        })
      ).toBeNull();

      const proofId = await proofFor({
        operatorId: operator.id,
        sessionId,
        actionClass: 'worker_admin',
        route: 'admin.readProxy.mintToken',
        target: { kind: 'service', id: targetId },
      });
      await expect(
        caller.admin.readProxy.mintToken({
          ...confirmedInput,
          allowedGrants: [
            { bucket: 'kilocode-sessions', prefixes: ['sessions/org-2/'] },
            { bucket: 'cloud-agent-runtime', prefixes: ['releases/'] },
          ],
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ code: 'MFA_REQUIRED' }),
      });
      expect(await consumedAt(proofId)).toBeNull();
      expect(mockMint).not.toHaveBeenCalled();

      mockMint.mockRejectedValueOnce(new Error('mint stub'));
      const confirmed = await caller.admin.readProxy
        .mintToken(confirmedInput)
        .catch((error: unknown) => error);
      expect(confirmed instanceof TRPCError && confirmed.code === 'FORBIDDEN').toBe(false);
      expect(await consumedAt(proofId)).not.toBeNull();
    });
  });
});

describe('worker_admin fallback operation proofs', () => {
  it('binds admin.secrets.devWrite to the exact payload digest and rejects unbound or altered payloads', async () => {
    await withAdminStepUpEnabled(async () => {
      const sessionId = crypto.randomUUID();
      const operator = await insertTestUser({ is_admin: true });
      const caller = await createSessionCallerForUser(operator.id, { webSessionId: sessionId });
      const confirmedInput = {
        folder: '/workloads/web',
        key: 'CONFIRMED_KEY',
        operation: 'update' as const,
        value: 'confirmed-secret-value',
      };
      const confirmedId =
        derivedTargetForAdminProcedure('admin.secrets.devWrite')?.id(confirmedInput);
      expect(confirmedId).not.toBeNull();
      expect(confirmedId).not.toContain(confirmedInput.value);

      const unboundProofId = await proofFor({
        operatorId: operator.id,
        sessionId,
        actionClass: 'worker_admin',
        route: 'admin.secrets.devWrite',
        target: { kind: 'service', id: null },
      });
      await expect(caller.admin.secrets.devWrite(confirmedInput)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ code: 'MFA_REQUIRED' }),
      });
      expect(await consumedAt(unboundProofId)).toBeNull();

      const boundProofId = await proofFor({
        operatorId: operator.id,
        sessionId,
        actionClass: 'worker_admin',
        route: 'admin.secrets.devWrite',
        target: { kind: 'none', id: confirmedId ?? null },
      });
      for (const altered of [
        { ...confirmedInput, value: 'tampered-secret-value' },
        { ...confirmedInput, key: 'OTHER_KEY' },
      ]) {
        await expect(caller.admin.secrets.devWrite(altered)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          cause: expect.objectContaining({ code: 'MFA_REQUIRED' }),
        });
      }
      expect(await consumedAt(boundProofId)).toBeNull();
      expect(mockSecretCrud).not.toHaveBeenCalled();

      mockSecretCrud.mockResolvedValueOnce({ status: 'ok', version: 2 });
      await expect(caller.admin.secrets.devWrite(confirmedInput)).resolves.toEqual({ version: 2 });
      expect(await consumedAt(boundProofId)).not.toBeNull();
      expect(mockSecretCrud).toHaveBeenCalledTimes(1);
    });
  });

  it('binds admin.secrets.devDelete to the exact payload digest', async () => {
    await withAdminStepUpEnabled(async () => {
      const sessionId = crypto.randomUUID();
      const operator = await insertTestUser({ is_admin: true });
      const caller = await createSessionCallerForUser(operator.id, { webSessionId: sessionId });
      const confirmedInput = { folder: '/workloads/web', key: 'CONFIRMED_KEY' };
      const confirmedId =
        derivedTargetForAdminProcedure('admin.secrets.devDelete')?.id(confirmedInput);
      expect(confirmedId).not.toBeNull();

      const proofId = await proofFor({
        operatorId: operator.id,
        sessionId,
        actionClass: 'worker_admin',
        route: 'admin.secrets.devDelete',
        target: { kind: 'none', id: confirmedId ?? null },
      });

      await expect(
        caller.admin.secrets.devDelete({ folder: '/workloads/web', key: 'OTHER_KEY' })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ code: 'MFA_REQUIRED' }),
      });
      expect(await consumedAt(proofId)).toBeNull();
      expect(mockSecretCrud).not.toHaveBeenCalled();

      mockSecretCrud.mockResolvedValueOnce({ status: 'ok' });
      await expect(caller.admin.secrets.devDelete(confirmedInput)).resolves.toEqual({ ok: true });
      expect(await consumedAt(proofId)).not.toBeNull();
      expect(mockSecretCrud).toHaveBeenCalledTimes(1);
    });
  });
});
