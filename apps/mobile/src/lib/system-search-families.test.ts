import { describe, expect, it, vi } from 'vitest';

import { SYSTEM_SEARCH_APP_SCHEME_PREFIX } from '../../modules/kilo-system-search/src/system-search-contract';
import { currentRouteHref } from './current-route-href';
import {
  APP_SCHEME,
  canonicalSystemSearchId,
  deeplinkPathFromHref,
  FINDING_HREF_PREFIX,
  INDEXED_LINK_PREFIXES,
  isSystemSearchFamilyLink,
  PULL_REQUEST_HREF_PREFIX,
  SESSION_HREF_PREFIX,
} from './system-search-families';

describe('isSystemSearchFamilyLink', () => {
  it('accepts an app-scheme link into each indexed family', () => {
    expect(isSystemSearchFamilyLink('kiloapp://agent-chat/ses_1')).toBe(true);
    expect(isSystemSearchFamilyLink('kiloapp://pr-review/Kilo-Org/cloud/6234')).toBe(true);
    expect(isSystemSearchFamilyLink('kiloapp://security-agent/personal/findings/f_1')).toBe(true);
  });

  it('accepts the scheme in any case and a family at the route it moved from', () => {
    expect(isSystemSearchFamilyLink('KILOAPP://pr-review/Kilo-Org/cloud/6234')).toBe(true);
    expect(
      isSystemSearchFamilyLink(
        'kiloapp:///(app)/(tabs)/(3_profile)/security-agent/org-1/findings/f'
      )
    ).toBe(true);
  });

  it('accepts the triple-slash app-scheme form', () => {
    expect(isSystemSearchFamilyLink('kiloapp:///pr-review/Kilo-Org/cloud/6234')).toBe(true);
  });

  it('rejects an https link and an app-scheme route outside the indexed families', () => {
    expect(isSystemSearchFamilyLink('https://app.kilo.ai/pr-review/Kilo-Org/cloud/6234')).toBe(
      false
    );
    expect(isSystemSearchFamilyLink('kiloapp:///profile')).toBe(false);
    expect(isSystemSearchFamilyLink('kiloapp:///cloud/sessions')).toBe(false);
    expect(isSystemSearchFamilyLink('kiloapp://pr-review')).toBe(false);
    expect(isSystemSearchFamilyLink('')).toBe(false);
  });

  it('derives each indexed link prefix from its href prefix', () => {
    expect(INDEXED_LINK_PREFIXES).toEqual([
      deeplinkPathFromHref(SESSION_HREF_PREFIX),
      deeplinkPathFromHref(PULL_REQUEST_HREF_PREFIX),
      deeplinkPathFromHref(FINDING_HREF_PREFIX),
    ]);
  });

  it('shares the retired security-agent mapping with currentRouteHref', () => {
    expect(currentRouteHref('/(app)/(tabs)/(3_profile)/security-agent')).toBe(
      '/(app)/security-agent'
    );
    expect(currentRouteHref('/(app)/(tabs)/(3_profile)/security-agent?tab=findings')).toBe(
      '/(app)/security-agent?tab=findings'
    );
    expect(currentRouteHref('/(app)/(tabs)/(3_profile)/security-agent-extra')).toBe(
      '/(app)/(tabs)/(3_profile)/security-agent-extra'
    );
  });

  it('rewrites retired routes from the shared system-search contract', async () => {
    vi.resetModules();
    vi.doMock('../../modules/kilo-system-search/src/system-search-contract', () => ({
      SYSTEM_SEARCH_MOVED_HREF_PREFIXES: [
        ['/(app)/(tabs)/(3_profile)/shared-probe', '/(app)/shared-probe'],
      ],
    }));
    try {
      const shared = await import('./current-route-href');
      expect(shared.currentRouteHref('/(app)/(tabs)/(3_profile)/shared-probe?tab=1')).toBe(
        '/(app)/shared-probe?tab=1'
      );
    } finally {
      vi.doUnmock('../../modules/kilo-system-search/src/system-search-contract');
      vi.resetModules();
    }
  });

  it('maps an id indexed before a route moved to the current prefix', () => {
    expect(
      canonicalSystemSearchId('/(app)/(tabs)/(3_profile)/security-agent/org-1/findings/f-1')
    ).toBe('/(app)/security-agent/org-1/findings/f-1');
    expect(canonicalSystemSearchId('/(app)/security-agent/personal/findings/f-1')).toBe(
      '/(app)/security-agent/personal/findings/f-1'
    );
    expect(canonicalSystemSearchId('/(app)/agent-chat/ses_1')).toBe('/(app)/agent-chat/ses_1');
  });

  it('names the scheme the indexed links carry', () => {
    expect(APP_SCHEME).toBe(SYSTEM_SEARCH_APP_SCHEME_PREFIX);
  });
});
