/**
 * Canonical iOS app identity and Apple App Site Association document.
 */

import { aasaComponents, type AasaComponent } from './routes';

export const IOS_TEAM_ID = 'X96D76J65Z';

export const IOS_BUNDLE_ID = 'com.kilocode.kiloapp';

export const IOS_APP_ID = `${IOS_TEAM_ID}.${IOS_BUNDLE_ID}`;

export type AppleAppSiteAssociation = {
  applinks: {
    details: Array<{
      appIDs: string[];
      components: AasaComponent[];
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
