import { createHash, createHmac } from 'crypto';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { USER_DELETION_AUDIT_HMAC_KEY } from '@/lib/web-config.server';

export class DeletionHmacError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeletionHmacError';
  }
}

export function parseDeletionHmacKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new DeletionHmacError('USER_DELETION_AUDIT_HMAC_KEY is not configured');
  }
  const key = Buffer.from(trimmed, 'base64');
  if (key.length < 32) {
    throw new DeletionHmacError('USER_DELETION_AUDIT_HMAC_KEY must decode to at least 32 bytes');
  }
  return key;
}

export async function readDeletionHmacKey(): Promise<Buffer> {
  return parseDeletionHmacKey(
    await readServerSecret('USER_DELETION_AUDIT_HMAC_KEY', USER_DELETION_AUDIT_HMAC_KEY)
  );
}

export async function hmacDeletionEmail(normalizedEmail: string, key?: Buffer): Promise<string> {
  return createHmac('sha256', key ?? (await readDeletionHmacKey()))
    .update(normalizedEmail, 'utf8')
    .digest('hex');
}

export function deletionAdvisoryLockKey(normalizedEmail: string): bigint {
  return createHash('sha256').update(normalizedEmail, 'utf8').digest().readBigInt64BE(0);
}

export function deletionTicketAdvisoryLockKey(ticket: string): bigint {
  return createHash('sha256')
    .update(`pylon-ticket:${ticket.replace(/^#/, '')}`, 'utf8')
    .digest()
    .readBigInt64BE(0);
}

export async function deletionRequestAuditHmac(params: {
  targetEmailHmac?: string | null;
  pylonTicketRef?: string | null;
}): Promise<string> {
  if (params.targetEmailHmac) return params.targetEmailHmac;
  if (params.pylonTicketRef) {
    return hmacDeletionEmail(`ticket:${params.pylonTicketRef.replace(/^#/, '')}`);
  }
  return hmacDeletionEmail('unresolved');
}

export async function hmacResourceRef(resourceId: string): Promise<string> {
  return createHmac('sha256', await readDeletionHmacKey())
    .update(resourceId, 'utf8')
    .digest('hex');
}
