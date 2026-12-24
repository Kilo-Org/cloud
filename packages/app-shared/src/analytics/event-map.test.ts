import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';

import { SECURITY_COMMAND_TYPES } from '@kilocode/app-shared/security-agent';
import { ORGANIZATION_ROLES } from '@kilocode/app-shared/organizations';

import {
  ANALYTICS_DENY_LIST_CARVE_OUTS,
  ANALYTICS_EVENT_SCHEMAS,
  APP_STARTUP_EVENT,
  CLAW_WEATHER_LOCATION_SELECTED_EVENT,
  CLAW_WEATHER_LOCATION_SKIPPED_EVENT,
  CLAW_WEATHER_LOCATION_SOURCES,
  CODE_REVIEW_SETTLED_EVENT,
  CONSENT_OUTCOME_EVENT,
  CONVERSATION_CREATED_EVENT,
  EXTENSION_ACTIVE_EVENT,
  EXTENSION_AGENT_MODES,
  EXTENSION_SIGNED_IN_EVENT,
  EXTENSION_SIGNED_OUT_EVENT,
  EXTENSION_SIGN_IN_SOURCES,
  EXTENSION_SIGN_OUT_REASONS,
  FEEDBACK_SUBMITTED_EVENT,
  KILO_PASS_PURCHASE_CADENCES,
  KILO_PASS_PURCHASE_CHANNELS,
  KILO_PASS_PURCHASE_COMPLETED_EVENT,
  KILO_PASS_PURCHASE_FAILED_EVENT,
  KILO_PASS_PURCHASE_KINDS,
  KILO_PASS_PURCHASE_STARTED_EVENT,
  LEGACY_EVENT_NAMES,
  LOGIN_EVENT,
  LOGOUT_EVENT,
  MESSAGE_SENT_EVENT,
  NOTIFICATION_PERMISSION_RESPONDED_EVENT,
  NOTIFICATION_TOKEN_UPDATED_EVENT,
  ORGANIZATION_MEMBER_INVITED_EVENT,
  ORGANIZATION_MEMBER_JOINED_EVENT,
  PERMISSION_RESPONDED_EVENT,
  PR_OPERATION_SETTLED_EVENT,
  PURCHASE_SETTLED_EVENT,
  QUESTION_ANSWERED_EVENT,
  SECURITY_COMMAND_SETTLED_EVENT,
  SECURITY_INTENT_FOR_COMMAND_TYPE,
  SECURITY_INTENTS,
  SESSION_CREATED_EVENT,
  SESSION_CREATE_SETTLED_EVENT,
  SESSION_VIEWED_EVENT,
  SSH_AUTH_METHODS,
  SSH_CONNECT_FAILED_EVENT,
  SSH_CONNECT_SUCCEEDED_EVENT,
  SSH_EXPORT_EVENT,
  SSH_FAILURE_CATEGORIES,
  SSH_FORWARD_DIRECTIONS,
  SSH_FORWARD_FAILED_EVENT,
  SSH_FORWARD_STARTED_EVENT,
  SSH_IMPORT_EVENT,
  SSH_RECONNECT_EVENT,
  SSH_RECONNECT_OUTCOMES,
  SSH_SANDBOX_TERMINAL_EVENT,
  SSH_SFTP_TRANSFER_EVENT,
  STARTUP_OUTCOMES,
  TERMINAL_PHASE_EVENTS,
  UX_FAILURE_EVENT,
  analyticsCarveOutKeys,
  captureCatalogClientEvent,
  captureCatalogServerEvent,
  deriveDenyListCarveOuts,
  type AcceptedPhaseEventName,
  type AnalyticsEventMap,
  type TerminalOutcomeEventName,
} from './event-map';
import { isProhibitedPropertyKey, redactProhibitedProperties } from './privacy';

const ALL_EVENT_CONSTANTS = [
  SESSION_VIEWED_EVENT,
  MESSAGE_SENT_EVENT,
  SESSION_CREATED_EVENT,
  PERMISSION_RESPONDED_EVENT,
  QUESTION_ANSWERED_EVENT,
  FEEDBACK_SUBMITTED_EVENT,
  ORGANIZATION_MEMBER_INVITED_EVENT,
  KILO_PASS_PURCHASE_STARTED_EVENT,
  KILO_PASS_PURCHASE_COMPLETED_EVENT,
  KILO_PASS_PURCHASE_FAILED_EVENT,
  APP_STARTUP_EVENT,
  CLAW_WEATHER_LOCATION_SELECTED_EVENT,
  CLAW_WEATHER_LOCATION_SKIPPED_EVENT,
  EXTENSION_SIGNED_IN_EVENT,
  EXTENSION_SIGNED_OUT_EVENT,
  CONVERSATION_CREATED_EVENT,
  EXTENSION_ACTIVE_EVENT,
  LOGIN_EVENT,
  LOGOUT_EVENT,
  CONSENT_OUTCOME_EVENT,
  NOTIFICATION_PERMISSION_RESPONDED_EVENT,
  NOTIFICATION_TOKEN_UPDATED_EVENT,
  ORGANIZATION_MEMBER_JOINED_EVENT,
  SSH_CONNECT_SUCCEEDED_EVENT,
  SSH_CONNECT_FAILED_EVENT,
  SSH_RECONNECT_EVENT,
  SSH_SFTP_TRANSFER_EVENT,
  SSH_FORWARD_STARTED_EVENT,
  SSH_FORWARD_FAILED_EVENT,
  SSH_EXPORT_EVENT,
  SSH_IMPORT_EVENT,
  SSH_SANDBOX_TERMINAL_EVENT,
  UX_FAILURE_EVENT,
  SESSION_CREATE_SETTLED_EVENT,
  PR_OPERATION_SETTLED_EVENT,
  SECURITY_COMMAND_SETTLED_EVENT,
  CODE_REVIEW_SETTLED_EVENT,
  PURCHASE_SETTLED_EVENT,
];

