import { NextRequest } from 'next/server';
import type { NextFetchEvent } from 'next/server';
import type { NextRequestWithAuth } from 'next-auth/middleware';
import { withAdminEdgePathGuard } from './withAdminEdgePathGuard';

const NEXT_MIDDLEWARE_BODY = 'next-middleware';

function nextFetchEvent(): NextFetchEvent {
  return {} as NextFetchEvent;
}

async function guard(path: string): Promise<{ status: number; reachedNext: boolean }> {
  const nextMiddleware = jest.fn(async () => new Response(NEXT_MIDDLEWARE_BODY, { status: 200 }));
  const result = await withAdminEdgePathGuard(nextMiddleware)(
    new NextRequest(`http://localhost${path}`) as NextRequestWithAuth,
    nextFetchEvent()
  );
  if (!(result instanceof Response)) throw new Error(`No response for ${path}`);
  return { status: result.status, reachedNext: nextMiddleware.mock.calls.length > 0 };
}

describe('withAdminEdgePathGuard', () => {
  test.each(['/%61dmin/api/users', '/%2561dmin/api/users', '/%2Fadmin'])(
    'refuses the encoded admin path %s before routing',
    async path => {
      await expect(guard(path)).resolves.toEqual({ status: 403, reachedNext: false });
    }
  );

  test.each(['/admin/api/users', '/ADMIN/api/users', '/admin/users'])(
    'passes the plain admin path %s to the next middleware',
    async path => {
      await expect(guard(path)).resolves.toEqual({ status: 200, reachedNext: true });
    }
  );

  test.each(['/admin%2E', '/administrator', '/users/profile'])(
    'passes the non-admin path %s',
    async path => {
      await expect(guard(path)).resolves.toEqual({ status: 200, reachedNext: true });
    }
  );

  test('refuses a malformed percent sequence with 400', async () => {
    await expect(guard('/%ZZadmin')).resolves.toEqual({ status: 400, reachedNext: false });
  });

  test('ignores a malformed percent sequence in the query string', async () => {
    await expect(guard('/users/profile?next=%ZZ')).resolves.toEqual({
      status: 200,
      reachedNext: true,
    });
  });
});
