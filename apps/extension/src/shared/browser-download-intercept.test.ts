/* eslint-disable max-lines -- the interceptor's contract is one table of pauses over one fake: split it and the
   release rules stop being readable side by side. */
/* eslint-disable vitest/max-expects -- each case asserts the pause's answer, its state and the release together. */
import { describe, expect, it } from 'vitest';
import {
  DOWNLOAD_FAIL_REASON,
  DOWNLOAD_RESPONSE_PATTERNS,
  downloadResponseName,
  downloadResponsePause,
  isDownloadResponse,
  needsBodySniff,
} from './browser-download-intercept';
import { isDownloadBody } from './browser-download-body-sniff';
import type { DownloadResponsePause } from './browser-download-intercept';
import {
  INTERCEPT_POLL_MS,
  INTERCEPT_START_GRACE_MS,
  INTERCEPT_WAIT_MS,
  interceptWait,
} from './browser-download-intercept-wait';
import type { InterceptWaitReading, InterceptWaitState } from './browser-download-intercept-wait';

const attachmentPause = (requestId: string) => ({
  documentURL: 'https://app.example/reports/q4.pdf',
  request: { url: 'https://app.example/reports/q4.pdf' },
  requestId,
  responseHeaders: [
    { name: 'Content-Disposition', value: 'attachment; filename="q4.pdf"' },
    { name: 'Content-Type', value: 'text/plain' },
  ],
});

/** The pause one response head becomes: a head the interceptor rejected is a failure, not an assertion to weaken. */
const pausedOf = (params: Record<string, unknown> | undefined): DownloadResponsePause => {
  const pause = downloadResponsePause(params);

  if (pause === undefined) {
    throw new Error('expected the response head to be paused');
  }

  return pause;
};