type ZodDefProbe = {
  type?: string;
  shape?: Record<string, unknown>;
  options?: readonly z.ZodType[];
  catchall?: { _def?: { type?: string } };
};

function defOf(schema: z.ZodType): ZodDefProbe {
  return (schema as unknown as { _def: ZodDefProbe })._def;
}

/** Every strict-object arm of a schema; dual-client schemas are unions of arms. */
function leafObjectSchemas(schema: z.ZodType): z.ZodType[] {
  const def = defOf(schema);
  if (def.type === 'union') {
    return (def.options ?? []).flatMap(option => leafObjectSchemas(option));
  }
  return [schema];
}

describe('ANALYTICS_EVENT_SCHEMAS', () => {
  it('covers every exported event constant', () => {
    for (const name of ALL_EVENT_CONSTANTS) {
      expect(ANALYTICS_EVENT_SCHEMAS, `missing schema for ${name}`).toHaveProperty(name);
    }
    expect(Object.keys(ANALYTICS_EVENT_SCHEMAS)).toHaveLength(ALL_EVENT_CONSTANTS.length);
  });

  it('defines every schema as a strict object', () => {
    for (const [name, schema] of Object.entries(ANALYTICS_EVENT_SCHEMAS)) {
      const leaves = leafObjectSchemas(schema);
      expect(leaves.length, `${name} must contain an object schema`).toBeGreaterThan(0);
      for (const leaf of leaves) {
        const def = defOf(leaf);
        expect(def.type, `${name} must be an object schema`).toBe('object');
        // zod v4 represents `.strict()` as a `never` catchall on the object.
        expect(def.catchall?._def?.type, `${name} must use .strict()`).toBe('never');
      }
    }
  });

  it('rejects unknown keys on every object schema', () => {
    for (const [name, schema] of Object.entries(ANALYTICS_EVENT_SCHEMAS)) {
      const leaves = leafObjectSchemas(schema);
      expect(leaves.length, `${name} must contain an object schema`).toBeGreaterThan(0);
      for (const leaf of leaves) {
        const def = defOf(leaf);
        if (def.type !== 'object' || !def.shape) {
          continue;
        }
        const shape = def.shape as Record<string, z.ZodType>;
        const valid = Object.fromEntries(
          Object.entries(shape).map(([key, value]) => [key, sampleValue(value)])
        );
        expect(leaf.safeParse(valid).success, `${name} valid payload`).toBe(true);
        expect(
          leaf.safeParse({ ...valid, unexpected_key: 'x' }).success,
          `${name} must reject unknown keys`
        ).toBe(false);
      }
    }
  });
});

/** Builds a value each schema accepts, used to probe unknown-key rejection. */
function sampleValue(schema: z.ZodType): unknown {
  const def = defOf(schema);
  switch (def.type) {
    case 'enum': {
      const entries = (schema as unknown as { _def: { entries?: Record<string, string> } })._def
        .entries;
      return entries ? Object.values(entries)[0] : undefined;
    }
    case 'literal':
      return (schema as unknown as { _def: { values?: readonly unknown[] } })._def.values?.[0];
    case 'boolean':
      return true;
    case 'number':
      return 0;
    case 'string':
      return 'usd';
    case 'optional': {
      const inner = (schema as unknown as { _def: { innerType: z.ZodType } })._def.innerType;
      return sampleValue(inner);
    }
    default:
      throw new Error(`sampleValue does not know schema type ${String(def.type)}`);
  }
}

describe('event name rules', () => {
  const SNAKE_CASE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;

  it('uses snake_case for every event name outside the frozen legacy set', () => {
    for (const name of Object.keys(ANALYTICS_EVENT_SCHEMAS)) {
      if (LEGACY_EVENT_NAMES.has(name)) {
        continue;
      }
      expect(name, `${name} must be snake_case`).toMatch(SNAKE_CASE);
    }
  });
});

describe('phase classification', () => {
  it('classifies every settled event as terminal and the rest as accepted', () => {
    const terminal: TerminalOutcomeEventName[] = [...TERMINAL_PHASE_EVENTS];
    const accepted: AcceptedPhaseEventName[] = [
      SESSION_CREATED_EVENT,
      KILO_PASS_PURCHASE_COMPLETED_EVENT,
      APP_STARTUP_EVENT,
    ];
    expect(terminal).toHaveLength(5);
    for (const name of TERMINAL_PHASE_EVENTS) {
      expect(ANALYTICS_EVENT_SCHEMAS).toHaveProperty(name);
    }
    // session_created is accepted-phase metadata, never a terminal outcome.
    expect(TERMINAL_PHASE_EVENTS).not.toContain(SESSION_CREATED_EVENT);
    expect(accepted.length).toBeGreaterThan(0);
  });

  it('gives every terminal schema the DEC-05 base fields', () => {
    for (const name of TERMINAL_PHASE_EVENTS) {
      const schema = ANALYTICS_EVENT_SCHEMAS[name];
      const shape = defOf(schema).shape ?? {};
      expect(Object.keys(shape), name).toEqual(
        expect.arrayContaining(['source', 'surface', 'phase', 'outcome'])
      );
      expect(schema.safeParse({ phase: 'accepted' }).success).toBe(false);
    }
  });
});

