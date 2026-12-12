import { Buffer } from 'node:buffer';
import { parseBotKey, parsePat } from '@kilocode/verify';
import type { SecretKind } from '../src/pat/format';

/** The offline format check, which only tests use: prefix, length, alphabet and checksum. */
export function isWellFormedSecret(kind: SecretKind, value: string): boolean {
  return kind === 'pat' ? parsePat(value).ok : parseBotKey(value).ok;
}

/** The lookup key as lowercase hex, which only tests use to build fixtures and assertions. */
export function hexOfHash(hash: Uint8Array): string {
  return Buffer.from(hash).toString('hex');
}
