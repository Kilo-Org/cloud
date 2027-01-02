/**
 * What Chrome does with a document response that names no media type: its
 * sniffer reads the first bytes, renders what it knows, and saves the rest.
 */
import { PNG_SIGNATURE } from './browser-png';

/** The bytes Chromium's sniffer reads before it settles on a media type. */
const SNIFFED_BODY_BYTES = 1445;

/** Formats Chrome names from their first bytes and saves, although those bytes can all be printable. */
const SAVED_SIGNATURES: readonly string[] = [
  '%!PS-Adobe-',
  'MZ',
  '.RMF',
  'II*',
  'I I',
  '\u00D7\u00CD\u00C6\u009A',
];

/**
 * The leading bytes of the binary formats Chrome sniffs and renders for a
 * document. The media-element formats (`ftyp`, Ogg, FLAC, WAVE) and icons are
 * left out: Chrome matches those elsewhere, never for a network response.
 */
const RENDERED_SIGNATURES: readonly string[] = [
  '%PDF-',
  String.fromCodePoint(...PNG_SIGNATURE),
  'GIF87a',
  'GIF89a',
  '\u00FF\u00D8\u00FF',
  'BM',
  'ID3',
  '\u001A\u0045\u00DF\u00A3',
  // Byte order marks: the body is text in the encoding they name.
  '\u00FE\u00FF',
  '\u00FF\u00FE',
  '\u00EF\u00BB\u00BF',
];

const hasRenderedSignature = (head: string): boolean =>
  RENDERED_SIGNATURES.some(signature => head.startsWith(signature)) ||
  (head.startsWith('RIFF') && head.slice(8, 14) === 'WEBPVP');

/** A control byte no text holds: all below a space but tab, line feed, form feed, carriage return and escape. */
const isBinaryCode = (code: number): boolean =>
  code <= 8 || code === 11 || (code >= 14 && code <= 26) || (code >= 28 && code <= 31);

const hasBinaryByte = (head: string): boolean => {
  for (const character of head) {
    if (isBinaryCode(character.codePointAt(0) ?? 0)) {
      return true;
    }
  }

  return false;
};

/** Whether Chrome would save this body as a file rather than show it. */
export const isDownloadBody = (body: string, base64Encoded: boolean): boolean => {
  // Four base64 characters carry three bytes, so the prefix decodes on its own.
  const head = base64Encoded
    ? atob(body.slice(0, Math.ceil(SNIFFED_BODY_BYTES / 3) * 4))
    : body.slice(0, SNIFFED_BODY_BYTES);

  return (
    SAVED_SIGNATURES.some(signature => head.startsWith(signature)) ||
    (hasBinaryByte(head) && !hasRenderedSignature(head))
  );
};
