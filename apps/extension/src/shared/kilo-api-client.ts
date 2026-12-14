import { getModelVariantKeys } from '@kilocode/app-shared/model-variants';
import { z } from 'zod';
import type { FetchLike } from './kilo-api-url';
import { modelNameWithRetirement } from './retirement-note';
export {
  fetchKiloGatewayChatCompletionStream,
  KiloGatewayHttpError,
  KiloGatewayStreamStalledError,
  parseKiloGatewayChatCompletionStream,
} from './kilo-gateway-chat-stream-client';
export type {
  KiloGatewayChatCompletion,
  KiloGatewayChatMessage,
  KiloGatewayChatToolCall,
  KiloGatewayToolCallRequest,
  KiloGatewayToolDefinition,
  KiloGatewayToolName,
} from './kilo-gateway-chat-client';

export interface KiloGatewayModelOption {
  readonly contextLength?: number;
  readonly hasUserByokAvailable?: boolean;
  readonly id: string;
  readonly isFree?: boolean;
  readonly isPreferred: boolean;
  readonly mayTrainOnYourPrompts?: boolean;
  /** The catalog name with the English retirement note already composed in. */
  readonly name: string;
  readonly supportsImages?: boolean;
  readonly variants: string[];
}

export interface KiloOrganizationOption {
  readonly id: string;
  readonly name: string;
}

interface FetchKiloGatewayModelsOptions {
  readonly apiBaseUrl: string;
  readonly fetch: FetchLike;
  readonly organizationId?: string | undefined;
  readonly signal?: AbortSignal;
  readonly token: string;
}

interface FetchKiloOrganizationsOptions {
  readonly apiBaseUrl: string;
  readonly fetch: FetchLike;
  readonly signal?: AbortSignal;
  readonly token: string;
}

interface ParsedGatewayModelOption {
  contextLength?: number;
  hasUserByokAvailable?: boolean;
  id: string;
  isFree?: boolean;
  isPreferred: boolean;
  mayTrainOnYourPrompts?: boolean;
  name: string;
  preferredIndex?: number;
  retires_on?: string;
  supportsImages?: boolean;
  variants: string[];
}

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '');
const nonEmptyStringSchema = z.string().min(1);
const optionalStringSchema = z.string();
const reasoningOptionsSchema = z.array(z.unknown());
/** Bad catalog data in these fields must never break parsing: anything that does not match is `null`. */
const lenientStringSchema = z
  .unknown()
  .optional()
  .transform(value => {
    const parsed = optionalStringSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  });
const lenientArraySchema = z
  .unknown()
  .optional()
  .transform(value => {
    const parsed = reasoningOptionsSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  });
const modelSchema = z.object({
  architecture: z
    .object({
      input_modalities: z.array(z.string()).optional(),
    })
    .optional(),
  context_length: z.number().nullable().optional(),
  hasUserByokAvailable: z.boolean().optional(),
  id: nonEmptyStringSchema,
  isFree: z.boolean().optional(),
  mayTrainOnYourPrompts: z.boolean().optional(),
  name: nonEmptyStringSchema,
  opencode: z
    .object({
      ai_sdk_provider: lenientStringSchema,
      reasoning_options: lenientArraySchema,
      variants: z.record(z.string(), z.unknown()).nullable().default(null),
    })
    .optional(),
  preferredIndex: z.number().optional(),
  /** The date this catalog entry retires, when the picker must show the English note. */
  retires_on: z.string().optional(),
});
const gatewayModelsResponseSchema = z.object({
  data: z.array(z.unknown()),
});
const organizationSchema = z.object({
  id: nonEmptyStringSchema,
  name: nonEmptyStringSchema,
});
const organizationsResponseSchema = z.object({
  organizations: z.array(z.unknown()),
});

const formatShortModelName = (name: string): string => {
  const colonIndex = name.indexOf(': ');
  return colonIndex === -1 ? name : name.slice(colonIndex + 2);
};

const organizationHeaderName = 'x-kilocode-organizationid';

const withOrganizationHeader = (
  headers: Record<string, string>,
  organizationId: string | undefined
): Record<string, string> =>
  organizationId === undefined || organizationId === ''
    ? headers
    : { ...headers, [organizationHeaderName]: organizationId };

const compareModelOptions = (
  left: ParsedGatewayModelOption,
  right: ParsedGatewayModelOption
): number => {
  const leftIsPreferred = left.preferredIndex !== undefined;
  const rightIsPreferred = right.preferredIndex !== undefined;

  if (leftIsPreferred && rightIsPreferred) {
    return (left.preferredIndex ?? 0) - (right.preferredIndex ?? 0);
  }

  if (leftIsPreferred) {
    return -1;
  }

  if (rightIsPreferred) {
    return 1;
  }

  return left.name.localeCompare(right.name);
};

