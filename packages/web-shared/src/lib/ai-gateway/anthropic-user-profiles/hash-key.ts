import 'server-only';
import { readServerSecrets } from '@kilocode/web-shared/lib/server-secret';

/**
 * The HMAC key for the email hash and reference ID sent to Anthropic. Anthropic
 * only compares hashes with each other, so a secret key loses nothing and keeps
 * the values from being reversed with a list of emails or user IDs. Changing it
 * stops new profiles from matching existing ones.
 */
export const ANTHROPIC_USER_PROFILE_HASH_KEY_NAME = 'ANTHROPIC_USER_PROFILE_HASH_KEY';

const MIN_KEY_BYTES = 32;

/** The key, or `null` when it is missing, not base64, or shorter than 32 bytes. */
export async function readAnthropicUserProfileHashKey(): Promise<Buffer | null> {
  // Node's decoder skips invalid characters and trailing bits, so the value must round-trip.
  // The snapshot read falls back to the environment value only when the bundle marks this name
  // missing, not when another required name is.
  const [raw] = await readServerSecrets([ANTHROPIC_USER_PROFILE_HASH_KEY_NAME]).catch(() => ['']);
  const trimmed = (raw ?? '').trim();
  const key = Buffer.from(trimmed, 'base64');
  const canonical = key.toString('base64');
  if (trimmed !== canonical && trimmed !== canonical.replace(/=+$/, '')) return null;
  return key.length >= MIN_KEY_BYTES ? key : null;
}
