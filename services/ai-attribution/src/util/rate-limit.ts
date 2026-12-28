import { createMiddleware } from 'hono/factory';
import { resError } from '@kilocode/worker-utils';
import type { HonoContext } from '../ai-attribution.worker';

/**
 * Charges the per-user attribution budget. It is mounted after the bearer is verified, so the
 * counter keys on the claimed identity, and before any database lookup, so a caller's own
 * budget bounds what it can cost the service.
 */
export const attributionUserRateLimitMiddleware = createMiddleware<HonoContext>(async (c, next) => {
  // Each key keeps its own counter because a Rate Limit binding counts per key within a
  // location.
  const userOutcome = await c.env.ATTRIBUTION_TRACK_USER_RATE_LIMITER.limit({
    key: c.get('user_id'),
  });
  if (!userOutcome.success) {
    return c.json(resError('Too many attribution requests, slow down'), 429);
  }
  return next();
});

/**
 * Charges the shared per-organization attribution budget. It is mounted after the identity has
 * been admitted, so rejected or non-member callers do not consume the organization's quota.
 */
export const attributionOrgRateLimitMiddleware = createMiddleware<HonoContext>(async (c, next) => {
  const organizationOutcome = await c.env.ATTRIBUTION_TRACK_ORG_RATE_LIMITER.limit({
    key: c.get('organization_id'),
  });
  if (!organizationOutcome.success) {
    return c.json(resError('Too many attribution requests, slow down'), 429);
  }
  return next();
});
