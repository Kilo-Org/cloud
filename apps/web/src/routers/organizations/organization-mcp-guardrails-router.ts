import {
  MAX_ORGANIZATION_GUARDRAIL_NAME_LENGTH,
  ORGANIZATION_GUARDRAIL_STATUSES,
  ORGANIZATION_MCP_CONNECT_DECISIONS,
  OrganizationGuardrailEnforcementSchema,
  OrganizationMcpConnectTargetSchema,
  type OrganizationGuardrailConfig,
  type OrganizationGuardrailSource,
  type OrganizationGuardrailType,
  type OrganizationMcpConnectDecision,
  type OrganizationMcpConnectTarget,
} from '@kilocode/db/schema-types';
import {
  kilocode_users,
  organization_guardrails,
  organization_mcp_connect_events,
  type OrganizationGuardrail,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  createAuditLog,
  createAuditLogs,
} from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { mutateOrganizationSettings } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationAdminMutationProcedure,
  organizationAdminProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { captureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';
import { and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm';
import * as z from 'zod';
import {
  browseMcpCatalog,
  findMcpCatalogMatch,
  resolveMcpCatalogItem,
  type McpCatalogItem,
  type McpCatalogSource,
} from '@/lib/organizations/guardrails/catalog';
import {
  mcpConfigFromTarget,
  mcpIdentityKey,
  mcpTargetFromConfig,
  normalizePackageIdentifier,
  normalizeRemoteMcpUrl,
  type McpTarget,
} from '@/lib/organizations/guardrails/mcp-identity';
import {
  classifyLegacyMinVersion,
  MAX_SEMVER_LENGTH,
  minimumVersionForSpec,
  normalizeVersionSpec,
} from '@/lib/organizations/guardrails/version-spec';
import {
  MAX_MCP_IDENTITY_KEY_LENGTH,
  normalizeGuardrailConfig,
} from '@/lib/organizations/guardrails/guardrails-policy';
import { requireGuardrailsOrganization } from '@/lib/organizations/require-guardrails-organization';
import { isUniqueViolation } from '@/lib/db-errors';

export const MAX_ORGANIZATION_GUARDRAILS = 500;

/** Caps one addMany batch's catalog lookups well below the tRPC route's 800s maxDuration. */
const CATALOG_LOOKUP_BUDGET_MS = 120_000;

/** Serializes guardrail creation per organization so the count/insert cap check is atomic. */
export function organizationGuardrailLockKey(organizationId: string): string {
  return `organization-guardrails:${organizationId}`;
}

const GuardrailStatusSchema = z.enum(ORGANIZATION_GUARDRAIL_STATUSES);
const McpCatalogSourceSchema = z.enum(['kilo_marketplace', 'mcp_registry']);

const GuardrailNameSchema = z.string().trim().min(1).max(MAX_ORGANIZATION_GUARDRAIL_NAME_LENGTH);
const GuardrailDescriptionSchema = z.string().trim().max(500);
/** PostgreSQL rejects NUL in text parameters and control characters never occur in real keys. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const McpIdentityKeySchema = z
  .string()
  .min(1)
  .max(MAX_MCP_IDENTITY_KEY_LENGTH)
  .refine(value => !hasControlCharacter(value), 'Invalid identity key.');
const VersionSpecInputSchema = z.string().max(MAX_SEMVER_LENGTH).nullable().optional();

const GuardrailIdInputSchema = OrganizationIdInputSchema.extend({ guardrailId: z.uuid() });

const AddFromRegistryFields = {
  type: z.literal('mcp'),
  source: McpCatalogSourceSchema,
  sourceId: z.string().min(1).max(300),
  identityKey: McpIdentityKeySchema,
  versionSpec: VersionSpecInputSchema,
  /** Transitional alias for clients deployed before version ranges. */
  minVersion: VersionSpecInputSchema,
};

const AddCustomFields = {
  type: z.literal('mcp'),
  source: z.literal('custom'),
  name: GuardrailNameSchema.optional(),
  target: OrganizationMcpConnectTargetSchema,
  versionSpec: VersionSpecInputSchema,
  /** Transitional alias for clients deployed before version ranges. */
  minVersion: VersionSpecInputSchema,
};

const AddFromRegistryInputSchema = OrganizationIdInputSchema.extend(AddFromRegistryFields);

const AddCustomInputSchema = OrganizationIdInputSchema.extend(AddCustomFields);

const AddInputSchema = z.discriminatedUnion('source', [
  AddFromRegistryInputSchema.extend({ source: z.literal('kilo_marketplace') }),
  AddFromRegistryInputSchema.extend({ source: z.literal('mcp_registry') }),
  AddCustomInputSchema,
]);

const AddManyItemSchema = z.discriminatedUnion('source', [
  z.object(AddFromRegistryFields).extend({ source: z.literal('kilo_marketplace') }),
  z.object(AddFromRegistryFields).extend({ source: z.literal('mcp_registry') }),
  z.object(AddCustomFields),
]);

const AddManyInputSchema = OrganizationIdInputSchema.extend({
  items: z.array(z.unknown()).min(1).max(MAX_ORGANIZATION_GUARDRAILS),
});

type Actor = { id: string; google_user_email: string; google_user_name: string };

function serializeGuardrail(row: OrganizationGuardrail) {
  return {
    id: row.id,
    type: row.type,
    identityKey: row.identity_key,
    name: row.name,
    description: row.description,
    status: row.status,
    source: row.source,
    config: normalizeGuardrailConfig(row.config),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function badRequest(message: string): never {
  throw new TRPCError({ code: 'BAD_REQUEST', message });
}

function targetFromCustomInput(input: z.infer<typeof AddCustomInputSchema>['target']): McpTarget {
  if (input.kind === 'remote') {
    const url = normalizeRemoteMcpUrl(input.url);
    if (!url.ok) badRequest(url.reason);
    return { kind: 'remote', url: url.value };
  }
  const identifier = normalizePackageIdentifier(input.ecosystem, input.identifier);
  if (!identifier.ok) badRequest(identifier.reason);
  return { kind: 'package', ecosystem: input.ecosystem, identifier: identifier.value };
}

type VersionSpecRequest = { versionSpec?: string | null; minVersion?: string | null };

type RequestedVersionSpec = {
  provided: boolean;
  value: string | null;
  /** The trimmed legacy `minVersion`, when the request used that alias. */
  legacyMinVersion: string | null;
};

function requestedVersionSpec(input: VersionSpecRequest): RequestedVersionSpec {
  if (input.versionSpec !== undefined) {
    const normalized = normalizeVersionSpec(input.versionSpec);
    if (!normalized.ok) badRequest(normalized.reason);
    return { provided: true, value: normalized.value, legacyMinVersion: null };
  }
  if (input.minVersion !== undefined) {
    const legacyMinVersion = input.minVersion?.trim() ?? '';
    if (legacyMinVersion === '') return { provided: true, value: null, legacyMinVersion };
    const legacy = classifyLegacyMinVersion(legacyMinVersion);
    if (legacy.kind === 'invalid') badRequest('Enter a version such as 1.2.3.');
    return {
      provided: true,
      value: legacy.kind === 'range' ? legacy.value : null,
      legacyMinVersion,
    };
  }
  return { provided: false, value: null, legacyMinVersion: null };
}

/**
 * A pre-range admin bundle resubmits the floor it was shown on every edit.
 * Resubmitting that unchanged floor keeps the stored range instead of
 * replacing it with a single minimum.
 */
function resubmitsCurrentFloor(
  request: RequestedVersionSpec,
  config: OrganizationGuardrailConfig
): boolean {
  return (
    config.kind === 'package' &&
    request.legacyMinVersion !== null &&
    request.legacyMinVersion !== '' &&
    request.legacyMinVersion === config.min_version
  );
}

function versionSpecForTarget(target: McpTarget, request: RequestedVersionSpec) {
  if (target.kind !== 'remote') return request.value;
  if (request.provided && request.value !== null)
    badRequest('Remote servers don’t have allowed versions.');
  return null;
}

/** Never truncated, because it is derived from the server's identity. */
function defaultCustomName(target: McpTarget): string {
  const name = target.kind === 'remote' ? new URL(target.url).host : target.identifier;
  if (name.length > MAX_ORGANIZATION_GUARDRAIL_NAME_LENGTH) {
    badRequest(
      `That server’s name is too long. Keep it under ${MAX_ORGANIZATION_GUARDRAIL_NAME_LENGTH} characters, or enter a name.`
    );
  }
  return name;
}

/** Display text from a registry or a client, which is safe to shorten. */
function clipDisplayName(name: string | null | undefined): string {
  return name?.trim().slice(0, MAX_ORGANIZATION_GUARDRAIL_NAME_LENGTH).trim() ?? '';
}

/** Connects with a longer identity key are always denied as unsupported, so don't allow one. */
function identityKeyForAllowList(target: McpTarget): string {
  const identityKey = mcpIdentityKey(target);
  if (identityKey.length > MAX_MCP_IDENTITY_KEY_LENGTH) {
    badRequest(
      `That server is too long to allow. Keep it under ${MAX_MCP_IDENTITY_KEY_LENGTH} characters.`
    );
  }
  return identityKey;
}

function approvedName(
  registryName: string | undefined,
  eventName: string | null,
  target: McpTarget
): string {
  return clipDisplayName(registryName) || clipDisplayName(eventName) || defaultCustomName(target);
}

type CustomAddInputFields = Pick<z.infer<typeof AddCustomInputSchema>, 'target' | 'name'>;
type RegistryAddInputFields = Pick<
  z.infer<typeof AddFromRegistryInputSchema>,
  'source' | 'identityKey'
>;

type PreparedGuardrailAdd = {
  target: McpTarget;
  name: string;
  description: string | null;
  source: OrganizationGuardrailSource;
  versionSpec: string | null;
  identityKey: string;
};

function prepareCustomAdd(
  input: CustomAddInputFields,
  versionRequest: RequestedVersionSpec
): PreparedGuardrailAdd {
  const target = targetFromCustomInput(input.target);
  const name = input.name ?? defaultCustomName(target);
  const identityKey = identityKeyForAllowList(target);
  const versionSpec = versionSpecForTarget(target, versionRequest);
  return {
    target,
    name,
    description: null,
    source: { registry: 'custom', id: null },
    versionSpec,
    identityKey,
  };
}

function prepareRegistryAdd(
  input: RegistryAddInputFields,
  item: McpCatalogItem,
  versionRequest: RequestedVersionSpec
): PreparedGuardrailAdd {
  const variant = item.variants.find(
    candidate => candidate.eligible && candidate.identityKey === input.identityKey
  );
  if (!variant?.eligible) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'That option changed in the registry. Refresh the results and try again.',
    });
  }
  const target = variant.target;
  const name = clipDisplayName(item.name) || defaultCustomName(target);
  const description = item.description.trim().slice(0, 500) || null;
  const source: OrganizationGuardrailSource = { registry: input.source, id: item.sourceId };
  const identityKey = identityKeyForAllowList(target);
  const versionSpec = versionSpecForTarget(target, versionRequest);
  return { target, name, description, source, versionSpec, identityKey };
}

