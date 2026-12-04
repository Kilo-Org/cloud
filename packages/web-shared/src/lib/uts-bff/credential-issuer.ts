import 'server-only';
import { createHash } from 'node:crypto';

export type CredentialIssuer = 'legacy' | 'manage' | 'uts';

export function credentialIssuer(kind: 'pat' | 'bot'): CredentialIssuer {
  const value = kind === 'pat' ? process.env.PROFILE_PAT_ISSUER : process.env.ORG_BOT_KEY_ISSUER;
  // `manage` is the rollback state: stop creating, but keep managing existing keys.
  return value === 'uts' || value === 'manage' ? value : 'legacy';
}

/** A comparison value, not a credential: the HttpOnly browser session is still required. */
export function credentialSessionRef(generation: string): string {
  return createHash('sha256').update('uts-access-keys:v1:').update(generation).digest('base64url');
}
