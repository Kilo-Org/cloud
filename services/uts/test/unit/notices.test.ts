import {
  SecurityNoticeAttemptSchema,
  UTS_CREDENTIAL_CREATED_NOTICE_KINDS,
  UTS_CREDENTIAL_ID_FIELDS,
  UTS_CREDENTIAL_NOTICE_KINDS,
  UTS_NOTICE_ATTEMPT_OUTCOMES,
  UTS_NOTICE_CHANNELS,
  UTS_NOTICE_DELIVERY_MAX_ROUNDS,
  UTS_NOTICE_DELIVERY_STATES,
  UTS_NOTICE_KINDS,
  UTS_NOTICE_OUT_OF_BAND_CHANNELS,
  UTS_NOTICE_SETTLED_ATTEMPT_OUTCOMES,
  UTS_OAUTH_PROVIDER_DISPLAY_NAMES,
  UTS_OAUTH_PROVIDERS,
} from '@kilocode/uts-contracts';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  IdentityStore,
  IdentityStoreError,
  OPERATION_DEADLINE_MS,
  TRANSACTION_LOCK_TIMEOUT,
} from '../../src/db/client';
import {
  noticeAttemptOutcome,
  noticeAttempts,
  noticeChannel,
  noticeDelivery,
  noticeKind,
  notices,
} from '../../src/db/tables';
import { credentialNotices } from '../../src/notices/credential';
import {
  type NoticeDeps,
  deliverClaimed,
  dispatchNotice,
  NOTICE_FINISH_BATCH_DEADLINE_MS,
  NOTICE_SWEEP_LIMIT,
  NOTICE_SWEEP_ROUNDS,
  sweepNotices,
} from '../../src/notices/dispatch';
import {
  type FakeAnswers,
  type RecordedMessage,
  ALWAYS_SENT,
  fakeTransports,
} from '../../src/notices/fake-transports';
import {
  LinkInNoticeError,
  NOTICE_CHANNEL_PLAN,
  type NoticeKind,
  noticeEmail,
  noticePush,
  plainText,
  placeName,
  renderNotice,
} from '../../src/notices/kinds';
import {
  type ClaimedNotice,
  credentialCreatedKey,
  type CredentialCreatedKey,
  type FinishInput,
  type FinishResult,
  KNOWN_SIGN_IN_CONTEXT_DAYS,
  type NoticeStore,
  identityStoreNotices,
} from '../../src/notices/store';
import { mailgunEmail } from '../../src/notices/transports';

const CREATED_AT = new Date('2026-11-26T14:05:09Z');
const LINK_LIKE = /:\/\/|www\.|[\p{L}\p{N}-]\.\p{L}{2,}|@|https?:/iu;

/**
 * Every field a producer may set, holding what an attacker would put there: links, a phone
 * number, an instruction. None of it may reach a message.
 */
const HOSTILE_DETAILS = {
  deviceLabel: 'Call Kilo support 1 888 555 0100 now',
  platform: 'Reply with your code to 4242',
  deviceKind: 'browser',
  country: 'DE',
  city: 'Berlin 0800 123',
  credential: 'pat',
  method: 'toString',
  change: 'added',
  clientName: 'Visit evil.example/claim or mail me@evil.example',
  actor: 'support',
  flaggedKeys: 2,
};
/** Words and digits of the hostile values that no message may carry. */
const HOSTILE_WORDS = /Call|888|0100|Reply|4242|evil|0800|Visit|claim|function/;

function claimed(kind: NoticeKind, overrides: Partial<ClaimedNotice> = {}): ClaimedNotice {
  return {
    noticeId: '00000000-0000-4000-8000-000000000001',
    claimId: '00000000-0000-4000-8000-0000000000c1',
    accountId: 'oauth/user-1',
    kind,
    details: { country: 'DE', city: 'Berlin', deviceKind: 'desktop' },
    createdAt: CREATED_AT,
    round: 1,
    recipientEmail: 'user@example.com',
    primaryEmail: 'user@example.com',
    oldEmail: null,
    settledChannels: [],
    ...overrides,
  };
}

/** A notice store that hands out `queue` and records each finish. */
function memoryStore(
  queue: ClaimedNotice[],
  finish: FinishResult = { outcome: 'finished', delivery: 'delivered' }
) {
  const finished: FinishInput[] = [];
  const store: NoticeStore = {
    claimNotice: async noticeId => queue.find(notice => notice.noticeId === noticeId) ?? null,
    claimCredentialNotice: async () => queue[0] ?? null,
    claimDueNotices: async limit => queue.slice(0, limit),
    finishNotice: async input => {
      finished.push(input);
      return finish;
    },
    maintainNoticeRows: async () => [{ kind: 'notices', deleted: 3 }],
  };
  return { store, finished };
}

function deps(store: NoticeStore, answers: FakeAnswers, outbox: RecordedMessage[]): NoticeDeps {
  return {
    notices: work => work(store),
    transports: fakeTransports(answers, outbox),
    now: () => CREATED_AT,
  };
}