describe('message_sent dual-client payload contract', () => {
  const schema = ANALYTICS_EVENT_SCHEMAS[MESSAGE_SENT_EVENT];

  it('accepts the mobile surface payload', () => {
    expect(schema.safeParse({ surface: 'cloud-agent' }).success).toBe(true);
    expect(schema.safeParse({ surface: 'remote-session' }).success).toBe(true);
  });

  it('accepts the browser extension mode payload', () => {
    for (const mode of EXTENSION_AGENT_MODES) {
      expect(schema.safeParse({ mode }).success, `mode=${mode}`).toBe(true);
    }
  });

  it('rejects empty, mixed, invalid, unknown, and privacy-prohibited payloads', () => {
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ surface: 'cloud-agent', mode: 'safe' }).success).toBe(false);
    expect(schema.safeParse({ surface: 'bogus' }).success).toBe(false);
    expect(schema.safeParse({ mode: 'bogus' }).success).toBe(false);
    expect(schema.safeParse({ mode: 'safe', unexpected_key: 'x' }).success).toBe(false);
    expect(schema.safeParse({ surface: 'cloud-agent', email: 'user@example.test' }).success).toBe(
      false
    );
  });

  it('models the payload as a one-of union at the type level', () => {
    const mobilePayload: AnalyticsEventMap['message_sent'] = { surface: 'cloud-agent' };
    const extensionPayload: AnalyticsEventMap['message_sent'] = { mode: 'safe' };
    // @ts-expect-error message_sent requires one client shape, not an empty payload
    const emptyPayload: AnalyticsEventMap['message_sent'] = {};
    expect([mobilePayload, extensionPayload, emptyPayload]).toHaveLength(3);
  });
});

describe('browser extension event schemas', () => {
  it('accepts every runtime extension payload', () => {
    for (const source of EXTENSION_SIGN_IN_SOURCES) {
      expect(
        ANALYTICS_EVENT_SCHEMAS[EXTENSION_SIGNED_IN_EVENT].safeParse({ source }).success,
        `source=${source}`
      ).toBe(true);
    }
    for (const reason of EXTENSION_SIGN_OUT_REASONS) {
      expect(
        ANALYTICS_EVENT_SCHEMAS[EXTENSION_SIGNED_OUT_EVENT].safeParse({ reason }).success,
        `reason=${reason}`
      ).toBe(true);
    }
    expect(ANALYTICS_EVENT_SCHEMAS[CONVERSATION_CREATED_EVENT].safeParse({}).success).toBe(true);
    expect(
      ANALYTICS_EVENT_SCHEMAS[CONVERSATION_CREATED_EVENT].safeParse({ mode: 'agents' }).success
    ).toBe(true);
    expect(
      ANALYTICS_EVENT_SCHEMAS[CONVERSATION_CREATED_EVENT].safeParse({ surface: 'cloud-agent' })
        .success
    ).toBe(true);
    expect(ANALYTICS_EVENT_SCHEMAS[EXTENSION_ACTIVE_EVENT].safeParse({}).success).toBe(true);
  });

  it('rejects invalid enum values, mixed payloads, unknown keys, and privacy keys', () => {
    const signedInSchema = ANALYTICS_EVENT_SCHEMAS[EXTENSION_SIGNED_IN_EVENT];
    const signedOutSchema = ANALYTICS_EVENT_SCHEMAS[EXTENSION_SIGNED_OUT_EVENT];
    const createdSchema = ANALYTICS_EVENT_SCHEMAS[CONVERSATION_CREATED_EVENT];
    const activeSchema = ANALYTICS_EVENT_SCHEMAS[EXTENSION_ACTIVE_EVENT];

    expect(signedInSchema.safeParse({ source: 'bogus' }).success).toBe(false);
    expect(signedInSchema.safeParse({ source: 'uts', email: 'user@example.test' }).success).toBe(
      false
    );
    expect(signedOutSchema.safeParse({ reason: 'bogus' }).success).toBe(false);
    expect(createdSchema.safeParse({ mode: 'bogus' }).success).toBe(false);
    expect(createdSchema.safeParse({ surface: 'bogus' }).success).toBe(false);
    expect(createdSchema.safeParse({ surface: 'remote-session' }).success).toBe(false);
    expect(createdSchema.safeParse({ surface: 'cloud-agent', mode: 'agents' }).success).toBe(false);
    expect(createdSchema.safeParse({ unexpected_key: 'x' }).success).toBe(false);
    expect(activeSchema.safeParse({ email: 'user@example.test' }).success).toBe(false);
  });

  it('keeps conversation_created backward-compatible for both clients at the type level', () => {
    const mobilePayload: AnalyticsEventMap['conversation_created'] = {
      surface: 'cloud-agent',
    };
    const extensionDefaultPayload: AnalyticsEventMap['conversation_created'] = {};
    const extensionAgentsPayload: AnalyticsEventMap['conversation_created'] = { mode: 'agents' };
    expect([mobilePayload, extensionDefaultPayload, extensionAgentsPayload]).toHaveLength(3);
  });
});

