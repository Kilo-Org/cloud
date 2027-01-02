import { eq } from 'drizzle-orm';
import type { User } from '@kilocode/db/schema';
import { passkey_credentials, session_step_up_proofs } from '@kilocode/db/schema';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { scopedWebSessionCookie } from '@kilocode/web-shared/tests/helpers/scoped-web-session.helper';

export async function createAdminStepUpOperator(params: {
  route: string;
  webSessionId: string;
  pepper: string;
  prefix: string;
  mockHeaders: jest.Mock<Promise<Headers>, []>;
  origin?: string;
  userOverrides?: Partial<User>;
}) {
  const operator = await insertTestUser({
    google_user_email: `${params.prefix}-operator-${crypto.randomUUID()}@kilocode.ai`,
    hosted_domain: 'kilocode.ai',
    is_admin: true,
    web_session_pepper: params.pepper,
    ...params.userOverrides,
  });
  const [credential] = await db
    .insert(passkey_credentials)
    .values({
      kilo_user_id: operator.id,
      credential_id: `${params.prefix}-credential-${crypto.randomUUID()}`,
      public_key: 'unused-public-key',
    })
    .returning();
  if (!credential) throw new Error('Expected passkey credential row');
  params.mockHeaders.mockResolvedValue(
    new Headers({
      'x-pathname': params.route,
      'x-http-method': 'POST',
      origin: params.origin ?? APP_URL,
      cookie: await scopedWebSessionCookie(operator, { webSessionId: params.webSessionId }),
    })
  );
  return { operator, credentialId: credential.id };
}

export async function insertAdminRestOperationProof(params: {
  route: string;
  webSessionId: string;
  operatorId: string;
  credentialId: string;
  targetId: string | null;
}) {
  const verifiedAt = new Date();
  const [proof] = await db
    .insert(session_step_up_proofs)
    .values({
      kilo_user_id: params.operatorId,
      session_id_hash: hashWebSessionId(params.webSessionId),
      method: 'webauthn_uv',
      passkey_credential_id: params.credentialId,
      purpose: 'operation',
      action_binding_hash: hashStepUpBinding('sensitive_write', {
        surface: 'rest',
        route: params.route,
        method: 'post',
        target: { kind: 'user', id: params.targetId },
      }),
      verified_at: verifiedAt.toISOString(),
      expires_at: new Date(verifiedAt.getTime() + 5 * 60_000).toISOString(),
    })
    .returning();
  if (!proof) throw new Error('Expected step-up proof row');
  return proof;
}

export async function getStepUpProofConsumedAt(proofId: string) {
  const [row] = await db
    .select({ consumed_at: session_step_up_proofs.consumed_at })
    .from(session_step_up_proofs)
    .where(eq(session_step_up_proofs.id, proofId));
  if (!row) throw new Error(`Step-up proof ${proofId} not found`);
  return row.consumed_at;
}