describe('the response pause', () => {
  it('reads the response that would become a file, and names it by its Content-Disposition', () => {
    const pause = pausedOf(attachmentPause('r1'));

    expect(isDownloadResponse(pause)).toBe(true);
    expect(downloadResponseName(pause)).toBe('q4.pdf');
    // The tier arms Document responses only: a catch-all would pause every image and script on the tab.
    expect(DOWNLOAD_RESPONSE_PATTERNS).toStrictEqual([
      { requestStage: 'Response', resourceType: 'Document' },
    ]);
  });

  it('reads the optional network id that matches the Network document request', () => {
    const paused = pausedOf({ ...attachmentPause('r-network'), networkId: 'net-1' });

    expect(paused.requestId).toBe('r-network');
    expect(paused.networkId).toBe('net-1');
    expect(pausedOf(attachmentPause('r-plain')).networkId).toBeUndefined();
  });

  it('marks a 3xx response with a Location as a redirect whose network id still owes the follow-up', () => {
    const redirect = pausedOf({
      documentURL: 'https://app.example/start',
      networkId: 'net-1',
      requestId: 'r-redirect',
      responseHeaders: [
        { name: 'Content-Type', value: 'text/html' },
        { name: 'Location', value: 'https://app.example/report.pdf' },
      ],
      responseStatusCode: 302,
    });
    const terminal = pausedOf({
      documentURL: 'https://app.example/report.pdf',
      networkId: 'net-1',
      requestId: 'r-terminal',
      responseHeaders: [{ name: 'Content-Type', value: 'application/pdf' }],
      responseStatusCode: 200,
    });

    expect(redirect.redirect).toBe(true);
    expect(terminal.redirect).toBe(false);
  });

  it('treats only the redirect statuses Chromium follows as redirects', () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const followed = pausedOf({
        documentURL: 'https://app.example/start',
        requestId: `r-followed-${String(status)}`,
        responseHeaders: [
          { name: 'Content-Disposition', value: 'attachment; filename="hop.pdf"' },
          { name: 'Location', value: 'https://app.example/final.pdf' },
        ],
        responseStatusCode: status,
      });

      expect(followed.redirect).toBe(true);
    }

    for (const status of [300, 304, 305]) {
      const terminal = pausedOf({
        documentURL: 'https://app.example/report.pdf',
        requestId: `r-terminal-${String(status)}`,
        responseHeaders: [
          { name: 'Content-Disposition', value: 'attachment; filename="report.pdf"' },
          { name: 'Location', value: 'https://app.example/other' },
          { name: 'Content-Type', value: 'text/html' },
        ],
        responseStatusCode: status,
      });

      expect(terminal.redirect).toBe(false);
      expect(isDownloadResponse(terminal)).toBe(true);
    }
  });

  it('continues a rendered page and fails a file, with the protocol reason that writes nothing', () => {
    const page = pausedOf({
      documentURL: 'https://app.example/dashboard',
      requestId: 'r2',
      responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
    });

    expect(isDownloadResponse(page)).toBe(false);
    expect(DOWNLOAD_FAIL_REASON).toBe('Aborted');
  });

  /**
   * The defect this covers: the check searched the whole header for the word, so `inline; filename="attachment-1.pdf"`
   * matched and an ordinary page load was failed as a download.
   */
  it('reads the disposition type, never a file name that happens to contain it', () => {
    const inline = pausedOf({
      documentURL: 'https://app.example/reports/attachment-1234.pdf',
      requestId: 'r3',
      responseHeaders: [
        { name: 'Content-Disposition', value: 'inline; filename="attachment-1234.pdf"' },
        { name: 'Content-Type', value: 'application/pdf' },
      ],
    });

    expect(isDownloadResponse(inline)).toBe(false);

    // The type alone decides; its case does not.
    const attachment = pausedOf({
      documentURL: 'https://app.example/reports/q4.pdf',
      requestId: 'r4',
      responseHeaders: [{ name: 'Content-Disposition', value: 'ATTACHMENT; filename="q4.pdf"' }],
    });

    expect(isDownloadResponse(attachment)).toBe(true);
  });

  /**
   * The defect this covers: a missing `Content-Type` was read as a file, so a server that sends none had every
   * navigation failed — and an HTML body Chrome would have rendered was reported as a stopped download.
   */
  it('continues a Document without a Content-Type, because Chrome sniffs and renders it', () => {
    const sniffed = pausedOf({
      documentURL: 'https://app.example/no-header',
      requestId: 'r5',
      responseHeaders: [],
    });

    expect(sniffed.mediaType).toBeUndefined();
    expect(isDownloadResponse(sniffed)).toBe(false);

    // A media type no browser renders is still the file it always was, with or without a matching disposition.
    const binary = pausedOf({
      documentURL: 'https://app.example/report.bin',
      requestId: 'r6',
      responseHeaders: [{ name: 'Content-Type', value: 'application/octet-stream' }],
    });

    expect(isDownloadResponse(binary)).toBe(true);
  });

  it('reads the body only where no header decides, and tells a file from a page by its bytes', () => {
    const plain = { documentURL: 'https://app.example/no-header', requestId: 'r9' };

    expect(needsBodySniff(pausedOf({ ...plain, responseHeaders: [] }))).toBe(true);
    expect(needsBodySniff(pausedOf(attachmentPause('r10')))).toBe(false);
    expect(
      needsBodySniff(
        pausedOf({
          ...plain,
          responseHeaders: [{ name: 'Location', value: '/next' }],
          responseStatusCode: 302,
        })
      )
    ).toBe(false);

    expect(isDownloadBody(btoa('PK\u0003\u0004'), true)).toBe(true);
    expect(isDownloadBody('%!PS-Adobe-3.0\n', false)).toBe(true);
    expect(isDownloadBody('<!doctype html><p>Hi</p>', false)).toBe(false);
    expect(isDownloadBody('', false)).toBe(false);
    expect(isDownloadBody(btoa('\u0089PNG\r\n\u001A\n\u0000\u0000'), true)).toBe(false);
    expect(isDownloadBody(btoa('%PDF-1.7\n\u0000'), true)).toBe(false);
    expect(isDownloadBody(btoa('RIFF\u0000\u0000\u0000\u0000WEBPVP8 '), true)).toBe(false);
  });

  it.each([
    ['an MP4', '\u0000\u0000\u0000\u0018ftypmp42'],
    ['an Ogg file', 'OggS\u0000\u0002'],
    ['a FLAC file', 'fLaC\u0000\u0000'],
    ['an icon', '\u0000\u0000\u0001\u0000\u0001'],
    ['a WAVE file', 'RIFF\u0000\u0000\u0000\u0000WAVEfmt '],
    ['a program', 'MZ'],
    ['a RealMedia file', '.RMF'],
    ['a TIFF image', 'II*'],
    ['an old TIFF image', 'I I'],
    ['a Windows metafile', '\u00D7\u00CD\u00C6\u009A'],
  ])('reads %s as a file, because Chrome saves it when no header names it', (_name, bytes) => {
    expect(isDownloadBody(btoa(bytes), true)).toBe(true);
  });

  it('resolves duplicate Content-Type headers like Chromium and fails closed on malformed types', () => {
    const duplicate = pausedOf({
      documentURL: 'https://app.example/report.bin',
      requestId: 'r7',
      responseHeaders: [
        { name: 'Content-Type', value: 'text/html' },
        { name: 'content-type', value: 'application/octet-stream' },
      ],
    });

    expect(duplicate.mediaType).toBe('application/octet-stream');
    expect(isDownloadResponse(duplicate)).toBe(true);

    // A trailing blank or malformed header cannot mask the unrendered type before it.
    const trailingJunk = pausedOf({
      documentURL: 'https://app.example/report.bin',
      requestId: 'r8',
      responseHeaders: [
        { name: 'Content-Type', value: 'text/html' },
        { name: 'Content-Type', value: 'application/octet-stream' },
        { name: 'Content-Type', value: '' },
        { name: 'Content-Type', value: 'not a mime type' },
      ],
    });

    expect(isDownloadResponse(trailingJunk)).toBe(true);

    const malformedOnly = pausedOf({
      documentURL: 'https://app.example/report',
      requestId: 'r9',
      responseHeaders: [{ name: 'Content-Type', value: 'not a mime type' }],
    });

    expect(isDownloadResponse(malformedOnly)).toBe(true);

    const blankOnly = pausedOf({
      documentURL: 'https://app.example/report',
      requestId: 'r10',
      responseHeaders: [{ name: 'Content-Type', value: '   ' }],
    });

    expect(blankOnly.mediaType).toBeUndefined();
    expect(isDownloadResponse(blankOnly)).toBe(false);
  });

  it('treats any non-blank non-inline Content-Disposition as a download', () => {
    for (const disposition of [
      'form-data; name="report"',
      'download; filename="report.txt"',
      'filename=report.txt',
      '; filename=report.txt',
      'inline, attachment; filename="report.txt"',
      'attachment; filename="report.txt"',
    ]) {
      const pause = pausedOf({
        documentURL: 'https://app.example/report.txt',
        requestId: 'r11',
        responseHeaders: [
          { name: 'Content-Disposition', value: disposition },
          { name: 'Content-Type', value: 'text/html' },
        ],
      });

      expect(isDownloadResponse(pause)).toBe(true);
    }

    const blank = pausedOf({
      documentURL: 'https://app.example/page',
      requestId: 'r12',
      responseHeaders: [
        { name: 'Content-Disposition', value: '   ' },
        { name: 'Content-Type', value: 'text/html' },
      ],
    });

    expect(isDownloadResponse(blank)).toBe(false);
  });

  it('evaluates duplicate Content-Disposition headers and names the attachment file', () => {
    const duplicate = pausedOf({
      documentURL: 'https://app.example/page',
      requestId: 'r13',
      responseHeaders: [
        { name: 'Content-Disposition', value: 'inline; filename="page.html"' },
        { name: 'Content-Disposition', value: 'form-data' },
        { name: 'Content-Type', value: 'text/html' },
      ],
    });

    expect(isDownloadResponse(duplicate)).toBe(true);

    const named = pausedOf({
      documentURL: 'https://app.example/page',
      requestId: 'r14',
      responseHeaders: [
        { name: 'Content-Disposition', value: 'inline; filename="page.html"' },
        { name: 'Content-Disposition', value: 'attachment; filename="q4.pdf"' },
        { name: 'Content-Type', value: 'text/html' },
      ],
    });

    expect(isDownloadResponse(named)).toBe(true);
    expect(downloadResponseName(named)).toBe('q4.pdf');

    // Repeated inline or blank headers stay inline: they are not joined into a bogus non-inline type.
    const repeatedInline = pausedOf({
      documentURL: 'https://app.example/page',
      requestId: 'r15',
      responseHeaders: [
        { name: 'Content-Disposition', value: 'inline' },
        { name: 'Content-Disposition', value: 'inline' },
        { name: 'Content-Type', value: 'text/html' },
      ],
    });

    expect(isDownloadResponse(repeatedInline)).toBe(false);

    const repeatedBlank = pausedOf({
      documentURL: 'https://app.example/page',
      requestId: 'r16',
      responseHeaders: [
        { name: 'Content-Disposition', value: '' },
        { name: 'Content-Disposition', value: '   ' },
        { name: 'Content-Type', value: 'text/html' },
      ],
    });

    expect(isDownloadResponse(repeatedBlank)).toBe(false);
  });

  it('allows only MIME types Chromium renders inline as documents', () => {
    for (const mediaType of [
      'text/csv',
      'text/vcard',
      'text/calendar',
      'text/rtf',
      'font/woff2',
      'image/tiff',
      'audio/midi',
      'video/x-msvideo',
    ]) {
      const pause = pausedOf({
        documentURL: 'https://app.example/file',
        requestId: 'r15',
        responseHeaders: [{ name: 'Content-Type', value: mediaType }],
      });

      expect(isDownloadResponse(pause)).toBe(true);
    }

    for (const mediaType of [
      'text/html',
      'text/plain',
      'application/pdf',
      'image/png',
      'audio/mpeg',
      'video/mp4',
    ]) {
      const pause = pausedOf({
        documentURL: 'https://app.example/document',
        requestId: 'r16',
        responseHeaders: [{ name: 'Content-Type', value: mediaType }],
      });

      expect(isDownloadResponse(pause)).toBe(false);
    }
  });
});