describe('security intent map', () => {
  it('keys the map by the shared command-type authority', () => {
    expect(new Set(Object.keys(SECURITY_INTENT_FOR_COMMAND_TYPE))).toEqual(
      new Set(SECURITY_COMMAND_TYPES)
    );
  });

  it('maps every command type to exactly one intent and covers every intent', () => {
    const commandTypes = Object.keys(SECURITY_INTENT_FOR_COMMAND_TYPE);
    const intents = Object.values(SECURITY_INTENT_FOR_COMMAND_TYPE);

    // The map is a bijection: every command type has exactly one intent and no
    // two command types share an intent.
    expect(commandTypes).toHaveLength(4);
    expect(new Set(intents).size).toBe(commandTypes.length);

    // The intents cover every SECURITY_INTENTS member. `sync` maps to
    // `manual_sync`, so an array-equality assertion between the command types
    // and the intents can never pass.
    expect(new Set(intents)).toEqual(new Set(SECURITY_INTENTS));
  });

  it('pins the exact command-to-intent pairing', () => {
    // A value swap (e.g. `sync: 'dismiss_finding'`) would pass the key-set and
    // value-set assertions above, so pin the whole map. `sync` must map to the
    // legacy ledger intent `manual_sync` that deployed producers emit.
    expect(SECURITY_INTENT_FOR_COMMAND_TYPE).toEqual({
      sync: 'manual_sync',
      dismiss_finding: 'dismiss_finding',
      start_analysis: 'start_analysis',
      apply_auto_remediation: 'apply_auto_remediation',
    });
  });
});

describe('organization_member_invited role schema', () => {
  const invitedSchema = ANALYTICS_EVENT_SCHEMAS[ORGANIZATION_MEMBER_INVITED_EVENT];

  it('accepts every current organization role payload', () => {
    for (const role of ['owner', 'admin', 'member', 'billing_manager']) {
      expect(invitedSchema.safeParse({ role }).success, `role=${role}`).toBe(true);
    }
  });

  it('rejects an unknown role payload', () => {
    expect(invitedSchema.safeParse({ role: 'superadmin' }).success).toBe(false);
  });
});

describe('new accepted-phase privacy-minimal schemas', () => {
  it('accepts the logout empty payload and rejects unknown or privacy keys', () => {
    const schema = ANALYTICS_EVENT_SCHEMAS[LOGOUT_EVENT];
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ unexpected_key: 'x' }).success).toBe(false);
    expect(schema.safeParse({ email: 'user@example.test' }).success).toBe(false);
    expect(schema.safeParse({ token: 'tok' }).success).toBe(false);
  });

  it('accepts consent_outcome payloads and rejects privacy keys and unknown enums', () => {
    const schema = ANALYTICS_EVENT_SCHEMAS[CONSENT_OUTCOME_EVENT];
    expect(schema.safeParse({ action: 'accepted', optional: true }).success).toBe(true);
    expect(schema.safeParse({ action: 'optional_changed', optional: false }).success).toBe(true);
    expect(schema.safeParse({ action: 'revoked', optional: true }).success).toBe(true);
    expect(
      schema.safeParse({ action: 'accepted', optional: true, unexpected_key: 'x' }).success
    ).toBe(false);
    expect(
      schema.safeParse({ action: 'accepted', optional: true, email: 'user@example.test' }).success
    ).toBe(false);
    expect(schema.safeParse({ action: 'accepted', optional: true, token: 'tok' }).success).toBe(
      false
    );
    expect(schema.safeParse({ action: 'bogus', optional: true }).success).toBe(false);
  });

  it('accepts notification_permission_responded payloads and rejects privacy keys and unknown enums', () => {
    const schema = ANALYTICS_EVENT_SCHEMAS[NOTIFICATION_PERMISSION_RESPONDED_EVENT];
    expect(schema.safeParse({ outcome: 'granted' }).success).toBe(true);
    expect(schema.safeParse({ outcome: 'denied' }).success).toBe(true);
    expect(schema.safeParse({ outcome: 'granted', unexpected_key: 'x' }).success).toBe(false);
    expect(schema.safeParse({ outcome: 'granted', email: 'user@example.test' }).success).toBe(
      false
    );
    expect(schema.safeParse({ outcome: 'granted', token: 'tok' }).success).toBe(false);
    expect(schema.safeParse({ outcome: 'bogus' }).success).toBe(false);
  });

  it('accepts notification_token_updated payloads and rejects privacy keys and unknown enums', () => {
    const schema = ANALYTICS_EVENT_SCHEMAS[NOTIFICATION_TOKEN_UPDATED_EVENT];
    expect(schema.safeParse({ action: 'registered' }).success).toBe(true);
    expect(schema.safeParse({ action: 'unregistered' }).success).toBe(true);
    expect(schema.safeParse({ action: 'registered', unexpected_key: 'x' }).success).toBe(false);
    expect(schema.safeParse({ action: 'registered', email: 'user@example.test' }).success).toBe(
      false
    );
    expect(schema.safeParse({ action: 'registered', token: 'tok' }).success).toBe(false);
    expect(schema.safeParse({ action: 'bogus' }).success).toBe(false);
  });
});

describe('organization_member_joined role schema', () => {
  const joinedSchema = ANALYTICS_EVENT_SCHEMAS[ORGANIZATION_MEMBER_JOINED_EVENT];

  it('parses { role } for every organization role', () => {
    for (const role of ORGANIZATION_ROLES) {
      expect(joinedSchema.safeParse({ role }).success, `role=${role}`).toBe(true);
    }
  });

  it('rejects an unknown role payload', () => {
    expect(joinedSchema.safeParse({ role: 'superadmin' }).success).toBe(false);
  });

  it('rejects privacy keys on the role payload', () => {
    expect(joinedSchema.safeParse({ role: 'member', email: 'user@example.test' }).success).toBe(
      false
    );
    expect(joinedSchema.safeParse({ role: 'member', token: 'tok' }).success).toBe(false);
    expect(joinedSchema.safeParse({ role: 'member', unexpected_key: 'x' }).success).toBe(false);
  });
});

