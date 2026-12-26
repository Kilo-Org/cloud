/** Public Sentry DSN and native init options, shared by JS init
 *  (_layout.tsx) and the config plugin (app.config.ts).
 *  Plain .js because the Expo config loader cannot consume workspace TS
 *  (same reason env-keys.js exists). */
export const SENTRY_DSN =
  'https://618cf025f1c6bdea8043fcd80668fe6b@o4506633492365312.ingest.us.sentry.io/4511110711279616';

// Static privacy and crash-capture options shared by the pre-JS native init
// (SENTRY_NATIVE_OPTIONS) and the JS init in sentry-init.ts. JS init restarts
// the native SDK with its own options, so a single source keeps the two from
// silently diverging.
export const SENTRY_BASE_OPTIONS = {
  dsn: SENTRY_DSN,
  sendDefaultPii: false,
  enableTombstone: true,
  enableMetricKit: true,
  enableAppHangTracking: false,
  // Native crash events get no JS beforeSend. sentry-cocoa records a breadcrumb
  // for every URLSession request with its query in `http.query`. The JS init
  // restarts the native SDK with the same `enableNetworkBreadcrumbs: false`
  // (sentry-init.ts), so native request breadcrumbs stay off after it too.
  enableNetworkBreadcrumbs: false,
  // Pinned to the native defaults: a screenshot or view tree is not scrubbed.
  attachScreenshot: false,
  attachViewHierarchy: false,
};

export const SENTRY_NATIVE_OPTIONS = {
  ...SENTRY_BASE_OPTIONS,
  tracesSampleRate: 0,
  // This file reaches the native SDK through the Expo plugin, and native init
  // runs before any JS. Leaving the NDK in-process handler off here means a
  // crash in that window can never be replaced by the handler's own
  // std::bad_alloc abort while it parses /proc/self/maps. JS init enables the
  // handler again below Android 12, where no tombstone exists and it is the
  // only native crash source (sentry-init.ts).
  enableNdk: false,
};
