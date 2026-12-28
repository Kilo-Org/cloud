import { Buffer } from 'node:buffer';
import { decryptWithSymmetricKey, encryptWithSymmetricKey } from '@kilocode/encryption';
import type { z } from 'zod';

type CapabilityEnvelopeFailureReason =
  | 'invalid_capability'
  | 'expired_capability'
  | 'capability_configuration_error';
type CapabilityEnvelopeErrorFactory = (reason: CapabilityEnvelopeFailureReason) => Error;
type EnvelopeOptions<T> = {
  prefix: string;
  claimsSchema: z.ZodType<T>;
  createError: CapabilityEnvelopeErrorFactory;
  encryptionKey: string;
};

function hasCanonicalEncryptedValueFormat(encrypted: string): boolean {
  const parts = encrypted.split(':');
  if (parts.length !== 3 || parts.some(part => !part)) return false;
  const lengths = parts.map(part => {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(part)) return null;
    const decoded = Buffer.from(part, 'base64');
    return decoded.toString('base64') === part ? decoded.length : null;
  });
  return lengths[0] === 16 && lengths[1] === 16 && lengths[2] !== null;
}

export function encodeCapabilityEnvelope<T>(
  options: EnvelopeOptions<T> & { claims: unknown }
): string {
  const { prefix, claims, claimsSchema, createError, encryptionKey } = options;
  const parsed = claimsSchema.safeParse(claims);
  if (!parsed.success) throw createError('invalid_capability');
  try {
    return `${prefix}${encryptWithSymmetricKey(JSON.stringify(parsed.data), encryptionKey)}`;
  } catch {
    throw createError('capability_configuration_error');
  }
}

export function decodeCapabilityEnvelope<T extends { expiresAt: number }>(
  options: EnvelopeOptions<T> & {
    capability: string;
    beforeDecrypt?: () => T | undefined;
    validateClaims?: (claims: T) => boolean;
    onDecoded?: (claims: T) => T;
  }
): T {
  const { capability, prefix, claimsSchema, createError, encryptionKey } = options;
  if (!capability.startsWith(prefix)) throw createError('invalid_capability');
  const encrypted = capability.slice(prefix.length);
  if (!hasCanonicalEncryptedValueFormat(encrypted)) throw createError('invalid_capability');
  const cached = options.beforeDecrypt?.();
  if (cached !== undefined) return cached;
  let value: unknown;
  try {
    value = JSON.parse(decryptWithSymmetricKey(encrypted, encryptionKey));
  } catch {
    throw createError('invalid_capability');
  }
  const parsed = claimsSchema.safeParse(value);
  if (!parsed.success || (options.validateClaims && !options.validateClaims(parsed.data))) {
    throw createError('invalid_capability');
  }
  if (parsed.data.expiresAt <= Date.now()) throw createError('expired_capability');
  return options.onDecoded ? options.onDecoded(parsed.data) : parsed.data;
}