describe('SSH client schemas', () => {
  const sshEvents = [
    SSH_CONNECT_SUCCEEDED_EVENT,
    SSH_CONNECT_FAILED_EVENT,
    SSH_RECONNECT_EVENT,
    SSH_SFTP_TRANSFER_EVENT,
    SSH_FORWARD_STARTED_EVENT,
    SSH_FORWARD_FAILED_EVENT,
    SSH_EXPORT_EVENT,
    SSH_IMPORT_EVENT,
    SSH_SANDBOX_TERMINAL_EVENT,
  ] as const;

  it('accepts the allowlisted payload for every event', () => {
    expect(
      ANALYTICS_EVENT_SCHEMAS[SSH_CONNECT_SUCCEEDED_EVENT].safeParse({
        category: 'none',
        authMethod: 'key',
      }).success
    ).toBe(true);
    expect(
      ANALYTICS_EVENT_SCHEMAS[SSH_CONNECT_FAILED_EVENT].safeParse({
        category: 'auth_failed',
        authMethod: 'password',
      }).success
    ).toBe(true);
    expect(
      ANALYTICS_EVENT_SCHEMAS[SSH_RECONNECT_EVENT].safeParse({ outcome: 'succeeded' }).success
    ).toBe(true);
    expect(
      ANALYTICS_EVENT_SCHEMAS[SSH_SFTP_TRANSFER_EVENT].safeParse({
        direction: 'upload',
        outcome: 'failed',
        category: 'permission_denied',
      }).success
    ).toBe(true);
    expect(
      ANALYTICS_EVENT_SCHEMAS[SSH_FORWARD_STARTED_EVENT].safeParse({
        direction: 'local',
        category: 'none',
      }).success
    ).toBe(true);
    expect(
      ANALYTICS_EVENT_SCHEMAS[SSH_FORWARD_FAILED_EVENT].safeParse({
        direction: 'remote',
        category: 'forwarding',
      }).success
    ).toBe(true);
    expect(
      ANALYTICS_EVENT_SCHEMAS[SSH_EXPORT_EVENT].safeParse({
        outcome: 'completed',
        category: 'none',
      }).success
    ).toBe(true);
    expect(
      ANALYTICS_EVENT_SCHEMAS[SSH_IMPORT_EVENT].safeParse({
        outcome: 'failed',
        category: 'invalid_export',
      }).success
    ).toBe(true);
    expect(
      ANALYTICS_EVENT_SCHEMAS[SSH_SANDBOX_TERMINAL_EVENT].safeParse({ outcome: 'connected' })
        .success
    ).toBe(true);
  });

  it('cannot carry free text in any property', () => {
    const freeText = 'user@host:/home/user cat secrets';
    for (const name of sshEvents) {
      const schema = ANALYTICS_EVENT_SCHEMAS[name];
      const shape = (defOf(schema).shape ?? {}) as Record<string, z.ZodType>;
      const valid = Object.fromEntries(
        Object.entries(shape).map(([key, value]) => [key, sampleValue(value)])
      );
      expect(schema.safeParse(valid).success, `${name} valid payload`).toBe(true);
      for (const key of Object.keys(shape)) {
        expect(
          schema.safeParse({ ...valid, [key]: freeText }).success,
          `${name}.${key} must reject free text`
        ).toBe(false);
      }
      for (const extra of ['host', 'username', 'path', 'command']) {
        expect(
          schema.safeParse({ ...valid, [extra]: freeText }).success,
          `${name}.${extra} must be unknown`
        ).toBe(false);
      }
    }
  });

  it('keeps every SSH enum closed to the shared allowlists', () => {
    expect(new Set(SSH_FAILURE_CATEGORIES).size).toBe(SSH_FAILURE_CATEGORIES.length);
    expect(new Set(SSH_RECONNECT_OUTCOMES).size).toBe(SSH_RECONNECT_OUTCOMES.length);
    expect(new Set(SSH_FORWARD_DIRECTIONS)).toEqual(new Set(['local', 'remote']));
  });
});

