import { describe, expect, it } from 'vitest';

import { isRetiredPushType } from '@kilocode/notifications/schemas';

import {
  NOTIFICATION_HISTORY_FILTERS,
  notificationHistoryCopy,
  notificationHistoryFilters,
  notificationHistoryTarget,
} from '@/lib/notification-history';

const LOW_BALANCE_PARAMS = { organizationName: 'Acme', minimumBalanceUsd: '5' };

describe('notificationHistoryCopy', () => {
  it('renders the stored catalog key and its params in the requested language', () => {
    const copy = notificationHistoryCopy(
      {
        i18nKey: 'internal.lowBalance',
        i18nParams: LOW_BALANCE_PARAMS,
        title: 'stored title',
        body: 'stored body',
      },
      'de'
    );

    expect(copy.headline).toBe('Warnung bei niedrigem Guthaben');
    expect(copy.detail).toBe('Das Guthaben von Acme fiel unter $5');
  });

  it('renders the shared body entry of a security finding row in the requested language', () => {
    const copy = notificationHistoryCopy(
      {
        i18nKey: 'internal.securityFindingSlaBreach',
        i18nParams: {
          severity: 'high',
          findingTitle: 'XSS in admin',
          repoFullName: 'acme/api',
        },
        title: 'SLA breach',
        body: 'XSS in admin in acme/api',
      },
      'es'
    );

    expect(copy).toEqual({
      headline: 'Incumplimiento de SLA',
      detail: 'XSS in admin en acme/api',
    });
  });

  it('translates a finding severity in the row language', () => {
    const row = {
      i18nKey: 'internal.securityFindingNew',
      i18nParams: {
        severity: 'high',
        findingTitle: 'Prototype pollution in left-pad',
        repoFullName: 'acme/api',
      },
      title: 'New security finding (high)',
      body: 'Prototype pollution in left-pad in acme/api',
    };

    expect(notificationHistoryCopy(row, 'pt-BR')).toEqual({
      headline: 'Novo achado de segurança (Nível alto)',
      detail: 'Prototype pollution in left-pad em acme/api',
    });
    expect(notificationHistoryCopy(row, 'en')).toEqual({
      headline: 'New security finding (High)',
      detail: 'Prototype pollution in left-pad in acme/api',
    });
  });

  it('renders English copy for a locale the push catalog does not carry', () => {
    const copy = notificationHistoryCopy(
      { i18nKey: 'internal.lowBalance', i18nParams: LOW_BALANCE_PARAMS, title: '', body: '' },
      'not-a-locale'
    );

    expect(copy).toEqual({
      headline: 'Low balance alert',
      detail: 'Acme balance fell below $5',
    });
  });

  it('falls back to the stored copy when the catalog key no longer exists', () => {
    const copy = notificationHistoryCopy(
      {
        i18nKey: 'internal.retiredKind',
        i18nParams: { anything: 'x' },
        title: 'Stored title',
        body: 'Stored body',
      },
      'de'
    );

    expect(copy).toEqual({ headline: 'Stored title', detail: 'Stored body' });
  });

  it('uses the stored copy for a push that carried no catalog key', () => {
    const copy = notificationHistoryCopy(
      { i18nKey: null, i18nParams: null, title: 'Raw title', body: 'Raw body' },
      'de'
    );

    expect(copy).toEqual({ headline: 'Raw title', detail: 'Raw body' });
  });

  it('leads with the message when the catalog title is only the app name', () => {
    const copy = notificationHistoryCopy(
      {
        i18nKey: 'internal.securityLifecycle',
        i18nParams: null,
        title: 'Kilo',
        body: 'A security check has an update',
      },
      'en'
    );

    expect(copy).toEqual({ headline: 'A security check has an update', detail: null });
  });

  it('resolves the row title from its catalog key, not the stored copy', () => {
    const copy = notificationHistoryCopy(
      {
        i18nKey: 'internal.securityLifecycle',
        i18nParams: null,
        title: 'I-Kilo',
        body: 'Ukuhlola kokuphepha kunokubuyekezwa',
      },
      'zu'
    );

    expect(copy).toEqual({
      headline: 'Ukuhlola kokuphepha kunokubuyekezwa',
      detail: null,
    });
  });

  it('leads with the message of a stored copy that only names the app', () => {
    const copy = notificationHistoryCopy(
      { i18nKey: null, i18nParams: null, title: 'Kilo', body: 'New message' },
      'en'
    );

    expect(copy).toEqual({ headline: 'New message', detail: null });
  });

  it('keeps the title of a session the user named after the app', () => {
    const copy = notificationHistoryCopy(
      {
        i18nKey: 'sessionReady',
        i18nParams: { sessionTitle: 'Kilo' },
        title: 'Kilo',
        body: 'Your Kilo session is ready to control from your phone',
      },
      'en'
    );

    expect(copy).toEqual({
      headline: 'Kilo',
      detail: 'Your Kilo session is ready to control from your phone',
    });
  });
});

