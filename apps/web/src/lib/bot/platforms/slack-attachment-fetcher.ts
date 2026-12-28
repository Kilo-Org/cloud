import {
  AttachmentUrlPolicyError,
  isDisallowedAttachmentContentType,
} from '../attachment-url-policy';

/** How long an authorized attachment fetch waits for response headers. */
const SLACK_ATTACHMENT_HEADER_TIMEOUT_MS = 15_000;

/** How many validated redirect hops an authorized attachment fetch may follow. */
const SLACK_ATTACHMENT_MAX_REDIRECTS = 3;

const SLACK_FILE_PATH_PREFIXES = ['/files-pri/', '/files-tmb/', '/files-origin/'] as const;

/**
 * Slack serves its private files from its own HTTPS host under its file path
 * prefixes, and only those URLs may receive the installation's bot token.
 */
export function isSlackFileUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.hostname !== 'files.slack.com') return false;
  if (url.port !== '') return false;
  if (url.username !== '' || url.password !== '') return false;
  return SLACK_FILE_PATH_PREFIXES.some(prefix => url.pathname.startsWith(prefix));
}

/**
 * Build the authorized fetch the bot layer uses to read a Slack attachment
 * under its size cap. The installation token is attached only for a Slack file
 * URL; disallowed URLs, redirects, and content types throw
 * `AttachmentUrlPolicyError` so the caller fails closed without falling back
 * to the adapter's own fetch. Redirects are followed manually so every hop is
 * revalidated. A stalled response header wait aborts, which the caller treats
 * as a transient fetch failure.
 */
export function createSlackAttachmentUrlFetcher(
  botToken: string
): (url: string) => Promise<Response> {
  return async url => {
    if (!isSlackFileUrl(url)) {
      throw new AttachmentUrlPolicyError('Refused an attachment URL outside the Slack file hosts');
    }

    const controller = new AbortController();
    const headerTimeout = setTimeout(() => controller.abort(), SLACK_ATTACHMENT_HEADER_TIMEOUT_MS);
    try {
      let currentUrl = url;
      for (let hop = 0; ; hop++) {
        const response = await fetch(currentUrl, {
          headers: { Authorization: `Bearer ${botToken}` },
          redirect: 'manual',
          signal: controller.signal,
        });

        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel().catch(() => undefined);
          if (hop >= SLACK_ATTACHMENT_MAX_REDIRECTS) {
            throw new AttachmentUrlPolicyError(
              'Refused too many redirects fetching a Slack attachment'
            );
          }
          const location = response.headers.get('location');
          if (!location) {
            throw new AttachmentUrlPolicyError(
              'Refused a Slack attachment redirect without a location'
            );
          }
          let nextUrl: string;
          try {
            nextUrl = new URL(location, currentUrl).toString();
          } catch {
            throw new AttachmentUrlPolicyError(
              'Refused a Slack attachment redirect with an invalid location'
            );
          }
          if (!isSlackFileUrl(nextUrl)) {
            throw new AttachmentUrlPolicyError(
              'Refused an attachment redirect outside the Slack file hosts'
            );
          }
          currentUrl = nextUrl;
          continue;
        }

        if (
          response.ok &&
          isDisallowedAttachmentContentType(response.headers.get('content-type'))
        ) {
          await response.body?.cancel().catch(() => undefined);
          throw new AttachmentUrlPolicyError(
            'Refused an attachment response with a disallowed content type'
          );
        }

        return response;
      }
    } finally {
      clearTimeout(headerTimeout);
    }
  };
}
