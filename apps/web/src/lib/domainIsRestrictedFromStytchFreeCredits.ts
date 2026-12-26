import type { User } from '@kilocode/db/schema';
import { kilocode_users } from '@kilocode/db/schema';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { eq, sql } from 'drizzle-orm';

const MAX_FREE_CREDIT_USERS_PER_DOMAIN = 5;

export const domainIsRestrictedFromStytchFreeCredits = async (user: User): Promise<boolean> => {
  if (
    user.hosted_domain === hosted_domain_specials.non_workspace_google_account ||
    user.hosted_domain === hosted_domain_specials.anaconda ||
    user.hosted_domain === hosted_domain_specials.github ||
    user.hosted_domain === hosted_domain_specials.fake_devonly
  ) {
    return false; //we're not sure this is wise, but... let's find out.
  } else if (!user.hosted_domain) {
    return true; //shouldn't be possible; we auto-backfill hosted_domain on legacy accounts upon login.  Also, none of the new accounts have hosted_domain missing.
  }

  const rows = await db
    .select({ one: sql<number>`1` })
    .from(kilocode_users)
    .where(eq(kilocode_users.hosted_domain, user.hosted_domain))
    .limit(MAX_FREE_CREDIT_USERS_PER_DOMAIN + 1);
  const restricted = rows.length > MAX_FREE_CREDIT_USERS_PER_DOMAIN;
  logExceptInTest(
    `Domain: ${user.hosted_domain}, User Count: ${
      restricted ? `>${MAX_FREE_CREDIT_USERS_PER_DOMAIN}` : rows.length
    }`
  );
  return restricted;
};