describe('app_startup validation', () => {
  const startupSchema = ANALYTICS_EVENT_SCHEMAS[APP_STARTUP_EVENT];

  it('accepts the current takeStartupTimings() payload shape', () => {
    expect(
      startupSchema.safeParse({
        outcome: 'app',
        auth_ready: 0,
        splash_hidden: 80,
      }).success
    ).toBe(true);
    expect(
      startupSchema.safeParse({
        outcome: 'force-update',
        auth_ready: 12,
        fonts_ready: 30,
        theme_ready: 40,
        user_ready: 55,
        consent_ready: 70,
        splash_hidden: 85,
      }).success
    ).toBe(true);
    expect(startupSchema.safeParse({ outcome: 'language-error', splash_hidden: 90 }).success).toBe(
      true
    );
    // Mobile emits `restore-error` from the restore-failure bootstrap path.
    expect(startupSchema.safeParse({ outcome: 'restore-error', splash_hidden: 90 }).success).toBe(
      true
    );
  });

  it('accepts every value in STARTUP_OUTCOMES as an outcome', () => {
    for (const outcome of STARTUP_OUTCOMES) {
      expect(startupSchema.safeParse({ outcome }).success, outcome).toBe(true);
    }
  });

  it('keeps the producer payload type identical to the catalog schema type', () => {
    // A payload the mobile producer returns (marks only for gates it observed)
    // must be assignable to the cataloged app_startup type.
    const producerPayload = {
      outcome: 'restore-error',
      auth_ready: 0,
      splash_hidden: 90,
    } satisfies AnalyticsEventMap['app_startup'];
    expectTypeOf(producerPayload).toExtend<AnalyticsEventMap['app_startup']>();

    // Built the way takeStartupTimings() builds it: a typed partial written
    // field by field. The return type must be exactly the cataloged type.
    const buildProducerPayload = (): AnalyticsEventMap['app_startup'] => {
      const payload: AnalyticsEventMap['app_startup'] = { outcome: 'restore-error' };
      payload.splash_hidden = 90;
      return payload;
    };
    expectTypeOf(buildProducerPayload()).toEqualTypeOf<AnalyticsEventMap['app_startup']>();

    // The closed schema type rejects a key the catalog does not define.
    const withUnknownKey: AnalyticsEventMap['app_startup'] = {
      outcome: 'restore-error',
      // @ts-expect-error `unknown_key` is not part of the strict app_startup schema
      unknown_key: 1,
    };
    expect(withUnknownKey).toBeDefined();
  });

  it('rejects an invalid startup outcome', () => {
    expect(startupSchema.safeParse({ outcome: 'invalid' }).success).toBe(false);
    expect(startupSchema.safeParse({ outcome: 'APP' }).success).toBe(false);
    expect(startupSchema.safeParse({ outcome: 'app', auth_ready: 12, email: 'raw' }).success).toBe(
      false
    );
  });

  it('rejects unknown keys, including the privacy deny-list example', () => {
    expect(startupSchema.safeParse({ email: 'raw', outcome: 'invalid' }).success).toBe(false);
    expect(startupSchema.safeParse({ outcome: 'app', unexpected_key: 1 }).success).toBe(false);
  });

  it('rejects non-numeric timing values', () => {
    expect(startupSchema.safeParse({ outcome: 'app', auth_ready: 'slow' }).success).toBe(false);
    expect(startupSchema.safeParse({ outcome: 'app', splash_hidden: true }).success).toBe(false);
  });
});

describe('ux_failure and enriched purchase failure schemas', () => {
  it('accepts bounded ux_failure and rejects free text / unknown keys', () => {
    const schema = ANALYTICS_EVENT_SCHEMAS[UX_FAILURE_EVENT];
    expect(schema.safeParse({ surface: 'web', code: 'save_failed' }).success).toBe(true);
    expect(
      schema.safeParse({ surface: 'web', code: 'network', flow: 'checkout', step: 'submit' })
        .success
    ).toBe(true);
    expect(
      schema.safeParse({ surface: 'web', code: 'network', flow: 'checkout', step: 'submit-1' })
        .success
    ).toBe(false);
    expect(schema.safeParse({ surface: 'web', code: 'user@example.com failed' }).success).toBe(
      false
    );
    expect(schema.safeParse({ surface: 'web', code: 'generic', flow: 'Bad Flow!' }).success).toBe(
      false
    );
    expect(
      schema.safeParse({ surface: 'web', code: 'generic', message: 'free text' }).success
    ).toBe(false);
  });

  it('keeps empty kilo_pass_purchase_failed valid and accepts optional bounded fields', () => {
    const schema = ANALYTICS_EVENT_SCHEMAS[KILO_PASS_PURCHASE_FAILED_EVENT];
    expect(schema.safeParse({}).success).toBe(true);
    expect(
      schema.safeParse({ reason: 'payment_declined', step: 'payment_sheet', duration_ms: 1200 })
        .success
    ).toBe(true);
    expect(schema.safeParse({ reason: 'card 4242 declined for user@example.com' }).success).toBe(
      false
    );
    expect(schema.safeParse({ duration_ms: -1 }).success).toBe(false);
  });
});