async function resolveAddInput(
  input: z.infer<typeof AddInputSchema>,
  versionRequest: RequestedVersionSpec
): Promise<PreparedGuardrailAdd> {
  if (input.source === 'custom') return prepareCustomAdd(input, versionRequest);
  const item = await loadCatalogItem(input.source, input.sourceId);
  return prepareRegistryAdd(input, item, versionRequest);
}

type CatalogResolution =
  | { kind: 'ok'; item: McpCatalogItem }
  | { kind: 'missing' }
  | { kind: 'unavailable'; error: unknown };

async function resolveCatalogItem(
  source: McpCatalogSource,
  sourceId: string
): Promise<CatalogResolution> {
  try {
    const item = await resolveMcpCatalogItem({ source, sourceId });
    return item ? { kind: 'ok', item } : { kind: 'missing' };
  } catch (error) {
    return { kind: 'unavailable', error };
  }
}

async function loadCatalogItem(source: McpCatalogSource, sourceId: string) {
  const result = await resolveCatalogItem(source, sourceId);
  if (result.kind === 'ok') return result.item;
  if (result.kind === 'unavailable') {
    captureException(result.error, { tags: { source: 'organization-mcp-guardrails-catalog' } });
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: 'The registry couldn’t be reached. Try again.',
    });
  }
  throw new TRPCError({
    code: 'NOT_FOUND',
    message: 'That server isn’t listed in the registry anymore.',
  });
}

async function findGuardrail(
  organizationId: string,
  guardrailId: string
): Promise<OrganizationGuardrail> {
  const [guardrail] = await db
    .select()
    .from(organization_guardrails)
    .where(
      and(
        eq(organization_guardrails.organization_id, organizationId),
        eq(organization_guardrails.id, guardrailId)
      )
    )
    .limit(1);
  if (!guardrail) throw new TRPCError({ code: 'NOT_FOUND', message: 'Guardrail not found' });
  return guardrail;
}

function describeGuardrailType(type: OrganizationGuardrailType): string {
  return type === 'mcp' ? 'MCP server' : type;
}

