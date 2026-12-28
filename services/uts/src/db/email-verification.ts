import { sql, type SQL } from 'drizzle-orm';
import { accounts, signInMethods } from './schema';

/**
 * Whether a sign-in method proved the account's primary email. The ID Token's `email_verified`
 * claim and `/userinfo` both read this one predicate, so the two OIDC surfaces cannot disagree.
 */
export function primaryEmailVerified(): SQL<boolean> {
  // Each column sits in its own SQL chunk: Drizzle strips the table qualifier from direct
  // Column chunks in a single-table selection, which would make the subquery's `id` resolve to
  // `sign_in_methods.id` (uuid) instead of the outer `accounts.id`.
  const accountId = sql`${accounts.id}`;
  const primaryEmail = sql`${accounts.primaryEmail}`;
  const methodAccountId = sql`${signInMethods.accountId}`;
  const verifiedEmail = sql`${signInMethods.verifiedEmail}`;
  return sql<boolean>`EXISTS (SELECT 1 FROM ${signInMethods} WHERE ${methodAccountId} = ${accountId} AND ${verifiedEmail} = ${primaryEmail})`;
}
