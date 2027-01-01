const mockHeaders = jest.fn<Promise<Headers>, []>();

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

jest.mock('@/lib/user/deletion-queue/deletion-enqueue', () => ({
  enqueueUserDeletionTargets: jest.fn(),
}));

import { NextRequest } from 'next/server';
import { setAdminStepUpEnabledForTest } from '@kilocode/web-shared/lib/config.server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  createAdminStepUpOperator,
  getStepUpProofConsumedAt,
  insertAdminRestOperationProof,
} from '@/tests/helpers/admin-step-up.helper';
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
  return createAdminStepUpOperator({
    route,
    webSessionId,
    pepper,
    prefix: 'gdpr',
    mockHeaders,
  });
}

/** A proof minted for removing `userId`, as the confirmation stores it. */
async function proofFor(operatorId: string, credentialId: string, userId: string) {
  return insertAdminRestOperationProof({
    route,
    webSessionId,
    operatorId,
    credentialId,
    targetId: userId,
  });
}

function removal(userId: string) {
  return new NextRequest(`http://localhost:3000${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId }),
  });
}

async function consumedAt(proofId: string) {
  return getStepUpProofConsumedAt(proofId);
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
