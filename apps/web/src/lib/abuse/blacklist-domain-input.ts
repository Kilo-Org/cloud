import { regexes } from 'zod';

// A bare label here would block existing accounts across an entire TLD.
export function isBlockableDomain(domain: string) {
  return domain.includes('.') && !domain.endsWith('.') && regexes.hostname.test(domain);
}
