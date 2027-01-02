import { z } from 'zod';
import type { AccountCredential } from './account-credential';
import { createExtensionTrpcClient } from './extension-trpc-client';

export type ModelPreferencesErrorKind = 'retryable' | 'terminal';

export class ModelPreferencesError extends Error {
  readonly status: number | null;
  readonly trpcCode: string | null;

  constructor(
    message: string,
    {
      cause,
      status,
      trpcCode,
    }: {
      readonly cause?: unknown;
      readonly status: number | null;
      readonly trpcCode: string | null;
    }
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ModelPreferencesError';
    this.status = status;
    this.trpcCode = trpcCode;
  }
}

interface ModelPreferencesBaseOptions {
  readonly credential: AccountCredential;
  readonly signal?: AbortSignal;
}

interface ModelPreferencesClientOptions extends ModelPreferencesBaseOptions {
  readonly organizationId?: string | undefined;
}

interface ModelFavoriteMutationOptions extends ModelPreferencesBaseOptions {
  readonly model: string;
}

export interface ModelPreferencesLastSelected {
  readonly model: string;
  readonly variant?: string | undefined;
}

/* eslint-disable promise/prefer-await-to-then, unicorn/prefer-top-level-await -- Zod .catch() is schema parsing, not a Promise chain. */
const lastSelectedSchema = z
  .object({ model: z.string(), variant: z.string().optional() })
  .nullable()
  .default(null)
  .catch(null);

/*
 * Error envelopes are extracted field by field so one malformed sibling (for example a null
 * `data` or a non-numeric `httpStatus`) cannot discard a valid HTTP status or tRPC code.
 */
const errorNumberSchema = z.number().nullish().catch(null);
const errorCodeSchema = z.string().nullish().catch(null);

const errorDataSchema = z
  .object({
    code: errorCodeSchema,
    httpStatus: errorNumberSchema,
  })
  .nullish()
  .catch(null);

const errorStatusSchema = z
  .object({
    response: z.object({ status: errorNumberSchema }).nullish().catch(null),
    status: errorNumberSchema,
  })
  .nullish()
  .catch(null);

const errorShapeSchema = z.object({ data: errorDataSchema }).nullish().catch(null);

const emptyErrorEnvelope = {
  data: null,
  meta: null,
  response: null,
  shape: null,
};

const errorEnvelopeSchema = z
  .object({
    data: errorDataSchema,
    meta: errorStatusSchema,
    response: errorStatusSchema,
    shape: errorShapeSchema,
  })
  .catch(emptyErrorEnvelope);
/* eslint-enable promise/prefer-await-to-then, unicorn/prefer-top-level-await */

const favoritesDataSchema = z.object({
  favorites: z.array(z.string()),
  lastSelected: lastSelectedSchema,
});

const mutationDataSchema = z.object({
  success: z.literal(true),
});

const readErrorStatus = (error: unknown): number | null => {
  const { data, meta, response, shape } = errorEnvelopeSchema.parse(error);
  return (
    meta?.response?.status ??
    response?.status ??
    data?.httpStatus ??
    shape?.data?.httpStatus ??
    null
  );
};

const readTrpcCode = (error: unknown): string | null => {
  const { data, shape } = errorEnvelopeSchema.parse(error);
  return data?.code ?? shape?.data?.code ?? null;
};

const toModelPreferencesError = (error: unknown): ModelPreferencesError => {
  if (error instanceof ModelPreferencesError) {
    return error;
  }
  return new ModelPreferencesError(
    error instanceof Error ? error.message : 'Model preferences request failed',
    {
      cause: error,
      status: readErrorStatus(error),
      trpcCode: readTrpcCode(error),
    }
  );
};

const getQueryInput = (
  organizationId: string | undefined
): { readonly organizationId: string } | undefined =>
  organizationId === undefined || organizationId === '' ? undefined : { organizationId };

const requestOptions = (
  signal: AbortSignal | undefined
): { readonly signal: AbortSignal } | undefined => (signal === undefined ? undefined : { signal });

const malformedResponseError = (): ModelPreferencesError =>
  new ModelPreferencesError('Model preferences response envelope was malformed', {
    status: null,
    trpcCode: null,
  });

export const classifyModelPreferencesError = (error: unknown): ModelPreferencesErrorKind => {
  if (!(error instanceof ModelPreferencesError)) {
    return 'retryable';
  }

  if (error.status === 401 || error.status === 403) {
    return 'terminal';
  }

  if (error.trpcCode === 'UNAUTHORIZED' || error.trpcCode === 'FORBIDDEN') {
    return 'terminal';
  }

  return 'retryable';
};

export const fetchModelPreferences = async ({
  credential,
  organizationId,
  signal,
}: ModelPreferencesClientOptions): Promise<{
  favorites: string[];
  lastSelected: ModelPreferencesLastSelected | null;
}> => {
  const client = createExtensionTrpcClient({
    apiBaseUrl: credential.apiBaseUrl,
    credential,
  });

  try {
    const data = await client.modelPreferences.get.query(
      getQueryInput(organizationId),
      requestOptions(signal)
    );
    const parsed = favoritesDataSchema.safeParse(data);
    if (!parsed.success) {
      throw malformedResponseError();
    }
    return { favorites: parsed.data.favorites, lastSelected: parsed.data.lastSelected };
  } catch (error) {
    throw toModelPreferencesError(error);
  }
};

/*
 * Favorites are stored per user, so add and remove are unscoped on purpose:
 * neither mutation takes the organization selector the read accepts.
 */
export const addModelFavorite = async ({
  credential,
  model,
  signal,
}: ModelFavoriteMutationOptions): Promise<void> => {
  const client = createExtensionTrpcClient({
    apiBaseUrl: credential.apiBaseUrl,
    credential,
  });

  try {
    const data = await client.modelPreferences.addFavorite.mutate(
      { model },
      requestOptions(signal)
    );
    if (!mutationDataSchema.safeParse(data).success) {
      throw malformedResponseError();
    }
  } catch (error) {
    throw toModelPreferencesError(error);
  }
};

export const removeModelFavorite = async ({
  credential,
  model,
  signal,
}: ModelFavoriteMutationOptions): Promise<void> => {
  const client = createExtensionTrpcClient({
    apiBaseUrl: credential.apiBaseUrl,
    credential,
  });

  try {
    const data = await client.modelPreferences.removeFavorite.mutate(
      { model },
      requestOptions(signal)
    );
    if (!mutationDataSchema.safeParse(data).success) {
      throw malformedResponseError();
    }
  } catch (error) {
    throw toModelPreferencesError(error);
  }
};
