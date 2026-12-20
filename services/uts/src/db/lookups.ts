import { audienceOfScope } from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { IdentityStore } from './client';
import { botKeyStatus } from './tables';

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
  scopes: z.array(z.string()).min(1),
  org_id: z.uuid().nullable(),
  sso_organization_id: z.string().nullable(),
  sso_connection_id: z.string().nullable(),
  expires_at: z.date(),
});

export const BotKeyLookupRowSchema = z.strictObject({
  bot_key_id: z.uuid(),
  org_id: z.uuid(),
  bot_user_id: z.string().min(1).nullable(),
  audience: z.string(),
  scope: z.string(),
  status: z.enum(botKeyStatus.enumValues),
  valid_until: z.date(),
});

const TokenHashSchema = z
  .instanceof(Uint8Array)
  .refine(value => value.byteLength === 32, 'expected a 32-byte SHA-256 hash');

export type PatLookupTarget = {
  audience: string;
  /** The one scope the credential must carry, when the route names a single target. */
  scope?: string;
  /** The scopes a route accepts; the statement matches any one. At most one of these is set. */
  scopes?: readonly string[];
};

export async function lookupPat(
  store: IdentityStore,
  tokenHash: Uint8Array,
  target?: PatLookupTarget
) {
  const hash = TokenHashSchema.parse(tokenHash);
  // The HTTPS wire record rounds expiry down to whole seconds. Each STS caller workload receives
  // only the subset of `pat.scopes` that matches its own allowed target scopes.
  const allowed =
    target?.scopes !== undefined
      ? [...target.scopes]
      : target?.scope !== undefined
        ? [target.scope]
        : null;
  const row = await store.maybeOne(
    allowed === null
      ? {
          text: `SELECT * FROM uts.lookup_pat_v3($1)
                 WHERE audience = split_part(scope, ':', 1)`,
          values: [hash],
        }
      : {
          text: `SELECT * FROM uts.lookup_pat_v3($1)
                 WHERE audience = split_part(scope, ':', 1)
                   AND scopes && $2::text[]
                   AND expires_at >= date_trunc('second', statement_timestamp()) + interval '1 second'`,
          values: [hash, allowed],
        },
    PatLookupRowSchema
  );
  if (row === null) return null;
  if (row.audience !== audienceOfScope(row.scope)) return null;
  if (allowed === null) return row;
  const matchedScopes = row.scopes.filter(s => allowed.includes(s));
  const primaryScope = matchedScopes[0];
  if (primaryScope === undefined) return null;
  return {
    ...row,
    audience: audienceOfScope(primaryScope),
    scope: primaryScope,
    scopes: matchedScopes,
  };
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
      ? { text: 'SELECT * FROM uts.lookup_bot_key_v2($1)', values: [hash] }
      : {
          text: `SELECT * FROM uts.lookup_bot_key_v2($1)
                 WHERE audience = $2 AND scope = $3
                   AND valid_until >= date_trunc('second', statement_timestamp()) + interval '1 second'`,
          values: [hash, target.audience, target.scope],
        },
    BotKeyLookupRowSchema
  );
}
