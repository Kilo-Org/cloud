import { z } from 'zod';
import type { IdentityStore } from './client';
import { BOT_KEY_STATUSES } from './enums';

/**
 * PAT and org bot key lookups, the only statements the PAT Hyperdrive config runs. Each calls a
 * stored function that probes the unique index on the token hash; no row means the token is
 * unknown, revoked, expired, owned by a blocked account, or (for a bot key) past its flagged
 * cutoff.
 */

export const PatLookupRowSchema = z.strictObject({
  pat_id: z.uuid(),
  account_id: z.string(),
  audience: z.string(),
  scope: z.string(),
  org_id: z.uuid().nullable(),
  expires_at: z.date(),
});

export const BotKeyLookupRowSchema = z.strictObject({
  bot_key_id: z.uuid(),
  org_id: z.uuid(),
  audience: z.string(),
  scope: z.string(),
  status: z.enum(BOT_KEY_STATUSES),
  valid_until: z.date(),
});

const TokenHashSchema = z
  .instanceof(Uint8Array)
  .refine(value => value.byteLength === 32, 'expected a 32-byte SHA-256 hash');

export type PatLookupTarget = { audience: string; scope: string };

export function lookupPat(store: IdentityStore, tokenHash: Uint8Array, target?: PatLookupTarget) {
  const hash = TokenHashSchema.parse(tokenHash);
  // The HTTPS wire record rounds expiry down to whole seconds.
  return store.maybeOne(
    target === undefined
      ? { text: 'SELECT * FROM uts.lookup_pat($1)', values: [hash] }
      : {
          text: `SELECT * FROM uts.lookup_pat($1)
                 WHERE audience = $2 AND scope = $3
                   AND expires_at >= date_trunc('second', statement_timestamp()) + interval '1 second'`,
          values: [hash, target.audience, target.scope],
        },
    PatLookupRowSchema
  );
}

export function lookupBotKey(
  store: IdentityStore,
  tokenHash: Uint8Array,
  target?: PatLookupTarget
) {
  const hash = TokenHashSchema.parse(tokenHash);
  // The HTTPS record must name the one inference target, exactly as the PAT lookup does.
  return store.maybeOne(
    target === undefined
      ? { text: 'SELECT * FROM uts.lookup_bot_key($1)', values: [hash] }
      : {
          text: `SELECT * FROM uts.lookup_bot_key($1)
                 WHERE audience = $2 AND scope = $3
                   AND valid_until >= date_trunc('second', statement_timestamp()) + interval '1 second'`,
          values: [hash, target.audience, target.scope],
        },
    BotKeyLookupRowSchema
  );
}
