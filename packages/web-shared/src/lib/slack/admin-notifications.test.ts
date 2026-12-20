import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { AdminSlackNotificationError, sendAdminSlackNotification } from './admin-notifications';

const WEBHOOK_URL = 'https://hooks.slack.com/services/test/webhook/url';

function setWebhookUrl(webhookUrl: string | undefined): void {
  jest.replaceProperty(process, 'env', { ...process.env });
  if (webhookUrl === undefined) delete process.env.SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL;
  else process.env.SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL = webhookUrl;
}
beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL: WEBHOOK_URL,
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  globalThis.__kilocodeServerSecretRead = undefined;
});

describe('sendAdminSlackNotification', () => {
  it('posts text and Block Kit content to the configured webhook', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('ok', { status: 200 }));
    const url = `  ${WEBHOOK_URL}  `;
    process.env.SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL = url;
    const notification = {
      text: 'Daily admin summary',
      blocks: [
        {
          type: 'section' as const,
          text: { type: 'mrkdwn' as const, text: '*Daily admin summary*' },
        },
      ],
      unfurl_links: false,
    };

    await sendAdminSlackNotification(notification);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      url,
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(notification),
      })
    );
  });

  it('posts to a pre-resolved webhook URL without reading the secret store', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('ok', { status: 200 }));
    const read = jest.fn(async () => WEBHOOK_URL);
    installServerSecretRead(read);

    await sendAdminSlackNotification(
      { text: 'Test' },
      { webhookUrl: 'https://hooks.slack.com/services/resolved/url' }
    );

    expect(read).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://hooks.slack.com/services/resolved/url',
      expect.anything()
    );
  });

  it('does not access the legacy webhook URL when selected by STS', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('ok'));
    const readEnv = jest.fn(() => WEBHOOK_URL);
    jest.replaceProperty(process, 'env', {
      ...process.env,
      get SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL() {
        return readEnv();
      },
    });
    const stsUrl = 'https://hooks.slack.com/services/test/sts/url';
    const read = jest.fn(async (_name: string, _envValue: string) => stsUrl);
    installServerSecretRead(
      Object.assign(read, {
        fromSts: (name: string) => name === 'SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL',
      })
    );

    await sendAdminSlackNotification({ text: 'Test' });
    expect(fetchSpy).toHaveBeenCalledWith(stsUrl, expect.anything());
    expect(read).toHaveBeenCalledWith('SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL', '');
    expect(readEnv).not.toHaveBeenCalled();
  });

  it('logs a warning and skips delivery when the webhook is not configured', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    delete process.env.SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL;

    await expect(sendAdminSlackNotification({ text: 'Test' })).resolves.toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      '[AdminSlackNotifications] SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL is not configured; notification skipped'
    );
  });

  it('fails when a caller requires a configured webhook', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    delete process.env.SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL;

    await expect(
      sendAdminSlackNotification({ text: 'Test' }, { requireConfigured: true })
    ).rejects.toMatchObject({ kind: 'configuration' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('throws an upstream error when Slack rejects the request', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response('invalid_payload', { status: 400 }));

    await expect(sendAdminSlackNotification({ text: 'Test' })).rejects.toMatchObject({
      kind: 'upstream',
      status: 400,
    });
  });

  it('maps fetch failures to an error that does not expose the webhook URL', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error(`Could not reach ${WEBHOOK_URL}`));

    let error: unknown;
    try {
      await sendAdminSlackNotification({ text: 'Test' });
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({ kind: 'network' });
    expect(String(error)).not.toContain(WEBHOOK_URL);
  });

  it('maps a body-read failure to the same network error', async () => {
    const bodyFailure = new Response('ok', { status: 200 });
    jest
      .spyOn(bodyFailure, 'text')
      .mockRejectedValue(new Error(`Connection lost for ${WEBHOOK_URL}`));
    jest.spyOn(global, 'fetch').mockResolvedValue(bodyFailure);

    let error: unknown;
    try {
      await sendAdminSlackNotification({ text: 'Test' });
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({ kind: 'network' });
    expect(String(error)).not.toContain(WEBHOOK_URL);
  });

  it('does not dispatch or expose the original error when an enrolled read fails', async () => {
    setWebhookUrl(WEBHOOK_URL);
    const priorReader = globalThis.__kilocodeServerSecretRead;
    const fetchSpy = jest.spyOn(global, 'fetch');
    const failure = new Error(`Cannot read ${WEBHOOK_URL}`);
    installServerSecretRead(
      Object.assign(
        async () => {
          throw failure;
        },
        { fromSts: () => true }
      )
    );
    try {
      const error = await sendAdminSlackNotification({ text: 'Test' }).catch(
        (error: unknown) => error
      );
      expect(error).toMatchObject({ kind: 'configuration' });
      expect(error).not.toHaveProperty('cause');
      expect(String(error)).not.toContain(WEBHOOK_URL);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = priorReader;
    }
  });
});

describe('AdminSlackNotificationError variants', () => {
  it('carries a status only on the upstream variant', () => {
    const upstream = new AdminSlackNotificationError('upstream', 429);
    expect(upstream.kind).toBe('upstream');
    expect(upstream.status).toBe(429);
    expect(upstream.name).toBe('AdminSlackNotificationError');
    expect(upstream.message).toBe('Admin Slack notification request failed');
    expect(upstream).toBeInstanceOf(Error);

    for (const kind of ['configuration', 'network'] as const) {
      const other = new AdminSlackNotificationError(kind);
      expect(other.kind).toBe(kind);
      expect(other.status).toBeUndefined();
    }
  });

  it('does not type a status on the kinds that never carry one', () => {
    // These cases exist for the compiler: the package typecheck fails if any of
    // them stops being a type error. The runtime assertions only prove the
    // class stays constructible when a JavaScript caller ignores the types.
    // @ts-expect-error configuration has no status
    const configurationWithStatus = new AdminSlackNotificationError('configuration', 500);
    // @ts-expect-error network has no status
    const networkWithStatus = new AdminSlackNotificationError('network', 500);
    // @ts-expect-error upstream requires its status
    const upstreamWithoutStatus = new AdminSlackNotificationError('upstream');

    expect(configurationWithStatus.kind).toBe('configuration');
    expect(networkWithStatus.kind).toBe('network');
    expect(upstreamWithoutStatus.kind).toBe('upstream');
  });

  it('narrows the upstream status to a number', () => {
    const error: unknown = new AdminSlackNotificationError('upstream', 500);
    if (error instanceof AdminSlackNotificationError && error.kind === 'upstream') {
      const status: number = error.status;
      expect(status).toBe(500);
    } else {
      throw new Error('expected an upstream AdminSlackNotificationError');
    }
  });
});
