import 'server-only';

import type { OpenAiChatGptConnectionEnvelope } from '@kilocode/db/schema-types';
import {
  assertSealable,
  CredentialKmsError,
  readKmsCredential,
} from '@kilocode/web-shared/lib/ai-gateway/byok/kms-credential';
import {
  createByokDataKey,
  encryptByokWithDataKey,
  type ByokDataKey,
} from '@kilocode/web-shared/lib/ai-gateway/byok/kms-client';
import type { ByokKmsContext } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-context';
import { OpenAiChatGptConnectionSchema, type OpenAiChatGptConnection } from './types';

/** The prefix of the `provider_id` ChatGPT connection data keys are bound to; see `openAiChatGptKmsOwnerFor`. */
export const OPENAI_CHATGPT_KMS_PROVIDER_ID = 'openai-chatgpt-oauth';

/** Recorded by the KMS service as the actor of data keys a token refresh creates. */
export const OPENAI_CHATGPT_REFRESH_KMS_ACTOR = 'system:openai-chatgpt-refresh';

/** Recorded by the KMS service as the actor of data keys an eligibility refusal creates. */
export const OPENAI_CHATGPT_ELIGIBILITY_KMS_ACTOR = 'system:openai-chatgpt-eligibility';

/**
 * Whom a connection's data keys belong to and which of the owner's connections they seal:
 * the organization for its shared-services row, which no member owns, and otherwise the
 * person whose delegated account the row holds. One person can hold a personal row and a
 * row per organization, so `provider_id` names the account the row is scoped to, and an
 * envelope copied to another of the person's rows does not decrypt.
 */
export type OpenAiChatGptKmsOwner = Pick<ByokKmsContext, 'owner_type' | 'owner_id' | 'provider_id'>;

/** The KMS owner of a connection, from the account it is scoped to. */
export function openAiChatGptKmsOwnerFor(
  scope:
    | { kind: 'shared_services'; organizationId: string }
    | { kind: 'member'; kiloUserId: string; organizationId: string | null }
): OpenAiChatGptKmsOwner {
  // Organization ids are UUIDs that callers may spell in either case, while PostgreSQL
  // returns them lowercase; the binding uses the form a later read derives from the row.
  if (scope.kind === 'shared_services') {
    return {
      owner_type: 'organization',
      owner_id: scope.organizationId.toLowerCase(),
      provider_id: `${OPENAI_CHATGPT_KMS_PROVIDER_ID}:shared-services`,
    };
  }
  return {
    owner_type: 'user',
    owner_id: scope.kiloUserId,
    provider_id:
      scope.organizationId === null
        ? `${OPENAI_CHATGPT_KMS_PROVIDER_ID}:personal`
        : `${OPENAI_CHATGPT_KMS_PROVIDER_ID}:organization:${scope.organizationId.toLowerCase()}`,
  };
}

/** The identity columns of a connection row, which decide its KMS owner. */
export type OpenAiChatGptConnectionOwnerColumns = {
  kilo_user_id: string | null;
  organization_id: string | null;
  is_shared_services: boolean;
};

/** The stored columns a connection payload is read from. */
export type OpenAiChatGptEncryptedConnectionColumns = OpenAiChatGptConnectionOwnerColumns & {
  encrypted_connection_envelope: OpenAiChatGptConnectionEnvelope | null;
};

/**
 * The KMS owner of a stored row. Null for a member row whose person was deleted: no owner
 * reads it, so it is never decrypted or given an envelope.
 */
export function openAiChatGptKmsOwnerOfRow(
  row: OpenAiChatGptConnectionOwnerColumns
): OpenAiChatGptKmsOwner | null {
  if (row.is_shared_services) {
    return row.organization_id
      ? openAiChatGptKmsOwnerFor({ kind: 'shared_services', organizationId: row.organization_id })
      : null;
  }
  return row.kilo_user_id
    ? openAiChatGptKmsOwnerFor({
        kind: 'member',
        kiloUserId: row.kilo_user_id,
        organizationId: row.organization_id,
      })
    : null;
}

function openAiChatGptKmsContext(owner: OpenAiChatGptKmsOwner, keyId: string): ByokKmsContext {
  return { key_id: keyId, ...owner };
}

/** A data key for one connection write, created before the write's transaction. */
export type OpenAiChatGptSealingKey = {
  keyId: string;
  dataKey: ByokDataKey;
};

export async function createOpenAiChatGptSealingKey(
  owner: OpenAiChatGptKmsOwner,
  actorUserId: string
): Promise<OpenAiChatGptSealingKey> {
  const keyId = crypto.randomUUID();
  const dataKey = await createByokDataKey({
    context: openAiChatGptKmsContext(owner, keyId),
    actorUserId,
  });
  // A refresh sends the rotating refresh token only after this returns, so a key that
  // cannot seal must fail here rather than after OpenAI has spent the old token.
  assertSealable(dataKey);
  return { keyId, dataKey };
}

/** The payload column of a connection write. */
export function sealOpenAiChatGptConnection(
  connection: OpenAiChatGptConnection,
  sealingKey: OpenAiChatGptSealingKey,
  options: { terminalFailureForKeyId?: string } = {}
): { encrypted_connection_envelope: OpenAiChatGptConnectionEnvelope } {
  return {
    encrypted_connection_envelope: {
      ...encryptByokWithDataKey(JSON.stringify(connection), sealingKey.dataKey),
      key_id: sealingKey.keyId,
      ...(options.terminalFailureForKeyId === undefined
        ? {}
        : { terminal_failure_for_key_id: options.terminalFailureForKeyId }),
    },
  };
}

/**
 * A read of a stored payload. `opened` holds null for a row without an envelope or a payload
 * that does not parse, so a corrupt row never takes down a sign-in or a request. `unreadable`
 * means the KMS service did not open it: the row exists, and reading it as absent would tell
 * the person they are disconnected.
 */
export type OpenAiChatGptConnectionRead =
  | { kind: 'opened'; connection: OpenAiChatGptConnection | null }
  | { kind: 'unreadable'; cause: unknown };

/** Decrypts and parses a stored payload, reporting a KMS failure as a value. */
export async function readOpenAiChatGptConnection(
  row: OpenAiChatGptEncryptedConnectionColumns
): Promise<OpenAiChatGptConnectionRead> {
  const owner = openAiChatGptKmsOwnerOfRow(row);
  if (!owner) return { kind: 'opened', connection: null };
  const read = await readKmsCredential(row.encrypted_connection_envelope, envelope =>
    openAiChatGptKmsContext(owner, envelope.key_id)
  );
  if (read.kind === 'unreadable') return read;
  if (read.kind === 'absent') return { kind: 'opened', connection: null };
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(read.plaintext);
  } catch {
    return { kind: 'opened', connection: null };
  }
  return {
    kind: 'opened',
    connection: OpenAiChatGptConnectionSchema.safeParse(parsedJson).data ?? null,
  };
}

/**
 * Decrypts and parses a stored payload as `readOpenAiChatGptConnection` does, but throws a
 * `CredentialKmsError` when the KMS service does not open it.
 */
export async function openOpenAiChatGptConnection(
  row: OpenAiChatGptEncryptedConnectionColumns
): Promise<OpenAiChatGptConnection | null> {
  const read = await readOpenAiChatGptConnection(row);
  if (read.kind === 'unreadable') throw new CredentialKmsError(read.cause);
  return read.connection;
}
