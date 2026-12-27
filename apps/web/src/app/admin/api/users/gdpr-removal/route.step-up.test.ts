const mockHeaders = jest.fn<Promise<Headers>, []>();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

jest.mock('@/lib/user/deletion-queue/deletion-enqueue', () => ({
  enqueueUserDeletionTargets: jest.fn(),
}));

import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { passkey_credentials, session_step_up_proofs } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { setAdminStepUpEnabledForTest } from '@kilocode/web-shared/lib/config.server';

import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { scopedWebSessionCookie } from '@kilocode/web-shared/tests/helpers/scoped-web-session.helper';
import { enqueueUserDeletionTargets } from '@/lib/user/deletion-queue/deletion-enqueue';
import { POST } from './route';

// The request uses an established browser session and a real operation proof.
const route = '/admin/api/users/gdpr-removal';
const webSessionId = crypto.randomUUID();
const pepper = 'gdpr-removal-session-pepper';
const mockedEnqueue = jest.mocked(enqueueUserDeletionTargets);

beforeEach(() => {
  setAdminStepUpEnabledForTest(true);
});

afterEach(() => {
  setAdminStepUpEnabledForTest(undefined);
  mockHeaders.mockReset();
  mockedEnqueue.mockReset();
});

async function removalOperator() {
  const operator = await insertTestUser({
    google_user_email: `gdpr-operator-${crypto.randomUUID()}@kilocode.ai`,
    hosted_domain: 'kilocode.ai',
    is_admin: true,
    web_session_pepper: pepper,
  });
  const [credential] = await db
    .insert(passkey_credentials)
    .values({
      kilo_user_id: operator.id,
      credential_id: `gdpr-credential-${crypto.randomUUID()}`,
      public_key: 'unused-public-key',
    })
    .returning();
  mockHeaders.mockResolvedValue(
    new Headers({
      'x-pathname': route,
      'x-http-method': 'POST',
      origin: APP_URL,
      cookie: await scopedWebSessionCookie(operator, { webSessionId }),
    })
  );
  return { operator, credentialId: credential!.id };
}

/** A proof minted for removing `userId`, as the confirmation stores it. */
async function proofFor(operatorId: string, credentialId: string, userId: string) {
  const verifiedAt = new Date();
  const [proof] = await db
    .insert(session_step_up_proofs)
    .values({
      kilo_user_id: operatorId,
      session_id_hash: hashWebSessionId(webSessionId),
      method: 'webauthn_uv',
      passkey_credential_id: credentialId,
      purpose: 'operation',
      action_binding_hash: hashStepUpBinding('sensitive_write', {
        surface: 'rest',
        route,
        method: 'post',
        target: { kind: 'user', id: userId },
      }),
      verified_at: verifiedAt.toISOString(),
      expires_at: new Date(verifiedAt.getTime() + 5 * 60_000).toISOString(),
    })
    .returning();
  return proof!;
}

function removal(userId: string) {
  return new NextRequest(`http://localhost:3000${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId }),
  });
}

async function consumedAt(proofId: string) {
  const [row] = await db
    .select({ consumed_at: session_step_up_proofs.consumed_at })
    .from(session_step_up_proofs)
    .where(eq(session_step_up_proofs.id, proofId));
  return row!.consumed_at;
}

describe('POST /admin/api/users/gdpr-removal operation proof', () => {
  it('refuses a proof minted for another account without spending it or enqueuing', async () => {
    const { operator, credentialId } = await removalOperator();

    const confirmed = await insertTestUser();
    const other = await insertTestUser();
    const proof = await proofFor(operator.id, credentialId, confirmed.id);

    const response = await POST(removal(other.id));

    expect(response.status).toBe(403);
    const body = (await response.json()) as {
      error: string;
      stepUp: { binding: Record<string, unknown> };
    };
    expect(body.error).toBe('MFA_REQUIRED');
    expect(body.stepUp.binding).toMatchObject({ targetKind: 'user', targetId: other.id });
    expect(await consumedAt(proof.id)).toBeNull();
    expect(mockedEnqueue).not.toHaveBeenCalled();
  });

  it('enqueues the account the proof names and spends it', async () => {
    const { operator, credentialId } = await removalOperator();

    const target = await insertTestUser();
    const proof = await proofFor(operator.id, credentialId, target.id);
    mockedEnqueue.mockResolvedValue([
      { status: 'enqueued', requestId: 'request-1', userId: target.id },
    ]);

    const response = await POST(removal(target.id));

    expect(response.status).toBe(202);
    expect(await consumedAt(proof.id)).not.toBeNull();
    expect(mockedEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        targets: [{ email: target.google_user_email, trustedUserId: target.id }],
      })
    );
  });
});
