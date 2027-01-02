import { describe, expect, it } from 'vitest';

import {
  CONSENT_ROUTE_HREF,
  CONSENT_ROUTE_PATHS,
  FORCE_UPDATE_ROUTE_HREF,
  GATE_ROUTE_PATHS,
  isConsentRoutePath,
  isForceUpdateRoute,
  isGateRoutePath,
  isTourRoutePath,
  TOUR_ROUTE_HREF,
} from './gate-routes';
import { PICKER_ROUTE_PATHS } from './picker-routes';
import {
  isConcreteLastRouteHref,
  isRecordableLastRoute,
  isUnrestorableLastRouteHref,
  lastRouteHrefFrom,
} from './last-route-recordable';
import { shouldRepairRestoredRoute } from './last-route-repair';

describe('isConcreteLastRouteHref', () => {
  it('accepts a resolved route', () => {
    expect(isConcreteLastRouteHref('/profiles/p1/variables')).toBe(true);
    expect(isConcreteLastRouteHref('/agent-chat/ses_1?at=msg_1')).toBe(true);
  });

  it('rejects a route pattern and an empty href', () => {
    expect(isConcreteLastRouteHref('/profiles/[profileId]/variables')).toBe(false);
    expect(isConcreteLastRouteHref('')).toBe(false);
  });
});

describe('gate route contract', () => {
  it('keeps gate, consent, tour, and force-update checks on the canonical paths', () => {
    for (const path of GATE_ROUTE_PATHS) {
      expect(isGateRoutePath(path), path).toBe(true);
      expect(isGateRoutePath(`/(app)${path}?from=boot`), path).toBe(true);
    }
    for (const path of CONSENT_ROUTE_PATHS) {
      expect(GATE_ROUTE_PATHS).toContain(path);
      expect(isConsentRoutePath(path), path).toBe(true);
      expect(isConsentRoutePath(`/(app)${path}?mode=review`), path).toBe(true);
    }
    expect(isGateRoutePath('/consent-details')).toBe(true);
    expect(isConsentRoutePath('/consent-details')).toBe(true);
    expect(isConsentRoutePath('/tour')).toBe(false);
    expect(isTourRoutePath('/tour')).toBe(true);
    expect(isTourRoutePath('/(app)/tour')).toBe(true);
    expect(isTourRoutePath('/tournaments')).toBe(false);
    expect(isForceUpdateRoute(['force-update'])).toBe(true);
    expect(isForceUpdateRoute(['(auth)', 'login'])).toBe(false);
    expect(isGateRoutePath(FORCE_UPDATE_ROUTE_HREF)).toBe(true);
    expect(isConsentRoutePath(CONSENT_ROUTE_HREF)).toBe(true);
    expect(isTourRoutePath(TOUR_ROUTE_HREF)).toBe(true);
  });
});

describe('isUnrestorableLastRouteHref', () => {
  it('rejects a persisted picker or transient sheet, groups and query included', () => {
    expect(isUnrestorableLastRouteHref('/(app)/consent')).toBe(true);
    expect(isUnrestorableLastRouteHref('/(app)/consent-details?mode=review')).toBe(true);
    expect(isUnrestorableLastRouteHref('/(app)/agent-chat/repo-picker')).toBe(true);
    expect(isUnrestorableLastRouteHref('/(app)/agent-chat/model-picker?routeKey=unscoped')).toBe(
      true
    );
    expect(isUnrestorableLastRouteHref('/(app)/voice-language-picker')).toBe(true);
    expect(isUnrestorableLastRouteHref('/(app)/todos/list-settings?listId=l1')).toBe(true);
  });

  it('accepts the screens a record may reopen', () => {
    expect(isUnrestorableLastRouteHref('/(app)/agent-chat/new?organizationId=org_1')).toBe(false);
    expect(isUnrestorableLastRouteHref('/(app)/agent-chat/ses_1')).toBe(false);
    expect(isUnrestorableLastRouteHref('/(app)/(tabs)/(0_home)')).toBe(false);
  });
});

