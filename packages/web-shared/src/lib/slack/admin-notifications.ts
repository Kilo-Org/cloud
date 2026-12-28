import 'server-only';

import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import type { AnyBlock, MessageAttachment } from '@slack/types';

const SLACK_WEBHOOK_TIMEOUT_MS = 10_000;

/**
 * Payload accepted by the Admin Slack incoming webhook. `text` is required as
 * the notification fallback for clients and assistive technology that do not
 * render Block Kit content.
 */
export type AdminSlackNotification = {
  text: string;
  blocks?: AnyBlock[];
  attachments?: MessageAttachment[];
  mrkdwn?: boolean;
  unfurl_links?: boolean;
  unfurl_media?: boolean;
};

class AdminSlackNotificationErrorImpl extends Error {
  readonly kind: 'configuration' | 'network' | 'upstream';
  readonly status?: number;

  constructor(kind: 'configuration' | 'network' | 'upstream', status?: number) {
    super('Admin Slack notification request failed');
    this.name = 'AdminSlackNotificationError';
    this.kind = kind;
    this.status = status;
  }
}

/** Only the `upstream` variant carries the HTTP status its request returned. */
export type AdminSlackNotificationError =
  | (Error & { readonly kind: 'configuration' | 'network'; readonly status?: undefined })
  | (Error & { readonly kind: 'upstream'; readonly status: number });

interface AdminSlackNotificationErrorConstructor {
  new (kind: 'configuration' | 'network'): AdminSlackNotificationError;
  new (kind: 'upstream', status: number): AdminSlackNotificationError;
}

// A class cannot declare overloaded constructors that return a union instance
// type, so the runtime class is exported through a constructor interface and
// the instance type is that union.
export const AdminSlackNotificationError =
  AdminSlackNotificationErrorImpl as unknown as AdminSlackNotificationErrorConstructor;

/**
 * Sends a notification to the Slack channel configured by
 * `SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL`.
 *
 * This function is server-only. Call it from an admin tRPC procedure, route
 * handler, or server action; never send the webhook URL to a browser.
 *
 * `options.requireConfigured` defaults to `false` (`{}`), so an unset webhook
 * URL only logs a warning and sends nothing. Pass `{ requireConfigured: true }`
 * when a dropped Admin notification must fail loudly: the function then throws
 * an `AdminSlackNotificationError` with kind `'configuration'`. Failures are
 * `'configuration'` (unset URL, only with `requireConfigured`), `'network'`
 * (the fetch failed), and `'upstream'` (Slack answered non-ok; carries the
 * response `status`).
 *
 * `options.webhookName` selects another incoming-webhook secret, for a caller
 * that owns a separate channel (see `admin-actions-feed.ts`). It defaults to
 * `SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL`; the failure kinds are the same.
 *
 * `options.webhookUrl`, when provided, is used as-is instead of reading the
 * secret named by `options.webhookName`, so a caller that already resolved the
 * webhook does not read it again. An omitted `webhookUrl` reads the secret.
 */
export async function sendAdminSlackNotification(
  notification: AdminSlackNotification,
  options: { requireConfigured?: boolean; webhookName?: string; webhookUrl?: string } = {}
): Promise<void> {
  const webhookName = options.webhookName ?? 'SLACK_ADMIN_NOTIFICATIONS_WEBHOOK_URL';
  const webhookUrl =
    options.webhookUrl !== undefined
      ? options.webhookUrl
      : await readServerSecret(webhookName).catch(() => {
          throw new AdminSlackNotificationError('configuration');
        });
  if (!webhookUrl) {
    if (options.requireConfigured) {
      throw new AdminSlackNotificationError('configuration');
    }
    console.warn(
      `[AdminSlackNotifications] ${webhookName} is not configured; notification skipped`
    );
    return;
  }

  let response: Response;

  try {
    response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(notification),
      signal: AbortSignal.timeout(SLACK_WEBHOOK_TIMEOUT_MS),
    });
    // Slack normally responds with a short plain-text "ok" body. Consuming it
    // allows the underlying connection to be reused.
    await response.text();
  } catch {
    // Do not retain the original error: fetch errors can contain the secret URL.
    throw new AdminSlackNotificationError('network');
  }

  if (!response.ok) {
    throw new AdminSlackNotificationError('upstream', response.status);
  }
}
