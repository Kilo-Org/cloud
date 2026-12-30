import { ModelError } from '@kilocode/harness-sdk';
import { onlineManager } from '@tanstack/react-query';
import { z } from 'zod';

import { i18n } from '@/i18n';

import { type BackendHttpStatusClass, classifyBackendHttpStatus } from './backend-http-status';
import { type BackendModel, type StoredChatBackend } from './backend-store';
import { LocalModelError } from './local-model-error';

const PREFIX = 'backend:';
const LOCAL_PREFIX = 'local:';
const GGUF_PREFIX = 'gguf:';
/** A system provider serves one model, and the OS chooses its version. */
const SYSTEM_MODEL = 'system';

type BackendTargetProblem = 'invalidTarget' | 'deletedBackend' | 'staleBackend' | 'missingModel';

const TARGET_ERROR_KEYS = {
  invalidTarget: 'modelChat.backends.invalidTarget',
  deletedBackend: 'modelChat.backends.deletedBackend',
  staleBackend: 'modelChat.backends.staleBackend',
  missingModel: 'modelChat.backends.missingModel',
} as const satisfies Record<BackendTargetProblem, string>;

class BackendTargetError extends Error {
  readonly problem: BackendTargetProblem;

  constructor(problem: BackendTargetProblem) {
    super(i18n.t(TARGET_ERROR_KEYS[problem]));
    this.problem = problem;
  }
}

/** The copy a send blocked by the account's balance says instead of a generic failure. */
export const CREDITS_FAILURE_KEY = 'modelChat.creditsRequired';

/** The gateway's answer when the account cannot pay for the request. */
const PAYMENT_REQUIRED = 402;

/**
 * What the gateway names its own credit block. A 402 alone does not say whose
 * bill it is: an account that spends its own provider key has that provider's
 * payment refusal passed through with the same status, and Kilo cannot settle
 * it. Only the gateway's credit block carries this name.
 */
const CREDITS_ERROR_TYPE = 'usage_limit_exceeded';

/** The provider answers a status class stands for, named by what the person can change. */
const PROVIDER_STATUS_KEYS = {
  unauthorized: 'modelChat.providerKeyRefused',
  notFound: 'modelChat.providerModelMissing',
  rateLimited: 'modelChat.providerRateLimited',
  unavailable: 'modelChat.providerUnavailable',
} as const satisfies Record<BackendHttpStatusClass, string>;

/** What a gateway refusal body names, which is how its cause is told apart. */
const errorBodySchema = z.object({ error_type: z.string() });
/** The same body as the call keeps it: the raw text of the reply. */
const bodyTextSchema = z.string();

/** The `error_type` a JSON body names, when it names one. */
function errorTypeOf(body: unknown): string | undefined {
  const asText = bodyTextSchema.safeParse(body);
  let payload: unknown = body;
  if (asText.success) {
    try {
      payload = JSON.parse(asText.data);
    } catch {
      return undefined;
    }
  }
  const named = errorBodySchema.safeParse(payload);
  return named.success ? named.data.error_type : undefined;
}

/**
 * Whether a call failed because the account could not pay for it.
 *
 * Kilo's own gateway answers a paid request from an account with no credit with
 * 402 and says where to buy more. Another provider's 402 — or one passed through
 * from the account's own key — is its own billing, and the app cannot settle it,
 * so it keeps the generic copy.
 */
