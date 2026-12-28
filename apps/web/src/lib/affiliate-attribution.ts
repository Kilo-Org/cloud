import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { user_affiliate_attributions } from '@kilocode/db/schema';
import type { AffiliateProvider } from '@kilocode/db/schema-types';
import { and, eq } from 'drizzle-orm';

export async function getAffiliateAttribution(userId: string, provider: AffiliateProvider) {
  return await db.query.user_affiliate_attributions.findFirst({
    where: and(
      eq(user_affiliate_attributions.user_id, userId),
      eq(user_affiliate_attributions.provider, provider)
    ),
  });
}