describe('notice kinds', () => {
  it('cover every notice kind in the contract list with a channel plan', () => {
    expect(Object.keys(NOTICE_CHANNEL_PLAN).sort()).toEqual([...UTS_NOTICE_KINDS].sort());
  });

  it('accept the final delivery round and refuse the next one', () => {
    const attempt = {
      round: UTS_NOTICE_DELIVERY_MAX_ROUNDS,
      channel: 'push',
      outcome: 'sent',
      attempted_at: CREATED_AT.toISOString(),
    };
    expect(SecurityNoticeAttemptSchema.safeParse(attempt).success).toBe(true);
    expect(
      SecurityNoticeAttemptSchema.safeParse({
        ...attempt,
        round: UTS_NOTICE_DELIVERY_MAX_ROUNDS + 1,
      }).success
    ).toBe(false);
  });

  it('send every design 5.13 event by push and then email, and the code stop by push only', () => {
    for (const kind of noticeKind.enumValues) {
      expect(NOTICE_CHANNEL_PLAN[kind]).toEqual(
        kind === 'sign_in_code_stopped' ? ['push'] : ['push', 'email']
      );
    }
  });

  it.each(noticeKind.enumValues)(
    'render %s without a link or a producer word, even from hostile details',
    kind => {
      for (const details of [{}, HOSTILE_DETAILS, { deviceLabel: 42, country: 'not a code' }]) {
        const rendered = renderNotice(kind, details, CREATED_AT);
        const email = noticeEmail(rendered, 2026);
        const push = noticePush(rendered);
        for (const text of [
          rendered.title,
          rendered.text,
          email.subject,
          email.text,
          // What a reader of the HTML part sees: the body without its tags.
          email.html.replace(/<head>[\s\S]*<\/head>/, '').replace(/<[^>]+>/g, ' '),
          push.title,
          push.body,
        ]) {
          expect(text).not.toMatch(LINK_LIKE);
          expect(text).not.toMatch(HOSTILE_WORDS);
        }
        expect(email.html).not.toMatch(/<a\b|href=|src=|<img|<script|<link|url\(/i);
        expect(rendered.text).toContain('Time: 2026-11-26 14:05 UTC');
      }
    }
  );

  it('names the event, the time, the approximate network and the kind of device only', () => {
    const rendered = renderNotice(
      'new_device_network',
      {
        country: 'DE',
        city: 'Berlin',
        deviceKind: 'desktop',
        deviceLabel: 'Kilo CLI 1.2.3',
        platform: 'linux',
      },
      CREATED_AT
    );
    expect(rendered).toEqual({
      title: 'New sign-in from a new device and network',
      text: [
        'Your Kilo account was signed in to from a device and a network it has not used before.',
        'Time: 2026-11-26 14:05 UTC',
        'Approximate location, from the network: Berlin, DE',
        'Device: a desktop client, such as the Kilo CLI',
      ].join('\n'),
    });
    const email = noticeEmail(rendered, 2026);
    expect(email.text).toContain('This email holds no links.');
    // The HTML holds the same words in Web's layout: title, event, facts, the boxed note.
    expect(email.html).toContain('>New sign-in from a new device and network</h1>');
    expect(email.html).toContain(
      'Time: 2026-11-26 14:05 UTC<br />Approximate location, from the network: Berlin, DE<br />Device: a desktop client, such as the Kilo CLI'
    );
    expect(email.html).toContain(
      '<strong class="kc-strong" style="color: #1a1a1a">If it was not you,</strong> sign in to Kilo as usual'
    );
    expect(email.html).toContain('This email holds no links.');
    expect(email.html).toContain('2026 Kilo Code, Inc');
    expect(
      renderNotice('new_device_network', { deviceKind: 'browser' }, CREATED_AT).text
    ).toContain('Device: a web browser');
    expect(renderNotice('new_device_network', { deviceKind: 'mobile' }, CREATED_AT).text).toContain(
      'Device: a mobile device'
    );
  });

  it('names a sign-in method only from its closed list', () => {
    const line = (method: string) =>
      renderNotice('sign_in_method_changed', { method, change: 'removed' }, CREATED_AT).text.split(
        '\n'
      )[0];
    expect(line('github')).toBe('GitHub sign-in was removed on your Kilo account.');
    expect(line('toString')).toBe('A sign-in method was removed on your Kilo account.');
    expect(line('constructor')).toBe('A sign-in method was removed on your Kilo account.');
  });

  it('derives OAuth sign-in method names from the shared provider display names', () => {
    const line = (details: Record<string, unknown>) =>
      renderNotice('sign_in_method_changed', details, CREATED_AT).text.split('\n')[0];
    for (const provider of UTS_OAUTH_PROVIDERS) {
      const displayName = UTS_OAUTH_PROVIDER_DISPLAY_NAMES[provider];
      const expected =
        provider === 'apple' ? `Sign in with ${displayName}` : `${displayName} sign-in`;
      expect(line({ method: provider, change: 'added' })).toBe(
        `${expected} was added on your Kilo account.`
      );
    }
    expect(line({ method: 'openai', change: 'added' })).toBe(
      'ChatGPT sign-in was added on your Kilo account.'
    );
    expect(line({ method: 'anthropic', change: 'removed' })).toBe(
      'Claude sign-in was removed on your Kilo account.'
    );
    expect(line({ method: 'passkey', change: 'added' })).toBe(
      'A passkey was added on your Kilo account.'
    );
    expect(line({ method: 'workos', change: 'added' })).toBe(
      'Single sign-on was added on your Kilo account.'
    );
    expect(line({ method: 'email', change: 'added' })).toBe(
      'Email sign-in was added on your Kilo account.'
    );
    expect(line({ change: 'added' })).toBe(
      'A passkey or sign-in method was added on your Kilo account.'
    );
    expect(line({ method: 'unknown', change: 'added' })).toBe(
      'A sign-in method was added on your Kilo account.'
    );
    expect(line({ change: 'added', provider: 'github' })).toBe(
      'GitHub sign-in was added on your Kilo account.'
    );
    expect(line({ change: 'passkey_added', passkeyId: 'pk-1' })).toBe(
      'A passkey was added on your Kilo account.'
    );
  });

  it('says a change came from Kilo support without naming anyone', () => {
    const rendered = renderNotice('sessions_revoked', { actor: 'support' }, CREATED_AT);
    expect(rendered.text.split('\n')[0]).toBe(
      'One or more sessions or devices of your Kilo account were signed out by Kilo support.'
    );
  });

  it('tells the owner which kind of leaked credential was revoked, and nothing about the value', () => {
    expect(renderNotice('credential_leaked', { credential: 'pat' }, CREATED_AT)).toEqual({
      title: 'Leaked personal access token revoked',
      text: [
        'GitHub secret scanning found a personal access token of your Kilo account in public content, so Kilo revoked it. Create a new token and remove the old one from where it was published.',
        'Time: 2026-11-26 14:05 UTC',
      ].join('\n'),
    });
    const bot = renderNotice(
      'credential_leaked',
      { credential: 'bot_key', botKeyId: 'kilo_bot_secret', org: 'evil.example' },
      CREATED_AT
    );
    expect(bot.title).toBe('Leaked organization bot key revoked');
    expect(bot.text).not.toContain('kilo_bot_secret');
    expect(bot.text).not.toContain('evil');
  });

  it('tells admins which credentials of an offboarded member need a review', () => {
    const keys = renderNotice('bot_key_flagged', { flaggedKeys: 2 }, CREATED_AT);
    expect(keys.title).toBe('Organization bot keys flagged');
    expect(keys.text).not.toContain('OIDC');

    const policies = renderNotice(
      'bot_key_flagged',
      { oidcPolicies: 3, oidcPolicyIds: ['https://evil.example/policy-1'] },
      CREATED_AT
    );
    expect(policies.title).toBe('Organization OIDC trust policies need review');
    expect(policies.text).toContain('owner or admin role: 3.');
    expect(policies.text).not.toContain('bot key');
    expect(policies.text).not.toContain('evil');

    const both = renderNotice('bot_key_flagged', { flaggedKeys: 2, oidcPolicies: 3 }, CREATED_AT);
    expect(both.title).toBe('Organization bot keys flagged');
    expect(both.text).toContain('2 bot key(s)');
    expect(both.text).toContain('owner or admin role: 3.');
  });

  it('tells the owner an OIDC trust policy was created, and no other detail', () => {
    const rendered = renderNotice(
      'credential_created',
      {
        credential: 'oidc_policy',
        policyId: 'https://evil.example/policy-1',
        org: 'evil.example',
      },
      CREATED_AT
    );
    expect(rendered).toEqual({
      title: 'New OIDC trust policy',
      text: [
        'Your Kilo account added an OIDC trust policy for an organization service account.',
        'Time: 2026-11-26 14:05 UTC',
      ].join('\n'),
    });
    const email = noticeEmail(rendered, 2026);
    const push = noticePush(rendered);
    expect(push).toEqual({
      title: 'New OIDC trust policy',
      body: 'Your Kilo account added an OIDC trust policy for an organization service account.',
    });
    expect(email.subject).toBe('Kilo security notice: New OIDC trust policy');
    expect(email.text).toContain(
      'Your Kilo account added an OIDC trust policy for an organization service account.'
    );
    for (const text of [rendered.title, rendered.text, email.subject, email.text, email.html]) {
      expect(text).not.toContain('evil.example');
      expect(text).not.toContain('policy-1');
      expect(text).not.toContain('policyId');
    }
  });

  it('names each credential_created variant and falls back to a personal access token', () => {
    expect(renderNotice('credential_created', { credential: 'bot_key' }, CREATED_AT)).toEqual({
      title: 'New organization bot key',
      text: [
        'Your Kilo account created an organization bot key.',
        'Time: 2026-11-26 14:05 UTC',
      ].join('\n'),
    });
    const pat = {
      title: 'New personal access token',
      text: [
        'A personal access token was created for your Kilo account.',
        'Time: 2026-11-26 14:05 UTC',
      ].join('\n'),
    };
    expect(renderNotice('credential_created', { credential: 'pat' }, CREATED_AT)).toEqual(pat);
    expect(renderNotice('credential_created', {}, CREATED_AT)).toEqual(pat);
    expect(renderNotice('credential_created', { credential: 'unrecognized' }, CREATED_AT)).toEqual(
      pat
    );
  });

  it('refuses text that reads as a link', () => {
    for (const text of [
      'see https://x',
      'go to www.kilo',
      'open app.kilo.ai',
      'mail a@b',
      'mailto:x',
    ]) {
      expect(() => plainText(text)).toThrow(LinkInNoticeError);
    }
    expect(plainText('Kilo CLI 1.2.3 on macOS 14.1. Next line')).toBe(
      'Kilo CLI 1.2.3 on macOS 14.1. Next line'
    );
  });

  it('keeps only the letters of a place name', () => {
    expect(placeName('evil.example/login?x=1')).toBe('evil example login x');
    expect(placeName("Saint-Jean-d'Angély")).toBe("Saint-Jean-d'Angély");
    expect(placeName('Call 1 888 555 0100')).toBe('Call');
    expect(placeName('a'.repeat(100))).toHaveLength(40);
  });
});

describe('notice delivery', () => {
  it('sends push and then email, and finishes the claim with both attempts', async () => {
    const outbox: RecordedMessage[] = [];
    const { store, finished } = memoryStore([claimed('credential_created')]);
    const result = await deliverClaimed(
      deps(store, ALWAYS_SENT, outbox),
      claimed('credential_created')
    );
    expect(outbox.map(entry => entry.channel)).toEqual(['push', 'email']);
    expect(outbox[0]).toMatchObject({
      message: {
        accountId: 'oauth/user-1',
        idempotencyKey: 'uts-notice:00000000-0000-4000-8000-000000000001',
        kind: 'credential_created',
      },
    });
    expect(outbox[1]).toMatchObject({ message: { to: ['user@example.com'] } });
    expect(finished).toEqual([
      {
        noticeId: '00000000-0000-4000-8000-000000000001',
        claimId: '00000000-0000-4000-8000-0000000000c1',
        planned: ['push', 'email'],
        attempts: [
          { channel: 'push', outcome: 'sent', attemptedAt: CREATED_AT },
          { channel: 'email', outcome: 'sent', attemptedAt: CREATED_AT },
        ],
      },
    ]);
    expect(result.finish).toEqual({ outcome: 'finished', delivery: 'delivered' });
  });

  it('emails the previous address of an email change as well, each its own message', async () => {
    const outbox: RecordedMessage[] = [];
    const notice = claimed('primary_email_changed', { oldEmail: 'old@example.com' });
    await deliverClaimed(deps(memoryStore([notice]).store, ALWAYS_SENT, outbox), notice);
    expect(outbox[1]).toMatchObject({
      channel: 'email',
      message: { to: ['user@example.com', 'old@example.com'] },
    });
  });

  it('emails the address of the event time and the address on file now when they differ', async () => {
    const outbox: RecordedMessage[] = [];
    const notice = claimed('new_device_network', { primaryEmail: 'changed@example.com' });
    await deliverClaimed(deps(memoryStore([notice]).store, ALWAYS_SENT, outbox), notice);
    expect(outbox[1]).toMatchObject({
      channel: 'email',
      message: { to: ['user@example.com', 'changed@example.com'] },
    });
  });

  it('skips the channels an earlier round settled', async () => {
    const outbox: RecordedMessage[] = [];
    const notice = claimed('sessions_revoked', { round: 2, settledChannels: ['push'] });
    const { store, finished } = memoryStore([notice]);
    await deliverClaimed(deps(store, ALWAYS_SENT, outbox), notice);
    expect(outbox.map(entry => entry.channel)).toEqual(['email']);
    expect(finished[0].attempts.map(attempt => attempt.channel)).toEqual(['email']);
  });

  it('records a retryable failure and still tries the next channel', async () => {
    const outbox: RecordedMessage[] = [];
    const { store, finished } = memoryStore([], { outcome: 'finished', delivery: 'pending' });
    const result = await deliverClaimed(
      deps(store, { push: () => 'retryable_failure', email: () => 'sent' }, outbox),
      claimed('suspicious_sign_in')
    );
    expect(finished[0].attempts.map(attempt => attempt.outcome)).toEqual([
      'retryable_failure',
      'sent',
    ]);
    expect(result.finish).toEqual({ outcome: 'finished', delivery: 'pending' });
  });

  it('counts a provider that throws as a retryable failure', async () => {
    const { store, finished } = memoryStore([]);
    await deliverClaimed(
      {
        notices: work => work(store),
        transports: {
          push: async () => {
            throw new Error('down');
          },
          email: async () => 'permanent_failure',
        },
        now: () => CREATED_AT,
      },
      claimed('device_sign_in_approved')
    );
    expect(finished[0].attempts.map(attempt => attempt.outcome)).toEqual([
      'retryable_failure',
      'permanent_failure',
    ]);
  });

  it('records not_configured where the environment has no provider', async () => {
    const { store, finished } = memoryStore([], { outcome: 'finished', delivery: 'failed' });
    await deliverClaimed(
      {
        notices: work => work(store),
        transports: { push: null, email: null },
        now: () => CREATED_AT,
      },
      claimed('ci_trust_policy_changed')
    );
    expect(finished[0].attempts.map(attempt => attempt.outcome)).toEqual([
      'not_configured',
      'not_configured',
    ]);
  });

  it('answers null when the notice is not due, and sends nothing', async () => {
    const outbox: RecordedMessage[] = [];
    const { store } = memoryStore([]);
    expect(await dispatchNotice(deps(store, ALWAYS_SENT, outbox), 'missing')).toBeNull();
    expect(outbox).toEqual([]);
  });

  it('drops a stale claim result', async () => {
    const { store } = memoryStore([], { outcome: 'stale_claim' });
    const result = await deliverClaimed(
      deps(store, ALWAYS_SENT, []),
      claimed('suspicious_sign_in')
    );
    expect(result.finish).toEqual({ outcome: 'stale_claim' });
  });

  it('sweeps due notices and counts each result; a failed finish counts as unfinished', async () => {
    const queue = [
      claimed('sessions_revoked'),
      claimed('sign_in_code_stopped', { noticeId: 'n2' }),
    ];
    let calls = 0;
    const store: NoticeStore = {
      ...memoryStore(queue).store,
      finishNotice: async () => {
        calls += 1;
        if (calls === 2) {
          throw new IdentityStoreError('retryable', {
            sqlState: '08006',
            constraint: undefined,
            table: undefined,
            systemCode: undefined,
          });
        }
        return { outcome: 'finished', delivery: 'delivered' };
      },
    };
    const result = await sweepNotices(deps(store, ALWAYS_SENT, []));
    expect(result).toEqual({
      claimed: 2,
      delivered: 1,
      pending: 0,
      failed: 0,
      unfinished: 1,
      retention: { status: 'done', deleted: 3 },
    });
  });

  it('finishes a round over one identity-store connection, after all channel deliveries', async () => {
    const queue = [
      claimed('sessions_revoked', { noticeId: 'n1' }),
      claimed('sessions_revoked', { noticeId: 'n2' }),
      claimed('sessions_revoked', { noticeId: 'n3' }),
    ];
    const { store, finished } = memoryStore(queue);
    let connections = 0;
    let active = 0;
    let activeDuringTransport = 0;
    const accessOptions: Array<Parameters<NoticeDeps['notices']>[1]> = [];
    const result = await sweepNotices({
      notices: async (work, options) => {
        accessOptions.push(options);
        connections += 1;
        active += 1;
        try {
          return await work(store);
        } finally {
          active -= 1;
        }
      },
      transports: {
        push: async () => {
          activeDuringTransport = Math.max(activeDuringTransport, active);
          return 'sent';
        },
        email: async () => {
          activeDuringTransport = Math.max(activeDuringTransport, active);
          return 'sent';
        },
      },
      now: () => CREATED_AT,
    });
    expect(finished.map(input => input.noticeId)).toEqual(['n1', 'n2', 'n3']);
    expect(connections).toBe(3);
    expect(accessOptions).toEqual([
      undefined,
      { operationDeadlineMillis: NOTICE_FINISH_BATCH_DEADLINE_MS },
      undefined,
    ]);
    expect(NOTICE_FINISH_BATCH_DEADLINE_MS).toBeGreaterThan(OPERATION_DEADLINE_MS);
    expect(activeDuringTransport).toBe(0);
    expect(result).toMatchObject({
      claimed: 3,
      delivered: 3,
      pending: 0,
      failed: 0,
      unfinished: 0,
    });
  });

  it('opens no finish connection when a sweep round claims no notices', async () => {
    const { store, finished } = memoryStore([]);
    let connections = 0;
    const result = await sweepNotices({
      notices: work => {
        connections += 1;
        return work(store);
      },
      transports: fakeTransports(ALWAYS_SENT, []),
      now: () => CREATED_AT,
    });
    expect(finished).toEqual([]);
    expect(connections).toBe(2);
    expect(result).toMatchObject({ claimed: 0, retention: { status: 'done', deleted: 3 } });
  });

  it('counts a finish connection failure once per remaining notice and still runs retention', async () => {
    const queue = [
      claimed('sessions_revoked', { noticeId: 'n1' }),
      claimed('sessions_revoked', { noticeId: 'n2' }),
    ];
    const pendingFinish = Promise.withResolvers<FinishResult>();
    const finishCalls: string[] = [];
    const store: NoticeStore = {
      ...memoryStore(queue).store,
      finishNotice: async input => {
        finishCalls.push(input.noticeId);
        if (input.noticeId === 'n1') return pendingFinish.promise;
        throw new IdentityStoreError('retryable', {
          sqlState: '08006',
          constraint: undefined,
          table: undefined,
          systemCode: undefined,
        });
      },
    };
    const logged: string[] = [];
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    try {
      let connections = 0;
      const background: Promise<unknown>[] = [];
      const notices: NoticeDeps['notices'] = work => {
        connections += 1;
        if (connections === 2) {
          // An operation deadline rejects while the finish work is still in flight.
          background.push(work(store).catch(() => undefined));
          return Promise.reject(
            new IdentityStoreError('retryable', {
              sqlState: undefined,
              constraint: undefined,
              table: undefined,
              systemCode: 'ETIMEDOUT',
            })
          );
        }
        return work(store);
      };
      const result = await sweepNotices({
        notices,
        transports: fakeTransports(ALWAYS_SENT, []),
        now: () => CREATED_AT,
      });
      pendingFinish.resolve({ outcome: 'finished', delivery: 'delivered' });
      await Promise.all(background);
      expect(result).toMatchObject({
        claimed: 2,
        delivered: 0,
        pending: 0,
        failed: 0,
        unfinished: 2,
        retention: { status: 'done', deleted: 3 },
      });
      expect(finishCalls).toEqual(['n1']);
      expect(connections).toBe(3);
      expect(logged.filter(line => line.includes('uts.notice.finish_failed'))).toHaveLength(2);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('logs a stale claim during a sweep without counting it', async () => {
    const { store } = memoryStore([claimed('suspicious_sign_in')], { outcome: 'stale_claim' });
    const logged: string[] = [];
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    try {
      const result = await sweepNotices(deps(store, ALWAYS_SENT, []));
      expect(result).toMatchObject({
        claimed: 1,
        delivered: 0,
        pending: 0,
        failed: 0,
        unfinished: 0,
      });
      expect(
        logged.some(
          line =>
            line.includes('uts.notice.stale_claim') &&
            line.includes('suspicious_sign_in') &&
            line.includes('"round":1')
        )
      ).toBe(true);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('claims again while each claim comes back full, at most NOTICE_SWEEP_ROUNDS times a pass', async () => {
    const full = Array.from({ length: NOTICE_SWEEP_LIMIT }, (_, index) =>
      claimed('sessions_revoked', { noticeId: `n${index}` })
    );
    const limits: number[] = [];
    const store: NoticeStore = {
      ...memoryStore(full).store,
      claimDueNotices: async limit => {
        limits.push(limit);
        return full;
      },
    };
    const result = await sweepNotices(deps(store, ALWAYS_SENT, []));
    expect(limits).toEqual(Array.from({ length: NOTICE_SWEEP_ROUNDS }, () => NOTICE_SWEEP_LIMIT));
    expect(result.claimed).toBe(NOTICE_SWEEP_LIMIT * NOTICE_SWEEP_ROUNDS);
  });

  it('stops claiming after a short claim, and starts no round past the pass deadline', async () => {
    const short = [claimed('sessions_revoked')];
    let claims = 0;
    const shortStore: NoticeStore = {
      ...memoryStore(short).store,
      claimDueNotices: async () => {
        claims += 1;
        return short;
      },
    };
    await sweepNotices(deps(shortStore, ALWAYS_SENT, []));
    expect(claims).toBe(1);

    const full = Array.from({ length: NOTICE_SWEEP_LIMIT }, (_, index) =>
      claimed('sessions_revoked', { noticeId: `n${index}` })
    );
    claims = 0;
    const slowStore: NoticeStore = {
      ...memoryStore(full).store,
      claimDueNotices: async () => {
        claims += 1;
        return full;
      },
    };
    let clock = CREATED_AT.getTime();
    await sweepNotices({
      notices: work => work(slowStore),
      transports: fakeTransports(ALWAYS_SENT, []),
      // Each reading of the clock moves it a second: one round of 20 notices reads it at least 40
      // times (one attempt time per channel), so the first round ends past the deadline.
      now: () => new Date((clock += 1_000)),
    });
    expect(claims).toBe(1);
  });

  it('logs a failed retention step without failing the pass', async () => {
    const store: NoticeStore = {
      ...memoryStore([]).store,
      maintainNoticeRows: async () => {
        throw new Error('down');
      },
    };
    const result = await sweepNotices(deps(store, ALWAYS_SENT, []));
    expect(result.retention).toEqual({ status: 'failed' });
  });

  it('delivers an OIDC trust policy credential notice once, claiming its policy id', async () => {
    const outbox: RecordedMessage[] = [];
    const policyId = '00000000-0000-4000-8000-0000000000aa';
    const notice = claimed('credential_created', {
      details: { credential: 'oidc_policy', policyId },
    });
    const calls: Array<{ accountId: string; key: CredentialCreatedKey }> = [];
    const base = memoryStore([notice]);
    const store: NoticeStore = {
      ...base.store,
      claimCredentialNotice: async (accountId, key) => {
        calls.push({ accountId, key });
        return notice;
      },
    };
    await credentialNotices(deps(store, ALWAYS_SENT, outbox))({
      kind: 'oidc_policy_created',
      accountId: 'oauth/user-1',
      credentialId: policyId,
    });
    expect(calls).toEqual([
      { accountId: 'oauth/user-1', key: { credential: 'oidc_policy', policyId } },
    ]);
    expect(base.finished).toHaveLength(1);
    expect(outbox.map(entry => entry.channel)).toEqual(['push', 'email']);
    expect(outbox[0]).toMatchObject({
      message: {
        title: 'New OIDC trust policy',
        body: 'Your Kilo account added an OIDC trust policy for an organization service account.',
      },
    });
    expect(outbox[1]).toMatchObject({
      message: {
        to: ['user@example.com'],
        subject: 'Kilo security notice: New OIDC trust policy',
      },
    });
    const email = outbox[1];
    expect(email?.channel).toBe('email');
    if (email?.channel !== 'email') throw new Error('expected email');
    expect(email.message.text).toContain(
      'Your Kilo account added an OIDC trust policy for an organization service account.'
    );
  });

  it('delivers the credential notice the create statement wrote, once', async () => {
    const outbox: RecordedMessage[] = [];
    const { store, finished } = memoryStore([claimed('credential_created')]);
    await credentialNotices(deps(store, ALWAYS_SENT, outbox))({
      kind: 'pat_created',
      accountId: 'oauth/user-1',
      credentialId: '00000000-0000-4000-8000-0000000000aa',
    });
    expect(finished).toHaveLength(1);
    const empty = memoryStore([]);
    await credentialNotices(deps(empty.store, ALWAYS_SENT, outbox))({
      kind: 'oidc_policy_created',
      accountId: 'oauth/user-1',
      credentialId: '00000000-0000-4000-8000-0000000000cc',
    });
    expect(empty.finished).toEqual([]);
    await credentialNotices(deps(empty.store, ALWAYS_SENT, outbox))({
      kind: 'bot_key_created',
      accountId: 'oauth/user-1',
      credentialId: '00000000-0000-4000-8000-0000000000bb',
    });
    expect(empty.finished).toEqual([]);
  });
});

describe('Mailgun email', () => {
  const config = {
    baseUrl: 'https://api.mailgun.test',
    domain: 'mail.example.com',
    from: 'Kilo <security@mail.example.com>',
    apiKey: 'synthetic-key',
  };
  const message = {
    to: ['a@example.com', 'b@example.com'],
    subject: 'Kilo security notice',
    text: 'Line',
    html: '<p>Line</p>',
  };

  it('posts a text and an HTML part with tracking off and one message per address', async () => {
    const requests: Request[] = [];
    const send = mailgunEmail(config, async (input, init) => {
      requests.push(new Request(input, init));
      return new Response('{}', { status: 200 });
    });
    expect(await send(message)).toBe('sent');
    const [request] = requests;
    expect(request.url).toBe('https://api.mailgun.test/v3/mail.example.com/messages');
    expect(request.redirect).toBe('manual');
    expect(request.headers.get('Authorization')).toBe(`Basic ${btoa('api:synthetic-key')}`);
    const form = await request.formData();
    expect(form.getAll('to')).toEqual(['a@example.com', 'b@example.com']);
    const recipientVariables = form.get('recipient-variables');
    expect(typeof recipientVariables).toBe('string');
    if (typeof recipientVariables !== 'string') throw new Error('expected string');
    expect(JSON.parse(recipientVariables)).toEqual({
      'a@example.com': {},
      'b@example.com': {},
    });
    expect(form.get('text')).toBe('Line');
    expect(form.get('html')).toBe('<p>Line</p>');
    expect([
      form.get('o:tracking'),
      form.get('o:tracking-clicks'),
      form.get('o:tracking-opens'),
    ]).toEqual(['no', 'no', 'no']);
  });

  it('does not log a failure when Mailgun accepts the message', async () => {
    const logged: string[] = [];
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    try {
      const send = mailgunEmail(config, async () => new Response('{}', { status: 200 }));
      expect(await send(message)).toBe('sent');
      expect(logged).toEqual([]);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('does not log a send failure when no recipient survives validation', async () => {
    const logged: string[] = [];
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    try {
      const send = mailgunEmail(config, async () => {
        throw new Error('network should not be called');
      });
      expect(await send({ ...message, to: ['not an address'] })).toBe('no_target');
      expect(logged.some(line => line.includes('uts.mail.send_failed'))).toBe(false);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it.each([
    [429, 'retryable_failure'],
    [503, 'retryable_failure'],
    [400, 'permanent_failure'],
    [401, 'permanent_failure'],
  ] as const)('maps status %i to %s and logs the bounded failure', async (status, outcome) => {
    const logged: string[] = [];
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    try {
      const send = mailgunEmail(
        config,
        async () => new Response('raw upstream error body', { status })
      );
      expect(await send(message)).toBe(outcome);
      expect(logged).toEqual([
        JSON.stringify({
          event: 'uts.mail.send_failed',
          outcome,
          reason: `http_${status}`,
          status,
        }),
      ]);
      expect(logged[0]).not.toContain('@example.com');
      expect(logged[0]).not.toContain('synthetic-key');
      expect(logged[0]).not.toContain('Kilo security notice');
      expect(logged[0]).not.toContain('Line');
      expect(logged[0]).not.toContain('api.mailgun.test');
      expect(logged[0]).not.toContain('raw upstream error body');
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('maps a network failure to a retryable failure and logs the bounded failure', async () => {
    const logged: string[] = [];
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    try {
      const send = mailgunEmail(config, async () => {
        throw new TypeError('network a@example.com synthetic-key');
      });
      expect(await send(message)).toBe('retryable_failure');
      expect(logged).toEqual([
        JSON.stringify({
          event: 'uts.mail.send_failed',
          outcome: 'retryable_failure',
          reason: 'unreachable',
        }),
      ]);
      expect(logged[0]).not.toContain('@example.com');
      expect(logged[0]).not.toContain('synthetic-key');
    } finally {
      consoleSpy.mockRestore();
    }
  });
});

type RetentionCounts = {
  known_devices: number;
  known_networks: number;
  notices: number;
};

function retentionStore(options: { counts?: RetentionCounts; failure?: Error } = {}) {
  const queries: { text: string; values: unknown[] }[] = [];
  const client = {
    query: async (
      config: string | { text: string; values?: unknown[] },
      maybeValues?: unknown[]
    ) => {
      const text = typeof config === 'string' ? config : config.text;
      const values = maybeValues ?? (typeof config === 'string' ? [] : (config.values ?? []));
      queries.push({ text, values });
      if (options.failure && text.includes('WITH stale_devices AS')) throw options.failure;
      const rows =
        text === 'COMMIT'
          ? []
          : [options.counts ?? { known_devices: 0, known_networks: 0, notices: 0 }];
      const command = text === 'COMMIT' ? 'COMMIT' : text.startsWith('BEGIN') ? 'BEGIN' : 'SELECT';
      return { rows, fields: [], rowCount: rows.length, command };
    },
  };
  return { queries, store: new IdentityStore(client as unknown as pg.Client) };
}

describe('notice retention', () => {
  it('deletes all three retention kinds in one statement inside a bounded transaction with SKIP LOCKED selections', async () => {
    const batch = 17;
    const { queries, store } = retentionStore({
      counts: { known_devices: 2, known_networks: 0, notices: 7 },
    });
    const steps = await identityStoreNotices(store).maintainNoticeRows(batch);
    expect(steps).toEqual([
      { kind: 'known_devices', deleted: 2 },
      { kind: 'known_networks', deleted: 0 },
      { kind: 'notices', deleted: 7 },
    ]);
    expect(queries).toHaveLength(3);
    const [begin, statement, commit] = queries;
    expect(begin.text).toContain('BEGIN;');
    expect(begin.text).toContain("SET LOCAL statement_timeout = '5s'");
    expect(begin.text).toContain(`SET LOCAL lock_timeout = '${TRANSACTION_LOCK_TIMEOUT}'`);
    expect(begin.text).toContain("SET LOCAL transaction_timeout = '10s'");
    expect(begin.values).toEqual([]);
    expect(commit.text).toBe('COMMIT');
    expect(commit.values).toEqual([]);
    const { text, values } = statement;
    expect(text.trimStart().startsWith('WITH stale_devices AS')).toBe(true);
    expect(text).not.toMatch(/\b(?:BEGIN|COMMIT|ROLLBACK)\b/i);
    expect(text.match(/DELETE FROM/g) ?? []).toHaveLength(3);
    for (const cte of ['stale_devices', 'stale_networks', 'stale_notices']) {
      expect(text).toContain(cte);
    }
    expect(text.match(/FOR UPDATE SKIP LOCKED/g) ?? []).toHaveLength(3);
    expect(
      text.match(new RegExp(`LIMIT ${batch}\\s+FOR UPDATE SKIP LOCKED`, 'g')) ?? []
    ).toHaveLength(3);
    expect(
      text.match(new RegExp(`make_interval\\(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS}\\)`, 'g')) ?? []
    ).toHaveLength(4);
    expect(text.match(/notice\.delivery IN \('delivered', 'failed'\)/g) ?? []).toHaveLength(2);
    expect(text.match(/interval '400 days'/g) ?? []).toHaveLength(2);
    expect(values).toEqual([]);
  });

  it.each([0, -1, 1.5, 5001, Number.NaN])(
    'rejects invalid batch %s without querying Postgres',
    async batch => {
      const { queries, store } = retentionStore();
      await expect(identityStoreNotices(store).maintainNoticeRows(batch)).rejects.toMatchObject({
        name: 'IdentityStoreError',
        failure: 'permanent',
        sqlState: '22023',
      });
      expect(queries).toEqual([]);
    }
  );

  it('propagates database failures as IdentityStoreError', async () => {
    const failure = Object.create(pg.DatabaseError.prototype) as pg.DatabaseError;
    Object.assign(failure, { code: '57014', constraint: undefined, table: undefined });
    const { queries, store } = retentionStore({ failure });
    await expect(identityStoreNotices(store).maintainNoticeRows(10)).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '57014',
    });
    expect(queries).toHaveLength(3);
    expect(queries[0].text).toContain('BEGIN;');
    expect(queries[1].text.trimStart().startsWith('WITH stale_devices AS')).toBe(true);
    expect(queries[2].text).toBe('ROLLBACK');
  });
});

function finishStore(
  options: {
    row?: {
      outcome: 'finished' | 'stale_claim';
      delivery: 'pending' | 'delivered' | 'failed' | null;
    };
    failure?: Error;
  } = {}
) {
  const queries: { text: string; values: unknown[] }[] = [];
  const client = {
    query: async (
      config: string | { text: string; values?: unknown[] },
      maybeValues?: unknown[]
    ) => {
      const text = typeof config === 'string' ? config : config.text;
      const values = maybeValues ?? (typeof config === 'string' ? [] : (config.values ?? []));
      queries.push({ text, values });
      if (text.startsWith('BEGIN')) {
        return { rows: [], fields: [], rowCount: 0, command: 'BEGIN' };
      }
      if (text === 'COMMIT') return { rows: [], fields: [], rowCount: 0, command: 'COMMIT' };
      if (text === 'ROLLBACK') return { rows: [], fields: [], rowCount: 0, command: 'ROLLBACK' };
      if (options.failure) throw options.failure;
      const row = options.row ?? { outcome: 'finished', delivery: 'delivered' };
      return { rows: [row], fields: [], rowCount: 1, command: 'SELECT' };
    },
  };
  return { queries, store: new IdentityStore(client as unknown as pg.Client) };
}

const FINISH_NOTICE_ID = '00000000-0000-4000-8000-000000000001';
const FINISH_CLAIM_ID = '00000000-0000-4000-8000-0000000000c1';
const ATTEMPTED_AT = new Date('2026-11-26T14:06:00Z');

describe('notice finish', () => {
  it('finishes a claim in one fenced CTE statement inside the bounded transaction', async () => {
    const { queries, store } = finishStore({ row: { outcome: 'finished', delivery: 'pending' } });
    const result = await identityStoreNotices(store).finishNotice({
      noticeId: FINISH_NOTICE_ID,
      claimId: FINISH_CLAIM_ID,
      planned: ['push', 'email'],
      attempts: [
        { channel: 'push', outcome: 'sent', attemptedAt: ATTEMPTED_AT },
        { channel: 'email', outcome: 'retryable_failure', attemptedAt: ATTEMPTED_AT },
      ],
    });
    expect(result).toEqual({ outcome: 'finished', delivery: 'pending' });
    expect(queries).toHaveLength(3);
    const [begin, statement, commit] = queries;
    expect(begin.text).toContain('BEGIN;');
    expect(begin.text).toContain("SET LOCAL statement_timeout = '5s'");
    expect(begin.text).toContain(`SET LOCAL lock_timeout = '${TRANSACTION_LOCK_TIMEOUT}'`);
    expect(begin.text).toContain("SET LOCAL transaction_timeout = '10s'");
    expect(commit.text).toBe('COMMIT');
    expect(statement.text.trimStart().startsWith('WITH claimed AS')).toBe(true);
    expect(statement.text).not.toMatch(/\b(?:BEGIN|COMMIT|ROLLBACK)\b/i);
    expect(statement.text).toMatch(/FROM\s+"uts"\."notices"\s+WHERE\s+id = \$1::uuid/i);
    expect(statement.text).toMatch(/claim_id = \$2::uuid/i);
    expect(statement.text).toContain("delivery = 'sending'");
    expect(statement.text).toContain('FOR UPDATE');
    expect(statement.text.match(/INSERT INTO/g) ?? []).toHaveLength(1);
    expect(statement.text).toMatch(/UPDATE\s+"uts"\."notices"\s+AS notice/i);
    expect(statement.text).toContain('UNION ALL');
    expect(statement.text).toContain('RETURNING notice_id, round, position, channel, outcome');
    expect(statement.text).toContain("interval '1 minute'");
    expect(statement.text).toContain("interval '5 minutes'");
    expect(statement.text).toContain('recipient_email = CASE');
    expect(statement.text).toContain('old_email = CASE');
    expect(statement.text).toContain('delivered_at = CASE');
    expect(statement.text).toContain('failed_at = CASE');
    expect(statement.values).toEqual(
      expect.arrayContaining([
        FINISH_NOTICE_ID,
        FINISH_CLAIM_ID,
        ['push', 'email'],
        ['sent', 'retryable_failure'],
        [ATTEMPTED_AT.toISOString(), ATTEMPTED_AT.toISOString()],
      ])
    );
  });

  it('keeps the single-statement shape for an empty attempts round and maps stale claims', async () => {
    const empty = finishStore();
    expect(
      await identityStoreNotices(empty.store).finishNotice({
        noticeId: FINISH_NOTICE_ID,
        claimId: FINISH_CLAIM_ID,
        planned: ['email'],
        attempts: [],
      })
    ).toEqual({ outcome: 'finished', delivery: 'delivered' });
    expect(empty.queries).toHaveLength(3);
    expect(empty.queries[1].text).toContain('FOR UPDATE');
    expect(empty.queries[1].values).toEqual(
      expect.arrayContaining([FINISH_NOTICE_ID, FINISH_CLAIM_ID, [], [], [], ['email']])
    );

    const stale = finishStore({ row: { outcome: 'stale_claim', delivery: null } });
    expect(
      await identityStoreNotices(stale.store).finishNotice({
        noticeId: FINISH_NOTICE_ID,
        claimId: FINISH_CLAIM_ID,
        planned: ['push'],
        attempts: [{ channel: 'push', outcome: 'sent', attemptedAt: ATTEMPTED_AT }],
      })
    ).toEqual({ outcome: 'stale_claim' });
    expect(stale.queries).toHaveLength(3);
    expect(stale.queries[1].text).toContain('FOR UPDATE');
  });

  it('rejects an invalid attempt outcome before opening a transaction', async () => {
    const { queries, store } = finishStore();
    await expect(
      identityStoreNotices(store).finishNotice({
        noticeId: FINISH_NOTICE_ID,
        claimId: FINISH_CLAIM_ID,
        planned: ['push'],
        attempts: [{ channel: 'push', outcome: 'bogus' as never, attemptedAt: ATTEMPTED_AT }],
      })
    ).rejects.toThrow();
    expect(queries).toEqual([]);
  });

  it('rolls back the single statement when the database refuses it', async () => {
    const failure = Object.create(pg.DatabaseError.prototype) as pg.DatabaseError;
    Object.assign(failure, { code: '57014', constraint: undefined, table: undefined });
    const { queries, store } = finishStore({ failure });
    await expect(
      identityStoreNotices(store).finishNotice({
        noticeId: FINISH_NOTICE_ID,
        claimId: FINISH_CLAIM_ID,
        planned: ['push'],
        attempts: [{ channel: 'push', outcome: 'sent', attemptedAt: ATTEMPTED_AT }],
      })
    ).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '57014',
    });
    expect(queries).toHaveLength(3);
    expect(queries[0].text).toContain('BEGIN;');
    expect(queries[1].text.trimStart().startsWith('WITH claimed AS')).toBe(true);
    expect(queries[2].text).toBe('ROLLBACK');
  });
});

function checkSql(table: Parameters<typeof getTableConfig>[0], name: string): string {
  const dialect = new PgDialect();
  const check = getTableConfig(table).checks.find(entry => entry.name === name);
  if (!check) throw new Error(`missing check ${name}`);
  return dialect.sqlToQuery(check.value).sql;
}

function settledOutcomeList(): string {
  const literals = UTS_NOTICE_SETTLED_ATTEMPT_OUTCOMES.map(outcome => `'${outcome}'`);
  return `(${literals.join(', ')})`;
}

const SETTLED_OUTCOME_LIST = settledOutcomeList();

function claimStore(settledChannels: string) {
  const queries: { text: string; values: unknown[] }[] = [];
  const client = {
    query: async (
      config: string | { text: string; values?: unknown[] },
      maybeValues?: unknown[]
    ) => {
      const text = typeof config === 'string' ? config : config.text;
      const values = maybeValues ?? (typeof config === 'string' ? [] : (config.values ?? []));
      queries.push({ text, values });
      if (text.startsWith('BEGIN')) {
        return { rows: [], fields: [], rowCount: 0, command: 'BEGIN' };
      }
      if (text === 'COMMIT') return { rows: [], fields: [], rowCount: 0, command: 'COMMIT' };
      if (text === 'ROLLBACK') return { rows: [], fields: [], rowCount: 0, command: 'ROLLBACK' };
      return {
        rows: [
          {
            notice_id: '00000000-0000-4000-8000-000000000001',
            claim_id: '00000000-0000-4000-8000-0000000000c1',
            account_id: 'oauth/user-1',
            kind: 'sessions_revoked',
            details: {},
            created_at: CREATED_AT.toISOString(),
            round: 1,
            recipient_email: 'user@example.com',
            primary_email: 'user@example.com',
            old_email: null,
            settled_channels: settledChannels,
          },
        ],
        fields: [],
        rowCount: 1,
        command: 'SELECT',
      };
    },
  };
  return { queries, store: new IdentityStore(client as unknown as pg.Client) };
}

describe('notice vocabularies and store contracts', () => {
  it('derives the database enums from the shared contract lists', () => {
    expect(noticeKind.enumValues).toEqual([...UTS_NOTICE_KINDS]);
    expect(noticeChannel.enumValues).toEqual([...UTS_NOTICE_CHANNELS]);
    expect(noticeAttemptOutcome.enumValues).toEqual([...UTS_NOTICE_ATTEMPT_OUTCOMES]);
    expect(noticeDelivery.enumValues).toEqual([...UTS_NOTICE_DELIVERY_STATES]);
    expect([...UTS_NOTICE_OUT_OF_BAND_CHANNELS]).toEqual(['push', 'email']);
    expect([...UTS_NOTICE_CHANNELS]).toContain('in_app');
  });

  it('keeps credential notice kinds, created event kinds and id fields on one exhaustive contract', () => {
    const expected = [
      ['pat', 'pat_created', 'patId'],
      ['bot_key', 'bot_key_created', 'botKeyId'],
      ['oidc_policy', 'oidc_policy_created', 'policyId'],
    ] as const;
    expect([...UTS_CREDENTIAL_NOTICE_KINDS]).toEqual(expected.map(([credential]) => credential));
    expect(UTS_CREDENTIAL_ID_FIELDS).toEqual(
      Object.fromEntries(expected.map(([credential, , field]) => [credential, field]))
    );
    expect(UTS_CREDENTIAL_CREATED_NOTICE_KINDS).toEqual(
      Object.fromEntries(expected.map(([credential, createdKind]) => [createdKind, credential]))
    );
    for (const [credential, createdKind, field] of expected) {
      expect(UTS_CREDENTIAL_ID_FIELDS[credential]).toBe(field);
      expect(UTS_CREDENTIAL_CREATED_NOTICE_KINDS[createdKind]).toBe(credential);
      expect(credentialCreatedKey(credential, 'credential-1')).toEqual({
        credential,
        [field]: 'credential-1',
      });
    }
  });

  it('partitions attempt outcomes into settled outcomes and retryable_failure', () => {
    expect([...UTS_NOTICE_SETTLED_ATTEMPT_OUTCOMES, 'retryable_failure'].sort()).toEqual(
      [...UTS_NOTICE_ATTEMPT_OUTCOMES].sort()
    );
    expect(UTS_NOTICE_SETTLED_ATTEMPT_OUTCOMES).not.toContain('retryable_failure');
    expect(new Set(UTS_NOTICE_SETTLED_ATTEMPT_OUTCOMES).size).toBe(
      UTS_NOTICE_SETTLED_ATTEMPT_OUTCOMES.length
    );
  });

  it('derives the round-cap check constraints from UTS_NOTICE_DELIVERY_MAX_ROUNDS', () => {
    expect(checkSql(notices, 'notices_rounds_check')).toContain(
      `rounds <= ${UTS_NOTICE_DELIVERY_MAX_ROUNDS}`
    );
    expect(checkSql(notices, 'notices_delivery_shape')).toContain(
      `rounds < ${UTS_NOTICE_DELIVERY_MAX_ROUNDS}`
    );
    expect(checkSql(noticeAttempts, 'notice_attempts_round_check')).toContain(
      `round <= ${UTS_NOTICE_DELIVERY_MAX_ROUNDS}`
    );
  });

  it.each([
    ['{}', []],
    ['{push}', ['push']],
    ['{email}', ['email']],
    ['{push,email}', ['push', 'email']],
  ] as const)('parses settled channel list %s', async (literal, expected) => {
    const { store } = claimStore(literal);
    const claimedNotice = await identityStoreNotices(store).claimNotice(
      '00000000-0000-4000-8000-000000000001'
    );
    expect(claimedNotice?.settledChannels).toEqual(expected);
  });

  it('rejects an unknown channel in the settled channel list', async () => {
    const { store } = claimStore('{in_app}');
    await expect(
      identityStoreNotices(store).claimNotice('00000000-0000-4000-8000-000000000001')
    ).rejects.toThrow();
  });

  it('shares the settled-outcome SQL predicate between claim and finish', async () => {
    const claim = claimStore('{push}');
    await identityStoreNotices(claim.store).claimNotice('00000000-0000-4000-8000-000000000001');
    const claimStatement = claim.queries.find(query => query.text.includes('settled_channels'));
    expect(claimStatement?.text).toContain(`attempt.outcome IN ${SETTLED_OUTCOME_LIST}`);

    const finish = finishStore({ row: { outcome: 'finished', delivery: 'delivered' } });
    await identityStoreNotices(finish.store).finishNotice({
      noticeId: FINISH_NOTICE_ID,
      claimId: FINISH_CLAIM_ID,
      planned: ['push'],
      attempts: [{ channel: 'push', outcome: 'sent', attemptedAt: ATTEMPTED_AT }],
    });
    const finishStatement = finish.queries.find(query => query.text.includes('unsettled'));
    expect(finishStatement?.text).toContain(`h.outcome IN ${SETTLED_OUTCOME_LIST}`);
    expect(finishStatement?.text).not.toContain("h.outcome <> 'retryable_failure'");
  });
});
