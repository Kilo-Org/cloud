import 'server-only';
import { custom_llm2, type CustomLlm2 } from '@kilocode/db/schema';
import { CustomLlmDefinitionSchema, type CustomLlmDefinition } from '@kilocode/db/schema-types';
import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';
import {
  createCachedFetch,
  readCachedWithSource,
  type CachedFetchGetter,
} from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { captureException } from '@sentry/nextjs';

export type CustomLlm = {
  public_id: string;
  definition: CustomLlmDefinition;
  encrypted_api_key: CustomLlm2['encrypted_api_key'];
};

export type PublicCustomLlmDefinition = CustomLlmDefinition & {
  public: NonNullable<CustomLlmDefinition['public']>;
};

export function isPublicCustomLlm(
  definition: CustomLlmDefinition
): definition is PublicCustomLlmDefinition {
  return definition.public !== undefined;
}

/** Whether the custom LLM serves only users who accepted its data terms. */
export function requiresCustomLlmDataConsent(definition: CustomLlmDefinition): boolean {
  return isPublicCustomLlm(definition) && definition.public.require_data_consent === true;
}

/** Whether anonymous callers may use the custom LLM, provided its public id is also free. */
export function allowsAnonymousCustomLlm(definition: CustomLlmDefinition): boolean {
  return (
    isPublicCustomLlm(definition) &&
    definition.public.require_authentication !== true &&
    !requiresCustomLlmDataConsent(definition)
  );
}

export type PartnerCustomLlmDefinition = CustomLlmDefinition & {
  partner: NonNullable<CustomLlmDefinition['partner']>;
  pricing: NonNullable<CustomLlmDefinition['pricing']>;
};

export type PartnerCustomLlm = Omit<CustomLlm, 'definition'> & {
  definition: PartnerCustomLlmDefinition;
};

/** A partner serves a catalog model instead of owning its id; see `CustomLlmPartnerSchema`. */
export function isPartnerCustomLlm(customLlm: CustomLlm): customLlm is PartnerCustomLlm {
  return customLlm.definition.partner !== undefined && customLlm.definition.pricing !== undefined;
}

/**
 * A row that fails the definition schema is dropped from the catalog, which
 * removes an admin-configured model, so it reports through the same channel as a
 * failed read: an error log every time, and a Sentry event at most once per row
 * per report window, because the catalog refreshes every minute and a stored
 * definition does not fix itself.
 */
function reportUnparseableCustomLlm(publicId: string, error: unknown): void {
  console.error('Failed to parse custom llm definition', publicId, error);
  // The claim map is shared with other reports, whose keys are row ids, so the key
  // is namespaced (public ids cannot contain `:`).
  if (!claimReportWindow(`custom-llm:${publicId}`, Date.now())) return;
  captureException(error, {
    tags: { source: 'custom_llm_catalog' },
    extra: { public_id: publicId },
  });
}

/** Disabled rows are skipped before parsing, so a disabled custom LLM behaves as if it were
 * deleted and a disabled malformed row is not reported. */
function isDisabledCustomLlmRow(row: CustomLlm2): boolean {
  // The jsonb `$type` is not checked at runtime, and a JSON null must reach the parse
  // below to be reported instead of throwing and blanking the whole catalog.
  const definition: unknown = row.definition;
  return (
    typeof definition === 'object' &&
    definition !== null &&
    'is_enabled' in definition &&
    definition.is_enabled === false
  );
}

function parseAllCustomLlmRows(rows: readonly CustomLlm2[]): CustomLlm[] {
  return rows.flatMap(row => {
    if (isDisabledCustomLlmRow(row)) return [];
    const parsed = CustomLlmDefinitionSchema.safeParse(row.definition);
    if (!parsed.success) {
      reportUnparseableCustomLlm(row.public_id, parsed.error);
      return [];
    }
    return [
      {
        public_id: row.public_id,
        definition: parsed.data,
        encrypted_api_key: row.encrypted_api_key,
      },
    ];
  });
}

/** Every enabled, valid custom LLM, partners included. */
export async function fetchCustomLlmsFromDatabase(): Promise<CustomLlm[]> {
  return parseAllCustomLlmRows(await readDb.select().from(custom_llm2));
}

/** The custom LLMs that own their id, without partners, parsed from raw rows. */
export function parseCustomLlmRows(rows: readonly CustomLlm2[]): CustomLlm[] {
  return parseAllCustomLlmRows(rows).filter(customLlm => !isPartnerCustomLlm(customLlm));
}

/** Admin edits take effect when this expires: every serverless instance keeps
 * its own copy, so there is no cross-instance invalidation. Routing reads this
 * on every gateway request, so it must not hit the database each time. */
