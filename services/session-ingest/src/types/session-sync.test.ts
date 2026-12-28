import { describe, expect, it } from 'vitest';

import { SESSION_CLOSED_TURN_REASONS } from '@kilocode/db/schema';
import {
  MAX_GIT_BRANCH_LENGTH,
  MAX_GIT_URL_LENGTH,
  MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES,
  MAX_SESSION_STATUS_LENGTH,
} from '@kilocode/session-ingest-contracts';
import { MAX_SESSION_MODEL_ID_LENGTH } from '@kilocode/worker-utils';

import { SessionItemSchema, sessionCloseReasonSchema } from './session-sync';

describe('SessionItemSchema agent_notification validation', () => {
  it('parses a valid agent_notification item', () => {
    const result = SessionItemSchema.safeParse({
      type: 'agent_notification',
      data: { id: 'note_1', message: 'Build done' },
    });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      type: 'agent_notification',
      data: { id: 'note_1', message: 'Build done' },
    });
  });

  it('rejects an oversized message', () => {
    const result = SessionItemSchema.safeParse({
      type: 'agent_notification',
      data: { id: 'note_big', message: 'x'.repeat(501) },
    });
    expect(result.success).toBe(false);
  });

  it('accepts a message exactly 500 characters', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'agent_notification',
        data: { id: 'note_max', message: 'x'.repeat(500) },
      }).success
    ).toBe(true);
  });

  it('rejects an empty message', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'agent_notification',
        data: { id: 'note_empty', message: '' },
      }).success
    ).toBe(false);
  });

  it('rejects a whitespace-only message after trim', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'agent_notification',
        data: { id: 'note_ws', message: '   ' },
      }).success
    ).toBe(false);
  });

  it('rejects slash-bearing notification IDs before persistence', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'agent_notification',
        data: { id: 'note/parent', message: 'Bad' },
      }).success
    ).toBe(false);
  });

  it('rejects NUL-bearing notification IDs before persistence', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'agent_notification',
        data: { id: 'note\u0000bad', message: 'Bad' },
      }).success
    ).toBe(false);
  });

  it('rejects notification IDs longer than 64 characters', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'agent_notification',
        data: { id: 'n'.repeat(65), message: 'Bad' },
      }).success
    ).toBe(false);
  });

  it('accepts notification IDs exactly 64 characters', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'agent_notification',
        data: { id: 'n'.repeat(64), message: 'OK' },
      }).success
    ).toBe(true);
  });
});

describe('SessionItemSchema session_pr_link validation', () => {
  it('parses a valid set', () => {
    const result = SessionItemSchema.safeParse({
      type: 'session_pr_link',
      data: { platform: 'github', prUrl: 'https://github.com/acme/widgets/pull/42', prNumber: 42 },
    });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      type: 'session_pr_link',
      data: { platform: 'github', prUrl: 'https://github.com/acme/widgets/pull/42', prNumber: 42 },
    });
  });

  it('parses a valid clear (all null)', () => {
    const result = SessionItemSchema.safeParse({
      type: 'session_pr_link',
      data: { platform: null, prUrl: null, prNumber: null },
    });
    expect(result.success).toBe(true);
  });

  it('parses optional headRef and headSha evidence', () => {
    const result = SessionItemSchema.safeParse({
      type: 'session_pr_link',
      data: {
        platform: 'github',
        prUrl: 'https://github.com/acme/widgets/pull/42',
        prNumber: 42,
        headRef: 'fix/typo',
        headSha: 'abc123',
      },
    });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      type: 'session_pr_link',
      data: {
        platform: 'github',
        prUrl: 'https://github.com/acme/widgets/pull/42',
        prNumber: 42,
        headRef: 'fix/typo',
        headSha: 'abc123',
      },
    });
  });

  it('parses a set without head evidence for older CLIs', () => {
    const result = SessionItemSchema.safeParse({
      type: 'session_pr_link',
      data: { platform: 'github', prUrl: 'https://github.com/acme/widgets/pull/42', prNumber: 42 },
    });
    expect(result.success).toBe(true);
  });

  it('rejects an empty platform', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'session_pr_link',
        data: { platform: '', prUrl: 'https://x', prNumber: 1 },
      }).success
    ).toBe(false);
  });

  it('rejects an empty prUrl', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'session_pr_link',
        data: { platform: 'github', prUrl: '', prNumber: 1 },
      }).success
    ).toBe(false);
  });

  it('rejects a non-positive prNumber', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'session_pr_link',
        data: { platform: 'github', prUrl: 'https://x', prNumber: 0 },
      }).success
    ).toBe(false);
  });

  it('rejects a non-integer prNumber', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'session_pr_link',
        data: { platform: 'github', prUrl: 'https://x', prNumber: 1.5 },
      }).success
    ).toBe(false);
  });

  it('rejects a prNumber above the PostgreSQL int4 range', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'session_pr_link',
        data: { platform: 'github', prUrl: 'https://x', prNumber: 2_147_483_648 },
      }).success
    ).toBe(false);
  });

  it('accepts a prNumber at the PostgreSQL int4 upper bound', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'session_pr_link',
        data: { platform: 'github', prUrl: 'https://x', prNumber: 2_147_483_647 },
      }).success
    ).toBe(true);
  });
});

