import { POST } from './route';

const mockVerify = jest.fn();
jest.mock('@kilocode/verify', () => ({
  ...jest.requireActual('@kilocode/verify'),
  createVerifier: () => ({ verify: (...args: unknown[]) => mockVerify(...args) }),
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  STS_URL: 'http://localhost:8825',
}));

const call = () =>
  POST(
    new Request('http://localhost:3000/api/internal/uts/sign-in/link', {
      method: 'POST',
      body: JSON.stringify({ provider: 'github' }),
    })
  );
const savedVercel = { env: process.env.VERCEL_ENV, target: process.env.VERCEL_TARGET_ENV };

beforeEach(() => {
  mockVerify.mockReset();
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
});

afterEach(() => {
  if (savedVercel.env === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = savedVercel.env;
  if (savedVercel.target === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = savedVercel.target;
});

function tokenCarrying(scope: string) {
  mockVerify.mockImplementation(async (_request: unknown, required: { scope: string }) =>
    required.scope === scope
      ? {
          ok: true,
          credential: 'access_token',
          issuerKind: 'sts',
          claims: {},
          caller: { kind: 'service', workload: 'uts' },
        }
      : {
          ok: false,
          status: 403,
          error: 'insufficient_scope',
          reason: 'scope_mismatch',
          headers: {},
          body: null,
        }
  );
}

it('refuses a token carrying only the create or resolve scope', async () => {
  tokenCarrying('web:uts-sign-in.create');
  expect((await call()).status).toBe(403);
  tokenCarrying('web:uts-sign-in.resolve');
  expect((await call()).status).toBe(403);
});

it('admits a token carrying the link scope to the route', async () => {
  tokenCarrying('web:uts-sign-in.link');
  // The malformed body proves the request passed grant verification and failed validation.
  expect((await call()).status).toBe(400);
});
