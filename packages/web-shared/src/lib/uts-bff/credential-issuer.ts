import 'server-only';

export type CredentialIssuer = 'legacy' | 'manage' | 'uts';

export function credentialIssuer(kind: 'pat' | 'bot'): CredentialIssuer {
  const value = kind === 'pat' ? process.env.PROFILE_PAT_ISSUER : process.env.ORG_BOT_KEY_ISSUER;
  // `manage` is the rollback state: stop creating, but keep managing existing keys.
  return value === 'uts' || value === 'manage' ? value : 'legacy';
}
