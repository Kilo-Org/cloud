import { inspect } from 'node:util';
import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import { GET } from './route';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { captureException } from '@sentry/nextjs';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedCaptureException = jest.mocked(captureException);

function makeRequest(search?: string) {
  const url = new URL('http://localhost:3000/api/private/users');
  if (search !== undefined) {
    url.searchParams.set('search', search);
  }
  return new NextRequest(url);
}

async function setAdminAuth() {
  const adminUser = await insertTestUser({ is_admin: true });
  mockedGetUserFromAuth.mockResolvedValue({
    user: adminUser,
    authFailedResponse: null,
  });
  return adminUser;
}

describe('GET /api/private/users', () => {
  beforeEach(() => {
    mockedGetUserFromAuth.mockReset();
    mockedCaptureException.mockReset();
  });

  afterEach(async () => {
    // Clean up in FK-safe order
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_memberships);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(kilocode_users);
  });

  test('returns authFailedResponse when admin auth fails', async () => {
    const authFailedResponse = NextResponse.json(failureResult('Unauthorized'), { status: 401 });

    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse,
    });

    const response = await GET(makeRequest('someone@example.com'));

    expect(response).toBe(authFailedResponse);
  });

  test('uses the plain admin guard with no credential exemption', async () => {
    await setAdminAuth();

    await GET(makeRequest('someone@example.com'));

    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: true,
      requestMethod: 'GET',
    });
  });

  test('returns empty list when search term is missing', async () => {
    await setAdminAuth();

    const response = await GET(makeRequest());

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ users: [] });
  });

  test('returns empty list when no users match search term', async () => {
    await setAdminAuth();
    await insertTestUser({ google_user_email: 'other@example.com' });

    const response = await GET(makeRequest('target@example.com'));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ users: [] });
  });

  test('returns matching user with organizations', async () => {
    const adminUser = await setAdminAuth();

    const targetUser = await insertTestUser({
      google_user_email: 'target@example.com',
      stripe_customer_id: 'stripe-123',
    });

    const [org] = await db
      .insert(organizations)
      .values({
        name: 'Acme Org',
        auto_top_up_enabled: true,
        plan: 'enterprise',
      })
      .returning();

    await db.insert(organization_memberships).values({
      organization_id: org.id,
      kilo_user_id: targetUser.id,
      role: 'member',
      invited_by: adminUser.id,
    });

    const response = await GET(makeRequest('target@example.com'));

    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.users).toHaveLength(1);

    const returnedUser = body.users[0];
    expect(returnedUser).toMatchObject({
      id: targetUser.id,
      stripe_customer_id: 'stripe-123',
    });

    expect(returnedUser.organizations).toHaveLength(1);
    expect(returnedUser.organizations[0]).toMatchObject({
      id: org.id,
      name: 'Acme Org',
      plan: 'enterprise',
    });
  });

  test('redacts searched email from logged and captured errors', async () => {
    await setAdminAuth();
    const canary = 'canary-leak@example.com';
    const query = 'select id from kilocode_users where google_user_email = $1';
    const failure = Object.assign(new Error(`Failed query: ${query}\nparams: ${canary}`), {
      query,
      params: [canary],
      code: '23505',
      cause: new Error(`driver error echoing ${canary}`),
    });
    const selectSpy = jest.spyOn(db, 'select').mockImplementation(() => {
      throw failure;
    });
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const response = await GET(makeRequest(canary));

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'Failed to fetch users' });

      const loggedError = consoleErrorSpy.mock.calls[0]?.[1];
      const capturedError = mockedCaptureException.mock.calls[0]?.[0];

      for (const reported of [loggedError, capturedError]) {
        expect(reported).toBeInstanceOf(Error);
        expect(collectErrorText(reported)).not.toContain(canary);
      }

      const safeError = capturedError as Error & {
        code?: string;
        query?: string;
        params?: unknown[];
      };
      expect(safeError.name).not.toBe('');
      expect(safeError.stack).toContain('Error');
      expect(safeError.code).toBe('23505');
      expect(safeError.query).toBe(query);
      expect(safeError.params).toEqual(['[redacted]']);
    } finally {
      selectSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  test('trims whitespace in search term', async () => {
    await setAdminAuth();
    const user = await insertTestUser({ google_user_email: 'trimmed@example.com' });

    const response = await GET(makeRequest('  trimmed@example.com  '));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.users).toHaveLength(1);
    expect(body.users[0].id).toBe(user.id);
  });
});
function collectErrorText(error: unknown, seen = new Set<unknown>()): string {
  if (error === null || error === undefined || seen.has(error)) {
    return '';
  }
  if (typeof error === 'string') {
    return error;
  }
  if (typeof error !== 'object') {
    return String(error);
  }
  seen.add(error);
  const parts = [inspect(error, { depth: null })];
  if (error instanceof Error) {
    parts.push(error.name, error.message, error.stack ?? '');
  }
  for (const value of Object.values(error)) {
    parts.push(collectErrorText(value, seen));
  }
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== undefined) {
    parts.push(collectErrorText(cause, seen));
  }
  return parts.join('\n');
}
