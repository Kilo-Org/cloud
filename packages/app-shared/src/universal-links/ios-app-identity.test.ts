import { describe, expect, it } from 'vitest';

import {
  IOS_APP_ID,
  IOS_BUNDLE_ID,
  IOS_TEAM_ID,
  appleAppSiteAssociationDocument,
} from './ios-app-identity';
import { aasaComponents } from './routes';

describe('iOS app identity', () => {
  it('defines the canonical team ID, bundle ID, and app ID', () => {
    expect(IOS_TEAM_ID).toBe('X96D76J65Z');
    expect(IOS_BUNDLE_ID).toBe('com.kilocode.kiloapp');
    expect(IOS_APP_ID).toBe('X96D76J65Z.com.kilocode.kiloapp');
  });

  it('builds the Apple App Site Association document from the canonical identity', () => {
    expect(appleAppSiteAssociationDocument()).toEqual({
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
    });
  });
});
