import { randomUUID } from 'node:crypto';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { user_github_app_tokens, user_github_forge_grants } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import { resolveGitHubForgeGrant } from './forge-grant';

const mockServingEnvironment = jest.fn();
jest.mock('@/lib/internal-api-auth', () => ({ webStsDeployment: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session-config'),
  utsBrowserSessionServingEnvironment: (...args: unknown[]) => mockServingEnvironment(...args),
}));

async function liveAuthorization() {
  const user = await insertTestUser();
  const generation = randomUUID();
  const [authorization] = await db
    .insert(user_github_app_tokens)
    .values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      credential_source: 'github_app',
      github_user_id: randomUUID(),
      github_login: 'fixture-login',
      access_token_encrypted: 'opaque',
      access_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      refresh_token_encrypted: 'opaque',
      refresh_token_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      connection_generation: generation,
    })
    .returning({ id: user_github_app_tokens.id });
  return { user, generation, authorizationId: authorization.id };
}

async function bindGrant(authorizationId: string, generation: string, environment: string) {
  const grantId = randomUUID();
  await db.insert(user_github_forge_grants).values({
    authorization_id: authorizationId,
    connection_generation: generation,
    grant_id: grantId,
    environment,
  });
  return grantId;
}

beforeEach(() => {
  mockServingEnvironment.mockReturnValue('development');
});

it('reports no connection when the user has no live standard authorization', async () => {
  const user = await insertTestUser();

  await expect(resolveGitHubForgeGrant(user.id)).resolves.toEqual({ kind: 'not_connected' });
});

it('reports an unenrolled connection when the generation carries no grant', async () => {
  const { user, authorizationId } = await liveAuthorization();

  await expect(resolveGitHubForgeGrant(user.id)).resolves.toEqual({
    kind: 'unenrolled',
    authorizationId,
  });
});

it('reports the binding for the live generation and environment', async () => {
  const { user, generation, authorizationId } = await liveAuthorization();
  const grantId = await bindGrant(authorizationId, generation, 'development');

  await expect(resolveGitHubForgeGrant(user.id)).resolves.toEqual({ kind: 'bound', grantId });
});

it('refuses a grant bound to another environment', async () => {
  const { user, generation, authorizationId } = await liveAuthorization();
  await bindGrant(authorizationId, generation, 'production');

  await expect(resolveGitHubForgeGrant(user.id)).resolves.toEqual({ kind: 'refused' });
});

it('ignores a grant bound to another generation', async () => {
  const { user, authorizationId } = await liveAuthorization();
  await bindGrant(authorizationId, randomUUID(), 'development');

  await expect(resolveGitHubForgeGrant(user.id)).resolves.toEqual({
    kind: 'unenrolled',
    authorizationId,
  });
});

it('reports no connection for a revoked authorization even when a grant remains', async () => {
  const { user, generation, authorizationId } = await liveAuthorization();
  await bindGrant(authorizationId, generation, 'development');
  await db
    .update(user_github_app_tokens)
    .set({ revoked_at: new Date().toISOString() })
    .where(eq(user_github_app_tokens.id, authorizationId));

  await expect(resolveGitHubForgeGrant(user.id)).resolves.toEqual({ kind: 'not_connected' });
});

it('refuses to resolve without a configured UTS environment', async () => {
  mockServingEnvironment.mockReturnValue(null);

  await expect(resolveGitHubForgeGrant('any-user')).rejects.toThrow(
    'GitHub forge issuer is not configured'
  );
});
