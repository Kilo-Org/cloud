import { sql, type SQL } from 'drizzle-orm';
import * as z from 'zod';
import {
  EndpointInferenceRegionSchema,
  EndpointPricingSchema,
  EndpointSchema,
  EndpointsSchema,
  ModelArchitectureSchema,
  ModelSchema,
  VercelModelSchema,
  type Endpoint,
  type GatewayModel,
} from '@kilocode/db/schema-types';
import {
  assertMinimumCount,
  type MetadataDb,
  type MetadataSource,
} from '@kilocode/web-shared/lib/ai-gateway/metadata-cache';
import { ATTRIBUTION_HEADERS } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/attribution-headers';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import { resolveProviderApiKey } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/gateway-provider';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';

export type GatewayModelWithEndpoints = GatewayModel & { endpoints: Endpoint[] };

export type GatewayModelMap = Record<string, GatewayModelWithEndpoints>;

export const LATEST_ALIAS_PREFIX = '~';

export function isLatestAliasId(modelId: string): boolean {
  return modelId.startsWith(LATEST_ALIAS_PREFIX);
}

/** The model a `~` latest alias resolves to, or `undefined` for a non-alias or unresolvable id. */
export function getOpenRouterAliasTarget(
  models: GatewayModelMap,
  modelId: string
): string | undefined {
  return isLatestAliasId(modelId) ? models[modelId]?.alias_target?.slug : undefined;
}

export const NO_ENDPOINTS_RESOURCE = 'no-endpoints-resource';
const NO_ENDPOINTS_RESOURCE_RESPONSE = { status: 404 } as const;
const NoEndpointsResourceSchema = z.strictObject({
  status: z.literal(NO_ENDPOINTS_RESOURCE_RESPONSE.status),
});

export type GatewayModelList = { data: GatewayModel[] };

/** A gateway's model list source. Reading it back from the cache keeps only `modelKeys`. */
export type GatewayModelsSource = MetadataSource<GatewayModelList> & {
  modelKeys: readonly string[];
};
export type GatewayModelEndpoints = Endpoint[] | typeof NO_ENDPOINTS_RESOURCE;

const MINIMUM_LISTED_MODEL_COUNT = 100;
const MINIMUM_SERVABLE_MODEL_COUNT = 100;
const LOGGED_MODEL_ID_LIMIT = 20;

async function gatewayHeaders(gateway: Provider) {
  return {
    ...ATTRIBUTION_HEADERS,
    authorization: await resolveProviderApiKey(gateway.apiKey, 'bearer'),
  };
}

export function gatewayModelsSource(
  gateway: Provider,
  modelsPath: string,
  modelSchema: typeof ModelSchema | typeof VercelModelSchema = ModelSchema
): GatewayModelsSource {
  const url = `${gateway.apiUrl}${modelsPath}`;
  const listSchema = z.object({ data: z.array(modelSchema) });
  return {
    url,
    headers: () => gatewayHeaders(gateway),
    modelKeys: modelSchema.keyof().options,
    parse: raw => {
      const models: GatewayModelList = listSchema.parse(raw);
      assertMinimumCount(url, models.data.length, MINIMUM_LISTED_MODEL_COUNT);
      return models;
    },
  };
}

// The default OpenRouter list only has text-output models; System One models output decisions.
export const openRouterGatewayModelsSource = gatewayModelsSource(
  OPENROUTER,
  '/models?output_modalities=all'
);
// Vercel's list also describes each model, which Kilo needs to list models only Vercel serves.
export const vercelGatewayModelsSource = gatewayModelsSource(
  VERCEL_AI_GATEWAY,
  '/models',
  VercelModelSchema
);

function gatewayModelEndpointsUrlPrefix(gateway: Provider) {
  return `${gateway.apiUrl}/models/`;
}

const GATEWAY_MODEL_ENDPOINTS_URL_SUFFIX = '/endpoints';

/**
 * The endpoints URL of one model. A string id returns the URL the live fetch reads; a SQL id
 * expression returns the same URL as SQL, for the stored-row join.
 */
