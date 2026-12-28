import { randomInt } from 'node:crypto';
import {
  BYOK_PRIVATE_PROVIDER_ID_PREFIX,
  BYOK_PRIVATE_PROVIDER_ID_SUFFIX_ALPHABET,
  BYOK_PRIVATE_PROVIDER_ID_SUFFIX_LENGTH,
  ByokPrivateProviderCredentialsSchema,
  isByokPrivateProviderId,
  type ByokPrivateProviderCredentials,
  type ByokPrivateProviderId,
} from '@kilocode/db/schema-types';

export { isByokPrivateProviderId, type ByokPrivateProviderId };
export { appendByokPrivateProviderApiPath } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/api-path';

export function generateByokPrivateProviderId(): ByokPrivateProviderId {
  let suffix = '';
  for (let i = 0; i < BYOK_PRIVATE_PROVIDER_ID_SUFFIX_LENGTH; i++) {
    suffix +=
      BYOK_PRIVATE_PROVIDER_ID_SUFFIX_ALPHABET[
        randomInt(BYOK_PRIVATE_PROVIDER_ID_SUFFIX_ALPHABET.length)
      ];
  }
  return `${BYOK_PRIVATE_PROVIDER_ID_PREFIX}${suffix}`;
}

/** The private provider a model id such as `private-a1b2c3d4e5/my-model` names, if it names one. */
export function getByokPrivateProviderIdOfModel(modelId: string): ByokPrivateProviderId | null {
  const slash = modelId.indexOf('/');
  const providerId = slash === -1 ? null : modelId.slice(0, slash);
  return isByokPrivateProviderId(providerId) ? providerId : null;
}

/** Whether a model id names a private provider, such as `private-a1b2c3d4e5/my-model`. */
export function isByokPrivateModelId(modelId: string): boolean {
  return getByokPrivateProviderIdOfModel(modelId) !== null;
}

export function parseByokPrivateProviderCredentials(
  decrypted: string
): ByokPrivateProviderCredentials | null {
  let json: unknown;
  try {
    json = JSON.parse(decrypted);
  } catch {
    return null;
  }
  return ByokPrivateProviderCredentialsSchema.safeParse(json).data ?? null;
}
