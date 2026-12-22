/** How long an authorized attachment fetch waits for response headers. */
const SLACK_ATTACHMENT_HEADER_TIMEOUT_MS = 15_000;

/** How many validated redirect hops an authorized attachment fetch may follow. */
const SLACK_ATTACHMENT_MAX_REDIRECTS = 3;

const SLACK_FILE_PATH_PREFIXES = ['/files-pri/', '/files-tmb/', '/files-origin/'] as const;

function isDisallowedAttachmentContentType(contentType: string | null): boolean {
  const mediaType = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return (
    mediaType === 'text/html' ||
    mediaType === 'application/json' ||
    mediaType === 'text/json' ||
    mediaType.endsWith('+json')
  );
}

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
 * URL; any other URL is refused so the caller can fall back to the adapter's
 * own fetch. Redirects are followed manually so every hop is revalidated.
 * A stalled response header wait aborts, which the caller also treats as a
 * fallback.
 */
export function createSlackAttachmentUrlFetcher(
  botToken: string
): (url: string) => Promise<Response> {
  return async url => {
    if (!isSlackFileUrl(url)) {
      throw new Error('Refused an attachment URL outside the Slack file hosts');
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
            throw new Error('Refused too many redirects fetching a Slack attachment');
          }
          const location = response.headers.get('location');
          if (!location) {
            throw new Error('Refused a Slack attachment redirect without a location');
          }
          const nextUrl = new URL(location, currentUrl).toString();
          if (!isSlackFileUrl(nextUrl)) {
            throw new Error('Refused an attachment redirect outside the Slack file hosts');
          }
          currentUrl = nextUrl;
          continue;
        }

        if (isDisallowedAttachmentContentType(response.headers.get('content-type'))) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error('Refused an attachment response with a disallowed content type');
        }

        return response;
      }
    } finally {
      clearTimeout(headerTimeout);
    }
  };
}
