/**
 * Canonical first-party client identifiers (design 5.5), in a leaf module: no imports, so the
 * scope registry and `clients.ts` can both name them without a cycle (`clients.ts` imports the
 * registry's audience constants). Persisted identifiers stay these literals; this only names them.
 */

/** The CLI, which the VS Code and JetBrains extensions drive (design 5.5). */
export const KILO_CLI_CLIENT_ID = 'kilo-cli';

/** The web BFF of the web app (design 5.1, 5.5). */
export const KILO_WEB_CLIENT_ID = 'kilo-web';

/** The mobile app, which signs in through the system browser (design 5.5). */
export const KILO_MOBILE_CLIENT_ID = 'kilo-mobile';

/** The Pi provider, which signs in through the device grant (design 5.5). */
export const KILO_PI_CLIENT_ID = 'kilo-pi';

export const KILO_EXTENSION_CLIENT_ID = 'kilo-extension';
