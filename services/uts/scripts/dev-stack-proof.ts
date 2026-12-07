import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { calculateJwkThumbprint, decodeJwt, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { z } from 'zod';
import { authDir, stsOrigin, utsOrigin } from '../../../dev/local/auth/paths';

const account = { id: 'dev:uts-local', email: 'local-developer@example.test' };
const eventService = 'http://localhost:8809';
const scope = 'event-service:events.subscribe';
const localKey = (name: string) =>
  z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .parse(readFileSync(join(authDir, name), 'utf8'));
const web = `web.${localKey('web.identity')}`;
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
const post = (url: string, token: string, data: unknown) =>
  fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: { ...bearer(token), 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });

const bundle = await post(`${stsOrigin}/v1/bundle`, web, {});
assert.equal(bundle.status, 200, 'local STS reads the synthetic manager');
const bundleBody = z
  .object({ secrets: z.record(z.string(), z.object({ value: z.string() })) })
  .parse(await bundle.json());
assert.deepEqual(Object.keys(bundleBody.secrets), ['UTS_KILO_WEB_CLIENT_KEY']);
const signingKey = bundleBody.secrets.UTS_KILO_WEB_CLIENT_KEY?.value;
assert(signingKey, 'local STS serves the Web signing key');
assert(
  z.object({ alg: z.literal('EdDSA'), use: z.literal('sig') }).safeParse(JSON.parse(signingKey))
    .success,
  'local STS serves the canonical Web signing key metadata'
);
console.log('local STS bundle: 200, only Web workload grant');

const mint = await post(`${stsOrigin}/v1/token`, web, {
  tokens: [{ audience: 'uts', scope: 'uts:accounts.read' }],
});
assert.equal(mint.status, 200);
const serviceToken = z
  .object({
    tokens: z.array(z.object({ status: z.literal('issued'), token: z.string() })).length(1),
  })
  .parse(await mint.json()).tokens[0].token;
const check = `${utsOrigin}/internal/accounts/check`;
const input = { app_user_id: account.id };
const allowed = await post(check, serviceToken, input);
assert.equal(allowed.status, 200);
assert.deepEqual(await allowed.json(), { exists: true });
console.log('STS accounts.read → UTS local replica: 200, account exists');

const denied = await post(check, 'uts-dev-sts:web:uts:accounts.read', input);
assert.equal(denied.status, 401);
console.log('former development STS stand-in: 401');

const signedAtAnotherIssuer = await generateKeyPair('EdDSA');
const hosted = await new SignJWT(decodeJwt(serviceToken))
  .setIssuer('https://sts-staging.kiloapps.io')
  .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: 'synthetic-hosted-key' })
  .sign(signedAtAnotherIssuer.privateKey);
assert.equal((await post(check, hosted, input)).status, 401);
console.log('synthetic hosted STS issuer: 401');

const device = await generateKeyPair('EdDSA', { extractable: true });
const jwk = await exportJWK(device.publicKey);
const verifier = randomBytes(32).toString('base64url');
const callback = 'http://127.0.0.1:4100/callback';
const authorize = new URL('/authorize', utsOrigin);
authorize.search = new URLSearchParams({
  response_type: 'code',
  client_id: 'kilo-cli',
  redirect_uri: callback,
  scope,
  state: randomUUID(),
  code_challenge_method: 'S256',
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  dpop_jkt: await calculateJwkThumbprint(jwk),
}).toString();
const approved = await fetch(authorize, {
  redirect: 'manual',
  headers: {
    ...bearer(localKey('uts.fixture-handoff')),
    'x-kilo-local-account': account.id,
    'x-kilo-local-email': account.email,
  },
});
assert.equal(approved.status, 302);
const redirect = new URL(z.string().parse(approved.headers.get('location')));
assert.equal(`${redirect.origin}${redirect.pathname}`, callback);
const code = z.string().min(1).parse(redirect.searchParams.get('code'));
const proof = await new SignJWT({ jti: randomUUID(), htm: 'POST', htu: `${utsOrigin}/token` })
  .setIssuedAt()
  .setProtectedHeader({ alg: 'EdDSA', typ: 'dpop+jwt', jwk })
  .sign(device.privateKey);
const exchanged = await fetch(`${utsOrigin}/token`, {
  method: 'POST',
  redirect: 'error',
  headers: { DPoP: proof },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: 'kilo-cli',
    redirect_uri: callback,
    code_verifier: verifier,
  }),
});
assert.equal(exchanged.status, 200);
const user = z
  .object({
    issued_tokens: z
      .array(z.object({ access_token: z.string(), scope: z.literal(scope) }))
      .length(1),
  })
  .parse(await exchanged.json()).issued_tokens[0].access_token;
assert.equal(decodeJwt(user).sub, account.id);
const admission = await post(`${eventService}/connect-ticket`, user, {});
assert.equal(admission.status, 200);
console.log('UTS CLI authorization + PKCE/DPoP → Event Service: 200');
assert.equal(
  (await post(`${eventService}/connect-ticket`, 'not-a-uts-access-token', {})).status,
  401
);
assert.equal((await post(`${utsOrigin}/__dev/sign`, web, {})).status, 404);
console.log('legacy user bearer: 401; raw signing route: 404');
