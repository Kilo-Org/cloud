import 'server-only';
import { createHmac } from 'node:crypto';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

export type UtsImportSubject = { user_id: string; subject_key: string };
export type UtsImportKey = Buffer;

export async function readUtsImportKey(): Promise<UtsImportKey> {
  const key = Buffer.from(
    (await readServerSecret('USER_DELETION_AUDIT_HMAC_KEY')).trim(),
    'base64'
  );
  if (key.length < 32) throw new Error('UTS import deletion fence key unavailable');
  return key;
}

export function keyUtsImportSubjectsWithKey(
  key: UtsImportKey,
  userIds: readonly string[]
): UtsImportSubject[] {
  if (userIds.length === 0) return [];
  // Independent from deletion-audit digests, but uses the same stable environment secret.
  return userIds.map(user_id => ({
    user_id,
    subject_key: createHmac('sha256', key)
      .update('web:uts:account-import:v1\0')
      .update(user_id)
      .digest('hex'),
  }));
}

export async function keyUtsImportSubjects(
  userIds: readonly string[]
): Promise<UtsImportSubject[]> {
  if (userIds.length === 0) return [];
  return keyUtsImportSubjectsWithKey(await readUtsImportKey(), userIds);
}
