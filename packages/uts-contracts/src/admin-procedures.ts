/**
 * Kilo-admin procedures inside mixed namespaces, matched by exact name. Each
 * is called only by a Kilo admin, from admin UI or an admin-only control, and
 * never batched with a non-admin call. Both the MCP issuer guard and the admin
 * edge network policy read this one registry so the security layers cannot drift.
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
