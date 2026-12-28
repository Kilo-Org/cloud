import { z } from 'zod';
import { withTimeoutSignal } from './fetch-timeout';
import { sha256Hex } from './sha256';
import {
  AwsRequestError,
  awsRegion,
  createAwsClient,
  checkAwsResponse,
  readAwsResponse,
  type AwsCredentials,
  type AwsFetch,
} from './aws-client';

/** KMS key ARNs only: a key alias, key id, or foreign partition is never accepted. */
const KMS_KEY_ARN_PATTERN =
  /^arn:aws:kms:([a-z0-9-]+):([0-9]{12}):key\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export const kmsKeyArnSchema = z
  .string()
  .min(1)
  .max(2048)
  .regex(KMS_KEY_ARN_PATTERN, 'must be an AWS KMS key ARN');

export type KmsKeyArnFields = {
  region: string;
  accountId: string;
  keyId: string;
};

export function parseKmsKeyArn(arn: string): KmsKeyArnFields {
  const match = KMS_KEY_ARN_PATTERN.exec(arn);
  if (!match) throw new AwsRequestError(0, 'InvalidKmsKeyArn');
  try {
    awsRegion(match[1]);
  } catch {
    throw new AwsRequestError(0, 'InvalidKmsKeyArn');
  }
  return { region: match[1], accountId: match[2], keyId: match[3] };
}

const MAX_RESPONSE_BYTES = 65_536;
const KMS_TARGET_PREFIX = 'TrentService.';
const KMS_CONTENT_TYPE = 'application/x-amz-json-1.1';
export const KMS_ED25519_SIGNING_ALGORITHM = 'ED25519_SHA_512';
export const KMS_ED25519_KEY_SPEC = 'ECC_NIST_EDWARDS25519';
export const KMS_P384_KEY_SPEC = 'ECC_NIST_P384';
export const KMS_P384_SIGNING_ALGORITHM = 'ECDSA_SHA_384';
const SIGNING_ALGORITHMS = {
  [KMS_ED25519_KEY_SPEC]: KMS_ED25519_SIGNING_ALGORITHM,
  [KMS_P384_KEY_SPEC]: KMS_P384_SIGNING_ALGORITHM,
} as const;
export type KmsSigningKeySpec = keyof typeof SIGNING_ALGORITHMS;
export const KMS_SIGN_VERIFY_KEY_USAGE = 'SIGN_VERIFY';

const signResponseSchema = z.object({
  KeyId: z.string().min(1).max(2048),
  Signature: z.string().min(1).max(16_384),
  SigningAlgorithm: z.string().min(1).max(64),
});

const getPublicKeyResponseSchema = z.object({
  KeyId: z.string().min(1).max(2048),
  PublicKey: z.string().min(1).max(16_384),
  KeySpec: z.string().min(1).max(64),
  KeyUsage: z.string().min(1).max(64),
  SigningAlgorithms: z.array(z.string().min(1).max(64)).max(16).optional(),
});

