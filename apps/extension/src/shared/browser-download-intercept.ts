/**
 * The response that would become a download, read where a tab can still stop it.
 *
 * A tab cannot command the download domain through `chrome.debugger`, but it
 * can pause the response that Chrome would turn into a file and fail it before
 * any byte is written. The interceptor is scoped to `Document` responses: every
 * stoppable download measured on real Chrome is a document load — a navigate, a
 * link click, or a hidden iframe — and a catch-all pattern would pause every
 * image, script and font on the tab for a user who declined the optional
 * `downloads` permission.
 *
 * What the pause can tell this predicate is the response head: its headers and
 * its url. Chrome turns a document response into a download when its
 * `Content-Disposition` is an attachment, or when its media type is one Chrome
 * cannot render (an `application/octet-stream` body has no document to show).
 * `application/pdf` is rendered, so it is a page, not a file.
 */
import { z } from 'zod';

/** The one Fetch pattern the interceptor arms: Response-stage Document responses, and nothing else. */
export const DOWNLOAD_RESPONSE_PATTERNS = [
  { requestStage: 'Response', resourceType: 'Document' },
] as const;

/** The protocol reason a stopped response reports: the page load is aborted, and no file exists. */
export const DOWNLOAD_FAIL_REASON = 'Aborted';

/**
 * How long the tab's interceptor may stay idle before it is disarmed. Chrome stops an idle MV3 service worker after
 * about 30 seconds; disarming before that keeps a still-armed Fetch domain from pausing a document with no watcher
 * left in the sleeping worker. The next call of the session, and any woken worker's restore, arms it again.
 */
export const INTERCEPT_IDLE_DISARM_MS = 20_000;

/** Media types Chrome renders inline as a document; anything else with a body is a file. */
const RENDERED_CONTENT_TYPES = new Set([
  'application/javascript',
  'application/json',
  'application/pdf',
  'application/xhtml+xml',
  'application/xml',
  'text/css',
  'text/html',
  'text/javascript',
  'text/markdown',
  'text/plain',
  'text/xml',
  'image/apng',
  'image/avif',
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/svg+xml',
  'image/vnd.microsoft.icon',
  'image/webp',
  'image/x-icon',
  'audio/flac',
  'audio/mp4',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'audio/x-wav',
  'video/mp4',
  'video/ogg',
  'video/webm',
]);