describe('SessionItemSchema session_status validation', () => {
  it('preserves the original transition tuple without dropping its causal identity', () => {
    const item = {
      type: 'session_status',
      data: {
        status: 'question',
        previousStatus: 'busy',
        occurredAt: '2026-07-24T07:59:00.000Z',
        transitionId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      },
    };
    expect(SessionItemSchema.parse(item)).toEqual(item);
  });

  it.each(['not-an-id', 'Z1ARZ3NDEKTSV4RRFFQ69G5FAV', '01arz3ndektsv4rrffq69g5fav'])(
    'rejects noncanonical or overflowing transition identity %s',
    transitionId => {
      expect(
        SessionItemSchema.safeParse({
          type: 'session_status',
          data: { status: 'question', transitionId },
        }).success
      ).toBe(false);
    }
  );

  it('preserves an originating historical transition timestamp independently from scheduledAt', () => {
    const item = {
      type: 'session_status',
      data: {
        status: 'question',
        occurredAt: '2026-07-24T07:59:00.000Z',
      },
    };
    expect(SessionItemSchema.parse(item)).toEqual(item);
  });

  it('rejects malformed originating timestamps instead of treating them as history', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'session_status',
        data: { status: 'question', occurredAt: 'yesterday' },
      }).success
    ).toBe(false);
  });

  it.each(['idle', 'busy', 'question', 'permission', 'retry'])(
    'parses the known %s status',
    status => {
      expect(
        SessionItemSchema.safeParse({ type: 'session_status', data: { status } }).success
      ).toBe(true);
    }
  );

  it('parses the scheduled status with its wake time', () => {
    const result = SessionItemSchema.safeParse({
      type: 'session_status',
      data: { status: 'scheduled', scheduledAt: '2026-09-24T09:00:00.000Z' },
    });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      type: 'session_status',
      data: { status: 'scheduled', scheduledAt: '2026-09-24T09:00:00.000Z' },
    });
  });

  it('parses scheduled without a wake time', () => {
    const result = SessionItemSchema.safeParse({
      type: 'session_status',
      data: { status: 'scheduled' },
    });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({ type: 'session_status', data: { status: 'scheduled' } });
  });

  it('parses an unrecognized status without dropping the item', () => {
    const result = SessionItemSchema.safeParse({
      type: 'session_status',
      data: { status: 'some-future-status' },
    });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      type: 'session_status',
      data: { status: 'some-future-status' },
    });
  });

  it('parses scheduled with an explicit null wake time', () => {
    const result = SessionItemSchema.safeParse({
      type: 'session_status',
      data: { status: 'scheduled', scheduledAt: null },
    });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      type: 'session_status',
      data: { status: 'scheduled', scheduledAt: null },
    });
  });

  // A status label is a short token; the shared length bound keeps the value set
  // open while stopping one field from dominating the item (and its RPC projection).
  it('accepts an unknown status label at the shared length bound', () => {
    const status = 'x'.repeat(MAX_SESSION_STATUS_LENGTH);
    expect(SessionItemSchema.safeParse({ type: 'session_status', data: { status } }).success).toBe(
      true
    );
  });

  it('rejects a status label past the shared length bound', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'session_status',
        data: { status: 'x'.repeat(MAX_SESSION_STATUS_LENGTH + 1) },
      }).success
    ).toBe(false);
  });

  it('rejects a previous status past the shared length bound', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'session_status',
        data: { status: 'idle', previousStatus: 'x'.repeat(MAX_SESSION_STATUS_LENGTH + 1) },
      }).success
    ).toBe(false);
  });

  it('rejects a wake time past the length bound', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'session_status',
        data: { status: 'scheduled', scheduledAt: 'x'.repeat(65) },
      }).success
    ).toBe(false);
  });
});

