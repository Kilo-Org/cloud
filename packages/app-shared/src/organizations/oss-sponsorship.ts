export {
  /**
   * OSS sponsorship tiers are defined once in the zero-dependency entitlement
   * package so the web app, database schema, and email templates share one
   * contract.
   */
  OSS_SPONSORSHIP_TIERS,
  isOssSponsorshipTier,
} from '@kilocode/organization-entitlement';
export type { OssSponsorshipTier } from '@kilocode/organization-entitlement';
