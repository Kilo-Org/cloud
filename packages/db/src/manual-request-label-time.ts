import { Buffer } from 'node:buffer';
import { z } from 'zod';

export const MANUAL_REQUEST_LABEL_MINT_SKEW_MS = 5 * 60 * 1000;
export const MANUAL_REQUEST_LABEL_USAGE_LAG_MS = 60 * 60 * 1000;

const usageIdSchema = z.uuidv7();

/** Milliseconds since epoch at request start, independent of delivery or retry order. */
export function usageIdTime(usageId: string): number {
  const id = usageIdSchema.parse(usageId);
  return Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

export function claimToText(bytes: Buffer): string {
  if (bytes.length !== 32) throw new Error('Expected a 32-byte manual request claim');
  return bytes.toString('base64url');
}

export function claimToBytes(text: string): Buffer {
  if (text.length !== 43) throw new Error('Expected a 43-character manual request claim');
  const bytes = Buffer.from(text, 'base64url');
  // Buffer decoding accepts alternate alphabets, ignored characters and nonzero pad bits.
  if (claimToText(bytes) !== text) throw new Error('Expected a canonical base64url claim');
  return bytes;
}
