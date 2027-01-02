import { classifyBearerFamily } from '@kilocode/verify';

/** Unverified shape selects a verifier; it never authenticates a bearer. */
export function isUtsBearer(token: string): boolean {
  return classifyBearerFamily(token) === 'uts';
}
