import { z } from 'zod';

/**
 * One approval binding: SHA-256 hex of an approval target, else null. The key
 * grants no authority — an answer revalidates the exact current request — but
 * every payload that carries one enforces the same representation.
 */
export const approvalKeySchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .nullable();

/** The most sessions one batched approval-key request may name. */
export const WIDGET_APPROVAL_KEY_BATCH_LIMIT = 100;

/**
 * The canonical approval-key payload: the `[kiloSessionId, permissionId]` pair
 * JSON-encoded in that order. Every producer of an approval key must use this
 * so tuple order and serialization cannot drift across clients and the server.
 */
export function encodeApprovalKeyPayload(kiloSessionId: string, permissionId: string): string {
  return JSON.stringify([kiloSessionId, permissionId]);
}

/** Lowercase hex SHA-256 of a UTF-8 payload. */
async function defaultSha256Hex(payload: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The shared approval-key binding: lowercase 64-char SHA-256 hex of
 * {@link encodeApprovalKeyPayload}. Defaults to Web Crypto's `crypto.subtle`;
 * runtimes without it (React Native) pass a `sha256Hex` adapter.
 */
export async function deriveApprovalKey(
  kiloSessionId: string,
  permissionId: string,
  sha256Hex: (payload: string) => Promise<string> = defaultSha256Hex
): Promise<string> {
  return sha256Hex(encodeApprovalKeyPayload(kiloSessionId, permissionId));
}
