jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  readServerSecret: jest.fn(),
}));

import { UserDeletionStepKey } from '@kilocode/db/schema-types';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { USER_DELETION_PYLON_API_BASE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import {
  fetchPylonIssueForPreflight,
  fetchPylonIssueMessagesForPreflight,
  parsePylonIssue,
  parsePylonMessage,
  parsePylonMessagesPage,
  pylonHost,
  pylonRequest,
} from '@/lib/user/deletion-queue/handlers/pylon-client';

describe('pylonHost', () => {
  const originalHost = process.env.PYLON_HOST;

  afterEach(() => {
    if (originalHost === undefined) delete process.env.PYLON_HOST;
    else process.env.PYLON_HOST = originalHost;
  });

  it('defaults to the production Pylon API when PYLON_HOST is unset', () => {
    delete process.env.PYLON_HOST;
    expect(pylonHost()).toBe(USER_DELETION_PYLON_API_BASE);
  });

  it('uses PYLON_HOST and strips a trailing slash', () => {
    process.env.PYLON_HOST = 'http://127.0.0.1:4010/';
    expect(pylonHost()).toBe('http://127.0.0.1:4010');
  });
});

describe('pylonRequest', () => {
  const originalHost = process.env.PYLON_HOST;
  const originalKey = process.env.PYLON_API_KEY;

  beforeEach(() => {
    process.env.PYLON_API_KEY = 'test-pylon-key';
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalHost === undefined) delete process.env.PYLON_HOST;
    else process.env.PYLON_HOST = originalHost;
    if (originalKey === undefined) delete process.env.PYLON_API_KEY;
    else process.env.PYLON_API_KEY = originalKey;
  });

  it('sends worker fetches to PYLON_HOST', async () => {
    process.env.PYLON_HOST = 'http://127.0.0.1:4010';
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));

    const context: DeletionHandlerContext = {
      requestId: 'req',
      stepKey: UserDeletionStepKey.PylonContact,
      claimToken: 'claim',
      deadlineAt: Date.now() + 60_000,
      remainingMs: () => 60_000,
      signal: new AbortController().signal,
    };
    await pylonRequest(context, 'test-pylon-key', '/contacts/search', { method: 'POST' });
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://127.0.0.1:4010/contacts/search',
      expect.objectContaining({ method: 'POST' })
    );
  });
});

describe('fetchPylonIssueMessagesForPreflight', () => {
  beforeEach(() => {
    (readServerSecret as jest.Mock).mockReset().mockResolvedValue('test-pylon-key');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.PYLON_HOST;
  });

  it('resolves the API key once across paginated message fetches', async () => {
    process.env.PYLON_HOST = 'http://127.0.0.1:4010';
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ id: 'msg-1', timestamp: '2024-01-01T00:00:00Z' }],
            pagination: { has_next_page: true, cursor: 'page-2' },
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ id: 'msg-2', timestamp: '2024-01-02T00:00:00Z' }],
            pagination: { has_next_page: false },
          }),
          { status: 200 }
        )
      );

    const result = await fetchPylonIssueMessagesForPreflight('issue-1');

    expect(result).toEqual({
      kind: 'ok',
      value: [
        expect.objectContaining({ timestamp: '2024-01-01T00:00:00Z' }),
        expect.objectContaining({ timestamp: '2024-01-02T00:00:00Z' }),
      ],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(readServerSecret).toHaveBeenCalledTimes(1);
  });
});

describe('shared Pylon parsers', () => {
  beforeEach(() => {
    (readServerSecret as jest.Mock).mockReset().mockResolvedValue('test-pylon-key');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.PYLON_HOST;
  });

  it('falls back to the requested ticket id when the issue payload id is missing or blank', async () => {
    expect(
      parsePylonIssue({ data: { requester: { email: ' user@example.com ' } } }, 'iss-1')
    ).toEqual({
      id: 'iss-1',
      tags: [],
      requesterEmail: 'user@example.com',
    });
    expect(parsePylonIssue({ data: { id: '   ', tags: ['t'] } }, 'iss-2')).toEqual({
      id: 'iss-2',
      tags: ['t'],
      requesterEmail: null,
    });
    expect(parsePylonIssue({ data: 'not-an-object' }, 'iss-3')).toBeNull();

    process.env.PYLON_HOST = 'http://127.0.0.1:4010';
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { requester: { email: ' user@example.com ' } } }), {
        status: 200,
      })
    );
    await expect(fetchPylonIssueForPreflight(' #iss-1 ')).resolves.toEqual({
      kind: 'ok',
      value: { id: 'iss-1', tags: [], requesterEmail: 'user@example.com' },
    });
  });

  it('requires a trimmed non-empty message id and trims scalar metadata', () => {
    expect(parsePylonMessage({ message_html: '<p>hi</p>' })).toBeNull();
    expect(parsePylonMessage({ id: '   ' })).toBeNull();
    expect(
      parsePylonMessage({
        id: ' msg-1 ',
        message_html: '  <p> raw html </p>  ',
        timestamp: ' 2024-01-01T00:00:00Z ',
        thread_id: '  ',
        author: {
          user: { id: ' user-1 ', email: ' user@example.com ' },
          contact: { email: ' contact@example.com ' },
        },
        email_info: {
          from_email: ' from@example.com ',
          to_emails: [' one@example.com ', '  '],
          cc_emails: 'not-a-list',
        },
      })
    ).toEqual({
      id: 'msg-1',
      isPrivate: false,
      html: '  <p> raw html </p>  ',
      timestamp: '2024-01-01T00:00:00Z',
      threadId: null,
      authorUserId: 'user-1',
      authorUserEmail: 'user@example.com',
      toEmails: ['one@example.com'],
      ccEmails: [],
      bccEmails: [],
      contactEmail: 'contact@example.com',
      fromEmail: 'from@example.com',
      emailInfo: {
        from_email: ' from@example.com ',
        to_emails: [' one@example.com ', '  '],
        cc_emails: 'not-a-list',
      },
    });
  });

  it('fails a messages page with an invalid entry and only follows trimmed non-empty cursors', () => {
    expect(parsePylonMessagesPage({ data: [{ id: 'msg-1' }, { timestamp: 'x' }] })).toBeNull();
    expect(
      parsePylonMessagesPage({
        data: [{ id: 'msg-1' }],
        pagination: { has_next_page: true, cursor: '   ' },
      })
    ).toEqual({
      messages: [expect.objectContaining({ id: 'msg-1' })],
      nextCursor: undefined,
    });
    expect(
      parsePylonMessagesPage({
        data: [{ id: 'msg-1' }],
        pagination: { has_next_page: true, cursor: ' page-2 ' },
      })
    ).toEqual({
      messages: [expect.objectContaining({ id: 'msg-1' })],
      nextCursor: 'page-2',
    });
  });
});
