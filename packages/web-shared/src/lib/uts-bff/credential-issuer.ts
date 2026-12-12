import 'server-only';
import { createHash } from 'node:crypto';

/** A comparison value, not a credential: the HttpOnly browser session is still required. */
export function credentialSessionRef(generation: string): string {
  return createHash('sha256').update('uts-access-keys:v1:').update(generation).digest('base64url');
}
