import { base64url } from 'jose';
import { z } from 'zod';

const EnvelopeSchema = z.strictObject({
  payload: z.string(),
  mac: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
const SettingsMapSchema = z.custom<Record<string, unknown>>(
  value => typeof value === 'object' && value !== null && !Array.isArray(value)
);
const encoder = new TextEncoder();

async function settingsKey(etagKey: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    'raw',
    base64url.decode(etagKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    [usage]
  );
}

// Bind the exact payload bytes to the row's ETag without needing to open sealed secrets.
function material(etag: string, payload: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(JSON.stringify(['bundle-settings-v1', etag, payload]));
}

export async function signSettingsColumn(
  etagKey: string,
  etag: string,
  settings: Readonly<Record<string, unknown>>
): Promise<string> {
  const payload = JSON.stringify(settings);
  const key = await settingsKey(etagKey, 'sign');
  const mac = await crypto.subtle.sign('HMAC', key, material(etag, payload));
  return JSON.stringify({ payload, mac: base64url.encode(new Uint8Array(mac)) });
}

export async function openSettingsColumn(
  etagKey: string,
  etag: string,
  column: string
): Promise<Record<string, unknown> | null> {
  try {
    const document: unknown = JSON.parse(column);
    const { payload, mac } = EnvelopeSchema.parse(document);
    const key = await settingsKey(etagKey, 'verify');
    if (!(await crypto.subtle.verify('HMAC', key, base64url.decode(mac), material(etag, payload)))) {
      return null;
    }
    const values: unknown = JSON.parse(payload);
    return SettingsMapSchema.parse(values);
  } catch {
    return null;
  }
}
