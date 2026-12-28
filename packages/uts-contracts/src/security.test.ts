import { describe, expect, it } from 'vitest';
import {
  UTS_CREDENTIAL_CREATED_NOTICE_KINDS,
  UTS_CREDENTIAL_NOTICE_KINDS,
  UtsCredentialCreatedNoticeKindSchema,
} from './security';

const CREDENTIAL_CREATED_NOTICE_KINDS = [
  'pat_created',
  'bot_key_created',
  'oidc_policy_created',
] as const;

describe('the credential-created notice kind contract', () => {
  it('accepts exactly the credential-created event keys', () => {
    for (const kind of CREDENTIAL_CREATED_NOTICE_KINDS) {
      expect(UtsCredentialCreatedNoticeKindSchema.parse(kind)).toBe(kind);
    }
    expect(UtsCredentialCreatedNoticeKindSchema.options).toEqual([
      ...Object.keys(UTS_CREDENTIAL_CREATED_NOTICE_KINDS),
    ]);
    expect(Object.keys(UTS_CREDENTIAL_CREATED_NOTICE_KINDS)).toEqual([
      ...CREDENTIAL_CREATED_NOTICE_KINDS,
    ]);
  });

  it('rejects un-suffixed credential kinds and other invalid values', () => {
    const rejected: unknown[] = [
      ...UTS_CREDENTIAL_NOTICE_KINDS,
      'credential_created',
      'unknown',
      '',
      'PAT_CREATED',
      'PAT',
      null,
      undefined,
      42,
      {},
      [],
    ];
    for (const value of rejected) {
      expect(UtsCredentialCreatedNoticeKindSchema.safeParse(value).success).toBe(false);
    }
  });

  it('maps every accepted event kind to a credential kind and back', () => {
    const accepted = UtsCredentialCreatedNoticeKindSchema.options;
    expect(accepted).toEqual(UTS_CREDENTIAL_NOTICE_KINDS.map(kind => `${kind}_created`));
    for (const kind of UTS_CREDENTIAL_NOTICE_KINDS) {
      const eventKind = `${kind}_created`;
      expect(UtsCredentialCreatedNoticeKindSchema.safeParse(eventKind).success).toBe(true);
    }
  });
});
