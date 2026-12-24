/**
 * The app-info request headers the first-party mobile client sends, and the
 * rules every server surface that reads them shares: the request-timing
 * dimensions and the minimum-version gate. The definitions live in
 * `@kilocode/app-shared/app-version` and are re-exported here so existing
 * web-shared callers keep one import path.
 *
 * Pure: no `server-only`, no database, so both a bare timing line builder and
 * the gate in front of the tRPC procedures can import it.
 */

export {
  APP_CLIENT_HEADER,
  APP_PLATFORM_HEADER,
  APP_VERSION_HEADER,
  APP_VERSION_MAX_LENGTH,
  APP_VERSION_PATTERN,
  KNOWN_PLATFORMS,
  MOBILE_CLIENT,
  REQUEST_ID_HEADER,
  REQUEST_ID_PATTERN,
  appPlatformForOs,
  isAppVersion,
  isKnownPlatform,
  isMobileClient,
  isRequestId,
  type KnownPlatform,
} from '@kilocode/app-shared/app-version';

/**
 * Anything that reads a request header by name: `Headers`, a Next request's
 * header list, or a fake in a test.
 */
export type AppHeaderList = { get(name: string): string | null };