function describeGuardrail(
  guardrail: Pick<OrganizationGuardrail, 'type' | 'name' | 'identity_key'>
): string {
  return `${describeGuardrailType(guardrail.type)} ${guardrail.name} (${guardrail.identity_key})`;
}

function auditEntry(ctx: { user: Actor }, organizationId: string) {
  return {
    actor_email: ctx.user.google_user_email,
    actor_id: ctx.user.id,
    actor_name: ctx.user.google_user_name,
    organization_id: organizationId,
  };
}

/** Stores the range together with the floor that pre-range clients still read. */
function configForTarget(
  target: McpTarget,
  versionSpec: string | null
): OrganizationGuardrailConfig {
  return mcpConfigFromTarget(target, versionSpec, minimumVersionForSpec(versionSpec));
}

async function createGuardrail(params: {
  ctx: { user: Actor };
  organizationId: string;
  type: OrganizationGuardrailType;
  target: McpTarget;
  name: string;
  description: string | null;
  source: OrganizationGuardrailSource;
  versionSpec: string | null;
  auditVerb: 'Added' | 'Approved';
}) {
  const identityKey = identityKeyForAllowList(params.target);
  return await db.transaction(async tx => {
    // Every create path counts and inserts under this lock; without it, concurrent adds
    // could each observe the same pre-insert count and exceed the organization limit.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${organizationGuardrailLockKey(params.organizationId)}, 0))`
    );
    const [{ total }] = await tx
      .select({ total: count() })
      .from(organization_guardrails)
      .where(eq(organization_guardrails.organization_id, params.organizationId));
    if (total >= MAX_ORGANIZATION_GUARDRAILS) {
      badRequest(`An organization can have at most ${MAX_ORGANIZATION_GUARDRAILS} guardrails.`);
    }
    const [created] = await tx
      .insert(organization_guardrails)
      .values({
        organization_id: params.organizationId,
        type: params.type,
        identity_key: identityKey,
        name: params.name,
        description: params.description,
        config: configForTarget(params.target, params.versionSpec),
        source: params.source,
        created_by_kilo_user_id: params.ctx.user.id,
      })
      .onConflictDoNothing()
      .returning();
    if (!created) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'This MCP server is already on the allow list.',
      });
    }
    await createAuditLog({
      action: 'organization.guardrail.add',
      ...auditEntry(params.ctx, params.organizationId),
      details: { id: 'guardrail.identity', type: created.type, name: created.name },
      message: `${params.auditVerb} ${describeGuardrail(created)}`,
      tx,
    });
    return serializeGuardrail(created);
  });
}

type AddManyItem = z.infer<typeof AddManyItemSchema>;
type RegistryAddManyItem = Extract<AddManyItem, { source: McpCatalogSource }>;
type AddManyOutcome =
  | { ok: true; guardrail: ReturnType<typeof serializeGuardrail> }
  | { ok: false; code: string; message: string };

type PreparedAdd = PreparedGuardrailAdd & { index: number };

const MAX_CATALOG_LOOKUP_CONCURRENCY = 6;
const CATALOG_LOOKUP_TIMED_OUT = Symbol('catalog-lookup-timed-out');
const CATALOG_TIMEOUT_MESSAGE = 'The registry took too long to respond. Try again.';

type CatalogLookupRequest = { source: McpCatalogSource; sourceId: string };

type CatalogLookupEntry =
  | { key: string; ok: true; item: McpCatalogItem }
  | { key: string; ok: false; code: string; message: string };

function startCatalogDeadline(budgetMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const promise = new Promise<typeof CATALOG_LOOKUP_TIMED_OUT>(resolve => {
    timer = setTimeout(() => {
      expired = true;
      resolve(CATALOG_LOOKUP_TIMED_OUT);
    }, budgetMs);
  });
  return {
    promise,
    isExpired: () => expired,
    clear: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

/**
 * Resolves a batch's unique catalog requests under one shared deadline, so a slow
 * registry cannot outlast the route. Remaining lookups become BAD_GATEWAY outcomes,
 * and upstream failures are reported once for the batch rather than once per entry.
 */
async function lookupCatalogRequests(
  requests: readonly (readonly [string, CatalogLookupRequest])[],
  budgetMs: number = CATALOG_LOOKUP_BUDGET_MS
): Promise<CatalogLookupEntry[]> {
  if (requests.length === 0) return [];
  const deadline = startCatalogDeadline(budgetMs);
  let firstUpstreamError: unknown;
  let failedLookups = 0;
  let timedOutLookups = 0;
  try {
    const entries = await mapWithConcurrency(
      requests,
      MAX_CATALOG_LOOKUP_CONCURRENCY,
      async ([key, request]): Promise<CatalogLookupEntry> => {
        if (deadline.isExpired()) {
          timedOutLookups += 1;
          return { key, ok: false, code: 'BAD_GATEWAY', message: CATALOG_TIMEOUT_MESSAGE };
        }
        const resolution = await Promise.race([
          resolveCatalogItem(request.source, request.sourceId),
          deadline.promise,
        ]);
        if (resolution === CATALOG_LOOKUP_TIMED_OUT) {
          timedOutLookups += 1;
          return { key, ok: false, code: 'BAD_GATEWAY', message: CATALOG_TIMEOUT_MESSAGE };
        }
        if (resolution.kind === 'ok') return { key, ok: true, item: resolution.item };
        if (resolution.kind === 'missing') {
          return {
            key,
            ok: false,
            code: 'NOT_FOUND',
            message: 'That server isn’t listed in the registry anymore.',
          };
        }
        failedLookups += 1;
        if (failedLookups === 1) firstUpstreamError = resolution.error;
        return {
          key,
          ok: false,
          code: 'BAD_GATEWAY',
          message: 'The registry couldn’t be reached. Try again.',
        };
      }
    );
    if (failedLookups > 0 || timedOutLookups > 0) {
      captureException(
        firstUpstreamError ??
          new Error(`MCP catalog lookups exceeded the ${budgetMs}ms batch budget.`),
        {
          tags: { source: 'organization-mcp-guardrails-catalog' },
          extra: {
            failedLookups,
            timedOutLookups,
            totalLookups: requests.length,
          },
        }
      );
    }
    return entries;
  } finally {
    deadline.clear();
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        results[index] = await task(items[index], index);
      }
    })
  );
  return results;
}

function failureFromError(error: TRPCError): AddManyOutcome {
  return { ok: false, code: error.code, message: error.message };
}

