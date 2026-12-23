/**
 * Kilo-admin procedures inside mixed namespaces, matched by exact name. Each
 * is called only by a Kilo admin, from admin UI or an admin-only control, and
 * never batched with a non-admin call. `privileged-inventory.test.ts` checks
 * this list against the router in both directions, and the MCP invoke guard
 * and admin edge policy both read it from here.
 */
export const ADMIN_ONLY_TRPC_PROCEDURES = [
  'organizations.reviewAgent.triggerBitbucketCodeReview',
  'organizations.seatPurchases',
  'organizations.sso.addSsoDomain',
  'organizations.sso.createConfig',
  'organizations.sso.deleteConfig',
  'organizations.sso.generateAdminPortalLink',
  'organizations.sso.removeSsoDomain',
  'organizations.updatePlan',
  'organizations.updateSeatsRequired',
  'test.adminHello',
] as const;
