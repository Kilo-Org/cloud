import { BotKeyRecordSchema, type BotKeyRecord } from '@kilocode/sts-contracts';
import type { CredentialLookupResult } from './pat';

export { BotKeyRecordSchema, type BotKeyRecord };

/**
 * The org bot key lookup (design 5.3, 7): a `kilo_bot_` credential belongs to an organization
 * instead of a person, so its record carries the organization and no subject. The verifier parses
 * the format offline, asks UTS by the SHA-256 of the whole value, then applies the revocation feed
 * and the same audience/scope/organization rules as a PAT.
 *
 * Lookups run through the PAT resolver's bounds: the per-address limit, one pending lookup per
 * hash, the pending bound, the retry wait after a failure, a 60 s per-instance positive cache (no
 * shared cache), and a "no such bot key" answer kept as long as a PAT's. The UTS revocation feed
 * overrides the positive cache on every request and calls `forget()` to evict revoked keys.
 */
export type BotKeyLookupResult = CredentialLookupResult<BotKeyRecord>;

/** The UTS lookup by the full SHA-256 hash, lowercase hex. The port parses the wire answer. */
export type BotKeyLookup = (hash: string, signal: AbortSignal) => Promise<BotKeyLookupResult>;

export type BotKeyConfig = { lookup: BotKeyLookup };