describe('notificationHistoryTarget', () => {
  it.each([
    [
      { type: 'cloud_agent_session', cliSessionId: 'ses_1', organizationId: 'org-2' },
      '/(app)/agent-chat/ses_1',
    ],
    [{ type: 'agent_briefing', url: '/agent-briefing' }, '/(app)/agent-briefing'],
  ])('opens the push destination of a %o row without the push marker', (payload, href) => {
    expect(notificationHistoryTarget(payload)?.href).toBe(href);
  });

  it('keeps the other query params and drops only the push marker', () => {
    expect(
      notificationHistoryTarget({ type: 'low_balance', organizationId: 'org-acme' })?.href
    ).toBe('/(app)/(tabs)/(3_profile)/organization/credit-activity?org=org-acme');
    expect(
      notificationHistoryTarget({
        type: 'spend_alert',
        scope: 'organization',
        organizationId: 'org-acme',
      })?.href
    ).toBe('/(app)/(tabs)/(3_profile)/spend-alerts?org=org-acme');
  });

  it('routes a security finding row to its scope', () => {
    expect(
      notificationHistoryTarget({ type: 'security_finding', findingId: 'f-1', scope: 'org-9' })
        ?.href
    ).toBe('/(app)/security-agent/org-9/findings/f-1');
  });

  it('carries the payload the row was recorded from', () => {
    const target = notificationHistoryTarget({
      type: 'cloud_agent_session',
      cliSessionId: 'ses_1',
      organizationId: 'org-2',
    });

    expect(target?.data).toEqual({
      type: 'cloud_agent_session',
      cliSessionId: 'ses_1',
      organizationId: 'org-2',
    });
  });

  it('reports no destination for a payload this app cannot parse', () => {
    expect(notificationHistoryTarget({ type: 'retired_kind' })).toBeNull();
    expect(notificationHistoryTarget({})).toBeNull();
  });

  it('reports no destination for a kind the schema declares but this app retired', () => {
    expect(
      notificationHistoryTarget({
        type: 'chat.message',
        sandboxId: 's1',
        conversationId: 'c1',
        messageId: 'm1',
      })
    ).toBeNull();
    expect(
      notificationHistoryTarget({ type: 'instance-lifecycle', event: 'ready', sandboxId: 's1' })
    ).toBeNull();
    expect(
      notificationHistoryTarget({
        type: 'scheduled-action',
        event: 'scheduled_restart_notice',
        sandboxId: 's1',
      })
    ).toBeNull();
  });
});

describe('isRetiredPushType', () => {
  it.each(['chat.message', 'instance-lifecycle', 'scheduled-action'])(
    'retires a %s row',
    pushType => {
      expect(isRetiredPushType(pushType)).toBe(true);
    }
  );

  it('keeps a kind the app still routes, and anything it does not know', () => {
    expect(isRetiredPushType('cloud_agent_session')).toBe(false);
    expect(isRetiredPushType('low_balance')).toBe(false);
    expect(isRetiredPushType('retired_kind')).toBe(false);
  });
});

describe('notificationHistoryFilters', () => {
  it('offers supported recorded categories behind an "All" chip', () => {
    expect(NOTIFICATION_HISTORY_FILTERS.map(filter => filter.category)).toEqual([
      null,
      'agentAttention',
      'sessionStatus',
      'balanceAlerts',
      'spendAlerts',
      'securityFindings',
    ]);
  });

  it('drops a category the account cannot receive', () => {
    const filters = notificationHistoryFilters({
      balanceAlerts: { available: false },
      securityFindings: { available: false },
    });

    expect(filters.map(filter => filter.category)).toEqual([
      null,
      'agentAttention',
      'sessionStatus',
      'spendAlerts',
    ]);
  });

  it('keeps every chip while availability is unknown or unread', () => {
    expect(notificationHistoryFilters(undefined)).toEqual(NOTIFICATION_HISTORY_FILTERS);
    expect(notificationHistoryFilters({})).toEqual(NOTIFICATION_HISTORY_FILTERS);
  });
});
