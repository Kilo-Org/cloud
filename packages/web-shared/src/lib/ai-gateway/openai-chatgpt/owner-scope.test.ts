jest.mock('./served-models', () => ({
  isOpenAiModelServed: jest.fn(async () => true),
  lookupOpenAiModelSupport: jest.fn(async () => true),
}));
// The real walk resolves the stored credential through refresh.ts, which reads
// the OpenAI client configuration (the client secret per call, from this
// environment). The fixture's `expires_at` is far in the future, so the resolver
// takes its fast path and never contacts the network; the values only satisfy
// the config guard.
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  OPENAI_CLIENT_ID: 'test-client-id',
}));

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'crypto';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { openai_chatgpt_connections, organizations } from '@kilocode/db/schema';
import type { User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { useFakeByokKmsForSuite } from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { getOpenAiChatGptStoredConnection, saveOpenAiChatGptConnection } from './store';
import { getOpenAiChatGptByokModelIds, checkOpenAiChatGptByok } from './routing';
import type { OpenAiChatGptConnection } from './types';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

const REQUESTED_MODEL = 'openai/gpt-5-nano';
const originalPartnerKey = process.env.OPENAI_CHATGPT_API_KEY;
const originalClientSecret = process.env.OPENAI_CLIENT_SECRET;

function connection(email: string): OpenAiChatGptConnection {
  return {
    access_token: 'access-token',
    refresh_token: 'refresh-token',
    // Far beyond the refresh window at test time, whatever year the suite runs:
    // the stored token must always take refresh.ts's no-network fast path.
    expires_at: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60,
    scope: 'openid profile email offline_access',
    token_type: 'Bearer',
    issuer: 'https://auth.openai.com',
    client_id: 'client-id',
    subject: `subject-${email}`,
    email,
    connected_at: '2026-09-16T00:00:00.000Z',
    status: 'connected',
  };
}

function responsesRequest(): GatewayRequest {
  return { kind: 'responses', body: { model: REQUESTED_MODEL, input: 'hello' } };
}

describe('openai-chatgpt owner scope (real database)', () => {
  let user: User;
  let otherUser: User;
  let personalEmail: string;
  let orgA: { id: string };
  let orgB: { id: string };

  useFakeByokKmsForSuite();

  beforeAll(async () => {
    process.env.OPENAI_CHATGPT_API_KEY = 'partner-project-key';
    process.env.OPENAI_CLIENT_SECRET = 'test-client-secret';
    user = await insertTestUser({
      google_user_email: `chatgpt-owner-${randomUUID()}@example.com`,
    });
    otherUser = await insertTestUser({
      google_user_email: `chatgpt-other-${randomUUID()}@example.com`,
    });
    orgA = await createTestOrganization(`ChatGPT Org A ${randomUUID()}`, user.id, 0);
    orgB = await createTestOrganization(`ChatGPT Org B ${randomUUID()}`, user.id, 0);

    personalEmail = `personal-${randomUUID()}@example.com`;
    await saveOpenAiChatGptConnection(
      { kiloUserId: user.id, organizationId: null },
      connection(personalEmail),
      user.id
    );
    await saveOpenAiChatGptConnection(
      { kiloUserId: user.id, organizationId: orgA.id },
      connection(`org-a-${randomUUID()}@example.com`),
      user.id
    );
    // A second member of the same organization connects their own account.
    await saveOpenAiChatGptConnection(
      { kiloUserId: otherUser.id, organizationId: orgA.id },
      connection(`org-a-other-${randomUUID()}@example.com`),
      otherUser.id
    );
  });

  afterAll(async () => {
    if (originalPartnerKey === undefined) {
      delete process.env.OPENAI_CHATGPT_API_KEY;
    } else {
      process.env.OPENAI_CHATGPT_API_KEY = originalPartnerKey;
    }
    if (originalClientSecret === undefined) delete process.env.OPENAI_CLIENT_SECRET;
    else process.env.OPENAI_CLIENT_SECRET = originalClientSecret;
    await db
      .delete(openai_chatgpt_connections)
      .where(inArray(openai_chatgpt_connections.organization_id, [orgA.id, orgB.id]));
    await db
      .delete(openai_chatgpt_connections)
      .where(
        and(
          inArray(openai_chatgpt_connections.kilo_user_id, [user.id, otherUser.id]),
          isNull(openai_chatgpt_connections.organization_id)
        )
      );
    await db.delete(organizations).where(inArray(organizations.id, [orgA.id, orgB.id]));
  });

  it('stores one connection per account with the member as the owner', async () => {
    const [personalRow] = await db
      .select()
      .from(openai_chatgpt_connections)
      .where(
        and(
          eq(openai_chatgpt_connections.kilo_user_id, user.id),
          isNull(openai_chatgpt_connections.organization_id)
        )
      );
    const [orgRow] = await db
      .select()
      .from(openai_chatgpt_connections)
      .where(
        and(
          eq(openai_chatgpt_connections.kilo_user_id, user.id),
          eq(openai_chatgpt_connections.organization_id, orgA.id)
        )
      );

    expect(personalRow?.organization_id).toBeNull();
    // The connection is personal, so the member owns the organization row too.
    expect(orgRow?.kilo_user_id).toBe(user.id);
    expect(orgRow?.created_by).toBe(user.id);
  });

  it('advances updated_at when a reconnect replaces the connection', async () => {
    const org = await createTestOrganization(`ChatGPT Org C ${randomUUID()}`, user.id, 0);
    const owner = { kiloUserId: user.id, organizationId: org.id };
    const ownRow = and(
      eq(openai_chatgpt_connections.kilo_user_id, user.id),
      eq(openai_chatgpt_connections.organization_id, org.id)
    );
    // A fixed older value, so the assertion does not depend on how far apart the two saves run.
    const staleUpdatedAt = '2000-01-01T00:00:00.000Z';
    try {
      await saveOpenAiChatGptConnection(
        owner,
        connection(`first-${randomUUID()}@example.com`),
        user.id
      );
      await db.update(openai_chatgpt_connections).set({ updated_at: staleUpdatedAt }).where(ownRow);
      await saveOpenAiChatGptConnection(
        owner,
        connection(`second-${randomUUID()}@example.com`),
        user.id
      );
      const [row] = await db
        .select({ updated_at: openai_chatgpt_connections.updated_at })
        .from(openai_chatgpt_connections)
        .where(ownRow);
      expect(new Date(row.updated_at).getTime()).toBeGreaterThan(
        new Date(staleUpdatedAt).getTime()
      );
    } finally {
      // Deleting the organization cascades to its connection rows.
      await db.delete(organizations).where(eq(organizations.id, org.id));
    }
  });

  it('reads each account its own connection', async () => {
    await expect(
      getOpenAiChatGptStoredConnection({ kiloUserId: user.id, organizationId: null })
    ).resolves.toMatchObject({ connection: { email: personalEmail } });

    const orgAStored = await getOpenAiChatGptStoredConnection({
      kiloUserId: user.id,
      organizationId: orgA.id,
    });
    expect(orgAStored?.connection.email).toContain('org-a-');
    expect(orgAStored?.connection.email).not.toBe(personalEmail);
  });

  it('reads no connection for an account without one, never another account connection', async () => {
    await expect(
      getOpenAiChatGptStoredConnection({ kiloUserId: user.id, organizationId: orgB.id })
    ).resolves.toBeNull();
  });

  it('routes an organization request to the member connection for that organization', async () => {
    await expect(
      checkOpenAiChatGptByok({
        request: responsesRequest(),
        requestedModel: REQUESTED_MODEL,
        userId: user.id,
        organizationId: orgA.id,
      })
    ).resolves.toMatchObject({ kind: 'provider' });
  });

  it('applies the Chat Completions fallback check only to the request owner', async () => {
    const check = (organizationId: string | undefined, botId?: string) =>
      checkOpenAiChatGptByok({
        request: { kind: 'chat_completions', body: { model: REQUESTED_MODEL, messages: [] } },
        requestedModel: REQUESTED_MODEL,
        userId: user.id,
        organizationId,
        botId,
      });
    const mismatch = { kind: 'unservable', reason: 'unsupported-api-kind' };
    await expect(check(undefined)).resolves.toEqual(mismatch);
    await expect(check(orgA.id)).resolves.toEqual(mismatch);
    await expect(check(orgB.id)).resolves.toBeNull();

    await db.insert(openai_chatgpt_connections).values({
      organization_id: orgB.id,
      is_shared_services: true,
      created_by: user.id,
      kilo_user_id: user.id,
    });
    await expect(check(orgB.id)).resolves.toBeNull();
    await expect(check(orgB.id, 'reviewer')).resolves.toEqual(mismatch);
  });

  it('checks both shared and member switches for Chat Completions service requests', async () => {
    const org = await createTestOrganization(`ChatGPT switches ${randomUUID()}`, user.id, 0);
    const check = (botId?: string) =>
      checkOpenAiChatGptByok({
        request: { kind: 'chat_completions', body: { model: REQUESTED_MODEL, messages: [] } },
        requestedModel: REQUESTED_MODEL,
        userId: user.id,
        organizationId: org.id,
        botId,
      });
    const owner = { organization_id: org.id, kilo_user_id: user.id, created_by: user.id };
    const disabled = { kind: 'unservable', reason: 'disabled' };
    const mismatch = { kind: 'unservable', reason: 'unsupported-api-kind' };
    try {
      await db.insert(openai_chatgpt_connections).values([
        { ...owner, is_shared_services: true, is_enabled: false },
        { ...owner, is_shared_services: false, is_enabled: true },
      ]);
      await expect(check('reviewer')).resolves.toEqual(mismatch);

      await db
        .update(openai_chatgpt_connections)
        .set({ is_enabled: false })
        .where(eq(openai_chatgpt_connections.organization_id, org.id));
      await expect(check()).resolves.toEqual(disabled);
      await expect(check('reviewer')).resolves.toEqual(disabled);

      await db
        .update(openai_chatgpt_connections)
        .set({ is_enabled: true })
        .where(
          and(
            eq(openai_chatgpt_connections.organization_id, org.id),
            eq(openai_chatgpt_connections.is_shared_services, true)
          )
        );
      await expect(check()).resolves.toEqual(disabled);
      await expect(check('reviewer')).resolves.toEqual(mismatch);
    } finally {
      await db.delete(organizations).where(eq(organizations.id, org.id));
    }
  });

  it('keeps two members of the same organization on their own connections', async () => {
    const first = await getOpenAiChatGptStoredConnection({
      kiloUserId: user.id,
      organizationId: orgA.id,
    });
    const second = await getOpenAiChatGptStoredConnection({
      kiloUserId: otherUser.id,
      organizationId: orgA.id,
    });

    expect(first?.connection.email).toContain('org-a-');
    expect(first?.connection.email).not.toContain('other');
    expect(second?.connection.email).toContain('org-a-other-');
    expect(second?.connection.email).not.toBe(first?.connection.email);
  });

  it('does not route an account without a connection, even when another account has one', async () => {
    await expect(
      checkOpenAiChatGptByok({
        request: responsesRequest(),
        requestedModel: REQUESTED_MODEL,
        userId: user.id,
        organizationId: orgB.id,
      })
    ).resolves.toBeNull();

    await expect(
      getOpenAiChatGptByokModelIds({ kiloUserId: user.id, organizationId: orgB.id }, [
        REQUESTED_MODEL,
      ])
    ).resolves.toBeNull();
    // The personal account and the connected organization still get the set:
    // the empty organization is the only one excluded.
    await expect(
      getOpenAiChatGptByokModelIds({ kiloUserId: user.id, organizationId: orgA.id }, [
        REQUESTED_MODEL,
      ])
    ).resolves.toEqual(new Set([REQUESTED_MODEL]));
    await expect(
      getOpenAiChatGptByokModelIds({ kiloUserId: user.id, organizationId: null }, [REQUESTED_MODEL])
    ).resolves.toEqual(new Set([REQUESTED_MODEL]));
  });
});
