import { describe, expect, it } from 'vitest';
import {
  readGitAssertionSigningKey,
  readGitAssertionVerifyingKeys,
  signGitUserAssertion,
  verifyGitUserAssertion,
} from './git-token-assertion.js';

const GITLAB_ROUTE = '/internal/gitlab/credentials';
const BITBUCKET_ROUTE = '/internal/bitbucket/workspace-access-token';
const BODY = new Uint8Array(new TextEncoder().encode('{"credential":"project-exact"}'));

async function keyFixture() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const kid = 'test-key';
  const publicKey = { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, kid };
  const signingKey = await readGitAssertionSigningKey(
    JSON.stringify({
      kty: privateJwk.kty,
      crv: privateJwk.crv,
      x: privateJwk.x,
      d: privateJwk.d,
      kid,
    })
  );
  const verifyingKeys = await readGitAssertionVerifyingKeys(JSON.stringify({ keys: [publicKey] }));
  return { signingKey, verifyingKeys };
}

describe('Git user assertion verification', () => {
  it('returns the canonical proof shape without an enrollment field', async () => {
    const { signingKey, verifyingKeys } = await keyFixture();
    const token = await signGitUserAssertion(
      signingKey,
      { kiloUserId: 'user-1' },
      { route: GITLAB_ROUTE, environment: 'development' },
      BODY
    );

    const proof = await verifyGitUserAssertion(token, verifyingKeys, {
      route: GITLAB_ROUTE,
      environment: 'development',
    });

    expect(proof).toMatchObject({ actor: { kiloUserId: 'user-1' } });
    expect(proof).not.toHaveProperty('enrollment');
  });

  it('returns enrollment only when the assertion was signed with it', async () => {
    const { signingKey, verifyingKeys } = await keyFixture();
    const token = await signGitUserAssertion(
      signingKey,
      { kiloUserId: 'user-1' },
      { route: GITLAB_ROUTE, environment: 'development', enrollment: true },
      BODY
    );

    const proof = await verifyGitUserAssertion(token, verifyingKeys, {
      route: GITLAB_ROUTE,
      environment: 'development',
    });

    expect(proof).toMatchObject({ actor: { kiloUserId: 'user-1' }, enrollment: true });
  });

  it('does not admit an enrollment assertion on the fallback route family', async () => {
    const { signingKey, verifyingKeys } = await keyFixture();
    const token = await signGitUserAssertion(
      signingKey,
      { kiloUserId: 'user-1' },
      { route: GITLAB_ROUTE, environment: 'development', enrollment: true },
      BODY
    );

    await expect(
      verifyGitUserAssertion(token, verifyingKeys, {
        route: GITLAB_ROUTE,
        environment: 'development',
        expectedFallback: 'unenrolled',
      })
    ).resolves.toBeNull();
  });

  it('rejects an enrollment assertion outside the GitLab credentials route', async () => {
    const { signingKey, verifyingKeys } = await keyFixture();
    const token = await signGitUserAssertion(
      signingKey,
      { kiloUserId: 'user-1' },
      { route: BITBUCKET_ROUTE, environment: 'development', enrollment: true },
      BODY
    );

    await expect(
      verifyGitUserAssertion(token, verifyingKeys, {
        route: BITBUCKET_ROUTE,
        environment: 'development',
      })
    ).rejects.toThrow('Invalid Git assertion binding');
  });

  it('rejects an assertion carrying both fallback and enrollment claims', async () => {
    const { signingKey, verifyingKeys } = await keyFixture();
    const token = await signGitUserAssertion(
      signingKey,
      { kiloUserId: 'user-1' },
      {
        route: GITLAB_ROUTE,
        environment: 'development',
        fallback: 'unenrolled',
        enrollment: true,
      },
      BODY
    );

    await expect(
      verifyGitUserAssertion(token, verifyingKeys, {
        route: GITLAB_ROUTE,
        environment: 'development',
        expectedFallback: 'unenrolled',
      })
    ).rejects.toThrow('Invalid Git assertion binding');
  });
});
