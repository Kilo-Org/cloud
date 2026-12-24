import '@/tests/setup/mock-device-session-realtime';

const mockHeaders = jest.fn<Promise<Headers>, []>();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { kilocode_users, passkey_credentials, session_step_up_proofs } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { setAdminStepUpEnabledForTest } from '@kilocode/web-shared/lib/config.server';
import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { scopedWebSessionCookie } from '@kilocode/web-shared/tests/helpers/scoped-web-session.helper';
import { POST } from './route';

const route = '/admin/api/abuse/bulk-block';
const webSessionId = crypto.randomUUID();

beforeEach(() => {
  setAdminStepUpEnabledForTest(true);
});

afterEach(() => {
  setAdminStepUpEnabledForTest(undefined);
  mockHeaders.mockReset();
});

async function signInOperator() {
  const operator = await insertTestUser({
    google_user_email: `bulk-block-operator-${crypto.randomUUID()}@kilocode.ai`,
    hosted_domain: 'kilocode.ai',
    is_admin: true,
    web_session_pepper: 'bulk-block-session-pepper',
  });
  const [credential] = await db
    .insert(passkey_credentials)
    .values({
      kilo_user_id: operator.id,
      credential_id: `bulk-block-credential-${crypto.randomUUID()}`,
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
  return { operatorId: operator.id, credentialId: credential.id };
}

function bulkBlock(identifiers: string[], reason: string) {
  return POST(
    new NextRequest(`http://localhost:3000${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kilo_user_emails_or_ids: identifiers, block_reason: reason }),
    })
  );
}

const refusalSchema = z.object({
  error: z.literal('MFA_REQUIRED'),
  stepUp: z.object({ binding: z.object({ targetId: z.string() }) }),
});

/** The target the refusal of this request asks the operator to confirm. */
async function targetToConfirm(identifiers: string[], reason: string): Promise<string> {
  const response = await bulkBlock(identifiers, reason);
  expect(response.status).toBe(403);
  return refusalSchema.parse(await response.json()).stepUp.binding.targetId;
}

async function confirm(operatorId: string, credentialId: string, targetId: string) {
  const verifiedAt = new Date();
  await db.insert(session_step_up_proofs).values({
    kilo_user_id: operatorId,
    session_id_hash: hashWebSessionId(webSessionId),
    method: 'webauthn_uv',
    passkey_credential_id: credentialId,
    purpose: 'operation',
    action_binding_hash: hashStepUpBinding('sensitive_write', {
      surface: 'rest',
      route,
      method: 'post',
      target: { kind: 'user', id: targetId },
    }),
    verified_at: verifiedAt.toISOString(),
    expires_at: new Date(verifiedAt.getTime() + 5 * 60_000).toISOString(),
  });
}

async function blockedReason(userId: string) {
  const [row] = await db
    .select({ reason: kilocode_users.blocked_reason })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId));
  return row.reason;
}

describe('POST /admin/api/abuse/bulk-block operation proof', () => {
  it('blocks only the accounts and reason the operator confirmed', async () => {
    const { operatorId, credentialId } = await signInOperator();
    const confirmed = await insertTestUser();
    const other = await insertTestUser();
    const identifiers = [confirmed.google_user_email];

    const targetId = await targetToConfirm(identifiers, 'fraud');
    expect(targetId).not.toContain(confirmed.google_user_email);
    await confirm(operatorId, credentialId, targetId);

    expect((await bulkBlock([...identifiers, other.id], 'fraud')).status).toBe(403);
    expect((await bulkBlock(identifiers, 'another reason')).status).toBe(403);
    expect(await blockedReason(confirmed.id)).toBeNull();
    expect(await blockedReason(other.id)).toBeNull();

    expect((await bulkBlock(identifiers, 'fraud')).status).toBe(200);
    expect(await blockedReason(confirmed.id)).toBe('fraud');
    expect(await blockedReason(other.id)).toBeNull();
  });
});
