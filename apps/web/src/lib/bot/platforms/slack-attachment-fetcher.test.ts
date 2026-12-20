import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createSlackAttachmentUrlFetcher, isSlackFileUrl } from './slack-attachment-fetcher';

const BOT_TOKEN = 'test-slack-token';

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

    await expect(
      createSlackAttachmentUrlFetcher(BOT_TOKEN)(
        'https://files.slack.com/files-pri/T1-F1/notes.txt'
      )
    ).rejects.toThrow('outside the Slack file hosts');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects JSON response content types', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    );

    await expect(
      createSlackAttachmentUrlFetcher(BOT_TOKEN)(
        'https://files.slack.com/files-pri/T1-F1/notes.txt'
      )
    ).rejects.toThrow('disallowed content type');
  });

  it('refuses to authorize a URL outside the Slack file hosts', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch');

    await expect(
      createSlackAttachmentUrlFetcher(BOT_TOKEN)('https://files.example.com/notes.txt')
    ).rejects.toThrow('outside the Slack file hosts');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
