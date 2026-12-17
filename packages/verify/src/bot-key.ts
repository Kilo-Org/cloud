import { z } from 'zod';
import type { CredentialLookupResult } from './pat';

/**
 * The org bot key lookup (design 5.3, 7): a `kilo_bot_` credential belongs to an organization
 * instead of a person, so its record carries the organization and no subject. The verifier parses
 * the format offline, asks UTS by the SHA-256 of the whole value, then applies the revocation feed
 * and the same audience/scope/organization rules as a PAT.
 *
 * Lookups run through the PAT resolver's bounds: the per-address limit, one pending lookup per
 * hash, the pending bound, the retry wait after a failure, and a "no such bot key" answer kept as
 * long as a PAT's. A found key is never cached, in the instance or in a shared cache: each request
 * asks UTS under the verifier's deadline, so a revoked key cannot serve out a cached lifetime.
 */
export const BotKeyRecordSchema = z.strictObject({
  botKeyId: z.string().min(1),
  org: z.string().min(1),
  botUserId: z.string().min(1).nullable().optional(),
  audience: z.string().min(1),
  scope: z.string().min(1),
  /** Unix seconds: the earlier of the key's expiry and a flagged key's cutoff. */
  validUntil: z.number().int().nonnegative(),
});
export type BotKeyRecord = z.infer<typeof BotKeyRecordSchema>;

export type BotKeyLookupResult = CredentialLookupResult<BotKeyRecord>;

/** The UTS lookup by the full SHA-256 hash, lowercase hex. The port parses the wire answer. */
export type BotKeyLookup = (hash: string, signal: AbortSignal) => Promise<BotKeyLookupResult>;

export type BotKeyConfig = { lookup: BotKeyLookup };
