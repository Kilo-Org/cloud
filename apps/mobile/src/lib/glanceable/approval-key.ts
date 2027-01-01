import { deriveApprovalKey } from '@kilocode/app-shared/approval-key';

/**
 * Lowercase hex SHA-256 of a UTF-8 input, using expo-crypto on device and
 * Web Crypto where the native module is unavailable (the pure test runtime).
 */
async function sha256Hex(input: string): Promise<string> {
  try {
    // Lazy import keeps the native digest out of the pure test graph.
    const { CryptoDigestAlgorithm, digestStringAsync } = await import('expo-crypto');
    return await digestStringAsync(CryptoDigestAlgorithm.SHA256, input);
  } catch (error) {
    const cryptoApi = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto;
    const subtle = cryptoApi?.subtle;
    if (subtle === undefined) {
      throw error;
    }
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(input));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }
}

/**
 * The opaque approval key of one permission request: the shared SHA-256 hex of
 * `JSON.stringify([kiloSessionId, permissionId])`, as the web backend mints it.
 * Shared by pending-permission reads, ask binding, and aggregate press routing
 * so every surface derives the same key.
 */
export function approvalKeyOf(kiloSessionId: string, permissionId: string): Promise<string> {
  return deriveApprovalKey(kiloSessionId, permissionId, sha256Hex);
}
