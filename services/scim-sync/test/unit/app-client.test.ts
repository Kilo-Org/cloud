import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { callApp, CREDENTIAL_UNAVAILABLE_CODE } from '../../src/dispatch/app-client';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('callApp conflicts', () => {
  it.each([
    ['sub_organization_cannot_nest', 'terminal'],
    ['directory_not_found', 'conflict'],
  ] as const)('reports %s without the directory data the app names', async (code, expected) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { code, error: 'Group "Payroll Secret Team" conflicts with domain private.example' },
          { status: 409 }
        )
      )
    );

    const outcome = await callApp(
      {
        origin: 'https://app.test',
        credential: async () => ({ kind: 'ready', header: 'authorization', value: 'Bearer test' }),
      },
      {
        method: 'PUT',
        path: '/api/internal/scim/sub-organizations',
        responseSchema: z.unknown(),
      }
    );

    expect(outcome).toEqual({
      class: expected,
      status: 409,
      code,
      reason: `PUT /api/internal/scim/sub-organizations conflicted: ${code}`,
    });
  });
});

describe('callApp credential failures', () => {
  it('classifies an asynchronously rejected credential read as unavailable without calling fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await callApp(
      {
        origin: 'https://app.test',
        credential: () => Promise.reject(new Error('INTERNAL_API_SECRET is not configured')),
      },
      {
        method: 'PUT',
        path: '/api/internal/scim/users/dir_usr_01',
        responseSchema: z.unknown(),
      }
    );

    expect(outcome).toEqual({
      class: 'unavailable',
      status: null,
      code: CREDENTIAL_UNAVAILABLE_CODE,
      reason:
        'PUT /api/internal/scim/users/dir_usr_01 has no app credential: INTERNAL_API_SECRET is not configured',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('classifies a synchronously thrown credential error as unavailable without calling fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await callApp(
      {
        origin: 'https://app.test',
        credential: () => {
          throw new Error('broker proof unavailable');
        },
      },
      {
        method: 'DELETE',
        path: '/api/internal/scim/organizations/directory_01',
        responseSchema: z.unknown(),
      }
    );

    expect(outcome).toEqual({
      class: 'unavailable',
      status: null,
      code: CREDENTIAL_UNAVAILABLE_CODE,
      reason:
        'DELETE /api/internal/scim/organizations/directory_01 has no app credential: broker proof unavailable',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
