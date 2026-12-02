import { base64url, compactDecrypt, CompactEncrypt } from 'jose';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import { readCloudAgentNextSecret } from '../secrets.js';
import type { CallbackTarget } from './types.js';

const header = 'x-webhook-callback-capability';
const prefix = 'sealed-v1:';
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const domain = encoder.encode('cloud-agent-next:webhook-callback-capability:v1');

type KeySource = () => Promise<string>;

function capabilityHeader(target: CallbackTarget) {
  const entries = Object.entries(target.headers ?? {}).filter(
    ([name]) => name.toLowerCase() === header
  );
  if (entries.length > 1) throw new Error('Duplicate callback capability headers');
  return entries.at(0);
}

async function key(readSecret: KeySource | undefined) {
  if (!readSecret) throw new Error('Callback capability sealing key unavailable');
  const secret = await readSecret();
  if (!secret) throw new Error('Callback capability sealing key unavailable');
  const material = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: domain },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function binding(target: CallbackTarget, sessionId: string) {
  const intent = JSON.stringify([
    target.url,
    sessionId,
    Object.entries(target.headers ?? {})
      .filter(([name]) => name.toLowerCase() !== header)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);
  return base64url.encode(
    new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(intent)))
  );
}

export async function sealCallbackMetadata(
  metadata: SessionMetadata,
  env: Parameters<typeof readCloudAgentNextSecret>[0],
  ctx: Parameters<typeof readCloudAgentNextSecret>[2]
): Promise<SessionMetadata> {
  const target = metadata.callback?.target;
  if (target === undefined) return metadata;
  const sealed = await sealCallbackTarget(target, metadata.identity.sessionId, () =>
    readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx)
  );
  return sealed === target
    ? metadata
    : { ...metadata, callback: { ...metadata.callback, target: sealed } };
}

export async function sealCallbackTarget(
  target: CallbackTarget,
  sessionId: string,
  readSecret: KeySource | undefined
): Promise<CallbackTarget> {
  const entry = capabilityHeader(target);
  if (entry === undefined || entry[1].startsWith(prefix)) return target;
  const [name, value] = entry;
  const ciphertext = await new CompactEncrypt(encoder.encode(value))
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', target: await binding(target, sessionId) })
    .encrypt(await key(readSecret));
  return { ...target, headers: { ...target.headers, [name]: `${prefix}${ciphertext}` } };
}

export async function openCallbackTarget(
  target: CallbackTarget,
  sessionId: string,
  readSecret: KeySource | undefined
): Promise<CallbackTarget> {
  const entry = capabilityHeader(target);
  // Targets persisted before sealing was deployed can still be delivered.
  if (entry === undefined || !entry[1].startsWith(prefix)) return target;
  const [name, value] = entry;
  const { plaintext, protectedHeader } = await compactDecrypt(
    value.slice(prefix.length),
    await key(readSecret),
    { keyManagementAlgorithms: ['dir'], contentEncryptionAlgorithms: ['A256GCM'] }
  );
  if (protectedHeader.target !== (await binding(target, sessionId))) {
    throw new Error('Callback capability target mismatch');
  }
  return { ...target, headers: { ...target.headers, [name]: decoder.decode(plaintext) } };
}
