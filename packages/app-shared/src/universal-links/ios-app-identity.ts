/**
 * Canonical iOS app identity and Apple app site association document.
 *
 * This module is platform-agnostic TypeScript with no Node-only imports so the
 * web app, the React Native app, and Cloudflare Workers can all derive the same
 * team ID, bundle ID, app ID, and `apple-app-site-association` document from
 * one source of truth.
 */

import { aasaComponents } from './routes';

export const IOS_TEAM_ID = 'X96D76J65Z';

export const IOS_BUNDLE_ID = 'com.kilocode.kiloapp';

export const IOS_APP_ID = `${IOS_TEAM_ID}.${IOS_BUNDLE_ID}`;

export type AppleAppSiteAssociation = {
  applinks: {
    details: Array<{
      appIDs: string[];
      components: ReturnType<typeof aasaComponents>;
    }>;
  };
  webcredentials: {
    apps: string[];
  };
};

/** The Apple App Site Association document served at `/.well-known/apple-app-site-association`. */
export function appleAppSiteAssociationDocument(): AppleAppSiteAssociation {
  return {
    applinks: {
      details: [
        {
          appIDs: [IOS_APP_ID],
          components: aasaComponents(),
        },
      ],
    },
    webcredentials: {
      apps: [IOS_APP_ID],
    },
  };
}
