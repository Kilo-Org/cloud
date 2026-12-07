import { POST } from './route';

const mockVerify = jest.fn();
jest.mock('@kilocode/verify', () => ({
  ...jest.requireActual('@kilocode/verify'),
  createVerifier: () => ({ verify: (...args: unknown[]) => mockVerify(...args) }),
}));
jest.mock('@/lib/internal-api-auth', () => ({
  ...jest.requireActual('@/lib/internal-api-auth'),
  webStsDeployment: async () => ({
    environment: 'development',
    issuer: 'http://localhost:3000',
    origin: 'http://localhost:3000',
  }),
}));

const call = () =>
  POST(
    new Request('http://localhost:3000/api/internal/uts/sign-in/create', {
      method: 'POST',
      body: JSON.stringify({ provider: 'google' }),
    })
  );

/** Answers each verification with a service token that carries `scope`, and grants no other. */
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

beforeEach(() => mockVerify.mockReset());

it('refuses a token carrying only the resolve scope', async () => {
  tokenCarrying('web:uts-sign-in.resolve');
  expect((await call()).status).toBe(403);
});

it('admits a token carrying the create scope to the route', async () => {
  tokenCarrying('web:uts-sign-in.create');
  // The malformed body proves the request passed grant verification and failed validation.
  expect((await call()).status).toBe(400);
});