function paymentRequired(error: unknown, model: string | undefined): boolean {
  if (model === undefined || chatTargetKind(model) !== 'kilo') {
    return false;
  }
  for (const failure of [error, error instanceof ModelError ? error.cause : undefined]) {
    if (
      failure instanceof ModelError &&
      failure.reason === 'status' &&
      failure.status === PAYMENT_REQUIRED &&
      errorTypeOf(failure.cause) === CREDITS_ERROR_TYPE
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The copy a status alone can name, or nothing when it names none.
 *
 * The status class comes from the status code; the body is never read, because
 * it can echo the key that was refused. The credential and missing-model copy is
 * limited to a custom backend: that key and that model are the ones the person
 * entered in this app, so the copy tells them what to edit.
 */
function providerStatusKey(error: unknown, model: string | undefined): string | null {
  const custom = model !== undefined && chatTargetKind(model) === 'custom';
  // The routed model client reports a status failure as a ModelError cause.
  for (const failure of [error, error instanceof ModelError ? error.cause : undefined]) {
    if (failure instanceof ModelError && failure.reason === 'status') {
      const statusClass = classifyBackendHttpStatus(failure.status);
      if (
        statusClass !== null &&
        (custom || (statusClass !== 'unauthorized' && statusClass !== 'notFound'))
      ) {
        return PROVIDER_STATUS_KEYS[statusClass];
      }
    }
  }
  return null;
}

/**
 * Fixed UI copy only: provider failures may contain credentials or response bodies.
 *
 * `model` is the model whose call failed. It is what tells a bill the person can
 * settle in this app from one they can only settle elsewhere, and whose
 * credential a refusal names. A status class is derived from the status alone;
 * only the credential and missing-model copy is limited to a custom backend.
 */
export function backendFailureKey(error: unknown, model?: string): string {
  // The routed model client reports target and local failures as a ModelError cause.
  for (const failure of [error, error instanceof ModelError ? error.cause : undefined]) {
    if (failure instanceof BackendTargetError) {
      return TARGET_ERROR_KEYS[failure.problem];
    }
    if (failure instanceof LocalModelError) {
      return failure.key;
    }
  }
  if (paymentRequired(error, model)) {
    return CREDITS_FAILURE_KEY;
  }
  const statusKey = providerStatusKey(error, model);
  if (statusKey !== null) {
    return statusKey;
  }
  // A remote model fails with no connection, and an on-device one does not.
  // Saying so tells the person what to change instead of only that it failed.
  if (!onlineManager.isOnline()) {
    return 'modelChat.offlineFailure';
  }
  // The request or its stream broke underneath the answer. The device can
  // still read as online for a moment after the network goes, so the transport
  // itself is what names the connection here.
  return error instanceof ModelError && error.reason === 'transport'
    ? 'modelChat.connectionLost'
    : 'common.somethingWentWrong';
}

type BackendTarget = {
  readonly backendId: string;
  readonly revision: number;
  readonly modelId: string;
};

export type LocalProvider = 'apple' | 'android' | 'gguf';

type LocalTarget = {
  readonly provider: LocalProvider;
  /** `system` for the OS model providers, or the decoded GGUF file id. */
  readonly modelId: string;
};

export type ResolvedChatTarget =
  | { readonly kind: 'kilo'; readonly modelId: string }
  | {
      readonly kind: 'custom';
      readonly backend: StoredChatBackend;
      readonly model: BackendModel;
      readonly modelId: string;
    }
  | ({ readonly kind: 'local' } & LocalTarget);

/**
 * Who answers a target, read from its prefix alone. A target that no longer
 * resolves — its backend was deleted — still says who answered it.
 */
export function chatTargetKind(id: string): ResolvedChatTarget['kind'] {
  if (id.startsWith(LOCAL_PREFIX)) {
    return 'local';
  }
  return id.startsWith(PREFIX) ? 'custom' : 'kilo';
}

/** `local:apple`, `local:android`, or `local:gguf:<encodeURIComponent(fileId)>`. */
export function localTargetId(provider: 'apple' | 'android'): string;
export function localTargetId(provider: 'gguf', fileId: string): string;
export function localTargetId(provider: LocalProvider, fileId?: string): string {
  return provider === 'gguf'
    ? `${LOCAL_PREFIX}${GGUF_PREFIX}${encodeURIComponent(fileId ?? '')}`
    : `${LOCAL_PREFIX}${provider}`;
}

function decodedFileId(encoded: string): string | null {
  try {
    const fileId = decodeURIComponent(encoded);
    // One spelling per file, so one file is exactly one backend identity.
    return fileId !== '' && encodeURIComponent(fileId) === encoded ? fileId : null;
  } catch {
    return null;
  }
}

export function decodeLocalTarget(id: string): LocalTarget | null {
  if (!id.startsWith(LOCAL_PREFIX)) {
    return null;
  }
  const rest = id.slice(LOCAL_PREFIX.length);
  if (rest === 'apple' || rest === 'android') {
    return { provider: rest, modelId: SYSTEM_MODEL };
  }
  const fileId = rest.startsWith(GGUF_PREFIX)
    ? decodedFileId(rest.slice(GGUF_PREFIX.length))
    : null;
  if (fileId === null) {
    throw new BackendTargetError('invalidTarget');
  }
  return { provider: 'gguf', modelId: fileId };
}

/** The SDK persists this opaque identity in its existing model field. */
export function backendTargetId(backend: StoredChatBackend, modelId: string): string {
  return `${PREFIX}${encodeURIComponent(backend.id)}:${backend.revision}:${encodeURIComponent(modelId)}`;
}

export function decodeBackendTarget(id: string): BackendTarget | null {
  if (!id.startsWith(PREFIX)) {
    return null;
  }
  const pieces = id.slice(PREFIX.length).split(':');
  const [backendId, revision, modelId] = pieces;
  if (
    pieces.length !== 3 ||
    backendId === undefined ||
    modelId === undefined ||
    revision === undefined ||
    !/^[1-9]\d*$/u.test(revision)
  ) {
    throw new BackendTargetError('invalidTarget');
  }
  try {
    const target = {
      backendId: decodeURIComponent(backendId),
      revision: Number(revision),
      modelId: decodeURIComponent(modelId),
    };
    if (
      target.backendId === '' ||
      target.modelId === '' ||
      !Number.isSafeInteger(target.revision)
    ) {
      throw new Error('Invalid target');
    }
    return target;
  } catch {
    throw new BackendTargetError('invalidTarget');
  }
}

const backendIndexes = new WeakMap<
  readonly StoredChatBackend[],
  ReadonlyMap<string, StoredChatBackend>
>();
const modelIndexes = new WeakMap<readonly BackendModel[], ReadonlyMap<string, BackendModel>>();

/** Indexes are keyed by immutable snapshot arrays, so edits get a fresh index. */
function getBackendIndex(
  backends: readonly StoredChatBackend[]
): ReadonlyMap<string, StoredChatBackend> {
  let index = backendIndexes.get(backends);
  if (index === undefined) {
    const built = new Map<string, StoredChatBackend>();
    for (const backend of backends) {
      if (!built.has(backend.id)) {
        built.set(backend.id, backend);
      }
    }
    index = built;
    backendIndexes.set(backends, index);
  }
  return index;
}

function getModelIndex(models: readonly BackendModel[]): ReadonlyMap<string, BackendModel> {
  let index = modelIndexes.get(models);
  if (index === undefined) {
    const built = new Map<string, BackendModel>();
    for (const model of models) {
      if (!built.has(model.id)) {
        built.set(model.id, model);
      }
    }
    index = built;
    modelIndexes.set(models, index);
  }
  return index;
}

export function resolveChatTarget(
  id: string,
  backends: readonly StoredChatBackend[]
): ResolvedChatTarget {
  const local = decodeLocalTarget(id);
  if (local !== null) {
    return { kind: 'local', ...local };
  }
  const target = decodeBackendTarget(id);
  if (target === null) {
    return { kind: 'kilo', modelId: id };
  }
  const backend = getBackendIndex(backends).get(target.backendId);
  if (backend === undefined) {
    throw new BackendTargetError('deletedBackend');
  }
  if (backend.revision !== target.revision) {
    throw new BackendTargetError('staleBackend');
  }
  const model = getModelIndex(backend.models).get(target.modelId);
  if (model === undefined) {
    throw new BackendTargetError('missingModel');
  }
  return { kind: 'custom', backend, model, modelId: model.id };
}
