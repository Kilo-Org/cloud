import { NextRequest } from 'next/server';
import { handleGuidedMigrationAction } from '@/lib/auth/guided-migration';
import { POST } from './route';

jest.mock('@/lib/auth/guided-migration', () => ({
  ...jest.requireActual('@/lib/auth/guided-migration'),
  handleGuidedMigrationAction: jest.fn(),
}));

const handleAction = jest.mocked(handleGuidedMigrationAction);
const web = 'http://localhost:3000';
const receipt = 'r'.repeat(43);

function claim(origin: string, cookie?: string, action = 'claim') {
  return new NextRequest(`${web}/api/auth/guided-migration`, {
    method: 'POST',
    headers: { Origin: origin, Host: 'localhost:3000', ...(cookie ? { Cookie: cookie } : {}) },
    body: new URLSearchParams({ action, completion_token: 'b'.repeat(43) }),
  });
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL: undefined,
    VERCEL_ENV: undefined,
    VERCEL_TARGET_ENV: undefined,
    UTS_GUIDED_ACCOUNT_MIGRATION: 'on',
  });
  handleAction.mockReset().mockResolvedValue({ kind: 'view' });
});

afterEach(() => jest.restoreAllMocks());

it('does not let a submitted receipt act as a browser completion cookie', async () => {
  const response = await POST(claim(web));
  expect(response.headers.get('Location')).toBe('/users/move-account?result=failed');
  expect(handleAction).not.toHaveBeenCalled();
});

it('passes only the cookie receipt to the authenticated claim and expires it', async () => {
  const response = await POST(claim(web, `kilo-guided-completion=${receipt}`));
  expect(handleAction).toHaveBeenCalledWith(
    { action: 'claim', completionToken: receipt },
    undefined
  );
  expect(response.headers.get('Set-Cookie')).toMatch(
    /kilo-guided-completion=;.*Max-Age=0;.*HttpOnly/i
  );
  expect(response.headers.get('Location')).toBe('/users/move-account');
});

it('cannot spend a receipt through a cross-origin mutation', async () => {
  const response = await POST(claim('http://localhost:8800', `kilo-guided-completion=${receipt}`));
  expect(response.status).toBe(403);
  expect(response.headers.has('Set-Cookie')).toBe(false);
  expect(handleAction).not.toHaveBeenCalled();
});

it('keeps the browser receipt on a pre-persistence failure and forwards it on retry', async () => {
  const cookie = `kilo-guided-completion=${receipt}`;
  handleAction.mockRejectedValueOnce(new Error('authority unavailable'));
  const failed = await POST(claim(web, cookie));
  expect(failed.headers.get('Location')).toBe('/users/move-account?result=settling');
  expect(failed.headers.has('Set-Cookie')).toBe(false);
  const retried = await POST(claim(web, cookie, 'retry'));
  expect(handleAction).toHaveBeenLastCalledWith(
    { action: 'retry', completionToken: receipt },
    undefined
  );
  expect(retried.headers.get('Location')).toBe('/users/move-account');
  expect(retried.headers.get('Set-Cookie')).toContain('Max-Age=0');
});
