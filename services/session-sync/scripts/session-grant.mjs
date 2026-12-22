import { createHmac } from 'node:crypto';

export const sessionGrantIssuer = 'session-sync';
export const sessionGrantAudience = 'session-sync';
export const sessionGrantDefaultTTLSeconds = 300;

export function signSessionGrant({
  subject,
  tenant,
  environment,
  secret,
  ttlSeconds = sessionGrantDefaultTTLSeconds,
  now = Math.floor(Date.now() / 1000),
}) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const claims = Buffer.from(
    JSON.stringify({
      version: 1,
      iss: sessionGrantIssuer,
      aud: sessionGrantAudience,
      sub: subject,
      iat: now,
      exp: now + ttlSeconds,
      env: environment,
      tenant,
    })
  ).toString('base64url');
  const input = `${header}.${claims}`;
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`;
}
