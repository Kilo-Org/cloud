import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { AttachmentUrlPolicyError } from '../attachment-url-policy';
import { createSlackAttachmentUrlFetcher, isSlackFileUrl } from './slack-attachment-fetcher';

const BOT_TOKEN = 'test-slack-token';

async function expectPolicyError(
  promise: Promise<unknown>,
  expectedMessage: string
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AttachmentUrlPolicyError);
  if (caught instanceof AttachmentUrlPolicyError) {
    expect(caught.message).toContain(expectedMessage);
  }
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('isSlackFileUrl', () => {
  it('accepts only https file URLs on the Slack files host', () => {
    expect(isSlackFileUrl('https://files.slack.com/files-pri/T1-F1/report.pdf')).toBe(true);
    expect(isSlackFileUrl('https://files.slack.com/files-tmb/T1-F1/preview.png')).toBe(true);
    expect(isSlackFileUrl('https://files.slack.com/files-origin/T1-F1/report.pdf')).toBe(true);

    expect(isSlackFileUrl('http://files.slack.com/files-pri/T1-F1/report.pdf')).toBe(false);
    expect(isSlackFileUrl('https://acme.slack.com/files-pri/T1-F1/report.pdf')).toBe(false);
    expect(isSlackFileUrl('https://slack.com/api/files.info')).toBe(false);
    expect(isSlackFileUrl('https://api.slack.com/files-pri/T1-F1/report.pdf')).toBe(false);
    expect(isSlackFileUrl('https://files.slack.com/api/files.info')).toBe(false);
    expect(isSlackFileUrl('https://files.slack.com/files-pri/../api/files.info')).toBe(false);
    expect(isSlackFileUrl('https://files.slack.com:8443/files-pri/T1-F1/report.pdf')).toBe(false);
    const credentialedUrl = new URL('https://files.slack.com/files-pri/T1-F1/report.pdf');
    credentialedUrl.username = 'bot';
    credentialedUrl.password = 'secret';
    expect(isSlackFileUrl(credentialedUrl.toString())).toBe(false);
    expect(isSlackFileUrl('https://files.example.com/files-pri/T1-F1/report.pdf')).toBe(false);
    expect(isSlackFileUrl('not a url')).toBe(false);
  });
});

describe('createSlackAttachmentUrlFetcher', () => {
  it('sends the installation token to a Slack file URL', async () => {
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('body', { status: 200 }));

    const response = await createSlackAttachmentUrlFetcher(BOT_TOKEN)(
      'https://files.slack.com/files-pri/T1-F1/notes.txt'
    );

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://files.slack.com/files-pri/T1-F1/notes.txt',
      expect.objectContaining({
        headers: { Authorization: `Bearer ${BOT_TOKEN}` },
        redirect: 'manual',
      })
    );
  });

  it('follows validated redirects within the hop cap', async () => {
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://files.slack.com/files-tmb/T1-F1/notes.txt' },
        })
      )
      .mockResolvedValueOnce(new Response('body', { status: 200 }));

    const response = await createSlackAttachmentUrlFetcher(BOT_TOKEN)(
      'https://files.slack.com/files-pri/T1-F1/notes.txt'
    );

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('refuses a redirect outside the Slack file hosts', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'https://slack.com/api/files.info' },
      })
    );

    await expectPolicyError(
      createSlackAttachmentUrlFetcher(BOT_TOKEN)(
        'https://files.slack.com/files-pri/T1-F1/notes.txt'
      ),
      'outside the Slack file hosts'
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects JSON response content types', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    );

    await expectPolicyError(
      createSlackAttachmentUrlFetcher(BOT_TOKEN)(
        'https://files.slack.com/files-pri/T1-F1/notes.txt'
      ),
      'disallowed content type'
    );
  });

  it('rejects HTML response content types on 2xx responses with AttachmentUrlPolicyError', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('<html>login</html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    );

    await expectPolicyError(
      createSlackAttachmentUrlFetcher(BOT_TOKEN)(
        'https://files.slack.com/files-pri/T1-F1/notes.txt'
      ),
      'disallowed content type'
    );
  });

  it('returns non-2xx HTML error responses without raising AttachmentUrlPolicyError', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('<html>unavailable</html>', {
        status: 503,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    );

    const response = await createSlackAttachmentUrlFetcher(BOT_TOKEN)(
      'https://files.slack.com/files-pri/T1-F1/notes.txt'
    );
    expect(response.status).toBe(503);
  });

  it('refuses when redirect hop cap is exceeded', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://files.slack.com/files-tmb/T1-F1/notes.txt' },
        })
    );

    await expectPolicyError(
      createSlackAttachmentUrlFetcher(BOT_TOKEN)(
        'https://files.slack.com/files-pri/T1-F1/notes.txt'
      ),
      'too many redirects'
    );
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('refuses redirects without a location header or with an invalid location', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 302 }))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'http://[::1' },
        })
      );

    await expectPolicyError(
      createSlackAttachmentUrlFetcher(BOT_TOKEN)(
        'https://files.slack.com/files-pri/T1-F1/notes.txt'
      ),
      'without a location'
    );
    await expectPolicyError(
      createSlackAttachmentUrlFetcher(BOT_TOKEN)(
        'https://files.slack.com/files-pri/T1-F1/notes.txt'
      ),
      'invalid location'
    );
  });

  it('refuses to authorize a URL outside the Slack file hosts', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch');

    await expectPolicyError(
      createSlackAttachmentUrlFetcher(BOT_TOKEN)('https://files.example.com/notes.txt'),
      'outside the Slack file hosts'
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
