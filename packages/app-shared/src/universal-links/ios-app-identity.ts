import { aasaComponents } from './routes';
import type { AasaComponent } from './routes';

/** Canonical Apple team identifier for the Kilo iOS app. */
export const IOS_TEAM_ID = 'X96D76J65Z';

/** Canonical Apple bundle identifier for the Kilo iOS app. */
export const IOS_BUNDLE_ID = 'com.kilocode.kiloapp';

/** Canonical Apple app identifier (`<team>.<bundle>`) used by AASA and Apple services. */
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