const CACHE_TTL_MS = 60_000;
/** After a failed read, wait this long before querying again so an outage does
 * not turn every lookup into a database query and a Sentry event. */
const FAILURE_RETRY_MS = 5_000;

type CustomLlmMaps = {
  byId: ReadonlyMap<string, CustomLlm>;
  partnersById: ReadonlyMap<string, PartnerCustomLlm>;
};

type CustomLlmCatalog = CustomLlmMaps & {
  /** False when the catalog could not be read and nothing was cached before. */
  available: boolean;
};

const EMPTY_CATALOG: CustomLlmMaps = {
  byId: new Map(),
  partnersById: new Map(),
};

async function loadCustomLlmsById(): Promise<CustomLlmMaps> {
  const byId = new Map<string, CustomLlm>();
  const partnersById = new Map<string, PartnerCustomLlm>();
  for (const customLlm of await fetchCustomLlmsFromDatabase()) {
    const key = customLlm.public_id.toLowerCase();
    if (isPartnerCustomLlm(customLlm)) partnersById.set(key, customLlm);
    else byId.set(key, customLlm);
  }
  return { byId, partnersById };
}

function createCustomLlmCatalogCache(): CachedFetchGetter<CustomLlmMaps> {
  return createCachedFetch<CustomLlmMaps>(loadCustomLlmsById, CACHE_TTL_MS, EMPTY_CATALOG, {
    name: 'customLlmCatalog',
    failureBackoffMs: FAILURE_RETRY_MS,
    onRefreshFailure: ({ error }) => {
      console.error('Failed to load custom LLMs', error);
      captureException(error, { tags: { source: 'custom_llm_catalog' } });
    },
  });
}

let cachedCustomLlmCatalog = createCustomLlmCatalogCache();

/** A failed refresh serves the previous value; with nothing cached the catalog is unavailable. */
async function getCustomLlmCatalog(): Promise<CustomLlmCatalog> {
  const { value, coldDefault } = await readCachedWithSource(cachedCustomLlmCatalog);
  return { ...value, available: !coldDefault };
}

/**
 * All valid custom LLMs that own their id, keyed by lowercased public id. Partners
 * are excluded, since their id stays a catalog model (see `findPartnerCustomLlm`).
 * Empty while the catalog is unavailable, which treats every id as a built-in
 * model; code that must not expose a custom LLM by mistake uses
 * `requireCustomLlmsById` instead.
 */
export async function getCustomLlmsById(): Promise<ReadonlyMap<string, CustomLlm>> {
  return (await getCustomLlmCatalog()).byId;
}

export class CustomLlmCatalogUnavailableError extends Error {
  constructor() {
    super('The custom LLM catalog could not be read');
    this.name = 'CustomLlmCatalogUnavailableError';
  }
}

/** Like `getCustomLlmsById`, but throws instead of returning an empty map while unavailable. */
export async function requireCustomLlmsById(): Promise<ReadonlyMap<string, CustomLlm>> {
  const catalog = await getCustomLlmCatalog();
  if (!catalog.available) throw new CustomLlmCatalogUnavailableError();
  return catalog.byId;
}

/** Tests insert rows directly; production relies on `CACHE_TTL_MS` expiry. */
export function resetCustomLlmCacheForTest() {
  cachedCustomLlmCatalog = createCustomLlmCatalogCache();
}

/** A custom LLM for the id, or null when there is none or the catalog is unavailable. */
export async function findCustomLlm(modelId: string): Promise<CustomLlm | null> {
  return (await getCustomLlmsById()).get(modelId.trim().toLowerCase()) ?? null;
}

/** The partner for the catalog model id, or null when there is none or the catalog is unavailable. */
export async function findPartnerCustomLlm(modelId: string): Promise<PartnerCustomLlm | null> {
  return (await getCustomLlmCatalog()).partnersById.get(modelId.trim().toLowerCase()) ?? null;
}

/** Partners keyed by the lowercased catalog model id they serve. Empty while the catalog is unavailable. */
export async function getPartnerCustomLlmsById(): Promise<ReadonlyMap<string, PartnerCustomLlm>> {
  return (await getCustomLlmCatalog()).partnersById;
}

export async function isCustomLlm(modelId: string): Promise<boolean> {
  return (await findCustomLlm(modelId)) !== null;
}

/** The inference providers a public custom LLM declares, or null for any other id. */
export async function getPublicCustomLlmInferenceProviders(
  modelId: string
): Promise<ReadonlySet<string> | null> {
  const customLlm = await findCustomLlm(modelId);
  if (!customLlm || !isPublicCustomLlm(customLlm.definition)) return null;
  return new Set(customLlm.definition.public.inference_providers);
}