const createKeyResponseSchema = z.object({
  KeyMetadata: z.object({
    KeyId: z.string().min(1).max(2048),
    Arn: kmsKeyArnSchema,
    KeySpec: z.string().min(1).max(64),
    KeyUsage: z.string().min(1).max(64),
    Enabled: z.boolean(),
  }),
});

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const base64ToBytes = (value: string): Uint8Array => {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

async function readKmsErrorCode(response: Response): Promise<string | undefined> {
  const text = await readAwsResponse(response, 4096);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const type = (parsed as { __type?: unknown } | null)?.__type;
  if (typeof type !== 'string') return undefined;
  const code = type.includes('#') ? type.slice(type.lastIndexOf('#') + 1) : type;
  return /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/.test(code) ? code : undefined;
}

export type KmsKeyTag = { TagKey: string; TagValue: string };

type KmsSigningKey = {
  keyArn: string;
  keyId: string;
};

export type KmsEd25519Key = KmsSigningKey;

export type KmsPublicKey = {
  keyArn: string;
  publicKeyDer: Uint8Array;
  keySpec: string;
  keyUsage: string;
  signingAlgorithms: string[];
};

export type AwsKmsClientOptions =
  | { credentials: AwsCredentials; fetch?: AwsFetch }
  | { federatedFetch: AwsFetch };

/** AWS signs through either the temporary Web session or the Worker binding. */
export function createAwsKmsClient(options: AwsKmsClientOptions) {
  async function request(region: string, init: RequestInit & { body: string }) {
    const url = `https://kms.${awsRegion(region)}.amazonaws.com/`;
    if ('credentials' in options) {
      return createAwsClient({
        ...options,
        region,
        service: 'kms',
        readErrorCode: readKmsErrorCode,
      }).request(url, init);
    }
    // Cloudflare streams non-S3 bodies and requires the digest of the exact payload.
    const request = new Request(url, { ...init, redirect: 'manual' });
    request.headers.set('x-amz-content-sha256', await sha256Hex(init.body));
    request.signal.throwIfAborted();
    let response: Response;
    try {
      response = await options.federatedFetch(request);
    } catch {
      // Binding errors can contain identity claims, including in the message.
      throw new AwsRequestError(0, 'FederatedFetchFailed');
    }
    return checkAwsResponse(response, readKmsErrorCode);
  }

  async function call(
    region: string,
    operation: 'Sign' | 'GetPublicKey' | 'CreateKey' | 'ScheduleKeyDeletion' | 'TagResource',
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    const perform = async (activeSignal: AbortSignal): Promise<unknown> => {
      const response = await request(region, {
        method: 'POST',
        headers: {
          'content-type': KMS_CONTENT_TYPE,
          accept: 'application/json',
          'x-amz-target': `${KMS_TARGET_PREFIX}${operation}`,
        },
        body: JSON.stringify(body),
        signal: activeSignal,
      });
      const text = await readAwsResponse(response, MAX_RESPONSE_BYTES);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new AwsRequestError(0, 'InvalidKmsResponse');
      }
      if (typeof parsed !== 'object' || parsed === null) {
        throw new AwsRequestError(0, 'InvalidKmsResponse');
      }
      return parsed;
    };
    // A caller deadline is the sole deadline; only calls without one get the 10s bound.
    return signal === undefined ? withTimeoutSignal(10_000, perform) : perform(signal);
  }

  async function signRaw(
    keySpec: KmsSigningKeySpec,
    keyArn: string,
    message: Uint8Array,
    options?: { signal?: AbortSignal }
  ): Promise<Uint8Array> {
    const { region } = parseKmsKeyArn(keyArn);
    if (message.length === 0 || message.length > 4096) {
      throw new AwsRequestError(0, 'InvalidKmsMessage');
    }
    const algorithm = SIGNING_ALGORITHMS[keySpec];
    const raw = await call(
      region,
      'Sign',
      {
        KeyId: keyArn,
        Message: bytesToBase64(message),
        MessageType: 'RAW',
        SigningAlgorithm: algorithm,
      },
      options?.signal
    );
    const parsed = signResponseSchema.safeParse(raw);
    if (!parsed.success) throw new AwsRequestError(0, 'InvalidKmsResponse');
    if (parsed.data.KeyId !== keyArn) throw new AwsRequestError(0, 'KmsKeyMismatch');
    if (parsed.data.SigningAlgorithm !== algorithm) {
      throw new AwsRequestError(0, 'KmsAlgorithmMismatch');
    }
    let signature: Uint8Array;
    try {
      signature = base64ToBytes(parsed.data.Signature);
    } catch {
      throw new AwsRequestError(0, 'InvalidKmsResponse');
    }
    // KMS returns two DER INTEGERs for ECDSA; the SSH signer validates their encoding.
    const size = signature.length;
    if (keySpec === KMS_ED25519_KEY_SPEC ? size !== 64 : size < 8 || size > 104) {
      throw new AwsRequestError(0, 'InvalidKmsResponse');
    }
    return signature;
  }

  async function getSigningPublicKey(
    keySpec: KmsSigningKeySpec,
    keyArn: string
  ): Promise<KmsPublicKey> {
    const { region } = parseKmsKeyArn(keyArn);
    const raw = await call(region, 'GetPublicKey', { KeyId: keyArn });
    const parsed = getPublicKeyResponseSchema.safeParse(raw);
    if (!parsed.success) throw new AwsRequestError(0, 'InvalidKmsResponse');
    if (parsed.data.KeyId !== keyArn) throw new AwsRequestError(0, 'KmsKeyMismatch');
    if (parsed.data.KeySpec !== keySpec) throw new AwsRequestError(0, 'KmsKeySpecMismatch');
    if (parsed.data.KeyUsage !== KMS_SIGN_VERIFY_KEY_USAGE) {
      throw new AwsRequestError(0, 'KmsKeyUsageMismatch');
    }
    const algorithm = SIGNING_ALGORITHMS[keySpec];
    const signingAlgorithms =
      parsed.data.SigningAlgorithms ?? (keySpec === KMS_ED25519_KEY_SPEC ? [algorithm] : []);
    if (!signingAlgorithms.includes(algorithm)) {
      throw new AwsRequestError(0, 'KmsAlgorithmMismatch');
    }
    let publicKeyDer: Uint8Array;
    try {
      publicKeyDer = base64ToBytes(parsed.data.PublicKey);
    } catch {
      throw new AwsRequestError(0, 'InvalidKmsResponse');
    }
    return {
      keyArn: parsed.data.KeyId,
      publicKeyDer,
      keySpec: parsed.data.KeySpec,
      keyUsage: parsed.data.KeyUsage,
      signingAlgorithms,
    };
  }

  async function createSigningKey(
    keySpec: KmsSigningKeySpec,
    input: { region: string; description: string; tags: KmsKeyTag[] }
  ): Promise<KmsSigningKey> {
    if (input.description.length === 0 || input.description.length > 8192) {
      throw new AwsRequestError(0, 'InvalidKmsRequest');
    }
    if (input.tags.length === 0 || input.tags.length > 50) {
      throw new AwsRequestError(0, 'InvalidKmsRequest');
    }
    const raw = await call(input.region, 'CreateKey', {
      KeySpec: keySpec,
      KeyUsage: KMS_SIGN_VERIFY_KEY_USAGE,
      Origin: 'AWS_KMS',
      Description: input.description,
      Tags: input.tags,
    });
    const parsed = createKeyResponseSchema.safeParse(raw);
    if (!parsed.success) throw new AwsRequestError(0, 'InvalidKmsResponse');
    const { Arn, KeyId, KeySpec, KeyUsage, Enabled } = parsed.data.KeyMetadata;
    if (!Enabled || KeySpec !== keySpec || KeyUsage !== KMS_SIGN_VERIFY_KEY_USAGE) {
      throw new AwsRequestError(0, 'InvalidKmsResponse');
    }
    const { region } = parseKmsKeyArn(Arn);
    if (region !== awsRegion(input.region)) throw new AwsRequestError(0, 'InvalidKmsResponse');
    return { keyArn: Arn, keyId: KeyId };
  }

  return {
    signEd25519: signRaw.bind(null, KMS_ED25519_KEY_SPEC),
    signP384: signRaw.bind(null, KMS_P384_KEY_SPEC),
    getEd25519PublicKey: getSigningPublicKey.bind(null, KMS_ED25519_KEY_SPEC),
    createEd25519SigningKey: createSigningKey.bind(null, KMS_ED25519_KEY_SPEC),
    getSigningPublicKey,
    createSigningKey,

    async scheduleKeyDeletion(keyArn: string, pendingWindowInDays = 7): Promise<void> {
      const { region } = parseKmsKeyArn(keyArn);
      if (
        !Number.isInteger(pendingWindowInDays) ||
        pendingWindowInDays < 7 ||
        pendingWindowInDays > 30
      ) {
        throw new AwsRequestError(0, 'InvalidKmsRequest');
      }
      await call(region, 'ScheduleKeyDeletion', {
        KeyId: keyArn,
        PendingWindowInDays: pendingWindowInDays,
      });
    },
  };
}

export type AwsKmsClient = ReturnType<typeof createAwsKmsClient>;
