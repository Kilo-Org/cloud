const mockHeaders = jest.fn<Promise<Headers>, []>();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { credit_transactions } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { setAdminStepUpEnabledForTest } from '@kilocode/web-shared/lib/config.server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  createAdminStepUpOperator,
  getStepUpProofConsumedAt,
  insertAdminRestOperationProof,
} from '@/tests/helpers/admin-step-up.helper';
import { POST } from './route';

// The request uses an established browser session and a real operation proof.
const route = '/admin/api/users/add-credit';
const webSessionId = crypto.randomUUID();
const pepper = 'add-credit-session-pepper';

beforeEach(() => {
  setAdminStepUpEnabledForTest(true);
});

afterEach(() => {
  setAdminStepUpEnabledForTest(undefined);
  mockHeaders.mockReset();
});

async function creditOperator(origin?: string) {
  return createAdminStepUpOperator({
    route,
    webSessionId,
    pepper,
    prefix: 'add-credit',
    mockHeaders,
    origin,
    userOverrides: { can_manage_credits: true },
  });
}

/** A proof minted for crediting `recipientId`, as the confirmation stores it. */
async function proofFor(operatorId: string, credentialId: string, recipientId: string) {
  return insertAdminRestOperationProof({
    route,
    webSessionId,
    operatorId,
    credentialId,
    targetId: recipientId,
  });
}

function grant(email: string) {
  return new NextRequest(`http://localhost:3000${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, credit_category: 'custom', amount_usd: 5 }),
  });
}

function grantBody(body: Record<string, unknown>) {
  return new NextRequest(`https://example.test${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credit_category: 'custom', amount_usd: 5, ...body }),
  });
}

async function consumedAt(proofId: string) {
  return getStepUpProofConsumedAt(proofId);
}

async function creditRows(userId: string) {
  return db
    .select({ id: credit_transactions.id })
    .from(credit_transactions)
    .where(eq(credit_transactions.kilo_user_id, userId));
}

describe('POST /admin/api/users/add-credit operation proof', () => {
  it('refuses a proof minted for another recipient without spending it or writing', async () => {
    const { operator, credentialId } = await creditOperator();

    const confirmed = await insertTestUser();
    const other = await insertTestUser();
    const proof = await proofFor(operator.id, credentialId, confirmed.id);

    const response = await POST(grant(other.google_user_email));

    expect(response.status).toBe(403);
    const body = (await response.json()) as {
      error: string;
      stepUp: { binding: Record<string, unknown> };
    };
    expect(body.error).toBe('MFA_REQUIRED');
    // The retry must confirm the account this request credits, by id only.
    expect(body.stepUp.binding).toMatchObject({ targetKind: 'user', targetId: other.id });
    expect(JSON.stringify(body.stepUp.binding)).not.toContain(other.google_user_email);
    expect(await consumedAt(proof.id)).toBeNull();
    expect(await creditRows(other.id)).toHaveLength(0);
    expect(await creditRows(confirmed.id)).toHaveLength(0);
  });

  it('refuses a mutation from a sibling origin before reading or spending the proof', async () => {
    const { operator, credentialId } = await creditOperator('https://evil.kilo.test');

    const recipient = await insertTestUser();
    const proof = await proofFor(operator.id, credentialId, recipient.id);

    const response = await POST(grant(recipient.google_user_email));

    expect(response.status).toBe(403);
    expect(await consumedAt(proof.id)).toBeNull();
    expect(await creditRows(recipient.id)).toHaveLength(0);
  });

  it('credits the recipient the proof names and spends it', async () => {
    const { operator, credentialId } = await creditOperator();

    const recipient = await insertTestUser();
    const proof = await proofFor(operator.id, credentialId, recipient.id);

    const response = await POST(grant(recipient.google_user_email));

    expect(response.status).toBe(200);
    expect(await consumedAt(proof.id)).not.toBeNull();
    expect(await creditRows(recipient.id)).toHaveLength(1);
  });

  it('binds the proof to kilo_user_id rather than a stale email', async () => {
    const { operator, credentialId } = await creditOperator();

    const recipient = await insertTestUser();
    const other = await insertTestUser();
    const proof = await proofFor(operator.id, credentialId, recipient.id);

    const response = await POST(
      grantBody({ kilo_user_id: recipient.id, email: other.google_user_email })
    );

    expect(response.status).toBe(200);
    expect(await consumedAt(proof.id)).not.toBeNull();
    expect(await creditRows(recipient.id)).toHaveLength(1);
    expect(await creditRows(other.id)).toHaveLength(0);
  });

  it('refuses a proof minted for the stale email when kilo_user_id names another account', async () => {
    const { operator, credentialId } = await creditOperator();

    const recipient = await insertTestUser();
    const other = await insertTestUser();
    const proof = await proofFor(operator.id, credentialId, other.id);

    const response = await POST(
      grantBody({ kilo_user_id: recipient.id, email: other.google_user_email })
    );

    expect(response.status).toBe(403);
    expect(await consumedAt(proof.id)).toBeNull();
    expect(await creditRows(recipient.id)).toHaveLength(0);
    expect(await creditRows(other.id)).toHaveLength(0);
  });
});
