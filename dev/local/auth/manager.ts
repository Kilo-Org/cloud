import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { z } from 'zod';
import { localWorkloads } from './local-workloads';
import { localAuthOrigins } from './paths';
import { localFixtureValues } from './state';

const { managerOrigin, stsOrigin } = localAuthOrigins();
const loginSchema = z.object({ identityId: z.literal('sts-local'), jwt: z.string().max(4096) });
const headerSchema = z.object({ alg: z.literal('ES256'), kid: z.string() });
const claimsSchema = z.object({
  iss: z.literal(`${stsOrigin}/manager-auth`),
  aud: z.literal(`${managerOrigin}/identities/sts-local`),
  sub: z.literal('sts:development:refresher'),
  exp: z.number().int(),
});
const keysetSchema = z.object({
  keys: z.array(
    z.object({
      kid: z.string(),
      kty: z.literal('EC'),
      crv: z.literal('P-256'),
      x: z.string(),
      y: z.string(),
    })
  ),
});

async function verifyLogin(jwt: string): Promise<boolean> {
  const [header, payload, signature, extra] = jwt.split('.');
  if (!header || !payload || !signature || extra !== undefined) return false;
  try {
    const protectedHeader = headerSchema.parse(
      JSON.parse(Buffer.from(header, 'base64url').toString())
    );
    const claims = claimsSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString()));
    if (claims.exp <= Date.now() / 1000) return false;
    const response = await fetch(`${stsOrigin}/manager-auth/.well-known/jwks.json`, {
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return false;
    const key = keysetSchema
      .parse(await response.json())
      .keys.find(k => k.kid === protectedHeader.kid);
    return (
      key !== undefined &&
      verify(
        'sha256',
        Buffer.from(`${header}.${payload}`),
        { key: createPublicKey({ key, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
        Buffer.from(signature, 'base64url')
      )
    );
  } catch {
    return false;
  }
}

const fixtures = localFixtureValues(localWorkloads);
const inventory = Object.entries(fixtures).flatMap(([workload, values]) =>
  Object.entries(values).map(([name, value]) => ({
    id: `${workload}/${name}`,
    secretKey: name,
    secretValue: value,
    version: 1,
    type: 'shared',
    secretPath: `/workloads/${workload}`,
    secretValueHidden: false,
  }))
);
let session = { token: '', expiresAt: 0 };

createServer(async (request, response) => {
  const json = (status: number, body: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
  };
  try {
    const url = new URL(request.url ?? '/', managerOrigin);
    if (request.headers.host !== new URL(managerOrigin).host || url.origin !== managerOrigin) {
      return json(403, { error: 'not_loopback' });
    }
    if (request.method === 'GET' && url.pathname === '/health') return json(200, { ok: true });
    if (request.method === 'POST' && url.pathname === '/api/v1/auth/jwt-auth/login') {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > 8192) return json(413, { error: 'too_large' });
        chunks.push(bytes);
      }
      const body = loginSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString()));
      if (!body.success || !(await verifyLogin(body.data.jwt)))
        return json(401, { error: 'invalid_login' });
      if (session.expiresAt < Date.now() + 60_000) {
        session = { token: randomBytes(32).toString('base64url'), expiresAt: Date.now() + 600_000 };
      }
      return json(200, {
        accessToken: session.token,
        expiresIn: Math.floor((session.expiresAt - Date.now()) / 1000),
      });
    }
    if (request.method === 'GET' && url.pathname === '/api/v4/secrets') {
      if (
        session.expiresAt <= Date.now() ||
        request.headers.authorization !== `Bearer ${session.token}`
      ) {
        return json(401, { error: 'invalid_login' });
      }
      if (
        url.searchParams.get('projectId') !== 'kilo-local' ||
        url.searchParams.get('environment') !== 'local'
      ) {
        return json(404, { error: 'not_found' });
      }
      const folder = url.searchParams.get('secretPath');
      if (folder !== '/workloads' && folder !== '/shared') return json(404, { error: 'not_found' });
      return json(200, { secrets: folder === '/workloads' ? inventory : [] });
    }
    return json(404, { error: 'not_found' });
  } catch {
    return json(400, { error: 'invalid_request' });
  }
}).listen(Number(new URL(managerOrigin).port), '127.0.0.1');
