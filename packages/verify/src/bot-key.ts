import { z } from 'zod';

/**
 * The org bot key lookup (design 5.3, 7): a `kilo_bot_` credential belongs to an organization
 * instead of a person, so its record carries the organization and no subject. The verifier parses
 * the format offline, asks UTS by the SHA-256 of the whole value, then applies the revocation feed
 * and the same audience/scope/organization rules as a PAT.
 *
 * The lookup is low-volume (operator-managed keys), so it carries no shared cache: a direct answer
 * under the verifier's deadline keeps a revoked key from serving out a cached lifetime.
 */
export const BotKeyRecordSchema = z.strictObject({
  botKeyId: z.string().min(1),
  org: z.string().min(1),
  audience: z.string().min(1),
  scope: z.string().min(1),
  /** Unix seconds: the earlier of the key's expiry and a flagged key's cutoff. */
  validUntil: z.number().int().nonnegative(),
});
export type BotKeyRecord = z.infer<typeof BotKeyRecordSchema>;

export type BotKeyLookupResult =
  | { status: 'found'; record: BotKeyRecord }
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'unavailable'; retryAfterSeconds: number };

/** The UTS lookup by the full SHA-256 hash, lowercase hex. The port parses the wire answer. */
export type BotKeyLookup = (hash: string, signal: AbortSignal) => Promise<BotKeyLookupResult>;

export type BotKeyConfig = { lookup: BotKeyLookup };

/** A bot key lookup that has not answered by then counts as a failure. */
export const BOT_KEY_LOOKUP_TIMEOUT_MS = 5_000;
