import { createHash } from 'node:crypto';
import {
  existingBrowserSessionSetup,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { browserSessionCookieNames } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { utsHandoffContentSecurityPolicy } from '@kilocode/web-shared/lib/uts-bff/html-page';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  existingBrowserSessionSetup: jest.fn(),
}));

const origin = 'https://app.example.test';
const setup = {
  appOrigin: origin,
  environment: 'production',
  cookies: browserSessionCookieNames('production'),
} as BrowserSessionSetup;
const GENERATION = '00000000-0000-4000-8000-000000000001';

function binding(value: string): { pair: string; name: string } {
  const name = `__Host-kilo-web-binding-${createHash('sha256').update(value).digest('hex')}`;
  return { pair: `${name}=${value}`, name };
}

const live = binding('a'.repeat(43));
const ended = binding('b'.repeat(43));
const cookie = [
  'theme=dark',
  live.pair,
  ended.pair,
  `__Host-kilo-web-authority-${GENERATION}=synthetic-credential`,
  '__Host-kilo-web-session=synthetic-handle.synthetic-binding',
  '__Host-kilo-web-tx-synthetic-state=synthetic-transaction',
  '__Secure-next-auth.session-token=synthetic-legacy',
  '__Host-kilo-web-dbsc=synthetic-bound',
].join('; ');

function reset(headers: Record<string, string>) {
  return POST(
    new Request(`${origin}/api/auth/uts/reset-browser`, {
      method: 'POST',
      headers: { cookie, ...headers },
    })
  );
}

beforeEach(() => {
  jest.mocked(existingBrowserSessionSetup).mockReset().mockReturnValue(setup);
});

test.each<Record<string, string>>([
  { origin: 'https://elsewhere.example.test' },
  { origin: 'null' },
  { 'sec-fetch-site': 'cross-site' },
  {},
  { origin, authorization: 'Bearer synthetic' },
])('refuses a submission that is not same-origin and clears nothing (%j)', async headers => {
  const response = await reset(headers);
  expect(response.status).toBe(403);
  expect(response.headers.get('location')).toBeNull();
  expect(response.headers.getSetCookie()).toEqual([]);
});

test.each<Record<string, string>>([{ origin }, { 'sec-fetch-site': 'same-origin' }])(
  'a same-origin submission expires every sign-in cookie and hands off to sign-in (%j)',
  async headers => {
    const response = await reset(headers);
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-security-policy')).toBe(utsHandoffContentSecurityPolicy());
    const html = await response.text();
    expect(html).toContain(`<meta http-equiv="refresh" content="0;url=${origin}/users/sign_in">`);
    expect(html).toContain(`href="${origin}/users/sign_in"`);
    expect(response.headers.getSetCookie()).toEqual([
      `${live.name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
      `${ended.name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
      `__Host-kilo-web-authority-${GENERATION}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
      '__Host-kilo-web-session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
      '__Host-kilo-web-tx-synthetic-state=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
      '__Secure-next-auth.session-token=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
      '__Host-kilo-web-dbsc=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax',
    ]);
  }
);

test('a deployment without browser sessions answers 404 and clears nothing', async () => {
  jest.mocked(existingBrowserSessionSetup).mockReturnValue(null);
  const response = await reset({ origin });
  expect(response.status).toBe(404);
  expect(response.headers.getSetCookie()).toEqual([]);
});
