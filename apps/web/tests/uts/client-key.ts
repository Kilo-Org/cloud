import { createHash, generateKeyPairSync } from 'node:crypto';

/**
 * The generated `kilo-web` private JWK of this run. The Playwright config creates it for the app
 * server; workers inherit the environment, so the fake UTS verifies with the same key.
 */
export function fakeUtsClientKey(): string {
  const existing = process.env.E2E_FAKE_UTS_CLIENT_KEY;
  if (existing) return existing;
  const { crv, kty, x, d } = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const thumbprint = createHash('sha256')
    .update(JSON.stringify({ crv, kty, x }))
    .digest('base64url');
  const key = JSON.stringify({
    kty,
    crv,
    alg: 'EdDSA',
    use: 'sig',
    kid: `kilo-web-${thumbprint}`,
    x,
    d,
  });
  process.env.E2E_FAKE_UTS_CLIENT_KEY = key;
  return key;
}

/** The app server environment that serves UTS browser sessions checked by the fake UTS. */
export function fakeUtsAppEnv() {
  return {
    // UTS browser sessions are served locally only with `VERCEL` unset and these labels.
    VERCEL_ENV: 'development',
    VERCEL_TARGET_ENV: 'development',
    // A local STS would replace the client key below.
    STS_URL: '',
    UTS_KILO_WEB_CLIENT_KEY: fakeUtsClientKey(),
  };
}
