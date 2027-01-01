import { readTrpcErrorEnvelopeData } from '@kilocode/app-shared/control-plane';
import { z } from 'zod';
import type { AccountCredential } from './account-credential';
import { createExtensionTrpcClient } from './extension-trpc-client';
import type { ExtensionTrpcClient } from './extension-trpc-client';
import type { FetchLike } from './kilo-api-url';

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
  readonly fetch?: FetchLike;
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

const getQueryInput = (
  organizationId: string | undefined
): { readonly organizationId: string } | undefined =>
  organizationId === undefined || organizationId === '' ? undefined : { organizationId };

const toModelPreferencesError = (
  error: unknown,
  responseStatus: number | null
): ModelPreferencesError => {
  const data = readTrpcErrorEnvelopeData(error);
  const status = responseStatus ?? data?.httpStatus ?? null;
  const trpcCode = data?.code ?? null;
  const message =
    error instanceof Error && error.message !== ''
      ? error.message
      : 'Model preferences request failed';
  return new ModelPreferencesError(message, { cause: error, status, trpcCode });
};

const runModelPreferencesRequest = async <Data>({
  credential,
  fetch,
  run,
}: {
  readonly credential: AccountCredential;
  readonly fetch?: FetchLike;
  readonly run: (client: ExtensionTrpcClient) => Promise<Data>;
}): Promise<Data> => {
  let responseStatus: number | null = null;
  const fetchImpl: FetchLike = fetch ?? ((input, init) => globalThis.fetch(input, init));
  const client = createExtensionTrpcClient({
    apiBaseUrl: credential.apiBaseUrl,
    credential,
    fetch: async (input, init) => {
      try {
        const response = await fetchImpl(input, init);
        responseStatus = response.status;
        return response;
      } catch (error) {
        responseStatus = null;
        throw error;
      }
    },
  });

  try {
    return await run(client);
  } catch (error) {
    throw toModelPreferencesError(error, responseStatus);
  }
};

const parseFavoritesData = (
  data: unknown
): {
  favorites: string[];
  lastSelected: ModelPreferencesLastSelected | null;
} => {
  const parsed = favoritesDataSchema.safeParse(data);
  if (!parsed.success) {
    throw new ModelPreferencesError('Model preferences response envelope was malformed', {
      cause: parsed.error,
      status: null,
      trpcCode: null,
    });
  }
  return {
    favorites: parsed.data.favorites,
    lastSelected: parsed.data.lastSelected,
  };
};

const parseMutationData = (data: unknown): void => {
  const parsed = mutationDataSchema.safeParse(data);
  if (!parsed.success) {
    throw new ModelPreferencesError('Model preferences response envelope was malformed', {
      cause: parsed.error,
      status: null,
      trpcCode: null,
    });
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
  fetch,
  organizationId,
  signal,
}: ModelPreferencesClientOptions): Promise<{
  favorites: string[];
  lastSelected: ModelPreferencesLastSelected | null;
}> => {
  const input = getQueryInput(organizationId);
  const data = await runModelPreferencesRequest({
    credential,
    ...(fetch === undefined ? {} : { fetch }),
    run: client =>
      signal === undefined
        ? client.modelPreferences.get.query(input)
        : client.modelPreferences.get.query(input, { signal }),
  });

  return parseFavoritesData(data);
};

/*
 * Favorites are stored per user, so add and remove are unscoped on purpose:
 * neither mutation takes the organization selector the read accepts.
 */
export const addModelFavorite = async ({
  credential,
  fetch,
  model,
  signal,
}: ModelFavoriteMutationOptions): Promise<void> => {
  const data = await runModelPreferencesRequest({
    credential,
    ...(fetch === undefined ? {} : { fetch }),
    run: client =>
      signal === undefined
        ? client.modelPreferences.addFavorite.mutate({ model })
        : client.modelPreferences.addFavorite.mutate({ model }, { signal }),
  });

  parseMutationData(data);
};

export const removeModelFavorite = async ({
  credential,
  fetch,
  model,
  signal,
}: ModelFavoriteMutationOptions): Promise<void> => {
  const data = await runModelPreferencesRequest({
    credential,
    ...(fetch === undefined ? {} : { fetch }),
    run: client =>
      signal === undefined
        ? client.modelPreferences.removeFavorite.mutate({ model })
        : client.modelPreferences.removeFavorite.mutate({ model }, { signal }),
  });

  parseMutationData(data);
};
