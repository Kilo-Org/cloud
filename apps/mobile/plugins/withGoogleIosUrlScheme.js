const { withInfoPlist } = require('expo/config-plugins');

// RFC 3986 §3.1 URI schemes disallow underscores; restrict the prefix to alphanumerics and hyphens.
const GOOGLE_IOS_CLIENT_ID_PATTERN = /^[0-9]+-[A-Za-z0-9-]+\.apps\.googleusercontent\.com$/;

/**
 * Derives the reversed-DNS iOS OAuth redirect URL scheme required by
 * GoogleSignIn-iOS from `GOOGLE_IOS_CLIENT_ID`.
 */
function reverseGoogleIosClientId(iosClientId) {
  const trimmed = typeof iosClientId === 'string' ? iosClientId.trim() : '';
  if (!GOOGLE_IOS_CLIENT_ID_PATTERN.test(trimmed)) {
    throw new Error(
      `withGoogleIosUrlScheme: invalid GOOGLE_IOS_CLIENT_ID "${trimmed}" (expected "<id>.apps.googleusercontent.com")`
    );
  }
  return trimmed.split('.').reverse().join('.');
}

/**
 * Appends GoogleSignIn-iOS's reversed client ID URL scheme to `CFBundleURLTypes`
 * idempotently without disturbing the app's existing deep-link schemes.
 */
function withGoogleIosUrlScheme(config, options = {}) {
  const rawClientId = typeof options.iosClientId === 'string' ? options.iosClientId.trim() : '';
  if (!rawClientId) {
    return config;
  }
  const scheme = reverseGoogleIosClientId(rawClientId);

  return withInfoPlist(config, mod => {
    const existing = Array.isArray(mod.modResults.CFBundleURLTypes)
      ? mod.modResults.CFBundleURLTypes
      : [];
    const alreadyPresent = existing.some(
      entry => Array.isArray(entry?.CFBundleURLSchemes) && entry.CFBundleURLSchemes.includes(scheme)
    );
    if (!alreadyPresent) {
      mod.modResults.CFBundleURLTypes = [...existing, { CFBundleURLSchemes: [scheme] }];
    }
    return mod;
  });
}

withGoogleIosUrlScheme.reverseGoogleIosClientId = reverseGoogleIosClientId;

module.exports = withGoogleIosUrlScheme;
