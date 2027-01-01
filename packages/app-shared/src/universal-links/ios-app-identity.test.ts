import { describe, expect, it } from 'vitest';

import { aasaComponents } from './routes';
import {
  IOS_APP_ID,
  IOS_BUNDLE_ID,
  IOS_TEAM_ID,
  appleAppSiteAssociationDocument,
} from './ios-app-identity';

describe('iOS app identity', () => {
  it('defines the canonical team, bundle, and app IDs', () => {
    expect(IOS_TEAM_ID).toBe('X96D76J65Z');
    expect(IOS_BUNDLE_ID).toBe('com.kilocode.kiloapp');
    expect(IOS_APP_ID).toBe('X96D76J65Z.com.kilocode.kiloapp');
  });

  it('builds the Apple App Site Association document from the canonical identity', () => {
    expect(appleAppSiteAssociationDocument()).toEqual({
      applinks: {
        details: [
          {
            appIDs: ['X96D76J65Z.com.kilocode.kiloapp'],
            components: aasaComponents(),
          },
        ],
      },
      webcredentials: {
        apps: ['X96D76J65Z.com.kilocode.kiloapp'],
      },
    });
  });
});