function gatewayModelEndpointsUrlFor(gateway: Provider, id: string): string;
function gatewayModelEndpointsUrlFor(gateway: Provider, id: SQL): SQL;
function gatewayModelEndpointsUrlFor(gateway: Provider, id: string | SQL): string | SQL {
  const prefix = gatewayModelEndpointsUrlPrefix(gateway);
  return typeof id === 'string'
    ? `${prefix}${id}${GATEWAY_MODEL_ENDPOINTS_URL_SUFFIX}`
    : sql`${prefix} || ${id} || ${GATEWAY_MODEL_ENDPOINTS_URL_SUFFIX}`;
}

export function gatewayModelEndpointsUrl(gateway: Provider, modelId: string) {
  return gatewayModelEndpointsUrlFor(gateway, modelId);
}

function parseGatewayModelEndpoints(raw: unknown): GatewayModelEndpoints {
  return NoEndpointsResourceSchema.safeParse(raw).success
    ? NO_ENDPOINTS_RESOURCE
    : EndpointsSchema.parse(raw).data.endpoints;
}

export function gatewayModelEndpointsSource(
  gateway: Provider,
  modelId: string
): MetadataSource<GatewayModelEndpoints> {
  return {
    url: gatewayModelEndpointsUrl(gateway, modelId),
    headers: () => gatewayHeaders(gateway),
    // Gateways list some models (e.g. Vercel's `*-batch` variants) that have no endpoints resource.
    // Storing the 404 as a row keeps sync-providers from fetching those models live on every run.
    rawWhenNotFound: NO_ENDPOINTS_RESOURCE_RESPONSE satisfies z.infer<
      typeof NoEndpointsResourceSchema
    >,
    parse: parseGatewayModelEndpoints,
  };
}

/**
 * Keeps only `keys` of a jsonb object, so the query returns about as much data as the parsed models
 * hold rather than the raw upstream bodies. Absent keys stay absent, null values stay null, and
 * non-object values pass through unchanged, so the schemas see what they would in the raw body.
 * `nested` picks keys of object members, and `nestedArrays` of each element of array members.
 */
function pickJsonbKeys(
  value: SQL,
  keys: readonly string[],
  nested: Partial<Record<string, readonly string[]>> = {},
  nestedArrays: Partial<Record<string, readonly string[]>> = {}
): SQL {
  const object = sql`(${value})`;
  const otherKeys = sql`(
    SELECT coalesce(array_agg(key), '{}'::text[]) FROM jsonb_object_keys(${object}) AS key
    WHERE key NOT IN ${keys}
  )`;
  const nestedPicks = Object.entries(nested).map(([key, nestedKeys = []]) => {
    const member = sql`${object}->${key}::text`;
    return sql` || CASE WHEN ${object} ? ${key}::text
      THEN jsonb_build_object(${key}::text, ${pickJsonbKeys(member, nestedKeys)})
      ELSE '{}'::jsonb END`;
  });
  const nestedArrayPicks = Object.entries(nestedArrays).map(([key, elementKeys = []]) => {
    const member = sql`${object}->${key}::text`;
    return sql` || CASE WHEN jsonb_typeof(${member}) = 'array'
      THEN jsonb_build_object(${key}::text, (
        SELECT coalesce(jsonb_agg(
          ${pickJsonbKeys(sql`elements.element`, elementKeys)} ORDER BY elements.ordinality
        ), '[]'::jsonb)
        FROM jsonb_array_elements(${member}) WITH ORDINALITY AS elements(element, ordinality)
      ))
      ELSE '{}'::jsonb END`;
  });
  return sql`CASE WHEN jsonb_typeof(${object}) = 'object'
    THEN (${object} - ${otherKeys})${sql.join([...nestedPicks, ...nestedArrayPicks], sql``)}
    ELSE ${object} END`;
}

function jsonbArrayOrEmpty(value: SQL) {
  return sql`CASE WHEN jsonb_typeof(${value}) = 'array' THEN ${value} ELSE '[]'::jsonb END`;
}

