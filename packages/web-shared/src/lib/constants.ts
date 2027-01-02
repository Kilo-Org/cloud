import { IOS_BUNDLE_IDENTIFIER } from '@kilocode/app-shared/universal-links';
import { ORGANIZATION_ID_HEADER, PRODUCTION_APP_URL } from '@kilocode/uts-contracts';
export { ORGANIZATION_ID_HEADER, PRODUCTION_APP_URL };

export const FIRST_TOPUP_BONUS_AMOUNT: number = 0;

export const REFERRAL_BONUS_AMOUNT = 10;

export const PROMO_CREDIT_EXPIRY_HRS = 60 * 24; // 60 days in hours
export const WELCOME_CREDIT_EXPIRY_HRS = 30 * 24; // 30 days in hours
export const OPENCLAW_SECURITY_ADVISOR_BONUS_EXPIRY_HRS = 48; // 2 days in hours

export const allow_fake_login =
  !!process.env.DEBUG_SHOW_DEV_UI &&
  process.env.NODE_ENV !== 'production' &&
  !process.env.VERCEL_ENV;

export const MINIMUM_TOP_UP_AMOUNT = 10;
export const MAXIMUM_TOP_UP_AMOUNT = 10_000;

// LANDING_URL and APP_URL (below) name different sites: LANDING_URL is the
// marketing site, APP_URL the app. The marketing site has a single production
// origin, so VERCEL_TARGET_ENV does not move it.
// APP_URL_OVERRIDE lets a developer point the app at a LAN address or another
// port while the marketing site keeps its own local port, so that override
// does not move it either. A deployment whose app URL moves therefore keeps
// linking to the marketing origin, which is intended.
export const LANDING_URL =
  process.env.NODE_ENV === 'production' ? 'https://kilo.ai' : 'http://localhost:3001';

export type AppUrlEnvironment = {
  appUrlOverride?: string;
  nodeEnv?: string;
  port?: string;
};

export function resolveAppUrl({ appUrlOverride, nodeEnv, port }: AppUrlEnvironment): string {
  if (appUrlOverride) {
    return new URL(appUrlOverride).origin;
  }
  if (nodeEnv === 'production') {
    return PRODUCTION_APP_URL;
  }
  return `http://localhost:${port || '3000'}`;
}

export const APP_URL = resolveAppUrl({
  appUrlOverride: process.env.APP_URL_OVERRIDE,
  nodeEnv: process.env.NODE_ENV,
  port: process.env.PORT,
});

export { ORGANIZATION_TRIAL_DURATION_DAYS as TRIAL_DURATION_DAYS } from '@kilocode/organization-entitlement';

export const AUTOCOMPLETE_MODEL = 'codestral-2508';

export const IS_DEVELOPMENT = process.env.NODE_ENV === 'development';

// Cloud Agent Next WebSocket URL (client-side, inlined at build time)
export const CLOUD_AGENT_NEXT_WS_URL = process.env.NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL ?? '';
// Session Ingest WebSocket URL (client-side, inlined at build time)
// Used by the CLI live transport for real-time event streaming
export const SESSION_INGEST_WS_URL = process.env.NEXT_PUBLIC_SESSION_INGEST_WS_URL ?? '';

// Stripe publishable key (client-side, inlined at build time)
export const STRIPE_PUBLISHABLE_KEY = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? '';

export const EXA_MONTHLY_ALLOWANCE_MICRODOLLARS = 10_000_000;

// Shipped iOS app bundle ID used when APPLE_APP_BUNDLE_ID is unset or empty.
export const DEFAULT_APPLE_APP_BUNDLE_ID = IOS_BUNDLE_IDENTIFIER;

/** Resolve the Apple app bundle ID from configuration, falling back to the shipped app's ID. */
export function resolveAppleAppBundleId(configured?: string): string {
  return configured || DEFAULT_APPLE_APP_BUNDLE_ID;
}