describe('SessionItemSchema kilo_meta validation', () => {
  it('parses the producer metadata tuple', () => {
    const item = {
      type: 'kilo_meta',
      data: {
        platform: 'cloud-agent-web',
        orgId: '11111111-1111-4111-8111-111111111111',
        gitUrl: 'https://github.com/acme/widgets',
        gitBranch: 'main',
      },
    };
    expect(SessionItemSchema.parse(item)).toEqual(item);
  });

  it('shortens over-limit git metadata without leaving a lone surrogate', () => {
    const gitUrl = `${'u'.repeat(MAX_GIT_URL_LENGTH - 1)}😀`;
    const gitBranch = `${'b'.repeat(MAX_GIT_BRANCH_LENGTH - 1)}😀`;
    const parsed = SessionItemSchema.parse({
      type: 'kilo_meta',
      data: { platform: 'cli', gitUrl, gitBranch },
    });
    expect(parsed.type).toBe('kilo_meta');
    if (parsed.type === 'kilo_meta') {
      expect(parsed.data.gitUrl).toBe('u'.repeat(MAX_GIT_URL_LENGTH - 1));
      expect(parsed.data.gitBranch).toBe('b'.repeat(MAX_GIT_BRANCH_LENGTH - 1));
    }
  });

  it('accepts a platform label at the length bound', () => {
    expect(
      SessionItemSchema.safeParse({ type: 'kilo_meta', data: { platform: 'x'.repeat(256) } })
        .success
    ).toBe(true);
  });

  it('rejects a platform label past the length bound', () => {
    expect(
      SessionItemSchema.safeParse({ type: 'kilo_meta', data: { platform: 'x'.repeat(257) } })
        .success
    ).toBe(false);
  });
});