/** `endpoints` is undefined when the model's endpoints row is missing or unusable. */
export type ListedGatewayModel = {
  model: GatewayModel;
  endpoints: GatewayModelEndpoints | undefined;
};

export function formatModelIds(modelIds: readonly string[]) {
  const listed = modelIds.slice(0, LOGGED_MODEL_ID_LIMIT).join(', ');
  return modelIds.length > LOGGED_MODEL_ID_LIMIT
    ? `${listed} and ${modelIds.length - LOGGED_MODEL_ID_LIMIT} more`
    : listed;
}

/** The jsonb key one model's stored endpoints are projected under. */
const STORED_ENDPOINTS_KEY = 'endpoints';
const StoredEndpointsSchema = z.strictObject({
  [STORED_ENDPOINTS_KEY]: z.array(EndpointSchema),
});

function parseStoredGatewayModelEndpoints(raw: unknown): GatewayModelEndpoints | undefined {
  if (raw === null) return undefined;
  if (NoEndpointsResourceSchema.safeParse(raw).success) return NO_ENDPOINTS_RESOURCE;
  const stored = StoredEndpointsSchema.safeParse(raw);
  return stored.success ? stored.data[STORED_ENDPOINTS_KEY] : undefined;
}

/**
 * The unparsed rows behind {@link readStoredGatewayModels}, for a caller with stricter schemas.
 * `models` is the list projected to `source.modelKeys`. `endpoints[i]` belongs to the `i`th listed
 * model: `{ endpoints: [...] }`, the stored `{ status: 404 }`, any other stored value as is, or
 * null when the model has no endpoints row. Returns null when the list is not stored.
 */
export async function readStoredGatewayModelRows(
  gateway: Provider,
  source: GatewayModelsSource,
  fromDb: MetadataDb
): Promise<{ models: unknown; endpoints: unknown[] } | null> {
  const item = sql`items.item`;
  const endpointsData = sql`endpoints_row.data`;
  const endpointsList = sql`${endpointsData}->'data'->'endpoints'`;
  // Both aggregates run over the same rows in the same order, so `endpoints[i]` belongs to the
  // `i`th listed model, and JSON null stands for a missing endpoints row.
  const result = await fromDb.execute<{ models: unknown; endpoints: unknown[] }>(sql`
    SELECT
      CASE WHEN jsonb_typeof(list.data->'data') = 'array'
        THEN jsonb_build_object('data', coalesce(projected.models, '[]'::jsonb))
        ELSE list.data
      END AS models,
      coalesce(projected.endpoints, '[]'::jsonb) AS endpoints
    FROM ai_gateway_metadata_cache AS list
    CROSS JOIN LATERAL (
      SELECT
        jsonb_agg(
          ${pickJsonbKeys(item, source.modelKeys, {
            architecture: ModelArchitectureSchema.keyof().options,
          })}
          ORDER BY items.ordinality
        ) AS models,
        jsonb_agg(
          CASE WHEN jsonb_typeof(${endpointsList}) = 'array'
            THEN jsonb_build_object(${STORED_ENDPOINTS_KEY}::text, (
              SELECT coalesce(jsonb_agg(
                ${pickJsonbKeys(
                  sql`endpoints.endpoint`,
                  EndpointSchema.keyof().options,
                  { pricing: EndpointPricingSchema.keyof().options },
                  { inference_regions: EndpointInferenceRegionSchema.keyof().options }
                )}
                ORDER BY endpoints.ordinality
              ), '[]'::jsonb)
              FROM jsonb_array_elements(${endpointsList}) WITH ORDINALITY AS endpoints(endpoint, ordinality)
            ))
            ELSE coalesce(${endpointsData}, 'null'::jsonb)
          END
          ORDER BY items.ordinality
        ) AS endpoints
      FROM jsonb_array_elements(${jsonbArrayOrEmpty(sql`list.data->'data'`)})
        WITH ORDINALITY AS items(item, ordinality)
      LEFT JOIN ai_gateway_metadata_cache AS endpoints_row
        ON endpoints_row.url = ${gatewayModelEndpointsUrlFor(gateway, sql`(${item}->>'id')`)}
    ) AS projected
    WHERE list.url = ${source.url}
  `);
  return result.rows[0] ?? null;
}