describe('lastRouteHrefFrom', () => {
  it('keeps the tab-group identity from concrete segments', () => {
    // `usePathname()` reports `/` for a tab root and the global href repeats it;
    // only the segment list names the tab the person left.
    expect(
      lastRouteHrefFrom('/?profileId=%5BprofileId%5D&initial=false', '/', [
        '(app)',
        '(tabs)',
        '(3_profile)',
      ])
    ).toBe('/(app)/(tabs)/(3_profile)');
  });

  it('uses the resolved global href when a segment is a route pattern', () => {
    expect(
      lastRouteHrefFrom('/profiles/p1/variables?initial=false', '/profiles/p1/variables', [
        '(app)',
        '(tabs)',
        '(3_profile)',
        'profiles',
        '[profileId]',
        'variables',
      ])
    ).toBe('/profiles/p1/variables');
  });

  it('keeps the query the screen was opened with', () => {
    expect(
      lastRouteHrefFrom('/profiles/p1/variables?organizationId=o1', '/profiles/p1/variables', [
        '(app)',
        '(tabs)',
        '(3_profile)',
        'profiles',
        '[profileId]',
        'variables',
      ])
    ).toBe('/profiles/p1/variables?organizationId=o1');
  });

  it('drops the launch flag and query values that never resolved', () => {
    expect(
      lastRouteHrefFrom('/agent-chat/ses_1?initial=false', '/agent-chat/ses_1', [
        '(app)',
        'agent-chat',
        'ses_1',
      ])
    ).toBe('/(app)/agent-chat/ses_1');
    expect(
      lastRouteHrefFrom(
        '/profiles/p1/variables?initial=false&organizationId=o1',
        '/profiles/p1/variables',
        ['(app)', '(tabs)', '(3_profile)', 'profiles', '[profileId]', 'variables']
      )
    ).toBe('/profiles/p1/variables?organizationId=o1');
  });

  it('falls back to the pathname when nothing else resolved', () => {
    expect(lastRouteHrefFrom('', '/agent-chat/ses_1', [])).toBe('/agent-chat/ses_1');
  });

  it('returns null when no source names a concrete route', () => {
    expect(lastRouteHrefFrom('', '', [])).toBeNull();
    expect(
      lastRouteHrefFrom('/profiles/[profileId]/variables', '/profiles/[profileId]/variables', [
        '(app)',
        '(tabs)',
        '(3_profile)',
        'profiles',
        '[profileId]',
        'variables',
      ])
    ).toBeNull();
  });
});

describe('isRecordableLastRoute', () => {
  it('records in-app surfaces', () => {
    expect(
      isRecordableLastRoute('/(app)/(tabs)/(3_profile)/profiles/p1/variables', [
        '(app)',
        '(tabs)',
        '(3_profile)',
        'profiles',
        'p1',
        'variables',
      ])
    ).toBe(true);
    expect(isRecordableLastRoute('/(app)/agent-chat/ses_1', ['(app)', 'agent-chat', 'ses_1'])).toBe(
      true
    );
  });

  it('keeps the record on the screen under a bridge picker', () => {
    // A picker sheet's options live in a module map that a fresh JS context
    // starts empty, so reopening one on its own paints the expired shell over
    // the start route. The record must stay on the form that opened it.
    for (const pathname of PICKER_ROUTE_PATHS) {
      expect(isRecordableLastRoute(pathname, ['(app)', ...pathname.slice(1).split('/')])).toBe(
        false
      );
    }
    expect(isRecordableLastRoute('/(app)/agent-chat/new', ['(app)', 'agent-chat', 'new'])).toBe(
      true
    );
  });

  it('records nothing outside the app group', () => {
    expect(isRecordableLastRoute('/(auth)/login', ['(auth)', 'login'])).toBe(false);
    expect(isRecordableLastRoute('/force-update', ['force-update'])).toBe(false);
    expect(isRecordableLastRoute('/', [])).toBe(false);
  });

  it('records nothing on gate and flow-control routes', () => {
    for (const pathname of [
      '/consent',
      '/consent-details',
      '/language-picker',
      '/force-update',
      '/share-gate',
      '/onboarding',
      '/tour',
      '/kilo-pass',
    ]) {
      expect(isRecordableLastRoute(pathname, ['(app)', pathname.slice(1)])).toBe(false);
    }
  });

  it('records nothing on a sheet, so its opener stays the target', () => {
    // Every form sheet is presented over the screen that opened it; the
    // suffixes come from the shared list the tab layer and the layouts keep
    // aligned (see `form sheet route declarations` in tab-press.test.ts).
    for (const segments of [
      ['(app)', 'agent-chat', 'repo-picker'],
      ['(app)', 'voice-language-picker'],
      ['(app)', 'todos', 'list-settings'],
      ['(app)', 'security-agent', '[scope]', 'filter'],
      ['(app)', 'security-agent', '[scope]', 'dismiss', '[id]'],
      ['(app)', 'pr-review', 'owner', 'repo', '1', 'comment-composer'],
      ['(app)', 'profile', 'organization', 'member-limit'],
    ]) {
      expect(
        isRecordableLastRoute(`/${segments.slice(1).join('/')}`, segments),
        segments.join('/')
      ).toBe(false);
    }
    expect(
      isRecordableLastRoute('/pr-review/owner/repo/1', ['(app)', 'pr-review', 'owner', 'repo', '1'])
    ).toBe(true);
  });
});

