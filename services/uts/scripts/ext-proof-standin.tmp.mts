/*
 * Temporary proof stand-in (not committed): the profile receiver. It verifies the bearer's signature
 * against the loopback UTS key set and records the expected claims, then answers the profile.
 */
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const JWKS = createRemoteJWKSet(new URL('http://localhost:8801/.well-known/jwks.json'));
const OUT = '/tmp/standin.jsonl';
const ACCEPTED = {
  iss: 'http://localhost:8800',
  env: 'development',
  client_id: 'kilo-extension',
  aud: 'kilo-api',
  scope: 'kilo-api:profile.read',
  sub: 'dev:uts-local',
};

const server = createServer(async (request, response) => {
  const auth = request.headers.authorization ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (request.url !== '/api/profile' || token === '') {
    response.writeHead(404);
    response.end();
    return;
  }
  try {
    const { payload, protectedHeader } = await jwtVerify(token, JWKS, {
      issuer: ACCEPTED.iss,
    });
    const mismatched = Object.entries(ACCEPTED).filter(([key, value]) => payload[key] !== value);
    const record = {
      verified: mismatched.length === 0,
      alg: protectedHeader.alg,
      kid: protectedHeader.kid,
      claims: {
        iss: payload.iss,
        env: payload.env,
        client_id: payload.client_id,
        aud: payload.aud,
        scope: payload.scope,
        sub: payload.sub,
        sid: payload.sid,
      },
      mismatched: mismatched.map(([key]) => key),
    };
    appendFileSync(OUT, `${JSON.stringify(record)}\n`);
    if (!record.verified) {
      response.writeHead(401);
      response.end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ user: { email: 'extension-proof@example.com', id: payload.sub } }));
  } catch (error) {
    appendFileSync(
      OUT,
      `${JSON.stringify({ verified: false, error: error instanceof Error ? error.message : 'unknown' })}\n`
    );
    response.writeHead(401);
    response.end();
  }
});

server.listen(3000, '127.0.0.1', () => console.log('stand-in listening'));