describe('privacy deny-list', () => {
  it('rejects prohibited keys across case, separator, acronym, and suffix variants', () => {
    for (const key of [
      // bare terms
      'email',
      'url',
      'repo',
      'prompt',
      'content',
      'token',
      'secret',
      'transaction',
      'comment',
      'message',
      // resource ids
      'session_id',
      'user_id',
      'userId',
      'repo_id',
      'stripe_invoice_id',
      'provider_transaction_id',
      // separator and case variants
      'raw_prompt',
      'Raw_Prompt',
      'rawPrompt',
      'api_token',
      'API_TOKEN',
      'apiToken',
      'password',
      'user_password',
      'passwd',
      'auth_header',
      'api_key',
      'client_credential',
      'secret_value',
      'SECRET_VALUE',
      'secretValue',
      'user_email',
      'user_message',
      'userComment',
      'Email',
      'EMAIL',
      'Comment',
      'Message',
      // letter-suffix variants
      'repository',
      'REPOSITORY',
      'Repositories',
      'emails',
      'prompts',
      'tokens',
      'secrets',
      'comments',
      'messages',
      'repos',
      // repository names and acronym camel case
      'repo_name',
      'repoName',
      'RepositoryName',
      'repo_url',
      'APIToken',
      'ApiToken',
      'OAuthToken',
    ]) {
      expect(isProhibitedPropertyKey(key), key).toBe(true);
    }
  });

  it('allows enum, count, duration, and event-identity keys', () => {
    for (const key of [
      'source',
      'surface',
      'phase',
      'outcome',
      'intent',
      'admission',
      'duration_ms',
      'repo_count',
      'error_count',
      'ok_count',
      'in_organization',
      'skipped',
      'sentiment',
      'role',
      'via',
      'event_uuid',
      'Event_UUID',
      'eventUuid',
    ]) {
      expect(isProhibitedPropertyKey(key), key).toBe(false);
    }
  });

  it('rejects the SSH credential-kind key unless the event declares it', () => {
    for (const key of ['auth_method', 'authMethod', 'Auth_Method']) {
      expect(isProhibitedPropertyKey(key), key).toBe(true);
      expect(isProhibitedPropertyKey(key, analyticsCarveOutKeys(SSH_CONNECT_SUCCEEDED_EVENT))).toBe(
        false
      );
    }
  });

  it('derives the carve-outs from the schemas that declare them', () => {
    expect([...ANALYTICS_DENY_LIST_CARVE_OUTS.keys()]).toEqual([
      SSH_CONNECT_SUCCEEDED_EVENT,
      SSH_CONNECT_FAILED_EVENT,
    ]);
    for (const name of [SSH_CONNECT_SUCCEEDED_EVENT, SSH_CONNECT_FAILED_EVENT]) {
      expect([...analyticsCarveOutKeys(name)]).toEqual(['auth_method']);
    }
    for (const name of [SESSION_VIEWED_EVENT, SSH_RECONNECT_EVENT, APP_STARTUP_EVENT]) {
      expect(analyticsCarveOutKeys(name).size).toBe(0);
    }
  });

  it('carves out a denied key only when its schema is a closed enum', () => {
    const open = 'ssh_connect_open_text';
    const carveOuts = deriveDenyListCarveOuts({
      [SSH_CONNECT_SUCCEEDED_EVENT]: z
        .object({
          category: z.enum(SSH_FAILURE_CATEGORIES),
          authMethod: z.enum(SSH_AUTH_METHODS),
        })
        .strict(),
      [open]: z.object({ authMethod: z.string() }).strict(),
    });

    expect([...carveOuts.keys()]).toEqual([SSH_CONNECT_SUCCEEDED_EVENT]);
    expect([...(carveOuts.get(SSH_CONNECT_SUCCEEDED_EVENT) ?? [])]).toEqual(['auth_method']);
    expect(carveOuts.has(open)).toBe(false);

    const textPayload = { authMethod: 'free text, not an auth method' };
    expect(redactProhibitedProperties(textPayload, carveOuts.get(open))).toEqual({});
  });

  it('walks every schema property key and finds none prohibited beyond its carve-outs', () => {
    for (const [name, schema] of Object.entries(ANALYTICS_EVENT_SCHEMAS)) {
      for (const leaf of leafObjectSchemas(schema)) {
        const def = defOf(leaf);
        if (def.type !== 'object' || !def.shape) {
          continue;
        }
        for (const key of Object.keys(def.shape)) {
          expect(isProhibitedPropertyKey(key, analyticsCarveOutKeys(name)), `${name}.${key}`).toBe(
            false
          );
        }
      }
    }
  });

  it('keeps the app_startup payload keys deny-list clean', () => {
    const payload: Record<string, string | number> = {
      outcome: 'app',
      auth_ready: 0,
      fonts_ready: 12,
      theme_ready: 20,
      user_ready: 45,
      consent_ready: 60,
      splash_hidden: 80,
    };
    for (const key of Object.keys(payload)) {
      expect(isProhibitedPropertyKey(key), key).toBe(false);
    }
    expect(redactProhibitedProperties(payload)).toEqual(payload);
  });

  it('drops prohibited keys from a runtime payload without mutating the input', () => {
    const input = {
      surface: 'cloud-agent',
      email: 'user@example.test',
      session_id: 'x',
      repository: 'acme/app',
      repo_name: 'acme/app',
      repoName: 'acme/app',
      comment: 'lgtm',
      message: 'hello',
      Raw_Prompt: 'write tests',
      apiToken: 'tok',
      APIToken: 'tok',
      password: 'password',
      authHeader: 'Bearer token',
      api_key: 'key',
      clientCredential: 'credential',
      SecretValue: 's3cr3t',
      ok_count: 1,
      repo_count: 3,
      duration_ms: 42,
      event_uuid: 'abc',
      auth_method: 'password',
      authMethod: 'password',
    };
    const copy = { ...input };

    expect(redactProhibitedProperties(input)).toEqual({
      surface: 'cloud-agent',
      ok_count: 1,
      repo_count: 3,
      duration_ms: 42,
      event_uuid: 'abc',
    });
    expect(input).toEqual(copy);
  });

  it('keeps auth_method only for an event whose schema declares it', () => {
    const payload = { authMethod: 'password' as const, category: 'none' as const };

    expect(
      redactProhibitedProperties(payload, analyticsCarveOutKeys(SSH_CONNECT_SUCCEEDED_EVENT))
    ).toEqual(payload);
    expect(redactProhibitedProperties(payload)).toEqual({ category: 'none' });
    expect(
      redactProhibitedProperties(payload, analyticsCarveOutKeys(SESSION_VIEWED_EVENT))
    ).toEqual({ category: 'none' });
  });
});