/** One RFC 9110 media type: a token, a slash, and a token. */
const MIME_TYPE = /^[!#$%&'*+\-.^_`|~0-9a-z]+\/[!#$%&'*+\-.^_`|~0-9a-z]+$/u;

/** The redirect statuses Chromium follows; another 3xx with a Location is a final response, not a hop. */
const FOLLOWED_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** One response header, as the protocol's `Fetch.requestPaused` reports it. */
const headerSchema = z.object({ name: z.string(), value: z.string() });

/** The pause's own fields: the request to answer, and what names the file it would write. */
const pauseSchema = z.object({
  documentURL: z.string().optional(),
  networkId: z.string().optional(),
  request: z.object({ url: z.string().optional() }).optional(),
  requestId: z.string(),
  responseHeaders: z.array(headerSchema).optional(),
  responseStatusCode: z.number().optional(),
});

/** One paused response head: what the interceptor's decision reads. */
export interface DownloadResponsePause {
  /** The response's `Content-Disposition`, verbatim. */
  readonly disposition?: string | undefined;
  /** Every `Content-Disposition` header, in wire order. */
  readonly dispositions?: readonly string[] | undefined;
  /** The response's media type, without parameters. */
  readonly mediaType?: string | undefined;
  /** The CDP Network request id, when Chrome reports it: it matches `Network.requestWillBeSent`. */
  readonly networkId?: string | undefined;
  readonly requestId: string;
  /**
   * Whether this response redirects: the follow-up request reuses the same `networkId`, so continuing a redirect does
   * not answer the Document that network request still owes.
   */
  readonly redirect?: boolean | undefined;
  /** The response's url: the name the report falls back to, and what the approval would name. */
  readonly url: string;
}

/** Every header value by its lower-case name, in wire order. */
const headersOf = (
  headers: readonly { readonly name: string; readonly value: string }[] | undefined,
  name: string
): string[] =>
  headers?.filter(header => header.name.toLowerCase() === name).map(header => header.value) ?? [];

/**
 * Chromium's last valid `type/subtype` among all `Content-Type` headers. Non-empty values that carry none fail
 * closed as one unrendered type; absent or blank headers stay `undefined` so Chrome can sniff the body.
 */
const contentTypeOf = (
  headers: readonly { readonly name: string; readonly value: string }[] | undefined
): string | undefined => {
  let invalid: string | undefined = undefined;
  let valid: string | undefined = undefined;

  for (const value of headersOf(headers, 'content-type')) {
    const raw = value.trim();

    if (raw !== '') {
      const [type] = raw.split(';');
      const candidate = type?.trim().toLowerCase() ?? '';

      if (MIME_TYPE.test(candidate)) {
        valid = candidate;
      } else {
        invalid ??= raw.toLowerCase();
      }
    }
  }

  return valid ?? invalid;
};

/** The pause, read from the protocol's params: `undefined` when the event carries no request to answer. */
export const downloadResponsePause = (
  params: Record<string, unknown> | undefined
): DownloadResponsePause | undefined => {
  const parsed = pauseSchema.safeParse(params ?? {});

  if (!parsed.success) {
    return undefined;
  }

  const { documentURL, networkId, request, requestId, responseHeaders, responseStatusCode } =
    parsed.data;
  const dispositions = headersOf(responseHeaders, 'content-disposition');
  const status = responseStatusCode;
  const redirect =
    status !== undefined &&
    FOLLOWED_REDIRECT_STATUSES.has(status) &&
    headersOf(responseHeaders, 'location').some(value => value.trim() !== '');

  return {
    disposition: dispositions[0],
    dispositions,
    mediaType: contentTypeOf(responseHeaders),
    ...(networkId === undefined ? {} : { networkId }),
    redirect,
    requestId,
    url: documentURL ?? request?.url ?? '',
  };
};

/** The disposition's own type: the token before the first `;`, lower-cased. `filename="attachment.pdf"` is not it. */
export const dispositionOf = (disposition: string | undefined): string | undefined => {
  const [type] = (disposition ?? '').split(';');
  const trimmed = type?.trim().toLowerCase() ?? '';

  return trimmed === '' ? undefined : trimmed;
};

/** The pause's `Content-Disposition` headers, including a directly constructed pause with only `disposition`. */
const dispositionsOf = (pause: DownloadResponsePause): readonly string[] =>
  pause.dispositions ?? (pause.disposition === undefined ? [] : [pause.disposition]);

/** A non-blank disposition whose type before the first `;` is not `inline` is a download per RFC 6266. */
const isNonInlineDisposition = (disposition: string): boolean =>
  disposition.trim() !== '' && dispositionOf(disposition) !== 'inline';

/** Whether Chrome would save this document response as a file rather than show it. */
export const isDownloadResponse = (pause: DownloadResponsePause): boolean => {
  const { mediaType } = pause;
  const dispositions = dispositionsOf(pause);

  // Each header's own type decides: `inline; filename="attachment-1234.pdf"` is still a rendered page.
  // Non-blank types other than `inline` are files; joining repeated headers would invent a bogus type.
  if (dispositions.some(disposition => isNonInlineDisposition(disposition))) {
    return true;
  }

  // No media type: Chrome sniffs the body, and an HTML one is a page, never a file, so continue and let it render.
  if (mediaType === undefined) {
    return false;
  }

  return !RENDERED_CONTENT_TYPES.has(mediaType);
};

/** Whether only the body says what this response is: Chrome sniffs a document that names no media type. */
export const needsBodySniff = (pause: DownloadResponsePause): boolean =>
  pause.redirect !== true && pause.mediaType === undefined && !isDownloadResponse(pause);

/** The bytes Chromium's sniffer reads before it settles on a media type. */
const SNIFFED_BODY_BYTES = 1445;

/** The leading bytes of the binary formats Chrome sniffs and renders inline. */
const RENDERED_SIGNATURES: readonly string[] = [
  '%PDF-',
  '\u0089PNG\r\n\u001A\n',
  'GIF87a',
  'GIF89a',
  '\u00FF\u00D8\u00FF',
  'BM',
  '\u0000\u0000\u0001\u0000',
  'OggS\u0000',
  'ID3',
  'fLaC',
  '\u001A\u0045\u00DF\u00A3',
  // Byte order marks: the body is text in the encoding they name.
  '\u00FE\u00FF',
  '\u00FF\u00FE',
  '\u00EF\u00BB\u00BF',
];

const hasRenderedSignature = (head: string): boolean =>
  RENDERED_SIGNATURES.some(signature => head.startsWith(signature)) ||
  head.slice(4, 8) === 'ftyp' ||
  (head.startsWith('RIFF') && ['WAVE', 'WEBP'].includes(head.slice(8, 12)));

const isBinaryCode = (code: number): boolean =>
  code <= 0x08 || code === 0x0b || (code >= 0x0e && code <= 0x1a) || (code >= 0x1c && code <= 0x1f);

/**
 * Whether Chrome would save a document response that names no media type: its
 * sniffer renders text and the binary formats it knows, and saves every other
 * binary body, and PostScript, as a file.
 */
export const isDownloadBody = (body: string, base64Encoded: boolean): boolean => {
  // Four base64 characters carry three bytes, so the prefix decodes on its own.
  const head = base64Encoded
    ? atob(body.slice(0, Math.ceil(SNIFFED_BODY_BYTES / 3) * 4))
    : body.slice(0, SNIFFED_BODY_BYTES);

  if (head.startsWith('%!PS-Adobe-')) {
    return true;
  }

  return (
    [...head].some(character => isBinaryCode(character.codePointAt(0) ?? 0)) &&
    !hasRenderedSignature(head)
  );
};

/** The name a `Content-Disposition` asks for: `filename*` first, then the plain quoted or bare `filename`. */
const dispositionName = (disposition: string): string | undefined => {
  const extended = /filename\*=(?:[^']*'[^']*')?([^;]+)/iu.exec(disposition)?.[1];
  const plain =
    /filename="([^"]*)"/iu.exec(disposition)?.[1] ?? /filename=([^;]+)/iu.exec(disposition)?.[1];
  const named = (extended ?? plain ?? '').trim().replaceAll(/^"|"$/gu, '');

  if (named === '') {
    return undefined;
  }

  try {
    return decodeURIComponent(named);
  } catch {
    // A name that is not valid percent-encoding is still the name the browser asked for.
    return named;
  }
};

/** The file name a paused response asks for: its `Content-Disposition`, else its url's last segment. */
export const downloadResponseName = (pause: DownloadResponsePause): string => {
  const dispositions = dispositionsOf(pause);
  const attachmentNamed = dispositions
    .filter(disposition => isNonInlineDisposition(disposition))
    .map(disposition => dispositionName(disposition))
    .find(name => name !== undefined);

  if (attachmentNamed !== undefined) {
    return attachmentNamed;
  }

  const named = dispositions
    .map(disposition => dispositionName(disposition))
    .find(name => name !== undefined);

  if (named !== undefined) {
    return named;
  }

  try {
    const last = new URL(pause.url).pathname.split('/').findLast(Boolean);

    return last === undefined ? 'the downloaded file' : decodeURIComponent(last);
  } catch {
    return 'the downloaded file';
  }
};
