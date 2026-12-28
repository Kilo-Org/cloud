import assert from 'node:assert/strict';
import { z } from 'zod';
import {
  CreateCredentialSchema,
  CredentialErrorSchema,
  CredentialListSchema,
  CredentialSecretSchema,
  isControlCharacterNameError,
} from './credential-wire';

const ID = '11111111-1111-4111-8111-111111111111';
const EXPIRES_AT = '2027-02-28T12:00:00.000Z';

// N-1 BFF fixture: legacy row omitting optional scopes, sso_org, stops_at and bot_user_id.
const legacyRow = {
  id: ID,
  name: 'legacy key',
  scope: 'kilo-gateway:inference',
  org: null,
  last_four: 'abcd',
  expires_at: EXPIRES_AT,
  last_used_at: null,
};

// HEAD BFF fixture: expanded fields plus additive fields from a newer BFF/token service.
const headRow = {
  ...legacyRow,
  scopes: ['kilo-gateway:inference', 'cloud-agent-next:sandboxes.v1.read'],
  sso_org: 'org-sso-1',
  bot_user_id: 'bot-user-1',
  future_row_field: 'ignored',
};

type TestCase = [name: string, fn: () => void];

const testCases: TestCase[] = [
  [
    'HEAD readers parse legacy N-1 list fixtures',
    () => {
      const parsed = CredentialListSchema.parse({ keys: [legacyRow] });
      assert.equal(parsed.keys.length, 1);
      assert.equal(parsed.keys[0]?.id, ID);
      assert.equal(parsed.keys[0]?.scope, 'kilo-gateway:inference');
    },
  ],
  [
    'HEAD readers accept additive list fields and strip unknown keys',
    () => {
      const parsed = CredentialListSchema.parse({
        keys: [headRow],
        future_list_field: 'ignored',
      });
      assert.equal('future_list_field' in parsed, false);
      assert.equal('future_row_field' in (parsed.keys[0] ?? {}), false);
      assert.equal(parsed.keys[0]?.bot_user_id, 'bot-user-1');
      assert.deepEqual(parsed.keys[0]?.scopes, headRow.scopes);
    },
  ],
  [
    'HEAD readers preserve one-time secrets when the response has additive fields',
    () => {
      const parsed = CredentialSecretSchema.parse({
        token: 'uts_pat_one_time_secret',
        future_secret_field: 'ignored',
      });
      assert.equal(parsed.token, 'uts_pat_one_time_secret');
      assert.equal('future_secret_field' in parsed, false);
    },
  ],
  [
    'HEAD readers accept additive credential error fields',
    () => {
      const parsed = CredentialErrorSchema.parse({
        error: 'uts_session_stale',
        future_error_field: 'ignored',
      });
      assert.equal(parsed.error, 'uts_session_stale');
      assert.equal('future_error_field' in parsed, false);
    },
  ],
  [
    'N-1-compatible non-strict readers can replay HEAD fixtures',
    () => {
      const nMinusOneRowReader = z.object({
        id: z.string(),
        name: z.string(),
        scope: z.string(),
        org: z.string().nullable(),
        last_four: z.string(),
        expires_at: z.string(),
        last_used_at: z.string().nullable(),
      });
      const nMinusOneListReader = z.object({ keys: z.array(nMinusOneRowReader) });
      const nMinusOneSecretReader = z.object({ token: z.string().min(1) });
      const nMinusOneErrorReader = z.object({
        error: z.enum([
          'uts_session_stale',
          'insufficient_user_authentication',
          'org_sso_required',
        ]),
      });

      const list = CredentialListSchema.parse({ keys: [headRow] });
      assert.equal(nMinusOneListReader.parse(list).keys[0]?.id, ID);
      assert.equal(
        nMinusOneSecretReader.parse(
          CredentialSecretSchema.parse({ token: 'tok', future_secret_field: 'ignored' })
        ).token,
        'tok'
      );
      assert.equal(
        nMinusOneErrorReader.parse(
          CredentialErrorSchema.parse({ error: 'org_sso_required', future: 'ignored' })
        ).error,
        'org_sso_required'
      );
    },
  ],
  [
    'keeps inbound credential requests strict',
    () => {
      assert.equal(
        CreateCredentialSchema.safeParse({
          name: 'key',
          scope: 'kilo-gateway:inference',
          unknown_field: true,
        }).success,
        false
      );
    },
  ],
  [
    'rejects control characters in credential names from canonical validation',
    () => {
      for (const name of ['bad\u0000name', 'bad\u001fname', 'bad\u007fname']) {
        assert.equal(
          CreateCredentialSchema.safeParse({ name, scope: 'kilo-gateway:inference' }).success,
          false
        );
      }
      assert.equal(
        CreateCredentialSchema.safeParse({
          name: '  valid key  ',
          scope: 'kilo-gateway:inference',
        }).data?.name,
        'valid key'
      );
    },
  ],
  [
    'enforces canonical scopes bounds while narrowing scope values to web options',
    () => {
      const scopes = (count: number) =>
        Array.from({ length: count }, () => 'kilo-gateway:inference');
      assert.equal(
        CreateCredentialSchema.safeParse({ name: 'key', scopes: scopes(1) }).success,
        true
      );
      assert.equal(
        CreateCredentialSchema.safeParse({ name: 'key', scopes: scopes(16) }).success,
        true
      );
      assert.equal(
        CreateCredentialSchema.safeParse({ name: 'key', scopes: scopes(0) }).success,
        false
      );
      assert.equal(
        CreateCredentialSchema.safeParse({ name: 'key', scopes: scopes(17) }).success,
        false
      );
      assert.equal(
        CreateCredentialSchema.safeParse({
          name: 'key',
          scope: 'not-a-web-credential-scope',
        }).success,
        false
      );
      assert.equal(
        CreateCredentialSchema.safeParse({
          name: 'key',
          scopes: ['not-a-web-credential-scope'],
        }).success,
        false
      );
      assert.equal(
        CreateCredentialSchema.safeParse({
          name: 'key',
          scopes: ['cloud-agent-next:sandboxes.v1.read'],
        }).success,
        true
      );
      assert.equal(CreateCredentialSchema.safeParse({ name: 'key' }).success, true);
    },
  ],
  [
    'detects control-character name failures only when they are the sole validation error',
    () => {
      const controlOnly = CreateCredentialSchema.safeParse({
        name: 'bad\u0000name',
        scope: 'kilo-gateway:inference',
      });
      assert.equal(controlOnly.success, false);
      assert.equal(
        controlOnly.success ? false : isControlCharacterNameError(controlOnly.error),
        true
      );

      const mixed = CreateCredentialSchema.safeParse({ name: 'bad\u0000name', scopes: [] });
      assert.equal(mixed.success, false);
      assert.equal(mixed.success ? false : isControlCharacterNameError(mixed.error), false);

      const emptyName = CreateCredentialSchema.safeParse({
        name: '',
        scope: 'kilo-gateway:inference',
      });
      assert.equal(emptyName.success, false);
      assert.equal(emptyName.success ? false : isControlCharacterNameError(emptyName.error), false);
    },
  ],
  [
    'validates canonical service account ids on credential creation while reading legacy rows',
    () => {
      for (const botUserId of [
        'bot-user-1',
        'bot-sa-not-a-uuid',
        `bot-sa-${ID.replace('1', 'A')}`,
      ]) {
        assert.equal(
          CreateCredentialSchema.safeParse({
            name: 'key',
            scope: 'kilo-gateway:inference',
            bot_user_id: botUserId,
          }).success,
          false
        );
      }
      assert.equal(
        CreateCredentialSchema.safeParse({
          name: 'key',
          scope: 'kilo-gateway:inference',
          bot_user_id: `bot-sa-${ID}`,
        }).success,
        true
      );
      assert.equal(
        CredentialListSchema.parse({ keys: [headRow] }).keys[0]?.bot_user_id,
        'bot-user-1'
      );
      assert.equal(
        CredentialListSchema.safeParse({ keys: [{ ...headRow, bot_user_id: '' }] }).success,
        false
      );
    },
  ],
];

// Jest provides a global `it`; `tsx --test` does not, so run the cases inline there.
const jestIt = (globalThis as { it?: (name: string, fn: () => void) => void }).it;
if (typeof jestIt === 'function') {
  for (const [name, fn] of testCases) jestIt(name, fn);
} else {
  for (const [, fn] of testCases) fn();
}
