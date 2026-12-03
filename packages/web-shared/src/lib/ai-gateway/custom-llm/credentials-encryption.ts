import {
  StoredCustomLlmCredentialsSchema,
  type CustomLlmCredentials,
  type CustomLlmCredentialsEnvelope,
  type StoredCustomLlmCredentials,
} from '@kilocode/db/schema-types';
import type { ByokKmsContext } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-context';
import { encryptByokForStorage } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-client';
import { readKmsCredential } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-credential';
import { KILO_ORGANIZATION_ID } from '@kilocode/web-shared/lib/organizations/constants';

/** The `provider_id` custom LLM data keys are bound to in the KMS encryption context. */
export const CUSTOM_LLM_KMS_PROVIDER_ID = 'custom-llm';

/** Custom LLMs are Kilo's own upstream credentials, so their data keys belong to the Kilo org. */
function customLlmKmsContext(keyId: string): ByokKmsContext {
  return {
    key_id: keyId,
    owner_type: 'organization',
    owner_id: KILO_ORGANIZATION_ID,
    provider_id: CUSTOM_LLM_KMS_PROVIDER_ID,
  };
}

export async function encryptCustomLlmCredentials({
  credentials,
  actorUserId,
}: {
  credentials: CustomLlmCredentials;
  actorUserId: string;
}): Promise<CustomLlmCredentialsEnvelope> {
  const keyId = crypto.randomUUID();
  const envelope = await encryptByokForStorage({
    apiKey: JSON.stringify(credentials),
    context: customLlmKmsContext(keyId),
    actorUserId,
  });
  return { ...envelope, key_id: keyId };
}

/**
 * A read of a custom LLM's stored credentials. `invalid`: the row holds no envelope, or its payload
 * is not valid credentials JSON. `unreadable`: the KMS service did not open it, such as during an
 * outage; the cause is kept for reporting and never carries the plaintext.
 */
export type CustomLlmCredentialsRead =
  | { kind: 'credentials'; credentials: StoredCustomLlmCredentials }
  | { kind: 'invalid' }
  | { kind: 'unreadable'; cause: unknown };

/** Reads a custom LLM's stored credentials, reporting a KMS failure as a value instead of throwing. */
export async function readCustomLlmCredentials(
  envelope: CustomLlmCredentialsEnvelope | null
): Promise<CustomLlmCredentialsRead> {
  const read = await readKmsCredential(envelope, ({ key_id }) => customLlmKmsContext(key_id));
  if (read.kind === 'unreadable') return read;
  if (read.kind === 'absent') return { kind: 'invalid' };
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(read.plaintext);
  } catch {
    return { kind: 'invalid' };
  }
  const credentials = StoredCustomLlmCredentialsSchema.safeParse(parsedJson).data;
  return credentials ? { kind: 'credentials', credentials } : { kind: 'invalid' };
}

/** Null when the decrypted payload is not valid credentials JSON; a KMS failure throws. */
export async function decryptCustomLlmCredentials(
  envelope: CustomLlmCredentialsEnvelope
): Promise<StoredCustomLlmCredentials | null> {
  const read = await readCustomLlmCredentials(envelope);
  if (read.kind === 'unreadable') throw read.cause;
  return read.kind === 'credentials' ? read.credentials : null;
}
