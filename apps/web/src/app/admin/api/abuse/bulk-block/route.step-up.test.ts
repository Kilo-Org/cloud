import '@/tests/setup/mock-device-session-realtime';

const mockHeaders = jest.fn<Promise<Headers>, []>();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { setAdminStepUpEnabledForTest } from '@kilocode/web-shared/lib/config.server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  createAdminStepUpOperator,
  getStepUpProofConsumedAt,
  insertAdminRestOperationProof,
} from '@/tests/helpers/admin-step-up.helper';
import { bulkBlockRecipientSetDigest } from '@/lib/abuse/bulkBlock';
import { POST } from './route';

const route = '/admin/api/abuse/bulk-block';
const webSessionId = crypto.randomUUID();
const pepper = 'bulk-block-session-pepper';

beforeEach(() => {
  setAdminStepUpEnabledForTest(true);
});

afterEach(() => {
  setAdminStepUpEnabledForTest(undefined);
  mockHeaders.mockReset();
});

async function bulkBlockOperator(origin?: string) {
  return createAdminStepUpOperator({
    route,
    webSessionId,
    pepper,
    prefix: 'bulk-block',
    mockHeaders,
    origin,
  });
}

async function proofFor(operatorId: string, credentialId: string, targetId: string | null) {
  return insertAdminRestOperationProof({
    route,
    webSessionId,
    operatorId,
    credentialId,
    targetId,
  });
}

function blockRequest(identifiers: string[], reason = 'abuse/spam') {
  return new NextRequest(`http://localhost:3000${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kilo_user_emails_or_ids: identifiers,
      block_reason: reason,
    }),
  });
}

async function consumedAt(proofId: string) {
  return getStepUpProofConsumedAt(proofId);
}

async function isBlocked(userId: string) {
  const [row] = await db
    .select({ blocked_at: kilocode_users.blocked_at })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId));
  return row?.blocked_at !== null;
}

describe('POST /admin/api/abuse/bulk-block operation proof', () => {
  it('refuses an unbound proof without spending it or blocking', async () => {
    const { operator, credentialId } = await bulkBlockOperator();
    const target = await insertTestUser();
    const proof = await proofFor(operator.id, credentialId, null);

    const response = await POST(blockRequest([target.google_user_email]));

    expect(response.status).toBe(403);
    const body = (await response.json()) as {
      error: string;
      stepUp: { binding: Record<string, unknown> };
    };
    const expectedDigest = bulkBlockRecipientSetDigest([target.google_user_email]);
    expect(expectedDigest).not.toBeNull();
    expect(body.error).toBe('MFA_REQUIRED');
    expect(body.stepUp.binding).toMatchObject({ targetKind: 'user', targetId: expectedDigest });
    expect(JSON.stringify(body.stepUp.binding)).not.toContain(target.google_user_email);
    expect(JSON.stringify(body.stepUp.binding)).not.toContain(target.id);
    expect(await consumedAt(proof.id)).toBeNull();
    expect(await isBlocked(target.id)).toBe(false);
  });

  it('refuses a proof minted for another recipient set without spending it or blocking', async () => {
    const { operator, credentialId } = await bulkBlockOperator();
    const confirmed = await insertTestUser();
    const other = await insertTestUser();
    const proof = await proofFor(
      operator.id,
      credentialId,
      bulkBlockRecipientSetDigest([confirmed.id])
    );

    for (const recipients of [[other.id], [confirmed.id, other.id]]) {
      const response = await POST(blockRequest(recipients));

      expect(response.status).toBe(403);
      const body = (await response.json()) as {
        error: string;
        stepUp: { binding: Record<string, unknown> };
      };
      expect(body.error).toBe('MFA_REQUIRED');
      expect(body.stepUp.binding).toMatchObject({
        targetKind: 'user',
        targetId: bulkBlockRecipientSetDigest(recipients),
      });
    }

    expect(await consumedAt(proof.id)).toBeNull();
    expect(await isBlocked(confirmed.id)).toBe(false);
    expect(await isBlocked(other.id)).toBe(false);
  });

  it('blocks the confirmed recipient set across order, whitespace, and duplicates and spends the proof', async () => {
    const { operator, credentialId } = await bulkBlockOperator();
    const first = await insertTestUser();
    const second = await insertTestUser();
    const digest = bulkBlockRecipientSetDigest([first.id, second.google_user_email]);
    const proof = await proofFor(operator.id, credentialId, digest);

    const response = await POST(
      blockRequest([` ${second.google_user_email} `, first.id, first.id])
    );

    expect(response.status).toBe(200);
    expect(await consumedAt(proof.id)).not.toBeNull();
    expect(await isBlocked(first.id)).toBe(true);
    expect(await isBlocked(second.id)).toBe(true);
  });
});