export async function prepareAddMany(
  items: readonly unknown[],
  options: { catalogLookupBudgetMs?: number } = {}
): Promise<{
  outcomes: (AddManyOutcome | undefined)[];
  prepared: PreparedAdd[];
}> {
  const outcomes: (AddManyOutcome | undefined)[] = new Array(items.length);
  const prepared: PreparedAdd[] = [];
  const registryRequests = new Map<string, { source: McpCatalogSource; sourceId: string }>();
  const pendingRegistry: {
    index: number;
    input: RegistryAddManyItem;
    versionRequest: RequestedVersionSpec;
  }[] = [];

  items.forEach((raw, index) => {
    const parsed = AddManyItemSchema.safeParse(raw);
    if (!parsed.success) {
      outcomes[index] = {
        ok: false,
        code: 'BAD_REQUEST',
        message: parsed.error.issues[0]?.message ?? 'Invalid entry.',
      };
      return;
    }
    const input = parsed.data;
    try {
      const versionRequest = requestedVersionSpec(input);
      if (input.source === 'custom') {
        prepared.push({ index, ...prepareCustomAdd(input, versionRequest) });
        return;
      }
      const key = `${input.source}\u0000${input.sourceId}`;
      if (!registryRequests.has(key)) {
        registryRequests.set(key, { source: input.source, sourceId: input.sourceId });
      }
      pendingRegistry.push({ index, input, versionRequest });
    } catch (error) {
      if (error instanceof TRPCError) outcomes[index] = failureFromError(error);
      else throw error;
    }
  });

  const catalogEntries = await lookupCatalogRequests(
    [...registryRequests.entries()],
    options.catalogLookupBudgetMs
  );
  const catalogByKey = new Map(catalogEntries.map(entry => [entry.key, entry] as const));

  for (const { index, input, versionRequest } of pendingRegistry) {
    const key = `${input.source}\u0000${input.sourceId}`;
    const result = catalogByKey.get(key);
    if (!result) {
      outcomes[index] = {
        ok: false,
        code: 'NOT_FOUND',
        message: 'That server isn’t listed in the registry anymore.',
      };
      continue;
    }
    if (!result.ok) {
      outcomes[index] = { ok: false, code: result.code, message: result.message };
      continue;
    }
    try {
      prepared.push({ index, ...prepareRegistryAdd(input, result.item, versionRequest) });
    } catch (error) {
      if (error instanceof TRPCError) outcomes[index] = failureFromError(error);
      else throw error;
    }
  }

  prepared.sort((left, right) => left.index - right.index);
  return { outcomes, prepared };
}

const CONNECTIONS_PAGE_SIZE = 50;
const CONNECTION_USERS_LIMIT = 200;

const ConnectionFilterShape = {
  decision: z.enum(ORGANIZATION_MCP_CONNECT_DECISIONS).optional(),
  client: z.string().min(1).max(50).optional(),
};

function connectionFilters(
  organizationId: string,
  filter: { decision?: OrganizationMcpConnectDecision; client?: string }
) {
  return and(
    eq(organization_mcp_connect_events.organization_id, organizationId),
    filter.decision ? eq(organization_mcp_connect_events.decision, filter.decision) : undefined,
    filter.client ? eq(organization_mcp_connect_events.client, filter.client) : undefined
  );
}

function toIsoString(value: string | Date): string {
  return new Date(value).toISOString();
}

const LEGACY_CONNECTIONS_CURSOR_MAX = Number.MAX_SAFE_INTEGER;
const CONNECTIONS_CURSOR_MAX_LENGTH = 4096;
const CONNECTIONS_KEYSET_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;

type ParsedConnectionsCursor =
  | { kind: 'offset'; offset: number }
  | { kind: 'keyset'; lastSeenAt: string; identityKey: string };

function isValidKeysetTimestamp(value: string): boolean {
  const match = CONNECTIONS_KEYSET_TIMESTAMP_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return daysInMonth !== undefined && day <= daysInMonth;
}

function encodeConnectionsCursor(lastSeenAt: string, identityKey: string): string {
  return Buffer.from(JSON.stringify({ lastSeenAt, identityKey }), 'utf8').toString('base64url');
}

function parseConnectionsCursor(
  cursor: number | string | null | undefined
): ParsedConnectionsCursor {
  if (cursor === undefined || cursor === null) return { kind: 'offset', offset: 0 };
  if (typeof cursor === 'number') return { kind: 'offset', offset: cursor };
  if (
    cursor.length === 0 ||
    cursor.length > CONNECTIONS_CURSOR_MAX_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(cursor)
  ) {
    badRequest('Invalid connections cursor.');
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    badRequest('Invalid connections cursor.');
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
    badRequest('Invalid connections cursor.');
  }
  const record = decoded as Record<string, unknown>;
  const keys = Object.keys(record);
  const lastSeenAtValue = record.lastSeenAt;
  const identityKeyValue = record.identityKey;
  if (
    keys.length !== 2 ||
    !Object.prototype.hasOwnProperty.call(record, 'lastSeenAt') ||
    !Object.prototype.hasOwnProperty.call(record, 'identityKey') ||
    typeof lastSeenAtValue !== 'string' ||
    typeof identityKeyValue !== 'string'
  ) {
    badRequest('Invalid connections cursor.');
  }
  const lastSeenAt = lastSeenAtValue;
  const identityKey = identityKeyValue;
  if (
    !isValidKeysetTimestamp(lastSeenAt) ||
    !McpIdentityKeySchema.safeParse(identityKey).success ||
    encodeConnectionsCursor(lastSeenAt, identityKey) !== cursor
  ) {
    badRequest('Invalid connections cursor.');
  }
  return { kind: 'keyset', lastSeenAt, identityKey };
}

