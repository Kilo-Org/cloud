import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import {
  impact_attribution_touch_suppressions,
  impact_attribution_touches,
} from '@kilocode/db/schema';
import { ImpactReferralProduct } from '@kilocode/db/schema-types';
import { auditLogRetentionCron } from '@/lib/audit-log-retention';

export const maxDuration = 300;

export const GET = auditLogRetentionCron({
  jobName: 'web.cleanup_impact_attribution_touches',
  deletedCountField: 'deleted_impact_attribution_touches_count',
  retentionDays: 0,
  source: {
    table: impact_attribution_touches,
    id: impact_attribution_touches.id,
    createdAt: impact_attribution_touches.expires_at,
    beforeDelete: async ({ tx, ids }) => {
      const expiredTouches = await tx
        .selectDistinct({
          userId: impact_attribution_touches.user_id,
          product: impact_attribution_touches.product,
        })
        .from(impact_attribution_touches)
        .where(
          and(
            inArray(impact_attribution_touches.id, ids),
            isNotNull(impact_attribution_touches.user_id),
            eq(impact_attribution_touches.product, ImpactReferralProduct.KiloPass)
          )
        );

      const suppressions = expiredTouches.flatMap(touch =>
        touch.userId ? [{ user_id: touch.userId, product: touch.product }] : []
      );
      if (suppressions.length > 0) {
        await tx
          .insert(impact_attribution_touch_suppressions)
          .values(suppressions)
          .onConflictDoNothing();
      }
    },
  },
});
