import { createLocalJWKSet, decodeJwt, jwtVerify } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { CLOUDFLARE_MINTING_TOKEN_SECRET, MINTING_FOLDER } from '../../src/constants';
import { mintingLogin } from '../../src/dos/DeployTokenDO';
import { getSignerStub } from '../../src/dos/stubs';
import { readConfig, type Env } from '../../src/env';
import { InfisicalClient } from '../../src/infisical/client';
import { signManagerAssertion } from '../../src/infisical/sign-manager-assertion';
import { installManager, secret, stubOfflineNetwork, type ManagerMock } from './manager';
import { config, env } from './test-env';

const MINTING_IDENTITY_ID = 'test-minting-identity-id';
const MINTING_VALUE = 'synthetic-minting-value';

afterEach(stubOfflineNetwork);

/** One login the mock manager received, with its JWT as a string. */
function loginOf(manager: ManagerMock, index: number): { identityId: string; jwt: string } {
  const login = manager.loginBodies[index];
  if (
    typeof login !== 'object' ||
    login === null ||
    !('identityId' in login) ||
    !('jwt' in login) ||
    typeof login.identityId !== 'string' ||
    typeof login.jwt !== 'string'
  ) {
    throw new Error('login body did not carry an identity and JWT');
  }
  return { identityId: login.identityId, jwt: login.jwt };
}

describe('minting identity', () => {
  it('derives a login of its own from MINTING_MANAGER_IDENTITY_ID', () => {
    expect(config.minting.identityId).toBe(MINTING_IDENTITY_ID);
    expect(config.minting.login).toEqual({
      issuer: `${config.issuer}/manager-auth`,
      audience: `https://manager.sts-test.invalid/identities/${MINTING_IDENTITY_ID}`,
      subject: 'sts:staging:minting',
    });
    expect(config.manager.identityId).toBe('test-identity-id');
    expect(config.manager.login.subject).toBe('sts:staging:refresher');
  });

  it('authenticates the /ci/minting read with the minting identity, subject and audience', async () => {
    const manager = installManager({
      secrets: [secret(MINTING_FOLDER, CLOUDFLARE_MINTING_TOKEN_SECRET, MINTING_VALUE)],
    });
    const client = new InfisicalClient(config.minting, () =>
      signManagerAssertion(env, config, 'minting')
    );
    expect(await client.readMintingSecret(CLOUDFLARE_MINTING_TOKEN_SECRET)).toEqual({
      status: 'ok',
      value: MINTING_VALUE,
    });

    expect(manager.loginBodies).toHaveLength(1);
    const login = loginOf(manager, 0);
    expect(login.identityId).toBe(MINTING_IDENTITY_ID);
    const { keys } = await getSignerStub(env, config).getJwks();
    await jwtVerify(login.jwt, createLocalJWKSet({ keys }), {
      issuer: `${config.issuer}/manager-auth`,
      audience: `https://manager.sts-test.invalid/identities/${MINTING_IDENTITY_ID}`,
      subject: 'sts:staging:minting',
      algorithms: ['ES256'],
    });
  });

  it('keeps one access token per identity, and the refresher login unchanged', async () => {
    const manager = installManager({
      secrets: [
        secret(MINTING_FOLDER, CLOUDFLARE_MINTING_TOKEN_SECRET, MINTING_VALUE),
        secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'synthetic-workload-value'),
      ],
    });
    const minting = new InfisicalClient(config.minting, () =>
      signManagerAssertion(env, config, 'minting')
    );
    const refresher = new InfisicalClient(config.manager, () => signManagerAssertion(env, config));
    expect(await minting.readMintingSecret(CLOUDFLARE_MINTING_TOKEN_SECRET)).toMatchObject({
      status: 'ok',
    });
    expect(await refresher.readFolder('/workloads', null)).toMatchObject({ status: 'fresh' });
    // A second minting read inside the token's life logs in no more: each identity caches its own.
    expect(await minting.readMintingSecret(CLOUDFLARE_MINTING_TOKEN_SECRET)).toMatchObject({
      status: 'ok',
    });
    expect(manager.loginBodies.map((_body, index) => loginOf(manager, index).identityId)).toEqual([
      MINTING_IDENTITY_ID,
      'test-identity-id',
    ]);
    // Distinct tokens, each reused by its own client: the caches are genuinely per identity.
    expect(manager.reads.map(read => read.authorization)).toEqual([
      `Bearer access-token-${MINTING_IDENTITY_ID}`,
      'Bearer access-token-test-identity-id',
      `Bearer access-token-${MINTING_IDENTITY_ID}`,
    ]);
    expect(decodeJwt(loginOf(manager, 1).jwt)).toMatchObject({
      aud: 'https://manager.sts-test.invalid/identities/test-identity-id',
      sub: 'sts:staging:refresher',
    });
  });

  it('signs the refresher login without a principal on the wire, and the minting one with it', async () => {
    const payloads: unknown[] = [];
    const recordingEnv = {
      STS_SIGNER_DO: {
        getByName: () => ({
          signManagerAssertion: async (identity: unknown): Promise<string> => {
            payloads.push(identity);
            return 'signed-login';
          },
        }),
      },
    } as unknown as Env;

    expect(await signManagerAssertion(recordingEnv, config)).toBe('signed-login');
    expect(await signManagerAssertion(recordingEnv, config, 'minting')).toBe('signed-login');

    // A pre-PR2 SignerDO validates a strict `{ jti, issuedAt }`.
    expect(payloads[0]).toEqual({ jti: expect.any(String), issuedAt: expect.any(Number) });
    expect(payloads[0]).not.toHaveProperty('principal');
    expect(payloads[1]).toMatchObject({ principal: 'minting' });
  });

  it('switches the deploy-token read to the minting identity only when its mode is on', () => {
    const enabled = readConfig(env);
    expect(enabled.mintingIdentityMode).toBe('on');
    expect(mintingLogin(enabled)).toEqual({ manager: enabled.minting, principal: 'minting' });
  });

  it('stages the minting login while the mode stays off, keeping the read on the refresher', () => {
    const staged = readConfig({ ...env, MINTING_MANAGER_IDENTITY_MODE: 'off' });
    // SignerDO prepares that login from the first deploy, before the read switches to it.
    expect(staged.minting.login.subject).toBe('sts:staging:minting');
    const chosen = mintingLogin(staged);
    expect(chosen.principal).toBe('refresher');
    expect(chosen.manager).toBe(staged.manager);
    expect(chosen.manager.identityId).toBe('test-identity-id');
  });

  it('refuses mode on with an empty MINTING_MANAGER_IDENTITY_ID', () => {
    expect(() =>
      readConfig({
        ...env,
        MINTING_MANAGER_IDENTITY_ID: '',
        MINTING_MANAGER_IDENTITY_MODE: 'on',
      })
    ).toThrow(/MINTING_MANAGER_IDENTITY_ID/);
  });

  it('falls back to the refresher login when MINTING_MANAGER_IDENTITY_ID is empty', () => {
    const fallback = readConfig({
      ...env,
      MINTING_MANAGER_IDENTITY_ID: '',
      MINTING_MANAGER_IDENTITY_MODE: 'off',
    });
    expect(fallback.minting).toEqual(fallback.manager);
    expect(fallback.minting.login.subject).toBe('sts:staging:refresher');
  });
});
