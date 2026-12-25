import { describe, expect, it } from 'vitest';

import { NOTIFICATION_CATEGORY_KEYS } from './notification-categories';
import {
  NOTIFICATION_HISTORY_CATEGORIES,
  RECORDED_NOTIFICATION_PUSH_TYPES,
  RETIRED_NOTIFICATION_PUSH_TYPES,
  isRetiredPushType,
  notificationHistoryEntryForPushData,
} from './notification-history';
import { pushDataSchema, type PushData } from './push-data';

/** Every kind the push schema can carry, read from the schema itself. */
const ALL_PUSH_KINDS = pushDataSchema.options.map(option => option.shape.type.value);

describe('NOTIFICATION_HISTORY_CATEGORIES', () => {
  it('is derived from the shared notification category vocabulary', () => {
    expect([...NOTIFICATION_CATEGORY_KEYS]).toEqual([
      'chatMessages',
      'agentAttention',
      'agentUpdates',
      'sessionStatus',
      'kiloclawActivity',
      'balanceAlerts',
      'spendAlerts',
      'securityFindings',
    ]);
    expect([...NOTIFICATION_HISTORY_CATEGORIES]).toEqual([
      'agentAttention',
      'sessionStatus',
      'balanceAlerts',
      'spendAlerts',
      'securityFindings',
    ]);
    for (const category of NOTIFICATION_HISTORY_CATEGORIES) {
      expect(NOTIFICATION_CATEGORY_KEYS).toContain(category);
    }
  });
});

describe('RETIRED_NOTIFICATION_PUSH_TYPES', () => {
  it('names the retired kinds and keeps them disjoint from recorded kinds', () => {
    expect([...RETIRED_NOTIFICATION_PUSH_TYPES]).toEqual([
      'chat.message',
      'instance-lifecycle',
      'scheduled-action',
    ]);
    for (const pushType of RETIRED_NOTIFICATION_PUSH_TYPES) {
      expect(isRetiredPushType(pushType)).toBe(true);
      expect(RECORDED_NOTIFICATION_PUSH_TYPES as readonly string[]).not.toContain(pushType);
    }
  });

  it('does not retire recorded, unknown, or inherited property names', () => {
    for (const pushType of RECORDED_NOTIFICATION_PUSH_TYPES) {
      expect(isRetiredPushType(pushType)).toBe(false);
    }
    expect(isRetiredPushType('future_kind')).toBe(false);
    expect(isRetiredPushType('toString')).toBe(false);
  });
});

describe('notificationHistoryEntryForPushData', () => {
  it('records the message kinds and leaves every OS-only surface and the account notice out', () => {
    const unrecorded = ALL_PUSH_KINDS.filter(
      kind => !(RECORDED_NOTIFICATION_PUSH_TYPES as readonly string[]).includes(kind)
    );

    // The OS-only surfaces with nothing to reopen from a list (the aggregate
    // glanceable and the followed-session live update), and the
    // account-security notice, whose email is its durable record.
    expect(unrecorded.sort()).toEqual([
      'account_security',
      'active_agents_glanceable',
      'session_live_update',
    ]);
  });

  it('maps each recorded kind to its settings category', () => {
    const cases: { data: PushData; category: string | null }[] = [
      {
        data: { type: 'cloud_agent_session', cliSessionId: 'session', category: 'attention' },
        category: 'agentAttention',
      },
      {
        data: { type: 'cloud_agent_session', cliSessionId: 'session', category: 'status' },
        category: 'sessionStatus',
      },
      // An omitted tag is a status push: the rolling-deploy default the
      // dispatch gate applies.
      { data: { type: 'cloud_agent_session', cliSessionId: 'session' }, category: 'sessionStatus' },
      { data: { type: 'low_balance', organizationId: 'org' }, category: 'balanceAlerts' },
      { data: { type: 'spend_alert', scope: 'personal' }, category: 'spendAlerts' },
      {
        data: { type: 'security_finding', findingId: 'finding', scope: 'personal' },
        category: 'securityFindings',
      },
      {
        data: {
          type: 'security_lifecycle',
          event: 'remediation_queued',
          findingId: 'finding',
          scope: 'personal',
        },
        category: 'securityFindings',
      },
      // Briefings have no settings category; they appear under All only.
      { data: { type: 'agent_briefing', url: '/agent-briefing' }, category: null },
    ];

    for (const { data, category } of cases) {
      const entry = notificationHistoryEntryForPushData(data);
      expect(entry).toEqual({ pushType: data.type, category });
      if (entry?.category !== null && entry !== null) {
        expect(NOTIFICATION_HISTORY_CATEGORIES).toContain(entry.category);
      }
    }
  });

  it('returns null for every unrecorded kind', () => {
    for (const kind of ALL_PUSH_KINDS) {
      if ((RECORDED_NOTIFICATION_PUSH_TYPES as readonly string[]).includes(kind)) continue;
      // The resolver only reads `type` (and `category` on a session push), so a
      // discriminator-only sample is enough to prove the gate.
      expect(notificationHistoryEntryForPushData({ type: kind } as PushData)).toBeNull();
    }
  });

  it('returns null for a kind the rules table does not know', () => {
    // A payload reaches the worker unparsed, so a kind outside the union can
    // arrive at runtime; it must be skipped, never made to throw. The double
    // cast builds that unreachable-in-types payload on purpose.
    const payload = { type: 'future_kind' } as unknown as PushData;
    expect(notificationHistoryEntryForPushData(payload)).toBeNull();
    // A name the table only inherits from `Object.prototype` is not a kind.
    expect(
      notificationHistoryEntryForPushData({ type: 'toString' } as unknown as PushData)
    ).toBeNull();
  });
});
