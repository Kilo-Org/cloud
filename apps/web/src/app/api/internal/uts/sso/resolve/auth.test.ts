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

const call = (body: object) =>
  POST(
    new Request('http://localhost:3000/api/internal/uts/sso/resolve', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  );
const resolveScope = { kind: 'domain', domain: 'example.test' };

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

it('refuses a token carrying only a sign-in scope', async () => {
  tokenCarrying('web:uts-sign-in.resolve');
  expect((await call(resolveScope)).status).toBe(403);
});

it('refuses a token carrying only the organizations list scope', async () => {
  tokenCarrying('web:uts-orgs.list');
  expect((await call(resolveScope)).status).toBe(403);
});

it('admits a token carrying the resolve scope to the route', async () => {
  tokenCarrying('web:uts-sso.resolve');
  // The malformed body proves the request passed grant verification and failed validation.
  expect((await call({ kind: 'domain', domain: 'not a domain' })).status).toBe(400);
});