export const organizationMcpGuardrailsRouter = createTRPCRouter({
  list: organizationAdminProcedure.query(async ({ input }) => {
    const organization = await requireGuardrailsOrganization(input.organizationId);
    const rows = await db
      .select()
      .from(organization_guardrails)
      .where(eq(organization_guardrails.organization_id, input.organizationId))
      .orderBy(asc(sql`lower(${organization_guardrails.name})`), asc(organization_guardrails.id));
    return {
      enforcement: {
        mcp: organization.settings.guardrails?.mcp?.enforcement ?? ('off' as const),
        skill: {
          enabled: organization.settings.guardrails?.skill?.enabled ?? false,
          scanBeforeUse: organization.settings.guardrails?.skill?.scan_before_use ?? true,
        },
      },
      guardrails: rows.map(serializeGuardrail),
    };
  }),

  setEnforcement: organizationAdminMutationProcedure
    .input(
      z.discriminatedUnion('type', [
        OrganizationIdInputSchema.extend({
          type: z.literal('mcp'),
          enforcement: OrganizationGuardrailEnforcementSchema,
        }),
        OrganizationIdInputSchema.extend({
          type: z.literal('skill'),
          enabled: z.boolean(),
          scanBeforeUse: z.boolean(),
        }),
      ])
    )
    .mutation(async ({ input, ctx }) => {
      await requireGuardrailsOrganization(input.organizationId);
      await db.transaction(async tx => {
        await mutateOrganizationSettings(
          input.organizationId,
          organization => ({
            ...organization.settings,
            guardrails: {
              ...organization.settings.guardrails,
              ...(input.type === 'mcp'
                ? { mcp: { enforcement: input.enforcement } }
                : { skill: { enabled: input.enabled, scan_before_use: input.scanBeforeUse } }),
            },
          }),
          tx
        );
        await createAuditLog({
          action: 'organization.settings.change',
          ...auditEntry(ctx, input.organizationId),
          details:
            input.type === 'mcp'
              ? {
                  id: 'guardrail.enforcement',
                  target: 'mcp',
                  enforcement: input.enforcement,
                }
              : {
                  id: 'guardrail.enforcement',
                  target: 'skill',
                  enabled: input.enabled,
                  scanBeforeUse: input.scanBeforeUse,
                },
          message:
            input.type === 'mcp'
              ? `Set MCP server enforcement to ${input.enforcement}`
              : `Set skill guardrails to ${input.enabled ? 'enabled' : 'disabled'}, scan before use ${input.scanBeforeUse ? 'on' : 'off'}`,
          tx,
        });
      });
      return input.type === 'mcp'
        ? { type: input.type, enforcement: input.enforcement }
        : { type: input.type, enabled: input.enabled, scanBeforeUse: input.scanBeforeUse };
    }),

  browse: organizationAdminProcedure
    .input(
      z.object({
        type: z.literal('mcp'),
        source: McpCatalogSourceSchema,
        query: z.string().trim().max(100),
        cursor: z.string().max(500).nullish(),
      })
    )
    .query(async ({ input }) => {
      await requireGuardrailsOrganization(input.organizationId);
      const existing = await db
        .select({ identityKey: organization_guardrails.identity_key })
        .from(organization_guardrails)
        .where(
          and(
            eq(organization_guardrails.organization_id, input.organizationId),
            eq(organization_guardrails.type, input.type)
          )
        );
      const addedKeys = new Set(existing.map(row => row.identityKey));
      let page;
      try {
        page = await browseMcpCatalog({
          source: input.source,
          query: input.query,
          cursor: input.cursor ?? null,
        });
      } catch (error) {
        captureException(error, { tags: { source: 'organization-mcp-guardrails-catalog' } });
        throw new TRPCError({
          code: 'BAD_GATEWAY',
          message: 'The registry couldn’t be reached. Try again.',
        });
      }
      return {
        nextCursor: page.nextCursor,
        items: page.items.map(item => ({
          ...item,
          variants: item.variants.map(variant =>
            variant.eligible
              ? {
                  ...variant,
                  // Pre-range admin bundles prefill `versionHint` as a minimum version.
                  versionHint: minimumVersionForSpec(variant.versionSpecHint),
                  alreadyAdded: addedKeys.has(variant.identityKey),
                }
              : variant
          ),
        })),
      };
    }),

  add: organizationAdminMutationProcedure.input(AddInputSchema).mutation(async ({ input, ctx }) => {
    await requireGuardrailsOrganization(input.organizationId);
    const versionRequest = requestedVersionSpec(input);
    const resolved = await resolveAddInput(input, versionRequest);
    return await createGuardrail({
      ctx,
      organizationId: input.organizationId,
      type: input.type,
      target: resolved.target,
      name: resolved.name,
      description: resolved.description,
      source: resolved.source,
      versionSpec: resolved.versionSpec,
      auditVerb: 'Added',
    });
  }),

  addMany: organizationAdminMutationProcedure
    .input(AddManyInputSchema)
    .mutation(async ({ input, ctx }) => {
      await requireGuardrailsOrganization(input.organizationId);
      const { outcomes: initialOutcomes, prepared } = await prepareAddMany(input.items);
      const outcomes = initialOutcomes.slice();
      if (prepared.length === 0) {
        return outcomes.map(
          outcome => outcome ?? { ok: false, code: 'BAD_REQUEST', message: 'Invalid entry.' }
        );
      }

      return await db.transaction(async tx => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${organizationGuardrailLockKey(input.organizationId)}, 0))`
        );
        const [{ total }] = await tx
          .select({ total: count() })
          .from(organization_guardrails)
          .where(eq(organization_guardrails.organization_id, input.organizationId));
        const keys = [...new Set(prepared.map(entry => entry.identityKey))];
        const existing = await tx
          .select({ identityKey: organization_guardrails.identity_key })
          .from(organization_guardrails)
          .where(
            and(
              eq(organization_guardrails.organization_id, input.organizationId),
              eq(organization_guardrails.type, 'mcp'),
              inArray(organization_guardrails.identity_key, keys)
            )
          );
        const existingKeys = new Set(existing.map(row => row.identityKey));
        const accepted: PreparedAdd[] = [];
        const acceptedKeys = new Set<string>();
        let remaining = MAX_ORGANIZATION_GUARDRAILS - total;
        for (const entry of prepared) {
          if (existingKeys.has(entry.identityKey) || acceptedKeys.has(entry.identityKey)) {
            outcomes[entry.index] = {
              ok: false,
              code: 'CONFLICT',
              message: 'This MCP server is already on the allow list.',
            };
            continue;
          }
          if (remaining <= 0) {
            outcomes[entry.index] = {
              ok: false,
              code: 'BAD_REQUEST',
              message: `An organization can have at most ${MAX_ORGANIZATION_GUARDRAILS} guardrails.`,
            };
            continue;
          }
          acceptedKeys.add(entry.identityKey);
          accepted.push(entry);
          remaining -= 1;
        }

        if (accepted.length > 0) {
          const created = await tx
            .insert(organization_guardrails)
            .values(
              accepted.map(entry => ({
                organization_id: input.organizationId,
                type: 'mcp' as const,
                identity_key: entry.identityKey,
                name: entry.name,
                description: entry.description,
                config: configForTarget(entry.target, entry.versionSpec),
                source: entry.source,
                created_by_kilo_user_id: ctx.user.id,
              }))
            )
            .onConflictDoNothing()
            .returning();
          const createdByKey = new Map(created.map(row => [row.identity_key, row] as const));
          const auditLogs: Parameters<typeof createAuditLogs>[0] = [];
          for (const entry of accepted) {
            const row = createdByKey.get(entry.identityKey);
            if (!row) {
              outcomes[entry.index] = {
                ok: false,
                code: 'CONFLICT',
                message: 'This MCP server is already on the allow list.',
              };
              continue;
            }
            outcomes[entry.index] = { ok: true, guardrail: serializeGuardrail(row) };
            auditLogs.push({
              action: 'organization.guardrail.add',
              ...auditEntry(ctx, input.organizationId),
              details: { id: 'guardrail.identity', type: row.type, name: row.name },
              message: `Added ${describeGuardrail(row)}`,
            });
          }
          if (auditLogs.length > 0) await createAuditLogs(auditLogs, tx);
        }

        return outcomes.map(
          outcome => outcome ?? { ok: false, code: 'BAD_REQUEST', message: 'Invalid entry.' }
        );
      });
    }),

  update: organizationAdminMutationProcedure
    .input(
      GuardrailIdInputSchema.extend({
        name: GuardrailNameSchema.optional(),
        description: GuardrailDescriptionSchema.nullable().optional(),
        versionSpec: VersionSpecInputSchema,
        minVersion: VersionSpecInputSchema,
        target: AddCustomInputSchema.shape.target.optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      await requireGuardrailsOrganization(input.organizationId);
      const guardrail = await findGuardrail(input.organizationId, input.guardrailId);
      const existingConfig = normalizeGuardrailConfig(guardrail.config);
      const versionRequest = requestedVersionSpec(input);
      let config: OrganizationGuardrailConfig | undefined;
      let identityKey = guardrail.identity_key;
      let defaultName: string | null = null;
      if (input.target) {
        if (guardrail.source.registry !== 'custom') {
          badRequest('Only custom MCP servers can be changed.');
        }
        const target = targetFromCustomInput(input.target);
        const keepVersionSpec =
          !versionRequest.provided || resubmitsCurrentFloor(versionRequest, existingConfig);
        const versionSpec = keepVersionSpec
          ? target.kind === 'package' && existingConfig.kind === 'package'
            ? existingConfig.version_spec
            : null
          : versionSpecForTarget(target, versionRequest);
        const preserveInvalid =
          keepVersionSpec &&
          existingConfig.kind === 'package' &&
          existingConfig.version_spec_invalid === true;
        config = preserveInvalid
          ? mcpConfigFromTarget(
              target,
              guardrail.config.kind === 'package' ? guardrail.config.version_spec : null,
              guardrail.config.kind === 'package' ? (guardrail.config.min_version ?? null) : null
            )
          : configForTarget(target, versionSpec);
        identityKey = identityKeyForAllowList(target);
        defaultName = defaultCustomName(target);
      } else if (
        versionRequest.provided &&
        !resubmitsCurrentFloor(versionRequest, existingConfig)
      ) {
        if (existingConfig.kind === 'remote') {
          if (versionRequest.value !== null)
            badRequest('Remote servers don’t have allowed versions.');
        } else {
          config = configForTarget(mcpTargetFromConfig(existingConfig), versionRequest.value);
        }
      }
      let updated: OrganizationGuardrail;
      try {
        updated = await db.transaction(async tx => {
          const [row] = await tx
            .update(organization_guardrails)
            .set({
              name: input.name ?? defaultName ?? guardrail.name,
              description:
                input.description === undefined ? guardrail.description : input.description || null,
              identity_key: identityKey,
              config: config ?? guardrail.config,
            })
            .where(eq(organization_guardrails.id, guardrail.id))
            .returning();
          await createAuditLog({
            action: 'organization.guardrail.update',
            ...auditEntry(ctx, input.organizationId),
            details: { id: 'guardrail.identity', type: row.type, name: row.name },
            message: `Updated ${describeGuardrail(row)}`,
            tx,
          });
          return row;
        });
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'This MCP server is already allowed.',
          });
        }
        throw error;
      }
      return serializeGuardrail(updated);
    }),

  setStatus: organizationAdminMutationProcedure
    .input(GuardrailIdInputSchema.extend({ status: GuardrailStatusSchema }))
    .mutation(async ({ input, ctx }) => {
      await requireGuardrailsOrganization(input.organizationId);
      const guardrail = await findGuardrail(input.organizationId, input.guardrailId);
      if (guardrail.status === input.status) return serializeGuardrail(guardrail);
      const updated = await db.transaction(async tx => {
        const [row] = await tx
          .update(organization_guardrails)
          .set({ status: input.status })
          .where(
            and(
              eq(organization_guardrails.organization_id, input.organizationId),
              eq(organization_guardrails.id, guardrail.id)
            )
          )
          .returning();
        if (!row) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Guardrail not found' });
        }
        await createAuditLog({
          action: 'organization.guardrail.update',
          ...auditEntry(ctx, input.organizationId),
          details: {
            id: 'guardrail.status',
            type: row.type,
            name: row.name,
            enabled: input.status === 'enabled',
          },
          message: `${input.status === 'enabled' ? 'Enabled' : 'Disabled'} ${describeGuardrail(row)}`,
          tx,
        });
        return row;
      });
      return serializeGuardrail(updated);
    }),

  listConnections: organizationAdminProcedure
    .input(
      z.object({
        ...ConnectionFilterShape,
        cursor: z
          .union([
            z.number().int().min(0).max(LEGACY_CONNECTIONS_CURSOR_MAX),
            z.string().max(CONNECTIONS_CURSOR_MAX_LENGTH),
          ])
          .nullish(),
      })
    )
    .query(async ({ input }) => {
      await requireGuardrailsOrganization(input.organizationId);
      const events = organization_mcp_connect_events;
      const cursor = parseConnectionsCursor(input.cursor);
      const filtered = input.decision !== undefined || input.client !== undefined;
      const eventDecisionFilter =
        input.decision !== undefined ? sql`AND ${events.decision} = ${input.decision}` : sql``;
      const eventClientFilter =
        input.client !== undefined ? sql`AND ${events.client} = ${input.client}` : sql``;
      // Keyset pagination avoids the legacy OFFSET skip and bounds the rows
      // returned, but finding each identity's latest timestamp still enumerates
      // every distinct identity (or matching decision/client combo) in the
      // organization. Page work is therefore O(distinct identities), independent
      // of cursor depth, until a per-identity latest-timestamp index exists.
      const identityCtes = filtered
        ? sql`
            connection_combos AS (
              (
                SELECT
                  ${events.identity_key} AS identity_key,
                  ${events.decision} AS decision,
                  ${events.client} AS client
                FROM ${events}
                WHERE ${events.organization_id} = ${input.organizationId}
                  ${eventDecisionFilter}
                  ${eventClientFilter}
                ORDER BY ${events.identity_key} ASC, ${events.decision} ASC, ${events.client} ASC
                LIMIT 1
              )
              UNION ALL
              SELECT
                next_row.next_tuple[1] AS identity_key,
                next_row.next_tuple[2] AS decision,
                next_row.next_tuple[3] AS client
              FROM connection_combos s
              CROSS JOIN LATERAL (
                SELECT (
                  SELECT ARRAY[${events.identity_key}, ${events.decision}, ${events.client}]
                  FROM ${events}
                  WHERE ${events.organization_id} = ${input.organizationId}
                    AND (${events.identity_key}, ${events.decision}, ${events.client})
                      > (s.identity_key, s.decision, s.client)
                    ${eventDecisionFilter}
                    ${eventClientFilter}
                  ORDER BY ${events.identity_key} ASC, ${events.decision} ASC, ${events.client} ASC
                  LIMIT 1
                ) AS next_tuple
              ) next_row
              WHERE s.identity_key IS NOT NULL
                AND next_row.next_tuple IS NOT NULL
            ),
            identity_last_seen AS (
              SELECT DISTINCT ON (c.identity_key)
                c.identity_key,
                latest.created_at AS last_seen_at,
                c.decision,
                c.client
              FROM connection_combos c
              CROSS JOIN LATERAL (
                SELECT ${events.created_at} AS created_at
                FROM ${events}
                WHERE ${events.organization_id} = ${input.organizationId}
                  AND ${events.identity_key} = c.identity_key
                  AND ${events.decision} = c.decision
                  AND ${events.client} = c.client
                ORDER BY ${events.created_at} DESC
                LIMIT 1
              ) latest
              WHERE c.identity_key IS NOT NULL
              ORDER BY
                c.identity_key ASC,
                latest.created_at DESC,
                c.decision ASC,
                c.client ASC
            )
          `
        : sql`
            connection_identities AS (
              (
                SELECT ${events.identity_key} AS identity_key
                FROM ${events}
                WHERE ${events.organization_id} = ${input.organizationId}
                ORDER BY ${events.identity_key} ASC
                LIMIT 1
              )
              UNION ALL
              SELECT next_row.next_identity AS identity_key
              FROM connection_identities s
              CROSS JOIN LATERAL (
                SELECT (
                  SELECT ${events.identity_key}
                  FROM ${events}
                  WHERE ${events.organization_id} = ${input.organizationId}
                    AND ${events.identity_key} > s.identity_key
                  ORDER BY ${events.identity_key} ASC
                  LIMIT 1
                ) AS next_identity
              ) next_row
              WHERE s.identity_key IS NOT NULL
                AND next_row.next_identity IS NOT NULL
            ),
            identity_last_seen AS (
              SELECT
                d.identity_key,
                latest.created_at AS last_seen_at
              FROM connection_identities d
              CROSS JOIN LATERAL (
                SELECT ${events.created_at} AS created_at
                FROM ${events}
                WHERE ${events.organization_id} = ${input.organizationId}
                  AND ${events.identity_key} = d.identity_key
                ORDER BY ${events.created_at} DESC
                LIMIT 1
              ) latest
              WHERE d.identity_key IS NOT NULL
            )
          `;
      const pagedColumns = filtered
        ? sql`identity_key, last_seen_at, decision, client`
        : sql`identity_key, last_seen_at`;
      const keysetWhere =
        cursor.kind === 'keyset'
          ? sql`
              WHERE (
                last_seen_at < ${cursor.lastSeenAt}::timestamptz
                OR (
                  last_seen_at = ${cursor.lastSeenAt}::timestamptz
                  AND identity_key > ${cursor.identityKey}
                )
              )
            `
          : sql``;
      const offsetClause =
        cursor.kind === 'offset' && cursor.offset > 0 ? sql`OFFSET ${cursor.offset}` : sql``;
      const { rows } = await db.execute<{
        identityKey: string;
        target: OrganizationMcpConnectTarget;
        serverName: string | null;
        clients: string[];
        allowedUsers: string | number;
        deniedUsers: string | number;
        lastSeenAt: string | Date;
        cursorLastSeenAt: string;
        isOnAllowedList: boolean;
      }>(sql`
        WITH RECURSIVE
        ${identityCtes},
        paged_connections AS (
          SELECT ${pagedColumns}
          FROM identity_last_seen
          ${keysetWhere}
          ORDER BY last_seen_at DESC, identity_key ASC
          LIMIT ${CONNECTIONS_PAGE_SIZE + 1}
          ${offsetClause}
        ),
        page_latest AS (
          SELECT
            p.identity_key,
            p.last_seen_at,
            latest.target,
            latest.server_name
          FROM paged_connections p
          CROSS JOIN LATERAL (
            SELECT
              ${events.target} AS target,
              ${events.server_name} AS server_name
            FROM ${events}
            WHERE ${events.organization_id} = ${input.organizationId}
              AND ${events.identity_key} = p.identity_key
              ${
                filtered
                  ? sql`AND ${events.decision} = p.decision AND ${events.client} = p.client`
                  : sql``
              }
            ORDER BY ${events.created_at} DESC, ${events.decision} ASC, ${events.client} ASC
            LIMIT 1
          ) latest
        ),
        page_connection_tuples AS (
          SELECT
            p.identity_key,
            first_row.first_tuple[1] AS decision,
            first_row.first_tuple[2] AS client,
            first_row.first_tuple[3] AS kilo_user_id
          FROM paged_connections p
          CROSS JOIN LATERAL (
            SELECT (
              SELECT ARRAY[${events.decision}, ${events.client}, ${events.kilo_user_id}]
              FROM ${events}
              WHERE ${events.organization_id} = ${input.organizationId}
                AND ${events.identity_key} = p.identity_key
                ${eventDecisionFilter}
                ${eventClientFilter}
              ORDER BY ${events.decision} ASC, ${events.client} ASC, ${events.kilo_user_id} ASC
              LIMIT 1
            ) AS first_tuple
          ) first_row
          UNION ALL
          SELECT
            s.identity_key,
            next_row.next_tuple[1] AS decision,
            next_row.next_tuple[2] AS client,
            next_row.next_tuple[3] AS kilo_user_id
          FROM page_connection_tuples s
          CROSS JOIN LATERAL (
            SELECT (
              SELECT ARRAY[${events.decision}, ${events.client}, ${events.kilo_user_id}]
              FROM ${events}
              WHERE ${events.organization_id} = ${input.organizationId}
                AND ${events.identity_key} = s.identity_key
                AND (${events.decision}, ${events.client}, ${events.kilo_user_id})
                  > (s.decision, s.client, s.kilo_user_id)
                ${eventDecisionFilter}
                ${eventClientFilter}
              ORDER BY ${events.decision} ASC, ${events.client} ASC, ${events.kilo_user_id} ASC
              LIMIT 1
            ) AS next_tuple
          ) next_row
          WHERE s.decision IS NOT NULL
            AND next_row.next_tuple IS NOT NULL
        ),
        grouped_connections AS (
          SELECT
            s.identity_key,
            array_agg(DISTINCT s.client ORDER BY s.client) AS clients,
            count(DISTINCT s.kilo_user_id) FILTER (WHERE s.decision = 'allowed') AS allowed_users,
            count(DISTINCT s.kilo_user_id) FILTER (WHERE s.decision = 'denied') AS denied_users
          FROM page_connection_tuples s
          WHERE s.decision IS NOT NULL
            ${input.decision !== undefined ? sql`AND s.decision = ${input.decision}` : sql``}
            ${input.client !== undefined ? sql`AND s.client = ${input.client}` : sql``}
          GROUP BY s.identity_key
        )
        SELECT
          page_latest.identity_key AS "identityKey",
          page_latest.target AS target,
          page_latest.server_name AS "serverName",
          grouped_connections.clients AS clients,
          grouped_connections.allowed_users AS "allowedUsers",
          grouped_connections.denied_users AS "deniedUsers",
          page_latest.last_seen_at AS "lastSeenAt",
          to_char(
            page_latest.last_seen_at AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
          ) AS "cursorLastSeenAt",
          EXISTS (
            SELECT 1
            FROM ${organization_guardrails}
            WHERE ${organization_guardrails.organization_id} = ${input.organizationId}
              AND ${organization_guardrails.type} = 'mcp'
              AND ${organization_guardrails.identity_key} = page_latest.identity_key
          ) AS "isOnAllowedList"
        FROM page_latest
        INNER JOIN grouped_connections
          ON grouped_connections.identity_key = page_latest.identity_key
        ORDER BY page_latest.last_seen_at DESC, page_latest.identity_key ASC
      `);
      const mapped = rows.map(row => ({
        identityKey: row.identityKey,
        target: row.target,
        serverName: row.serverName,
        clients: row.clients,
        allowedUsers: Number(row.allowedUsers),
        deniedUsers: Number(row.deniedUsers),
        lastSeenAt: toIsoString(row.lastSeenAt),
        cursorLastSeenAt: row.cursorLastSeenAt,
        isOnAllowedList: Boolean(row.isOnAllowedList),
      }));

      const page = mapped.slice(0, CONNECTIONS_PAGE_SIZE);
      const lastPageRow = page[page.length - 1];
      return {
        connections: page.map(row => ({
          identityKey: row.identityKey,
          target: row.target,
          serverName: row.serverName,
          clients: row.clients,
          allowedUsers: row.allowedUsers,
          deniedUsers: row.deniedUsers,
          lastSeenAt: row.lastSeenAt,
          isOnAllowedList: row.isOnAllowedList,
        })),
        nextCursor:
          mapped.length > CONNECTIONS_PAGE_SIZE && lastPageRow && cursor.kind === 'offset'
            ? cursor.offset + CONNECTIONS_PAGE_SIZE
            : null,
        nextPageCursor:
          mapped.length > CONNECTIONS_PAGE_SIZE && lastPageRow
            ? encodeConnectionsCursor(lastPageRow.cursorLastSeenAt, lastPageRow.identityKey)
            : null,
      };
    }),

  connectionUsers: organizationAdminProcedure
    .input(z.object({ ...ConnectionFilterShape, identityKey: McpIdentityKeySchema }))
    .query(async ({ input }) => {
      await requireGuardrailsOrganization(input.organizationId);
      const events = organization_mcp_connect_events;
      const lastSeen = sql`max(${events.created_at})`;
      const aggregated = db
        .select({
          userId: events.kilo_user_id,
          client: events.client,
          decision: events.decision,
          connects: count().as('connects'),
          lastSeenAt: sql<string | Date>`${lastSeen}`.as('lastSeenAt'),
        })
        .from(events)
        .where(
          and(
            connectionFilters(input.organizationId, input),
            eq(events.identity_key, input.identityKey)
          )
        )
        .groupBy(events.kilo_user_id, events.client, events.decision)
        .orderBy(desc(lastSeen), asc(events.kilo_user_id))
        .limit(CONNECTION_USERS_LIMIT)
        .as('connection_user_groups');
      const rows = await db
        .select({
          userId: aggregated.userId,
          name: kilocode_users.google_user_name,
          email: kilocode_users.google_user_email,
          client: aggregated.client,
          decision: aggregated.decision,
          connects: sql<number>`${aggregated.connects}`.mapWith(Number),
          lastSeenAt: sql<string | Date>`${aggregated.lastSeenAt}`.mapWith(toIsoString),
        })
        .from(aggregated)
        .leftJoin(kilocode_users, eq(kilocode_users.id, aggregated.userId))
        .orderBy(desc(sql`${aggregated.lastSeenAt}`), asc(aggregated.userId));
      return { users: rows };
    }),

  approveConnection: organizationAdminMutationProcedure
    .input(z.object({ identityKey: McpIdentityKeySchema }))
    .mutation(async ({ input, ctx }) => {
      await requireGuardrailsOrganization(input.organizationId);
      const [latest] = await db
        .select({
          target: organization_mcp_connect_events.target,
          serverName: organization_mcp_connect_events.server_name,
        })
        .from(organization_mcp_connect_events)
        .where(
          and(
            eq(organization_mcp_connect_events.organization_id, input.organizationId),
            eq(organization_mcp_connect_events.identity_key, input.identityKey)
          )
        )
        .orderBy(desc(organization_mcp_connect_events.created_at))
        .limit(1);
      if (!latest) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No connections found for this server.',
        });
      }

      const target = latest.target;
      const match = await findMcpCatalogMatch(target);
      const guardrail = await createGuardrail({
        ctx,
        organizationId: input.organizationId,
        type: 'mcp',
        target,
        name: approvedName(match?.item.name, latest.serverName, target),
        description: match?.item.description.trim().slice(0, 500) || null,
        source: match
          ? { registry: match.item.source, id: match.item.sourceId }
          : { registry: 'custom', id: null },
        versionSpec: null,
        auditVerb: 'Approved',
      });
      return { guardrail, matchedRegistry: match ? match.item.source : null };
    }),

  delete: organizationAdminMutationProcedure
    .input(GuardrailIdInputSchema)
    .mutation(async ({ input, ctx }) => {
      await requireGuardrailsOrganization(input.organizationId);
      return await db.transaction(async tx => {
        const [guardrail] = await tx
          .delete(organization_guardrails)
          .where(
            and(
              eq(organization_guardrails.organization_id, input.organizationId),
              eq(organization_guardrails.id, input.guardrailId)
            )
          )
          .returning();
        if (!guardrail) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Guardrail not found' });
        }
        await createAuditLog({
          action: 'organization.guardrail.remove',
          ...auditEntry(ctx, input.organizationId),
          details: { id: 'guardrail.identity', type: guardrail.type, name: guardrail.name },
          message: `Removed ${describeGuardrail(guardrail)}`,
          tx,
        });
        return { id: guardrail.id };
      });
    }),
});