describe('the settle that keeps the pause armed', () => {
  const answered = (...ids: readonly string[]) => new Set(ids);
  const reading = (
    overrides: Partial<InterceptWaitReading> & { readonly now: number }
  ): InterceptWaitReading => ({
    answeredIds: answered(),
    documents: [],
    ...overrides,
  });

  it('releases after the start grace for a call that started no Document', () => {
    const start: InterceptWaitState = { kind: 'entered', since: 1000 };

    // The call's own navigation request can be recorded after the tool answered: hold for the start grace.
    expect(interceptWait(start, reading({ now: 1000 }))).toStrictEqual({
      state: start,
      step: 'hold',
    });
    expect(interceptWait(start, reading({ now: 1000 + INTERCEPT_START_GRACE_MS - 1 })).step).toBe(
      'hold'
    );
    expect(interceptWait(start, reading({ now: 1000 + INTERCEPT_START_GRACE_MS }))).toStrictEqual({
      state: { kind: 'armed' },
      step: 'keep_armed',
    });
  });

  /**
   * The defect this covers: a link click on an attachment answers its tool as soon as the click is dispatched, and the
   * response the browser would save arrives afterwards. Releasing the pause then answers that response with
   * `continueResponse` — the file lands and the model is told nothing — so the settle holds while the call's own
   * Document still owes its answer.
   */
  it('holds an unanswered Document the call started, and releases once the interceptor answered it', () => {
    const start: InterceptWaitState = { kind: 'entered', since: 1000 };
    const first = 1000 + INTERCEPT_POLL_MS;
    const owedReading = reading({ documents: [{ requestId: 'nav-1' }], now: first });

    const held = interceptWait(start, owedReading);

    expect(held).toStrictEqual({
      state: { deadline: first + INTERCEPT_WAIT_MS, kind: 'owed' },
      step: 'hold',
    });

    // Still unanswered, well past the confirming poll: the pause is the only thing that can still fail the file.
    expect(
      interceptWait(held.state, { ...owedReading, now: first + INTERCEPT_POLL_MS * 5 }).step
    ).toBe('hold');

    // The interceptor failed the attachment response: the Document is answered and nothing is left to wait for.
    expect(
      interceptWait(held.state, {
        ...owedReading,
        answeredIds: answered('nav-1'),
        now: first + INTERCEPT_POLL_MS * 6,
      })
    ).toStrictEqual({ state: { kind: 'armed' }, step: 'keep_armed' });
  });

  it('stops waiting for an unanswered Document at the bound while keeping the tab armed', () => {
    const documents = [{ requestId: 'nav-1' }];
    const state: InterceptWaitState = { deadline: 2000, kind: 'owed' };

    expect(interceptWait(state, reading({ documents, now: 1999 })).step).toBe('hold');
    expect(interceptWait(state, reading({ documents, now: 2000 }))).toStrictEqual({
      state: { kind: 'armed' },
      step: 'keep_armed',
    });
  });

  it('stays armed whatever a later read says', () => {
    expect(
      interceptWait({ kind: 'armed' }, reading({ documents: [{ requestId: 'nav-1' }], now: 1001 }))
    ).toStrictEqual({ state: { kind: 'armed' }, step: 'keep_armed' });
  });
});
