import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { rootRouter } from '@/routers/root-router';
import {
  ALLOWED_ADMIN_ADDRESS,
  withAdminStepUpEnabled,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';
import {
  kilocode_users,
  passkey_credentials,
  session_step_up_proofs,
  uts_account_import_outbox,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
  type User,
} from '@kilocode/db/schema';
import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { utsCredentialRecoveryOperator } from '@kilocode/web-shared/lib/uts-bff/credential-recovery-operator';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { mintOperatorBrowserToken } from '@/lib/admin/operator-browser-token';
import { UTS_RECOVERY_OPERATION_CONFLICT_MESSAGE } from '@/lib/admin/uts-recovery-messages';
import { clearUtsAccountRecoveryInWeb } from '@kilocode/web-shared/lib/uts-bff/credential-recovery-clear';

jest.mock('@/lib/admin/operator-browser-token', () => ({
  mintOperatorBrowserToken: jest.fn(),
  utsRefusalCode: (httpStatus: number) => {
    switch (httpStatus) {
      case 400:
        return 'BAD_REQUEST' as const;
      case 401:
        return 'UNAUTHORIZED' as const;
      case 403:
        return 'FORBIDDEN' as const;
      case 404:
        return 'NOT_FOUND' as const;
      default:
        return 'CONFLICT' as const;
    }
  },
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/credential-recovery-operator', () => ({
  utsCredentialRecoveryOperator: { clearCredentialRecovery: jest.fn() },
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/credential-recovery-clear', () => ({
  clearUtsAccountRecoveryInWeb: jest.fn(),
}));

const clearCredentialRecovery = jest.mocked(utsCredentialRecoveryOperator.clearCredentialRecovery);
const mint = jest.mocked(mintOperatorBrowserToken);
const repairMirror = jest.mocked(clearUtsAccountRecoveryInWeb);

const fixtureIds: string[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  mint.mockResolvedValue('staff-token');
  repairMirror.mockResolvedValue(42);
  clearCredentialRecovery.mockResolvedValue({
    outcome: 'cleared',
    answer: { subject: 'unused', replayed: false },
  });
});

afterEach(async () => {
  const ids = fixtureIds.splice(0);
  if (ids.length === 0) return;
  for (const id of ids) {
    await db.delete(uts_web_authority_intents).where(eq(uts_web_authority_intents.subject, id));
    await db.delete(uts_web_authority_outbox).where(eq(uts_web_authority_outbox.subject, id));
    await db.delete(uts_web_authority_versions).where(eq(uts_web_authority_versions.subject, id));
    await db.delete(uts_account_import_outbox).where(eq(uts_account_import_outbox.user_id, id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, id));
  }
});

async function superadminCaller(sessionId: string, user: User) {
  return createCallerFactory(rootRouter)({
    user,
    credential: 'session',
    authViaToken: false,
    webSessionId: sessionId,
    webSessionPepper: user.web_session_pepper,
    headersList: new Headers({
      ...ALLOWED_ADMIN_ADDRESS,
      cookie: 'kilo-web-binding=x',
      'sec-fetch-site': 'same-origin',
    }),
    ip: ALLOWED_ADMIN_ADDRESS['x-vercel-forwarded-for'],
  });
}

/** One operation proof bound to this route and this account, as the step-up dialog mints it. */
async function insertStepUpProof(operatorId: string, sessionId: string, userId: string) {
  const [credential] = await db
    .insert(passkey_credentials)
    .values({
      kilo_user_id: operatorId,
      credential_id: `recovery-clear-${randomUUID()}`,
      public_key: 'unused',
    })
    .returning({ id: passkey_credentials.id });
  if (!credential) throw new Error('Passkey credential insert returned no row');
  const now = new Date();
  await db.insert(session_step_up_proofs).values({
    kilo_user_id: operatorId,
    session_id_hash: hashWebSessionId(sessionId),
    method: 'webauthn_uv',
    passkey_credential_id: credential.id,
    purpose: 'operation',
    action_binding_hash: hashStepUpBinding('sensitive_write', {
      surface: 'trpc',
      route: 'admin.utsRecovery.clear',
      method: 'mutation',
      target: { kind: 'user', id: userId },
    }),
    verified_at: now.toISOString(),
    expires_at: new Date(now.getTime() + 5 * 60_000).toISOString(),
  });
}

