import { StoredServiceAccountUserIdSchema, audienceOfScope } from '@kilocode/uts-contracts';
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
  primary_email: z.string().nullable(),
});

export const BotKeyLookupRowSchema = z.strictObject({
  bot_key_id: z.uuid(),
  org_id: z.uuid(),
  bot_user_id: StoredServiceAccountUserIdSchema.nullable(),
  audience: z.string(),
  scope: z.string(),
  status: z.enum(botKeyStatus.enumValues),
  valid_until: z.date(),
});

const TokenHashSchema = z
  .instanceof(Uint8Array)
  .refine(value => value.byteLength === 32, 'expected a 32-byte SHA-256 hash');

/**
 * Target filter shared by {@link lookupPat} and {@link lookupBotKey}.
 *
 * The two lookups interpret the fields incompatibly:
 * - `lookupPat` ignores `audience` (it derives its audience filter from the stored scope) and
 *   accepts either `scope` or `scopes` (where any overlap with the stored scopes matches);
 *   `scopes` takes precedence if both are provided.
 * - `lookupBotKey` matches `audience` and `scope` exactly and ignores `scopes` entirely. A
 *   scopes-only target binds a missing `scope` and silently returns `null`.
 *
 * Callers of {@link lookupBotKey} must always pass both `audience` and `scope`.
 */
export type PatLookupTarget = {
  audience: string;
  /**
   * For {@link lookupPat}: the one scope the credential must carry. For {@link lookupBotKey}:
   * required for an exact match; omitting it causes the lookup to silently return `null`.
   */
  scope?: string;
  /**
   * For {@link lookupPat}: the scopes a route accepts; any overlap with the stored scopes
   * matches, and this takes precedence over `scope`. Ignored by {@link lookupBotKey}.
   */
  scopes?: readonly string[];
};

/**
 * Look up a PAT by hash, optionally filtered by a target.
 *
 * With a target that defines `scopes` or `scope`, the query's audience check
 * (`audience = split_part(scope, ':', 1)`) runs against the stored primary `scope`, and the row
 * must match `target.scopes` (any overlap) when defined or `target.scope` otherwise; `scopes`
 * takes precedence if both are set, and an empty `target.scopes` array is defined and matches
 * nothing. The returned `scope` and `audience` are re-resolved from the first matched stored
 * scope, and the stored `scopes` are narrowed to the matching ones. Expiry is checked with a
 * one-second rounding guard.
 *
 * Without a target, or with a target that defines neither `scope` nor `scopes`, the stored
 * function `uts.lookup_pat_v4` still filters by active status, token expiry, and active account,
 * and the row must still satisfy the stored audience filter (`audience = split_part(scope, ':',
 * 1)`). Scope filtering, scope narrowing, and the one-second expiry rounding guard are skipped,
 * and the row is returned with all stored `scopes`.
 */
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
          text: `SELECT * FROM uts.lookup_pat_v4($1)
                 WHERE audience = split_part(scope, ':', 1)`,
          values: [hash],
        }
      : {
          text: `SELECT * FROM uts.lookup_pat_v4($1)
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

/**
 * Look up an org bot key by hash, optionally filtered by a target.
 *
 * With a target, `audience` and `scope` must match the row exactly; `target.scopes` is ignored,
 * so a scopes-only target binds a missing `scope` and silently returns `null`. Expiry is checked
 * with a one-second rounding guard.
 *
 * Without a target, the stored function `uts.lookup_bot_key_v2` still filters by key expiry and
 * rejects flagged keys past their cutoff. Only the wrapper's exact `audience`/`scope` match and
 * the one-second expiry guard are skipped.
 */
export function lookupBotKey(
  store: IdentityStore,
  tokenHash: Uint8Array,
  target?: PatLookupTarget
) {
  const hash = TokenHashSchema.parse(tokenHash);
  // The HTTPS record must name the one inference target: audience and scope match exactly, and
  // unlike the PAT lookup, target.scopes is not consulted. A missing scope silently binds NULL.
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
