import { createHash } from 'crypto';

// Gravatar identifies accounts by SHA-256 of the normalized email: https://docs.gravatar.com/rest/hash/
export function getGravatarUrl(email: string, fallback: 'mp' | 'identicon'): string {
  const hash = createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
  return `https://www.gravatar.com/avatar/${hash}?s=80&d=${fallback}`;
}