/** A target account the operator can clear, plus a stepped-up superadmin caller. */
async function givenOperatorAndTarget(target: Partial<User> = {}) {
  const subject = await insertTestUser(target);
  fixtureIds.push(subject.id);
  const operator = await insertTestUser({ is_admin: true, is_super_admin: true });
  fixtureIds.push(operator.id);
  const sessionId = crypto.randomUUID();
  await insertStepUpProof(operator.id, sessionId, subject.id);
  const caller = await superadminCaller(sessionId, operator);
  return { subject, caller };
}

const REASON = 'credentials re-proved with staff';
const OPERATION_ID = '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e';

describe('admin.utsRecovery.clear', () => {
  it('refuses an independent Web block before minting or calling UTS', async () => {
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const { subject, caller } = await givenOperatorAndTarget({
          blocked_at: new Date().toISOString(),
          blocked_reason: 'abuse',
        });
        await expect(
          caller.admin.utsRecovery.clear({
            userId: subject.id,
            reason: REASON,
            operationId: OPERATION_ID,
          })
        ).rejects.toMatchObject({
          code: 'PRECONDITION_FAILED',
        });
        expect(mint).not.toHaveBeenCalled();
        expect(clearCredentialRecovery).not.toHaveBeenCalled();
      })
    );
  });

  it('refuses a pending deletion request before calling UTS', async () => {
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const { subject, caller } = await givenOperatorAndTarget({
          account_deletion_requested_at: new Date().toISOString(),
        });
        await expect(
          caller.admin.utsRecovery.clear({
            userId: subject.id,
            reason: REASON,
            operationId: OPERATION_ID,
          })
        ).rejects.toMatchObject({
          code: 'PRECONDITION_FAILED',
        });
        expect(clearCredentialRecovery).not.toHaveBeenCalled();
      })
    );
  });

  it.each([
    ['hold-enrolled', { hold_required: true }],
    ['deleted', { deleted: true }],
    ['mailbox-unconfirmed', { mailbox_unconfirmed: true }],
  ] as const)('refuses a %s mirror before calling UTS', async (_name, columns) => {
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const { subject, caller } = await givenOperatorAndTarget();
        await db.insert(uts_web_authority_versions).values({
          stream: 'user',
          subject: subject.id,
          source_version: 5,
          ...columns,
        });
        await expect(
          caller.admin.utsRecovery.clear({
            userId: subject.id,
            reason: REASON,
            operationId: OPERATION_ID,
          })
        ).rejects.toMatchObject({
          code: 'PRECONDITION_FAILED',
        });
        expect(clearCredentialRecovery).not.toHaveBeenCalled();
      })
    );
  });

  it.each([
    ['reserved', false],
    ['prepared', true],
    ['committed', false],
  ] as const)(
    'refuses a hold-enrolled mirror with a %s intent (recovery_required: %s) before calling UTS',
    async (phase, recoveryRequired) => {
      await withEnforcedAdminNetwork(() =>
        withAdminStepUpEnabled(async () => {
          const { subject, caller } = await givenOperatorAndTarget();
          await db.insert(uts_web_authority_versions).values({
            stream: 'user',
            subject: subject.id,
            source_version: 5,
            hold_required: true,
          });
          await db.insert(uts_web_authority_intents).values({
            subject: subject.id,
            intent_id: randomUUID(),
            phase,
            request: {},
            batch_digest: 'recovery-clear-fixture-digest',
            lease_id: randomUUID(),
            due_at: new Date().toISOString(),
            recovery_required: recoveryRequired,
          });
          await expect(
            caller.admin.utsRecovery.clear({
              userId: subject.id,
              reason: REASON,
              operationId: OPERATION_ID,
            })
          ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
          expect(clearCredentialRecovery).not.toHaveBeenCalled();
        })
      );
    }
  );

  it.each([
    ['dead authority event', 'dead_event'],
    ['credential-recovery import conflict', 'import_conflict'],
  ] as const)(
    'clears a hold-enrolled account with no hold intent when Web holds a %s',
    async (_name, signal) => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
      });
      try {
        await withEnforcedAdminNetwork(() =>
          withAdminStepUpEnabled(async () => {
            const { subject, caller } = await givenOperatorAndTarget();
            await db.insert(uts_web_authority_versions).values({
              stream: 'user',
              subject: subject.id,
              source_version: 41,
              hold_required: true,
            });
            if (signal === 'dead_event') {
              await db.insert(uts_web_authority_outbox).values({
                operation_id: randomUUID(),
                stream: 'user',
                subject: subject.id,
                source_version: 7,
                kind: 'credential-removal',
                body: {},
                dead_reason: 'credential_recovery_required',
              });
            } else {
              await db.insert(uts_account_import_outbox).values({
                subject_key: `recovery-clear-subject-${subject.id}`,
                user_id: subject.id,
                source_version: 7,
                status: 'conflict',
                last_outcome: 'credential_recovery_required',
              });
            }
            await expect(
              caller.admin.utsRecovery.clear({
                userId: subject.id,
                reason: REASON,
                operationId: OPERATION_ID,
              })
            ).resolves.toEqual({
              outcome: 'cleared',
              sourceVersion: 42,
            });
            expect(clearCredentialRecovery).toHaveBeenCalledWith({
              subject: subject.id,
              sourceVersion: 41,
              operationId: OPERATION_ID,
              staffAccessToken: 'staff-token',
            });
          })
        );
      } finally {
        env.restore();
      }
    }
  );

  it('refuses a hold-enrolled account with no hold intent and no Web recovery signal', async () => {
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const { subject, caller } = await givenOperatorAndTarget();
        await db.insert(uts_web_authority_versions).values({
          stream: 'user',
          subject: subject.id,
          source_version: 41,
          hold_required: true,
        });
        await expect(
          caller.admin.utsRecovery.clear({
            userId: subject.id,
            reason: REASON,
            operationId: OPERATION_ID,
          })
        ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
        expect(clearCredentialRecovery).not.toHaveBeenCalled();
      })
    );
  });

  it('clears a hold-enrolled account whose committed recovery-required intent is the repair', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });
    try {
      await withEnforcedAdminNetwork(() =>
        withAdminStepUpEnabled(async () => {
          const { subject, caller } = await givenOperatorAndTarget();
          await db.insert(uts_web_authority_versions).values({
            stream: 'user',
            subject: subject.id,
            source_version: 41,
            hold_required: true,
          });
          await db.insert(uts_web_authority_intents).values({
            subject: subject.id,
            intent_id: randomUUID(),
            phase: 'committed',
            request: {},
            batch_digest: 'recovery-clear-fixture-digest',
            lease_id: randomUUID(),
            due_at: new Date().toISOString(),
            recovery_required: true,
          });
          await expect(
            caller.admin.utsRecovery.clear({
              userId: subject.id,
              reason: REASON,
              operationId: OPERATION_ID,
            })
          ).resolves.toEqual({
            outcome: 'cleared',
            sourceVersion: 42,
          });
          expect(clearCredentialRecovery).toHaveBeenCalledWith({
            subject: subject.id,
            sourceVersion: 41,
            operationId: OPERATION_ID,
            staffAccessToken: 'staff-token',
          });
          expect(repairMirror).toHaveBeenCalledWith(subject.id, { replayed: false });
        })
      );
    } finally {
      env.restore();
    }
  });

  it.each(['credential-removal', 'credential-reset', 'email', 'workos-relink'] as const)(
    'refuses while a live %s event is queued, so cleanup cannot race it',
    async kind => {
      await withEnforcedAdminNetwork(() =>
        withAdminStepUpEnabled(async () => {
          const { subject, caller } = await givenOperatorAndTarget();
          await db.insert(uts_web_authority_outbox).values({
            operation_id: randomUUID(),
            stream: 'user',
            subject: subject.id,
            source_version: 6,
            kind,
            body: {},
          });
          await expect(
            caller.admin.utsRecovery.clear({
              userId: subject.id,
              reason: REASON,
              operationId: OPERATION_ID,
            })
          ).rejects.toMatchObject({
            code: 'PRECONDITION_FAILED',
            message:
              'A sign-in method change is still queued for this account. Let it settle before clearing, or it would recreate the quarantine.',
          });
          expect(clearCredentialRecovery).not.toHaveBeenCalled();
        })
      );
    }
  );

  it("clears through UTS with the caller's operation id and the snapshot version", async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });
    try {
      await withEnforcedAdminNetwork(() =>
        withAdminStepUpEnabled(async () => {
          const { subject, caller } = await givenOperatorAndTarget();
          await db.insert(uts_web_authority_versions).values({
            stream: 'user',
            subject: subject.id,
            source_version: 41,
          });
          await expect(
            caller.admin.utsRecovery.clear({
              userId: subject.id,
              reason: REASON,
              operationId: OPERATION_ID,
            })
          ).resolves.toEqual({
            outcome: 'cleared',
            sourceVersion: 42,
          });
          expect(clearCredentialRecovery).toHaveBeenCalledWith({
            subject: subject.id,
            sourceVersion: 41,
            operationId: OPERATION_ID,
            staffAccessToken: 'staff-token',
          });
          expect(repairMirror).toHaveBeenCalledWith(subject.id, { replayed: false });
        })
      );
    } finally {
      env.restore();
    }
  });

  it('repairs the mirror as a replay when UTS answers the receipt of an earlier clear', async () => {
    clearCredentialRecovery.mockResolvedValue({
      outcome: 'cleared',
      answer: { subject: 'unused', replayed: true },
    });
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const { subject, caller } = await givenOperatorAndTarget();
        await expect(
          caller.admin.utsRecovery.clear({
            userId: subject.id,
            reason: REASON,
            operationId: OPERATION_ID,
          })
        ).resolves.toEqual({ outcome: 'cleared', sourceVersion: 42 });
        expect(repairMirror).toHaveBeenCalledWith(subject.id, { replayed: true });
      })
    );
  });

  it('maps the block floor to SERVICE_UNAVAILABLE with the wait', async () => {
    clearCredentialRecovery.mockResolvedValue({
      outcome: 'block_too_recent',
      retryAfterSeconds: 60,
    });
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const { subject, caller } = await givenOperatorAndTarget();
        await expect(
          caller.admin.utsRecovery.clear({
            userId: subject.id,
            reason: REASON,
            operationId: OPERATION_ID,
          })
        ).rejects.toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          message: expect.stringContaining('60 seconds'),
        });
        expect(repairMirror).not.toHaveBeenCalled();
      })
    );
  });

  it.each([
    ['hold_active', 'PRECONDITION_FAILED'],
    ['mailbox_pending', 'PRECONDITION_FAILED'],
    ['not_quarantined', 'CONFLICT'],
    ['unknown_subject', 'NOT_FOUND'],
    ['stale_version', 'CONFLICT'],
  ] as const)('maps the %s refusal to %s', async (error, code) => {
    clearCredentialRecovery.mockResolvedValue({ outcome: 'refused', error, httpStatus: 409 });
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const { subject, caller } = await givenOperatorAndTarget();
        await expect(
          caller.admin.utsRecovery.clear({
            userId: subject.id,
            reason: REASON,
            operationId: OPERATION_ID,
          })
        ).rejects.toMatchObject({ code });
        expect(repairMirror).not.toHaveBeenCalled();
      })
    );
  });

  it('tells the operator to start a new clear when UTS already used the receipt id', async () => {
    clearCredentialRecovery.mockResolvedValue({
      outcome: 'refused',
      error: 'operation_conflict',
      httpStatus: 409,
    });
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const { subject, caller } = await givenOperatorAndTarget();
        await expect(
          caller.admin.utsRecovery.clear({
            userId: subject.id,
            reason: REASON,
            operationId: OPERATION_ID,
          })
        ).rejects.toMatchObject({
          code: 'CONFLICT',
          message: UTS_RECOVERY_OPERATION_CONFLICT_MESSAGE,
        });
        expect(repairMirror).not.toHaveBeenCalled();
      })
    );
  });

  it('maps an unconfirmed UTS answer to SERVICE_UNAVAILABLE instead of the floor', async () => {
    clearCredentialRecovery.mockResolvedValue({
      outcome: 'unavailable',
      error: 'feed_publish_failed',
    });
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const { subject, caller } = await givenOperatorAndTarget();
        await expect(
          caller.admin.utsRecovery.clear({
            userId: subject.id,
            reason: REASON,
            operationId: OPERATION_ID,
          })
        ).rejects.toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          message: expect.not.stringContaining('too recent'),
        });
        expect(repairMirror).not.toHaveBeenCalled();
      })
    );
  });
});