/**
 * Reads a stored gateway model list and the stored endpoints of every listed model in one query,
 * in list order. Returns null when the list is not stored. Throws when the query fails or the list
 * fails `source.parse`, including its truncation check, so a cached caller keeps its last good
 * value.
 */
export async function readStoredGatewayModels(
  gateway: Provider,
  source: GatewayModelsSource,
  fromDb: MetadataDb
): Promise<ListedGatewayModel[] | null> {
  const row = await readStoredGatewayModelRows(gateway, source, fromDb);
  if (!row) return null;
  return source.parse(row.models).data.map((model, index) => ({
    model,
    endpoints: parseStoredGatewayModelEndpoints(row.endpoints[index]),
  }));
}

export type JoinedGatewayModels = {
  models: GatewayModelMap;
  withoutEndpointsResource: string[];
  withoutStoredEndpoints: string[];
};

/**
 * Models without an endpoints resource, or whose endpoints are unknown, are left out. Throws when
 * fewer than 100 models with usable endpoints remain, naming the models it excluded. `listedModels`
 * carries stored endpoints on the request path and live-fetched ones on the refresh path, so the
 * count and the message describe usable endpoints rather than where they came from.
 */
export function joinGatewayModelEndpoints(
  gateway: Provider,
  listedModels: readonly ListedGatewayModel[]
): JoinedGatewayModels {
  const joined: GatewayModelMap = {};
  const withoutEndpointsResource: string[] = [];
  const withoutStoredEndpoints: string[] = [];
  for (const { model, endpoints } of listedModels) {
    if (endpoints === undefined) {
      withoutStoredEndpoints.push(model.id);
    } else if (endpoints === NO_ENDPOINTS_RESOURCE) {
      withoutEndpointsResource.push(model.id);
    } else {
      joined[model.id] = { ...model, endpoints };
    }
  }

  const count = Object.keys(joined).length;
  if (count < MINIMUM_SERVABLE_MODEL_COUNT) {
    const excluded = [...withoutEndpointsResource, ...withoutStoredEndpoints].sort();
    throw new Error(
      `Suspicious: only ${count} ${gateway.type} models have usable endpoints, fewer than ` +
        `${MINIMUM_SERVABLE_MODEL_COUNT}; excluded: ${formatModelIds(excluded)}`
    );
  }
  return {
    models: joined,
    withoutEndpointsResource: withoutEndpointsResource.sort(),
    withoutStoredEndpoints: withoutStoredEndpoints.sort(),
  };
}

/**
 * The refresh job stores a model list before the endpoints of newly listed models, so a catalog can
 * briefly list models it cannot serve yet. A listed model without usable stored endpoints keeps its
 * previous entry. An alias retargeted to a model that is not usable yet keeps its previous entry
 * while that entry's target is still in the catalog, and is left out otherwise, so the alias never
 * resolves to a model the catalog leaves out. A restored previous entry is checked by the same rule,
 * so an alias whose target disappears in the same refresh is left out too.
 */
export function retainPreviousEntries(
  joined: JoinedGatewayModels,
  previous: GatewayModelMap
): GatewayModelMap {
  const models: GatewayModelMap = { ...joined.models };
  for (const modelId of joined.withoutStoredEndpoints) {
    if (Object.hasOwn(previous, modelId)) models[modelId] = previous[modelId];
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [modelId, model] of Object.entries(models)) {
      const target = model.alias_target?.slug;
      if (target === undefined || Object.hasOwn(models, target)) continue;
      const previousEntry = Object.hasOwn(previous, modelId) ? previous[modelId] : undefined;
      const previousTarget = previousEntry?.alias_target?.slug;
      if (
        previousEntry !== undefined &&
        (previousTarget === undefined || Object.hasOwn(models, previousTarget))
      ) {
        models[modelId] = previousEntry;
      } else {
        delete models[modelId];
      }
      changed = true;
    }
  }
  return models;
}