describe('kilo_pass_purchase_completed dual-client schema', () => {
  const schema = ANALYTICS_EVENT_SCHEMAS[KILO_PASS_PURCHASE_COMPLETED_EVENT];
  const stripePayload = {
    channel: 'stripe' as const,
    tier: 'tier_19' as const,
    cadence: 'yearly' as const,
    purchase_kind: 'renewal' as const,
    amount_paid_usd: 19,
    currency: 'usd',
    livemode: true,
  };

  it('accepts the legacy empty payload and the bounded web Stripe payload', () => {
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse(stripePayload).success).toBe(true);
  });

  it('rejects partial, invalid, negative-amount, free-text-currency, unknown-key, and privacy payloads', () => {
    expect(
      schema.safeParse({
        channel: stripePayload.channel,
        tier: stripePayload.tier,
        cadence: stripePayload.cadence,
        purchase_kind: stripePayload.purchase_kind,
        amount_paid_usd: stripePayload.amount_paid_usd,
        livemode: stripePayload.livemode,
      }).success
    ).toBe(false);
    expect(schema.safeParse({ ...stripePayload, channel: 'app_store' }).success).toBe(false);
    expect(schema.safeParse({ ...stripePayload, tier: 'tier_1' }).success).toBe(false);
    expect(schema.safeParse({ ...stripePayload, cadence: 'weekly' }).success).toBe(false);
    expect(schema.safeParse({ ...stripePayload, purchase_kind: 'refund' }).success).toBe(false);
    expect(schema.safeParse({ ...stripePayload, amount_paid_usd: -1 }).success).toBe(false);
    expect(schema.safeParse({ ...stripePayload, currency: 'us dollars' }).success).toBe(false);
    expect(schema.safeParse({ ...stripePayload, currency: 'USD' }).success).toBe(false);
    expect(schema.safeParse({ ...stripePayload, unexpected_key: 'x' }).success).toBe(false);
    expect(schema.safeParse({ ...stripePayload, email: 'user@example.test' }).success).toBe(false);
  });

  it('keeps the web vocabulary tuples in non-empty closed form', () => {
    expect(KILO_PASS_PURCHASE_CHANNELS).toEqual(['stripe']);
    expect(KILO_PASS_PURCHASE_CADENCES).toEqual(['monthly', 'yearly']);
    expect(KILO_PASS_PURCHASE_KINDS).toEqual(['initial', 'renewal', 'upgrade', 'unknown']);
    expect(CLAW_WEATHER_LOCATION_SOURCES).toEqual(['browser', 'text']);
  });
});

describe('claw_weather_location_selected dual-client schema', () => {
  const schema = ANALYTICS_EVENT_SCHEMAS[CLAW_WEATHER_LOCATION_SELECTED_EVENT];

  it('accepts the legacy empty payload and bounded web sources', () => {
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ source: 'browser' }).success).toBe(true);
    expect(schema.safeParse({ source: 'text' }).success).toBe(true);
  });

  it('rejects skip, unknown keys, and privacy keys', () => {
    expect(schema.safeParse({ source: 'skip' }).success).toBe(false);
    expect(schema.safeParse({ source: 'browser', unexpected_key: 'x' }).success).toBe(false);
    expect(schema.safeParse({ source: 'text', email: 'user@example.test' }).success).toBe(false);
    expect(schema.safeParse({ source: 'text', token: 'tok' }).success).toBe(false);
  });
});

describe('catalog capture helpers', () => {
  function createClient() {
    const calls: unknown[][] = [];
    return {
      calls,
      client: {
        capture: (...args: unknown[]) => {
          calls.push(args);
        },
      },
    };
  }

  it('forwards valid client payloads and omits empty property objects', () => {
    const { calls, client } = createClient();

    expect(
      captureCatalogClientEvent(client, CLAW_WEATHER_LOCATION_SELECTED_EVENT, {
        source: 'browser',
      })
    ).toBe(true);
    expect(captureCatalogClientEvent(client, CLAW_WEATHER_LOCATION_SKIPPED_EVENT, {})).toBe(true);

    expect(calls).toEqual([
      [CLAW_WEATHER_LOCATION_SELECTED_EVENT, { source: 'browser' }],
      [CLAW_WEATHER_LOCATION_SKIPPED_EVENT],
    ]);
  });

  it('drops invalid client payloads without throwing or capturing', () => {
    const { calls, client } = createClient();
    type SelectedPayload = AnalyticsEventMap[typeof CLAW_WEATHER_LOCATION_SELECTED_EVENT];

    const invalidSource = { source: 'skip' } as unknown as SelectedPayload;
    expect(
      captureCatalogClientEvent(client, CLAW_WEATHER_LOCATION_SELECTED_EVENT, invalidSource)
    ).toBe(false);
    expect(captureCatalogClientEvent(null, CLAW_WEATHER_LOCATION_SKIPPED_EVENT, {})).toBe(false);
    expect(calls).toEqual([]);
  });

  it('forwards valid server payloads and drops invalid ones', () => {
    const { calls, client } = createClient();
    type CompletedPayload = AnalyticsEventMap[typeof KILO_PASS_PURCHASE_COMPLETED_EVENT];
    const valid = {
      channel: 'stripe' as const,
      tier: 'tier_19' as const,
      cadence: 'monthly' as const,
      purchase_kind: 'initial' as const,
      amount_paid_usd: 19,
      currency: 'usd',
      livemode: false,
    };

    expect(
      captureCatalogServerEvent(client, KILO_PASS_PURCHASE_COMPLETED_EVENT, 'user-1', valid)
    ).toBe(true);
    expect(calls).toEqual([
      [
        {
          distinctId: 'user-1',
          event: KILO_PASS_PURCHASE_COMPLETED_EVENT,
          properties: valid,
        },
      ],
    ]);

    const invalid = { ...valid, currency: 'us dollars' } as unknown as CompletedPayload;
    expect(
      captureCatalogServerEvent(client, KILO_PASS_PURCHASE_COMPLETED_EVENT, 'user-2', invalid)
    ).toBe(false);
    expect(calls).toHaveLength(1);
  });
});
