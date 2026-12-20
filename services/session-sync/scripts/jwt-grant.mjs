import { createHmac } from 'node:crypto';

const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');

export function sessionTenant(subject, organizationID) {
  return organizationID
    ? { type: 'organization', id: organizationID }
    : { type: 'user', id: subject };
}

export function sessionGrant(subject, secret, environment, organizationID, ttlSeconds = 300) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      version: 1,
      iss: 'session-sync',
      aud: 'session-sync',
      sub: subject,
      iat: now,
      exp: now + ttlSeconds,
      env: environment,
      tenant: sessionTenant(subject, organizationID),
    })
  ).toString('base64url');
  const input = `${header}.${payload}`;
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`;
}