describe('SessionItemSchema storage key identity', () => {
  it('rejects slash-bearing message IDs before persistence', () => {
    expect(
      SessionItemSchema.safeParse({ type: 'message', data: { id: 'msg_parent/child' } }).success
    ).toBe(false);
  });

  it('rejects slash-bearing part message IDs before persistence', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'part',
        data: { id: 'prt_child', messageID: 'msg_parent/child' },
      }).success
    ).toBe(false);
  });

  it('rejects slash-bearing part IDs before persistence', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'part',
        data: { id: 'prt_parent/child', messageID: 'msg_parent' },
      }).success
    ).toBe(false);
  });

  it('rejects NUL-bearing message IDs before persistence', () => {
    expect(
      SessionItemSchema.safeParse({ type: 'message', data: { id: 'msg_parent\u0000child' } })
        .success
    ).toBe(false);
  });

  it('rejects NUL-bearing part message IDs before persistence', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'part',
        data: { id: 'prt_child', messageID: 'msg_parent\u0000child' },
      }).success
    ).toBe(false);
  });

  it('rejects NUL-bearing part IDs before persistence', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'part',
        data: { id: 'prt_parent\u0000child', messageID: 'msg_parent' },
      }).success
    ).toBe(false);
  });

  it('accepts a message ID at the cursor id byte limit', () => {
    // Message ids become history cursor ids, so the cursor contract, not the
    // 256-byte storage segment cap, is what a message id has to satisfy.
    const idAtCursorLimit = `msg_${'a'.repeat(MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES - 4)}`;
    expect(
      SessionItemSchema.safeParse({ type: 'message', data: { id: idAtCursorLimit } }).success
    ).toBe(true);
    expect(
      SessionItemSchema.safeParse({ type: 'message', data: { id: `${idAtCursorLimit}a` } }).success
    ).toBe(false);
  });

  it('rejects a part ID or part message ID over 256 characters before persistence', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'part',
        data: { id: `prt_${'a'.repeat(256)}`, messageID: 'msg_parent' },
      }).success
    ).toBe(false);
    expect(
      SessionItemSchema.safeParse({
        type: 'part',
        data: { id: 'prt_child', messageID: `msg_${'a'.repeat(256)}` },
      }).success
    ).toBe(false);
  });

  it('accepts a part identity with both segments exactly 256 characters', () => {
    // The largest derived part identity is 256 + 1 + 256 bytes.
    expect(
      SessionItemSchema.safeParse({
        type: 'part',
        data: { id: `prt_${'a'.repeat(252)}`, messageID: `msg_${'a'.repeat(252)}` },
      }).success
    ).toBe(true);
  });
});

describe('SessionItemSchema identity segments', () => {
  it.each(['message', 'part', 'agent_notification'])(
    'refuses a part whose message id equals the %s root',
    reserved => {
      expect(
        SessionItemSchema.safeParse({
          type: 'part',
          data: { id: 'prt_child', messageID: reserved },
        }).success
      ).toBe(false);
    }
  );

  it.each(['message', 'part', 'agent_notification'])(
    'refuses a message whose id equals the %s root',
    reserved => {
      expect(SessionItemSchema.safeParse({ type: 'message', data: { id: reserved } }).success).toBe(
        false
      );
    }
  );

  it('accepts ordinary message and part identities', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'message',
        data: { id: 'msg_42', role: 'assistant' },
      }).success
    ).toBe(true);
    expect(
      SessionItemSchema.safeParse({
        type: 'part',
        data: { id: 'prt_1', messageID: 'msg_42' },
      }).success
    ).toBe(true);
  });

  it('accepts a part id equal to an item-type root', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'part',
        data: { id: 'message', messageID: 'msg_42' },
      }).success
    ).toBe(true);
  });
});

describe('SessionItemSchema session_close validation', () => {
  it('derives its close reasons from the canonical DB tuple', () => {
    expect(sessionCloseReasonSchema.options).toEqual(SESSION_CLOSED_TURN_REASONS);
  });

  it.each(['completed', 'error', 'interrupted', 'superseded'] as const)(
    'accepts the %s canonical close reason',
    reason => {
      expect(SessionItemSchema.safeParse({ type: 'session_close', data: { reason } }).success).toBe(
        true
      );
    }
  );

  it('rejects a close reason the producer cannot report', () => {
    expect(
      SessionItemSchema.safeParse({ type: 'session_close', data: { reason: 'cancelled' } }).success
    ).toBe(false);
  });
});

describe('SessionItemSchema model validation', () => {
  it('accepts a model id up to MAX_SESSION_MODEL_ID_LENGTH and rejects longer ids', () => {
    expect(
      SessionItemSchema.safeParse({
        type: 'model',
        data: [{ id: 'm'.repeat(MAX_SESSION_MODEL_ID_LENGTH) }],
      }).success
    ).toBe(true);
    expect(
      SessionItemSchema.safeParse({
        type: 'model',
        data: [{ id: 'm'.repeat(MAX_SESSION_MODEL_ID_LENGTH + 1) }],
      }).success
    ).toBe(false);
  });
});