const toGatewayModelOption = (model: ParsedGatewayModelOption): KiloGatewayModelOption => ({
  id: model.id,
  isPreferred: model.isPreferred,
  name: modelNameWithRetirement(model),
  variants: model.variants,
  ...(model.contextLength === undefined ? {} : { contextLength: model.contextLength }),
  ...(model.hasUserByokAvailable === undefined
    ? {}
    : { hasUserByokAvailable: model.hasUserByokAvailable }),
  ...(model.isFree === undefined ? {} : { isFree: model.isFree }),
  ...(model.mayTrainOnYourPrompts === undefined
    ? {}
    : { mayTrainOnYourPrompts: model.mayTrainOnYourPrompts }),
  ...(model.supportsImages === undefined ? {} : { supportsImages: model.supportsImages }),
});

export const parseKiloGatewayModelsResponse = (value: unknown): KiloGatewayModelOption[] => {
  const parsed = gatewayModelsResponseSchema.safeParse(value);

  if (!parsed.success) {
    throw new TypeError('Gateway models response did not include a model list.');
  }

  return parsed.data.data
    .flatMap(candidate => {
      const model = modelSchema.safeParse(candidate);

      if (!model.success) {
        return [];
      }

      const option: ParsedGatewayModelOption = {
        id: model.data.id,
        isPreferred: model.data.preferredIndex !== undefined,
        name: formatShortModelName(model.data.name),
        variants: getModelVariantKeys(model.data.opencode, model.data.id),
        ...(model.data.retires_on === undefined ? {} : { retires_on: model.data.retires_on }),
        ...(model.data.context_length !== undefined &&
        model.data.context_length !== null &&
        model.data.context_length > 0
          ? { contextLength: model.data.context_length }
          : {}),
        ...(model.data.hasUserByokAvailable === undefined
          ? {}
          : { hasUserByokAvailable: model.data.hasUserByokAvailable }),
        ...(model.data.isFree === undefined ? {} : { isFree: model.data.isFree }),
        ...(model.data.mayTrainOnYourPrompts === undefined
          ? {}
          : { mayTrainOnYourPrompts: model.data.mayTrainOnYourPrompts }),
        ...(model.data.preferredIndex === undefined
          ? {}
          : { preferredIndex: model.data.preferredIndex }),
        ...(model.data.architecture?.input_modalities?.includes('image') === true
          ? { supportsImages: true }
          : {}),
      };

      return [option];
    })
    .toSorted(compareModelOptions)
    .map(model => toGatewayModelOption(model));
};

export const parseKiloOrganizationsResponse = (value: unknown): KiloOrganizationOption[] => {
  const parsed = organizationsResponseSchema.safeParse(value);

  if (!parsed.success) {
    throw new TypeError('Organizations response did not include a list.');
  }

  return parsed.data.organizations.flatMap(candidate => {
    const organization = organizationSchema.safeParse(candidate);

    return organization.success ? [organization.data] : [];
  });
};

export const fetchKiloGatewayModels = async ({
  apiBaseUrl,
  fetch,
  organizationId,
  signal,
  token,
}: FetchKiloGatewayModelsOptions): Promise<KiloGatewayModelOption[]> => {
  const response = await fetch(`${trimTrailingSlash(apiBaseUrl)}/api/gateway/models`, {
    headers: withOrganizationHeader(
      {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      organizationId
    ),
    ...(signal === undefined ? {} : { signal }),
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch gateway models: ${response.status}`);
  }

  const data: unknown = await response.json();
  return parseKiloGatewayModelsResponse(data);
};

export const fetchKiloOrganizations = async ({
  apiBaseUrl,
  fetch,
  signal,
  token,
}: FetchKiloOrganizationsOptions): Promise<KiloOrganizationOption[]> => {
  const response = await fetch(`${trimTrailingSlash(apiBaseUrl)}/api/organizations`, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
    ...(signal === undefined ? {} : { signal }),
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch organizations: ${response.status}`);
  }

  const data: unknown = await response.json();
  return parseKiloOrganizationsResponse(data);
};

export const thinkingEffortLabel = (variant: string): string => {
  switch (variant) {
    case 'medium': {
      return 'Med';
    }
    case 'minimal': {
      return 'Min';
    }
    case 'xhigh': {
      return 'XHigh';
    }
    default: {
      return variant.charAt(0).toUpperCase() + variant.slice(1);
    }
  }
};
