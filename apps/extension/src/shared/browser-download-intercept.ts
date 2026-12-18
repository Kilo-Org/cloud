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
 * How long a call keeps its Document pauses armed after the tool answered. A link click's attachment response arrives
 * a few milliseconds after the click returns — measured at 9 ms on real Chrome — so a guard that disarmed with the
 * call would continue the response nobody had answered yet and the file would land.
 */
export const INTERCEPT_WAIT_MS = 1500;

/** How long one settle poll waits before reading the tab again. */
export const INTERCEPT_POLL_MS = 10;

/**
 * How a call's own Document read, for the settle that decides whether its pause stays armed: the Documents the tab
 * started during the call, and which of them the interceptor has already answered.
 */
export interface InterceptWaitReading {
  /** The request ids the interceptor has already answered. */
  readonly answeredIds: ReadonlySet<string>;
  /** The Documents this call started: the only responses the interceptor could still fail for it. */
  readonly documents: readonly { readonly requestId: string }[];
  readonly now: number;
}

/** What the interceptor's settle is waiting for, as one state rather than a pair of flags. */
export type InterceptWaitState =
  /** The settle has just begun: the step's own Document request can be recorded after the tool already answered. */
  | { readonly kind: 'entered'; readonly since: number }
  /**
   * A Document this call started has no answer yet: the pause stays armed until the interceptor answers it or
   * `deadline` passes. The response that becomes a file is one of these, and its pause arrives after the tool returned.
   */
  | { readonly deadline: number; readonly kind: 'owed' }
  /** The call's bounded wait is over: the call stops blocking, while the tab's interception stays armed. */
  | { readonly kind: 'armed' };

/** One step of the settle: whether the pause stays armed, and the state it waits in. */
export interface InterceptWaitStep {
  readonly state: InterceptWaitState;
  readonly step: 'hold' | 'keep_armed';
}

/**
 * The sign is a Document the call started that the interceptor has not answered yet. A plain click's `element.click()`
 * starts none — nothing on the fixture page is an attachment — so such a call releases after one confirming poll. A
 * link click on an attachment starts one, and its pause arrives a few milliseconds later; releasing there would answer
 * it with `continueResponse` and let the file land.
 */
export const interceptWait = (
  state: InterceptWaitState,
  reading: InterceptWaitReading
): InterceptWaitStep => {
  if (state.kind === 'armed') {
    return { state, step: 'keep_armed' };
  }

  if (reading.documents.some(document => !reading.answeredIds.has(document.requestId))) {
    // The bound runs from the settle's own entry, never from this poll: a call that keeps seeing its Document
    // Unanswered must still stop blocking inside {@link INTERCEPT_WAIT_MS}, but the tab's interception stays armed.
    const deadline = state.kind === 'owed' ? state.deadline : reading.now + INTERCEPT_WAIT_MS;

    return reading.now < deadline
      ? { state: { deadline, kind: 'owed' }, step: 'hold' }
      : { state: { kind: 'armed' }, step: 'keep_armed' };
  }

  // The first poll after the tool answered confirms: the call's own navigation request can be recorded last.
  if (state.kind === 'entered' && reading.now < state.since + INTERCEPT_POLL_MS) {
    return { state, step: 'hold' };
  }

  return { state: { kind: 'armed' }, step: 'keep_armed' };
};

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

/** One response header, as the protocol's `Fetch.requestPaused` reports it. */
const headerSchema = z.object({ name: z.string(), value: z.string() });

/** The pause's own fields: the request to answer, and what names the file it would write. */
const pauseSchema = z.object({
  documentURL: z.string().optional(),
  networkId: z.string().optional(),
  request: z.object({ url: z.string().optional() }).optional(),
  requestId: z.string(),
  responseHeaders: z.array(headerSchema).optional(),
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

  const { documentURL, networkId, request, requestId, responseHeaders } = parsed.data;
  const dispositions = headersOf(responseHeaders, 'content-disposition');

  return {
    disposition: dispositions[0],
    dispositions,
    mediaType: contentTypeOf(responseHeaders),
    ...(networkId === undefined ? {} : { networkId }),
    requestId,
    url: documentURL ?? request?.url ?? '',
  };
};

/** The disposition's own type: the token before the first `;`, lower-cased. `filename="attachment.pdf"` is not it. */
const dispositionOf = (disposition: string | undefined): string | undefined => {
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
