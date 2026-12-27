import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';

const contract = JSON.parse(
  readFileSync(new URL('../src/session-grant-contract.json', import.meta.url), 'utf8')
);

export const sessionGrantVersion = contract.version;
export const sessionGrantAlgorithm = contract.algorithm;
export const sessionGrantType = contract.type;
export const sessionGrantIssuer = contract.issuer;
export const sessionGrantAudience = contract.audience;
export const sessionGrantDefaultTTLSeconds = contract.ttlSeconds;
export const sessionGrantClockSkewSeconds = contract.clockSkewSeconds;
export const sessionGrantRequiredClaims = contract.requiredClaims;

export function signSessionGrant({
  subject,
  tenant,
  environment,
  secret,
  ttlSeconds = sessionGrantDefaultTTLSeconds,
  now = Math.floor(Date.now() / 1000),
}) {
  const header = Buffer.from(
    JSON.stringify({ alg: sessionGrantAlgorithm, typ: sessionGrantType })
  ).toString('base64url');
  const claims = Buffer.from(
    JSON.stringify({
      version: sessionGrantVersion,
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
