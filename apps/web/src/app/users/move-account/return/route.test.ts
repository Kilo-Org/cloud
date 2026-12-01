import { GET, POST } from './route';

const web = 'http://localhost:3000';
const uts = 'http://localhost:8800';
const receipt = 'r'.repeat(43);

function request(origin: string, parameters: URLSearchParams) {
  return new Request(`${web}/users/move-account/return`, {
    method: 'POST',
    headers: { Origin: origin },
    body: parameters,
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
});

afterEach(() => jest.restoreAllMocks());

it('delivers the receipt in a short HttpOnly cookie and redirects only to the same-origin finish page', async () => {
  const response = await POST(request(uts, new URLSearchParams({ completion_token: receipt })));
  expect(response.status).toBe(303);
  expect(response.headers.get('Location')).toBe('/users/move-account/finish');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.get('Set-Cookie')).toMatch(
    /kilo-guided-completion=.+;.*Max-Age=120;.*HttpOnly;.*SameSite=lax/i
  );
  expect(await response.text()).toBe('');
});

it('does not issue a cookie on navigation or submission from the wrong origin', async () => {
  expect(GET().headers.has('Set-Cookie')).toBe(false);
  const response = await POST(request(web, new URLSearchParams({ completion_token: receipt })));
  expect(response.status).toBe(403);
  expect(response.headers.has('Set-Cookie')).toBe(false);
});

it.each([
  new URLSearchParams({ completion_token: 'too-short' }),
  new URLSearchParams({ completion_token: receipt, continue: '/profile' }),
  new URLSearchParams([
    ['completion_token', receipt],
    ['completion_token', receipt],
  ]),
  new URLSearchParams({ completion_token: 'r'.repeat(129) }),
])('refuses malformed or oversized receipt forms', async parameters => {
  const response = await POST(request(uts, parameters));
  expect(response.status).toBe(400);
  expect(response.headers.has('Set-Cookie')).toBe(false);
});

it('keeps the completion ingress absent unless the feature is enabled', async () => {
  process.env.UTS_GUIDED_ACCOUNT_MIGRATION = 'off';
  expect(GET().status).toBe(404);
  expect(
    (await POST(request(uts, new URLSearchParams({ completion_token: receipt })))).status
  ).toBe(404);
});
