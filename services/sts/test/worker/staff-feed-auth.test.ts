import { STS_UTS_FEED_REVOCATION_READ } from '@kilocode/sts-contracts';
import { decodeJwt } from 'jose';
import { expect, it, vi } from 'vitest';
import { loadPolicies } from '../../src/policy/load';
import { stsFeedAuth } from '../../src/secret-crud/staff-token';
import { defaultMintAuthority, type MintAuthority } from '../../src/tokens/mint';
import { signUnder } from './mint-support';
import { config, env } from './test-env';

/** The shipped `sts` grant, in the test deployment's environment. */
const stsAuthority: MintAuthority = {
  scopes: defaultMintAuthority.scopes,
  policies: loadPolicies({
    'sts.yaml': `
workload: sts
environments: [${config.environment}]
identity:
  kind: worker-binding
secrets: []
scopes: ['${STS_UTS_FEED_REVOCATION_READ.scope}']
`,
  }),
};

it('mints its own feed token once, shares it, and renews it 30 s before exp', async () => {
  signUnder(stsAuthority);
  const signer = vi.spyOn(env.STS_TOKEN_SIGNER_DO, 'getByName');
  const auth = stsFeedAuth(env, config, stsAuthority);
  const signal = new AbortController().signal;

  const [first, concurrent] = await Promise.all([auth(signal), auth(signal)]);
  expect(concurrent).toBe(first);
  expect(signer).toHaveBeenCalledOnce();
  const claims = decodeJwt(first);
  expect(claims).toMatchObject({
    aud: STS_UTS_FEED_REVOCATION_READ.audience,
    scope: STS_UTS_FEED_REVOCATION_READ.scope,
    sub: 'service:sts',
  });
  const exp = claims.exp ?? 0;

  const now = vi.spyOn(Date, 'now').mockReturnValue((exp - 31) * 1000);
  expect(await auth(signal)).toBe(first);
  expect(signer).toHaveBeenCalledOnce();

  now.mockReturnValue((exp - 30) * 1000);
  const renewed = await auth(signal);
  expect(renewed).not.toBe(first);
  expect(signer).toHaveBeenCalledTimes(2);
});

it('fails closed when its policy grants no feed token', async () => {
  signUnder(defaultMintAuthority);
  const empty: MintAuthority = { scopes: defaultMintAuthority.scopes, policies: loadPolicies({}) };
  const auth = stsFeedAuth(env, config, empty);
  await expect(auth(new AbortController().signal)).rejects.toThrow('feed token mint failed');
});