describe('shouldRepairRestoredRoute', () => {
  it('repairs when the record differs from the restored route', () => {
    expect(
      shouldRepairRestoredRoute({
        recordedHref: '/(app)/(tabs)/(3_profile)/profiles/p1/variables',
        restoredRoute: '/agent-chat/ses_gone',
        launchOpenedAppRoute: false,
      })
    ).toBe(true);
  });

  it('does not repair when the OS restore already reopened the recorded screen', () => {
    expect(
      shouldRepairRestoredRoute({
        recordedHref: '/(app)/agent-chat/ses_1',
        restoredRoute: '/agent-chat/ses_1',
        launchOpenedAppRoute: false,
      })
    ).toBe(false);
  });

  it('repairs a tab the OS restore did not reopen', () => {
    // Both are `/` once the root layout groups are stripped; the tab group is
    // the destination and must keep them apart.
    expect(
      shouldRepairRestoredRoute({
        recordedHref: '/(app)/(tabs)/(3_profile)',
        restoredRoute: '/(app)/(tabs)/(0_home)',
        launchOpenedAppRoute: false,
      })
    ).toBe(true);
  });

  it('does not repair when the recorded tab is already focused', () => {
    expect(
      shouldRepairRestoredRoute({
        recordedHref: '/(app)/(tabs)/(3_profile)',
        restoredRoute: '/(app)/(tabs)/(3_profile)',
        launchOpenedAppRoute: false,
      })
    ).toBe(false);
  });

  it('ignores a layout group that adds no URL segment', () => {
    // The focused route reports its groups in the segment list, while the href
    // a record stores is addressed without them: `(edit)` is a layout, so the
    // same screen must compare equal either way.
    expect(
      shouldRepairRestoredRoute({
        recordedHref: '/(app)/code-reviewer/personal/github/instructions',
        restoredRoute: '/(app)/code-reviewer/personal/github/(edit)/instructions',
        launchOpenedAppRoute: false,
      })
    ).toBe(false);
  });

  it('ignores a query string on the recorded href', () => {
    expect(
      shouldRepairRestoredRoute({
        recordedHref: '/(app)/agent-chat/ses_1?via=push',
        restoredRoute: '/agent-chat/ses_1',
        launchOpenedAppRoute: false,
      })
    ).toBe(false);
  });

  it('does not repair without a record', () => {
    expect(
      shouldRepairRestoredRoute({
        recordedHref: null,
        restoredRoute: '/agent-chat/ses_gone',
        launchOpenedAppRoute: false,
      })
    ).toBe(false);
  });

  it("never repairs a launch that opened one of the app's own routes", () => {
    // The OS hands the same base Intent to a killed task and to a fresh link
    // tap, so the launch link is the only evidence of what this process was
    // started for: the pending consumer opens it, not the recorded route.
    expect(
      shouldRepairRestoredRoute({
        recordedHref: '/(app)/(tabs)/(0_home)',
        restoredRoute: '/(app)/(tabs)/(3_profile)/organization/invoices',
        launchOpenedAppRoute: true,
      })
    ).toBe(false);
  });
});
