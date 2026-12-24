import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { callApp } from '../../src/dispatch/app-client';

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
