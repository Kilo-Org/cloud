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
/* eslint-enable promise/prefer-await-to-then, unicorn/prefer-top-level-await */

const favoritesDataSchema = z.object({
  favorites: z.array(z.string()),
  lastSelected: lastSelectedSchema,
});

const mutationDataSchema = z.object({
  success: z.literal(true),
});

const errorDataSchema = z.object({
  code: z.string().optional(),
  httpStatus: z.number().optional(),
});

const trpcFailureSchema = z.object({
  data: errorDataSchema.nullish(),
  message: z.string().optional(),
  meta: z
    .object({
      response: z.object({ status: z.number().optional() }).nullish(),
    })
    .nullish(),
  shape: z.object({ data: errorDataSchema.nullish() }).nullish(),
});

const getQueryInput = (
  organizationId: string | undefined
): { organizationId: string } | undefined =>
  organizationId === undefined || organizationId === '' ? undefined : { organizationId };

const malformedResponseError = (): ModelPreferencesError =>
  new ModelPreferencesError('Model preferences response envelope was malformed', {
    status: null,
    trpcCode: null,
  });

const getRequestOptions = (signal: AbortSignal | undefined): { signal: AbortSignal } | undefined =>
  signal === undefined ? undefined : { signal };

const toModelPreferencesError = (error: unknown): ModelPreferencesError => {
  if (error instanceof ModelPreferencesError) {
    return error;
  }

  const parsed = trpcFailureSchema.safeParse(error);
  const direct = parsed.success ? parsed.data.data : undefined;
  const nested = parsed.success ? parsed.data.shape?.data : undefined;
  const responseStatus = parsed.success ? parsed.data.meta?.response?.status : undefined;
  const message =
    parsed.success && parsed.data.message !== undefined
      ? parsed.data.message
      : 'Model preferences request failed';

  return new ModelPreferencesError(message, {
    cause: error,
    status: direct?.httpStatus ?? nested?.httpStatus ?? responseStatus ?? null,
    trpcCode: direct?.code ?? nested?.code ?? null,
  });
};

const runModelPreferencesRequest = async <Data>(request: () => Promise<Data>): Promise<Data> => {
  try {
    return await request();
  } catch (error) {
    throw toModelPreferencesError(error);
  }
};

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
  const client = createExtensionTrpcClient({ apiBaseUrl: credential.apiBaseUrl, credential });
  const data = await runModelPreferencesRequest(() =>
    client.modelPreferences.get.query(getQueryInput(organizationId), getRequestOptions(signal))
  );
  const parsed = favoritesDataSchema.safeParse(data);

  if (!parsed.success) {
    throw malformedResponseError();
  }

  return { favorites: parsed.data.favorites, lastSelected: parsed.data.lastSelected };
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
  const client = createExtensionTrpcClient({ apiBaseUrl: credential.apiBaseUrl, credential });
  const data = await runModelPreferencesRequest(() =>
    client.modelPreferences.addFavorite.mutate({ model }, getRequestOptions(signal))
  );

  if (!mutationDataSchema.safeParse(data).success) {
    throw malformedResponseError();
  }
};

export const removeModelFavorite = async ({
  credential,
  model,
  signal,
}: ModelFavoriteMutationOptions): Promise<void> => {
  const client = createExtensionTrpcClient({ apiBaseUrl: credential.apiBaseUrl, credential });
  const data = await runModelPreferencesRequest(() =>
    client.modelPreferences.removeFavorite.mutate({ model }, getRequestOptions(signal))
  );

  if (!mutationDataSchema.safeParse(data).success) {
    throw malformedResponseError();
  }
};
