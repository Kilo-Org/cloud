import * as z from 'zod';
import { AutoRouterSchema, AutoRoutingModeSchema } from './router';
import { OwnerIdentityShape, OwnerTypeSchema, type OwnerType } from './owner';
import { ClassifierSubtaskTypeSchema, ClassifierTaskTypeSchema } from './taxonomy';
import { VariantSchema } from './reasoning';
import { addDuplicateKeyIssues } from './duplicate-keys';
import {
  CUSTOM_ROUTER_MODEL_PREFIX,
  ORG_CUSTOM_ROUTER_MODEL_PREFIX,
  RESERVED_USER_CUSTOM_ROUTER_SLUG,
} from '@kilocode/app-shared/organizations/model-access';
import { isDirectByokModelId } from '@kilocode/app-shared/organizations/model-access-providers';
import {
  ALIAS_MODEL_PREFIX,
  CLIENT_CANDIDATE_PREFIX,
  isConcreteModelId,
  isVirtualAutoModelId,
} from './virtual-auto-model';
import {
  AllowedClassifiersSchema,
  ClassifierProviderSchema,
  RegionalClassifiersSchema,
} from './classifier-policy';
import { BenchmarkProfileFailureClassSchema, BenchmarkProfileFailureSchema } from './benchmark';
import { BENCHMARK_PROJECT_SLUG_PATTERN } from '@kilocode/app-shared/utils';
import { GATEWAY_HEADER_VALUE_MAX_LENGTH } from './header-limits';

// ADR 0005: docs/adr/0005-custom-auto-routers.md

export {
  CUSTOM_ROUTER_MODEL_PREFIX,
  ORG_CUSTOM_ROUTER_MODEL_PREFIX,
  RESERVED_USER_CUSTOM_ROUTER_SLUG,
};
export const MAX_CUSTOM_ROUTERS_PER_OWNER = 10;
export const MAX_CUSTOM_ROUTER_ENTRIES = 20;
export const MAX_CUSTOM_ROUTER_NAME_LENGTH = 100;
export const CUSTOM_ROUTER_SLUG_PATTERN = BENCHMARK_PROJECT_SLUG_PATTERN;

// Shares the gateway's client header cap; bounded fields keep serialized classifier usage
// records compact for Durable Object storage.
export const MAX_DECIDE_METADATA_LENGTH = GATEWAY_HEADER_VALUE_MAX_LENGTH;

// Entry fields are client-supplied and stored verbatim, so each one carries an explicit bound.
// Every limit sits far above the real catalogs: gateway and CLI provider/model IDs are well under
// half of them, real context windows stay under 2M tokens, and real prices under $1k per MTok.
export const MAX_CUSTOM_ROUTER_MODEL_ID_LENGTH = 200;
export const MAX_CUSTOM_ROUTER_PROVIDER_ID_LENGTH = 100;
export const MAX_CLIENT_VARIANTS = 20;
export const MAX_CLIENT_VARIANT_LENGTH = 100;
export const MAX_CLIENT_INPUT_MODALITIES = 10;
export const MAX_CLIENT_INPUT_MODALITY_LENGTH = 50;
export const MAX_CLIENT_CONTEXT_LENGTH = 10_000_000;
export const MAX_CLIENT_PRICE_PER_MTOK_USD = 1_000_000;
// `gateway:<model>` or `client:<provider>/<model>` at the bounds above.
export const MAX_CUSTOM_ROUTER_ENTRY_KEY_LENGTH = 320;

export const CustomRouterSlugSchema = z.string().regex(CUSTOM_ROUTER_SLUG_PATTERN);

export const CustomRouterReferenceSchema = z
  .object({
    scope: OwnerTypeSchema,
    slug: CustomRouterSlugSchema,
  })
  .superRefine((reference, ctx) => {
    addReservedSlugIssue(reference.scope, reference.slug, ctx);
  });
export type CustomRouterReference = z.infer<typeof CustomRouterReferenceSchema>;

export function isCustomRouterModelId(model: string): boolean {
  return model.startsWith(CUSTOM_ROUTER_MODEL_PREFIX);
}

export function parseCustomRouterModelId(model: string): CustomRouterReference | null {
  if (!isCustomRouterModelId(model)) return null;
  const reference: CustomRouterReference = model.startsWith(ORG_CUSTOM_ROUTER_MODEL_PREFIX)
    ? { scope: 'org', slug: model.slice(ORG_CUSTOM_ROUTER_MODEL_PREFIX.length) }
    : { scope: 'user', slug: model.slice(CUSTOM_ROUTER_MODEL_PREFIX.length) };
  return CustomRouterReferenceSchema.safeParse(reference).success ? reference : null;
}

export function customRouterModelId(scope: OwnerType, slug: string): string {
  return `${scope === 'org' ? ORG_CUSTOM_ROUTER_MODEL_PREFIX : CUSTOM_ROUTER_MODEL_PREFIX}${slug}`;
}

function addReservedSlugIssue(scope: OwnerType, slug: string, ctx: z.RefinementCtx): void {
  if (scope === 'user' && slug === RESERVED_USER_CUSTOM_ROUTER_SLUG) {
    ctx.addIssue({
      code: 'custom',
      path: ['slug'],
      message: `Slug ${RESERVED_USER_CUSTOM_ROUTER_SLUG} is reserved for organization routers and cannot be used by personal routers`,
    });
  }
}

const ModelIdSchema = z.string().trim().min(1);
export { ALIAS_MODEL_PREFIX, CLIENT_CANDIDATE_PREFIX } from './virtual-auto-model';
// Provider IDs must not contain '/': the entry key splits at the first '/'.
const ClientProviderIdSchema = z
  .string()
  .trim()
  .min(1)
  .refine(provider => !provider.includes('/'), 'Provider ID must not contain /');

const GatewayModelIdSchema = ModelIdSchema.refine(
  model => !model.startsWith(CLIENT_CANDIDATE_PREFIX),
  'Gateway model ID must not start with client:'
);

// A platform model whose global measurement a linked entry reuses for its same-name variants.
export const MeasuredAsModelIdSchema = GatewayModelIdSchema.refine(
  model => !isVirtualAutoModelId(model),
  'measuredAs must name a concrete platform model'
);

// The client prefix is reserved so candidate model strings stay injective.
const GatewayCustomRouterEntryRefSchema = z.object({
  kind: z.literal('gateway'),
  model: GatewayModelIdSchema,
});

/**
 * A concrete target kept by a pool after an alias moves (ADR 0005). The server records an
 * observed target at promotion or a confirmed target after the owner clicks. Clients cannot
 * write either. A confirmation takes precedence over an observation and orders later callbacks.
 * Pins without a confirmation time are older than every confirmation.
 */
export const CustomRouterServingPinSchema = z.object({
  model: z
    .string()
    .trim()
    .min(1)
    .refine(model => !isVirtualAutoModelId(model), 'servingPin must name a concrete model'),
  pinnedAt: z.iso.datetime(),
  requestId: z.uuid().optional(),
  confirmedAt: z.iso.datetime().optional(),
  source: z.literal('observed').optional(),
});
export type CustomRouterServingPin = z.infer<typeof CustomRouterServingPinSchema>;

export const GatewayCustomRouterEntrySchema = GatewayCustomRouterEntryRefSchema.extend({
  measuredAs: MeasuredAsModelIdSchema.optional(),
  servingPin: CustomRouterServingPinSchema.optional(),
});
export type GatewayCustomRouterEntry = z.infer<typeof GatewayCustomRouterEntrySchema>;

export const ClientModelCapabilitiesSchema = z.object({
  contextLength: z.number().int().positive().nullable(),
  inputModalities: z.array(z.string().trim().min(1)),
  toolCall: z.boolean(),
  reasoning: z.boolean(),
});
export type ClientModelCapabilities = z.infer<typeof ClientModelCapabilitiesSchema>;

export const ClientModelPricingSchema = z.object({
  inputPerMTokUsd: z.number().nonnegative(),
  outputPerMTokUsd: z.number().nonnegative(),
  cacheReadPerMTokUsd: z.number().nonnegative().optional(),
});
export type ClientModelPricing = z.infer<typeof ClientModelPricingSchema>;

export const ClientCustomRouterEntrySchema = z.object({
  kind: z.literal('client'),
  provider: ClientProviderIdSchema,
  model: ModelIdSchema,
  // Empty means the model has one null variant.
  variants: z
    .array(z.string().trim().min(1))
    .refine(variants => new Set(variants).size === variants.length, 'Variants must be unique'),
  capabilities: ClientModelCapabilitiesSchema,
  // Null means the model costs $0.
  pricing: ClientModelPricingSchema.nullable(),
  measuredAs: MeasuredAsModelIdSchema.optional(),
});
export type ClientCustomRouterEntry = z.infer<typeof ClientCustomRouterEntrySchema>;

export const CustomRouterEntrySchema = z.discriminatedUnion('kind', [
  GatewayCustomRouterEntrySchema,
  ClientCustomRouterEntrySchema,
]);
export type CustomRouterEntry = z.infer<typeof CustomRouterEntrySchema>;

export const CustomRouterClientEntryIdSchema = z.object({
  provider: ClientProviderIdSchema,
  model: ModelIdSchema,
});
export type CustomRouterClientEntryId = z.infer<typeof CustomRouterClientEntryIdSchema>;

export const CustomRouterEntryRefSchema = z.discriminatedUnion('kind', [
  GatewayCustomRouterEntryRefSchema,
  CustomRouterClientEntryIdSchema.extend({ kind: z.literal('client') }),
]);
export type CustomRouterEntryRef = z.infer<typeof CustomRouterEntryRefSchema>;

// The ref keeps only what names the entry: it drops the fields that only the
// full entry carries (`measuredAs`, `variants`, `capabilities`, `pricing`).
export function toCustomRouterEntryRef(
  entry: CustomRouterEntry | CustomRouterEntryRef
): CustomRouterEntryRef {
  return entry.kind === 'gateway'
    ? { kind: 'gateway', model: entry.model }
    : { kind: 'client', provider: entry.provider, model: entry.model };
}

export function customRouterEntryKey(entry: CustomRouterEntryRef): string {
  return entry.kind === 'gateway'
    ? `gateway:${entry.model}`
    : `${CLIENT_CANDIDATE_PREFIX}${entry.provider}/${entry.model}`;
}

// Custom routing tables and decisions name a client entry `client:<provider>/<model>`, so policy
// deny lists keyed by gateway model IDs never match a client entry.
export function customRouterCandidateModel(entry: CustomRouterEntryRef): string {
  return entry.kind === 'gateway' ? entry.model : customRouterEntryKey(entry);
}

/**
 * A decision's `model` must name the candidate its `entry` resolves to — or, for a gateway entry
 * that carries a serving pin, the pinned concrete target the entry dispatches. Both serving paths
 * re-check that pin against the saved pool, so a decision can never name a target the entry does
 * not pin.
 *
 * Both decision schemas call this function, so a change to the condition, the
 * issue path, or the message cannot leave one schema behind. `entry` is optional
 * because the gateway decision schema still accepts a decision without one.
 */
export function refineEntryModelMatch(
  decision: {
    model: string;
    entry?: CustomRouterEntryRef | undefined;
    servingPin?: CustomRouterServingPin | undefined;
  },
  ctx: z.RefinementCtx
): void {
  if (decision.entry == null) return;
  if (decision.servingPin) {
    if (decision.entry.kind !== 'gateway') {
      ctx.addIssue({
        code: 'custom',
        path: ['servingPin'],
        message: 'servingPin needs a gateway entry',
      });
    } else if (decision.model !== decision.servingPin.model) {
      ctx.addIssue({ code: 'custom', path: ['model'], message: 'model must match servingPin' });
    }
    return;
  }
  if (decision.model !== customRouterCandidateModel(decision.entry)) {
    ctx.addIssue({ code: 'custom', path: ['model'], message: 'model must match entry' });
  }
}

export function parseCustomRouterCandidateModel(model: string): CustomRouterEntryRef | null {
  if (!model.startsWith(CLIENT_CANDIDATE_PREFIX)) {
    const gateway = GatewayCustomRouterEntryRefSchema.safeParse({ kind: 'gateway', model });
    return gateway.success ? gateway.data : null;
  }
  const id = model.slice(CLIENT_CANDIDATE_PREFIX.length);
  const separator = id.indexOf('/');
  if (separator === -1) return null;
  const client = CustomRouterEntryRefSchema.safeParse({
    kind: 'client',
    provider: id.slice(0, separator),
    model: id.slice(separator + 1),
  });
  return client.success && customRouterCandidateModel(client.data) === model ? client.data : null;
}

export const CustomRouterEntriesSchema = z
  .array(CustomRouterEntrySchema)
  .min(1)
  .max(MAX_CUSTOM_ROUTER_ENTRIES)
  .superRefine((entries, ctx) => {
    addDuplicateKeyIssues(entries, ctx, customRouterEntryKey, {
      message: key => `Duplicate entry ${key}`,
    });
  });

function addIssue(ctx: z.RefinementCtx, path: (string | number)[], message: string): void {
  ctx.addIssue({ code: 'custom', path, message });
}

/**
 * Client-supplied entries carry an explicit budget on write. Read schemas stay permissive so rows
 * stored before the budget existed keep parsing in the worker and in list responses.
 */
function validateEntryBudget(
  entry: CustomRouterEntry,
  ctx: z.RefinementCtx,
  prefix: readonly (string | number)[] = []
): void {
  const path = (...parts: (string | number)[]) => [...prefix, ...parts];
  if (
    entry.measuredAs !== undefined &&
    entry.measuredAs.length > MAX_CUSTOM_ROUTER_MODEL_ID_LENGTH
  ) {
    addIssue(
      ctx,
      path('measuredAs'),
      `Too big: expected measuredAs to have <=${MAX_CUSTOM_ROUTER_MODEL_ID_LENGTH} characters`
    );
  }
  // A client entry reports its provider bound before the model bound, so that check stays
  // ahead of the shared model guard. The model guard itself is written once for both kinds.
  if (entry.kind === 'client' && entry.provider.length > MAX_CUSTOM_ROUTER_PROVIDER_ID_LENGTH) {
    addIssue(
      ctx,
      path('provider'),
      `Too big: expected provider to have <=${MAX_CUSTOM_ROUTER_PROVIDER_ID_LENGTH} characters`
    );
  }
  if (entry.model.length > MAX_CUSTOM_ROUTER_MODEL_ID_LENGTH) {
    addIssue(
      ctx,
      path('model'),
      `Too big: expected model to have <=${MAX_CUSTOM_ROUTER_MODEL_ID_LENGTH} characters`
    );
  }
  if (entry.kind === 'gateway') {
    return;
  }
  if (entry.variants.length > MAX_CLIENT_VARIANTS) {
    addIssue(ctx, path('variants'), `Too big: expected at most ${MAX_CLIENT_VARIANTS} variants`);
  }
  entry.variants.forEach((variant, index) => {
    if (variant.length > MAX_CLIENT_VARIANT_LENGTH) {
      addIssue(
        ctx,
        path('variants', index),
        `Too big: expected a variant to have <=${MAX_CLIENT_VARIANT_LENGTH} characters`
      );
    }
  });
  const { contextLength, inputModalities } = entry.capabilities;
  if (contextLength !== null && contextLength > MAX_CLIENT_CONTEXT_LENGTH) {
    addIssue(
      ctx,
      path('capabilities', 'contextLength'),
      `Too big: expected contextLength to be <=${MAX_CLIENT_CONTEXT_LENGTH}`
    );
  }
  if (inputModalities.length > MAX_CLIENT_INPUT_MODALITIES) {
    addIssue(
      ctx,
      path('capabilities', 'inputModalities'),
      `Too big: expected at most ${MAX_CLIENT_INPUT_MODALITIES} input modalities`
    );
  }
  inputModalities.forEach((modality, index) => {
    if (modality.length > MAX_CLIENT_INPUT_MODALITY_LENGTH) {
      addIssue(
        ctx,
        path('capabilities', 'inputModalities', index),
        `Too big: expected a modality to have <=${MAX_CLIENT_INPUT_MODALITY_LENGTH} characters`
      );
    }
  });
  if (entry.pricing) {
    for (const [field, value] of Object.entries(entry.pricing)) {
      if (value === undefined) continue;
      if (!Number.isFinite(value) || value > MAX_CLIENT_PRICE_PER_MTOK_USD) {
        addIssue(
          ctx,
          path('pricing', field),
          `Expected ${field} to be finite and <=${MAX_CLIENT_PRICE_PER_MTOK_USD}`
        );
      }
    }
  }
}

/** `servingPin` is written only by the benchmark settlement; a client copy is ignored. */
function stripServingPin(entry: CustomRouterEntry): CustomRouterEntry {
  if (entry.kind !== 'gateway' || entry.servingPin === undefined) return entry;
  const { servingPin: _ignored, ...rest } = entry;
  return rest;
}

/**
 * An alias is a `~` model id whose target moves. A stored target is concrete: it is neither
 * another alias, a client candidate, nor a reserved `kilo-auto/` model. `storedAliasTarget` in the
 * gateway and the benchmark's catalog resolution apply the same rule, so both sides of a dispatch
 * agree on when a target is unproven.
 */
export function isConcreteAliasTarget(target: string): boolean {
  return isConcreteModelId(target);
}

/**
 * The alias-to-concrete-target map a pool needs to rank the target it would actually dispatch.
 * Server-to-server only, and it can never widen a pool: `poolAliasTargets` keeps only keys that
 * are gateway alias entries of the definition it is given, and every target must be a concrete id.
 */
export const CustomRouterAliasTargetsSchema = z
  .record(GatewayModelIdSchema, GatewayModelIdSchema)
  .superRefine((targets, ctx) => {
    if (Object.keys(targets).length > MAX_CUSTOM_ROUTER_ENTRIES) {
      addIssue(ctx, [], `Too big: expected at most ${MAX_CUSTOM_ROUTER_ENTRIES} alias targets`);
    }
    for (const [alias, target] of Object.entries(targets)) {
      if (!alias.startsWith(ALIAS_MODEL_PREFIX)) {
        addIssue(ctx, [alias], 'Alias targets are keyed by a ~ alias');
      }
      if (!isConcreteAliasTarget(target)) {
        addIssue(ctx, [alias], `Alias ${alias} target must name a concrete model`);
      }
    }
  });
export type CustomRouterAliasTargets = z.infer<typeof CustomRouterAliasTargetsSchema>;

/**
 * The alias targets of one saved pool that a caller may rely on, restricted to that pool's own
 * gateway alias entries. A definition is required: without it an unrestrained map could name a
 * target no entry of this request can dispatch.
 */
export function poolAliasTargets(
  router: Pick<CustomRouterDefinition, 'entries'>,
  aliasTargets: ReadonlyMap<string, string>
): Map<string, string> {
  const aliases = new Set(
    router.entries.flatMap(entry =>
      entry.kind === 'gateway' && entry.model.startsWith(ALIAS_MODEL_PREFIX) ? [entry.model] : []
    )
  );
  return new Map(
    [...aliasTargets].filter(
      ([alias, target]) => aliases.has(alias) && isConcreteAliasTarget(target)
    )
  );
}

export const CustomRouterWriteEntriesSchema = CustomRouterEntriesSchema.transform(entries =>
  entries.map(stripServingPin)
).superRefine((entries, ctx) => {
  entries.forEach((entry, index) => validateEntryBudget(entry, ctx, [index]));
});

const ClientCustomRouterWriteEntrySchema = ClientCustomRouterEntrySchema.superRefine((entry, ctx) =>
  validateEntryBudget(entry, ctx)
);

function addDefaultEntryIssue(
  entries: readonly CustomRouterEntryRef[],
  defaultEntryKey: string,
  ctx: z.RefinementCtx
): void {
  if (!entries.some(entry => customRouterEntryKey(entry) === defaultEntryKey)) {
    ctx.addIssue({
      code: 'custom',
      path: ['defaultEntryKey'],
      message: 'defaultEntryKey must name a pool entry',
    });
  }
}

const CustomRouterNameSchema = z.string().trim().min(1).max(MAX_CUSTOM_ROUTER_NAME_LENGTH);
const EntryKeySchema = z.string().min(1);
const WriteEntryKeySchema = EntryKeySchema.max(MAX_CUSTOM_ROUTER_ENTRY_KEY_LENGTH);

export const CustomRouterDefinitionSchema = z
  .object({
    id: z.uuid(),
    ...OwnerIdentityShape,
    slug: CustomRouterSlugSchema,
    name: CustomRouterNameSchema,
    baseRouter: AutoRouterSchema,
    mode: AutoRoutingModeSchema,
    entries: CustomRouterEntriesSchema,
    defaultEntryKey: EntryKeySchema,
  })
  .superRefine((definition, ctx) => {
    addReservedSlugIssue(definition.ownerType, definition.slug, ctx);
    addDefaultEntryIssue(definition.entries, definition.defaultEntryKey, ctx);
  });
export type CustomRouterDefinition = z.infer<typeof CustomRouterDefinitionSchema>;

// Public auto-routing worker API (CLI path).

export const CUSTOM_ROUTER_DECIDE_PATH = '/v1/decide';
export const CUSTOM_ROUTER_EVAL_PLAN_PATH = '/v1/eval/plan';
export const CUSTOM_ROUTER_EVAL_CASE_PATH = '/v1/eval/case';
export const CUSTOM_ROUTER_EVAL_RESULT_PATH = '/v1/eval/result';
export const AUTO_ROUTING_ORGANIZATION_HEADER = 'X-KiloCode-OrganizationId';

export const CustomRouterErrorCodeSchema = z.enum([
  'unauthorized',
  'forbidden',
  'router_not_found',
  'invalid_request',
  'insufficient_balance',
  'quota_exceeded',
  'custom_router_unavailable',
  'stale_engine_identity',
  'internal_error',
]);
export type CustomRouterErrorCode = z.infer<typeof CustomRouterErrorCodeSchema>;

export const CUSTOM_ROUTER_ERROR_HTTP_STATUS = {
  unauthorized: 401,
  forbidden: 403,
  router_not_found: 404,
  invalid_request: 400,
  insufficient_balance: 402,
  quota_exceeded: 429,
  custom_router_unavailable: 422,
  stale_engine_identity: 409,
  internal_error: 500,
} as const satisfies Record<CustomRouterErrorCode, number>;

export const CustomRouterErrorResponseSchema = z.object({
  error: z.object({
    code: CustomRouterErrorCodeSchema,
    message: z.string(),
    // quota_exceeded only: ISO time when the owner may request new benchmarks.
    retryAt: z.string().optional(),
  }),
});
export type CustomRouterErrorResponse = z.infer<typeof CustomRouterErrorResponseSchema>;

const OptionalIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_DECIDE_METADATA_LENGTH)
  .nullable()
  .optional();

export const CustomRouterDecideRequestSchema = z.object({
  model: z
    .string()
    .refine(model => parseCustomRouterModelId(model) !== null, 'Not a custom router model ID'),
  messages: z.array(z.unknown()),
  tools: z.array(z.unknown()).optional(),
  sessionId: z.string().trim().min(1).max(MAX_DECIDE_METADATA_LENGTH).nullable(),
  machineId: OptionalIdSchema,
  clientRequestId: OptionalIdSchema,
  // CLI session mode, mirrored from the gateway payload. It never overrides the router's mode.
  mode: OptionalIdSchema,
  clientEntries: z.array(CustomRouterClientEntryIdSchema).max(MAX_CUSTOM_ROUTER_ENTRIES),
});
export type CustomRouterDecideRequest = z.infer<typeof CustomRouterDecideRequestSchema>;

export const CustomRouterDecisionSchema = z
  .object({
    entry: CustomRouterEntryRefSchema,
    model: z.string().min(1),
    // Present when the decision dispatches a pinned target instead of the entry's pool model.
    servingPin: CustomRouterServingPinSchema.optional(),
    variant: VariantSchema,
    stale: z.boolean(),
    // True when no routing decision named a servable entry, so the default or first servable
    // entry was used. taskType and subtaskType still report the classification, if any.
    fallback: z.boolean(),
    // True only when a pinned alias entry had to serve its live alias target because the pinned
    // concrete target left the catalog. Optional so a not-yet-redeployed worker still parses.
    servingFallback: z.literal(true).optional(),
    sticky: z.boolean(),
    taskType: ClassifierTaskTypeSchema.nullable(),
    subtaskType: ClassifierSubtaskTypeSchema.nullable(),
    tableVersion: z.string().nullable(),
  })
  .superRefine((decision, ctx) => {
    refineEntryModelMatch(decision, ctx);
  });
export type CustomRouterDecision = z.infer<typeof CustomRouterDecisionSchema>;

export const CustomRouterDecideResponseSchema = z.object({
  decision: CustomRouterDecisionSchema,
  // Signed decision token; the CLI forwards it in AUTO_DECISION_HEADER for gateway picks.
  decisionId: z.string().min(1),
});
export type CustomRouterDecideResponse = z.infer<typeof CustomRouterDecideResponseSchema>;

// Decision token shared by the auto-routing worker (signer) and the gateway (verifier).

export const AUTO_DECISION_HEADER = 'x-kilo-auto-decision';
export const AUTO_DECISION_TTL_MS = 5 * 60 * 1000;
const AUTO_DECISION_CLOCK_SKEW_MS = 30 * 1000;
const AUTO_DECISION_TOKEN_VERSION = 'v1';

export const AutoDecisionPayloadSchema = z
  .object({
    userId: z.string().min(1),
    organizationId: z.string().min(1).nullable(),
    routerModelId: z.string().min(1),
    model: z.string().min(1),
    variant: z.string().min(1).nullable(),
    // The saved gateway entry this decision's pool picked, so the gateway re-checks that pool
    // instead of trusting the token's model alone.
    entryModel: z.string().min(1).optional(),
    // Signed only when the entry's pinned target left the catalog and its live alias target
    // served instead; without it a bare alias under a saved pin is stale, not a fallback.
    servingFallback: z.literal(true).optional(),
    // The saved pin the fallback was proven against, so it cannot authorize another entry.
    servingPinModel: z.string().min(1).optional(),
    // The concrete target the alias's stored target proved at signing. A move after signing would
    // serve a different model than the worker ranked, so the target is signed and re-checked.
    servingFallbackTarget: z.string().min(1).optional(),
    // Epoch milliseconds.
    expiresAt: z.number().int().nonnegative(),
  })
  .superRefine((payload, ctx) => {
    if (payload.servingFallback === undefined) {
      for (const field of ['servingPinModel', 'servingFallbackTarget'] as const) {
        if (payload[field] !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `${field} needs servingFallback`,
          });
        }
      }
      return;
    }
    for (const field of ['entryModel', 'servingPinModel', 'servingFallbackTarget'] as const) {
      if (payload[field] === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `servingFallback needs ${field}`,
        });
      }
    }
  });
export type AutoDecisionPayload = z.infer<typeof AutoDecisionPayloadSchema>;

export type AutoDecisionVerification =
  | { ok: true; payload: AutoDecisionPayload }
  | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' };

const textEncoder = new TextEncoder();
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL_PATTERN.test(value)) return null;
  try {
    const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), char =>
      char.charCodeAt(0)
    );
    // Reject non-canonical encodings so one signature has exactly one token text.
    return base64UrlEncode(bytes) === value ? bytes : null;
  } catch {
    return null;
  }
}

function importDecisionKey(secret: string) {
  if (secret.length === 0) throw new Error('Auto decision secret must not be empty');
  return crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

export async function signAutoDecision(
  payload: AutoDecisionPayload,
  secret: string
): Promise<string> {
  const body = `${AUTO_DECISION_TOKEN_VERSION}.${base64UrlEncode(
    textEncoder.encode(JSON.stringify(AutoDecisionPayloadSchema.parse(payload)))
  )}`;
  const key = await importDecisionKey(secret);
  const signature = await crypto.subtle.sign('HMAC', key, textEncoder.encode(body));
  return `${body}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export async function verifyAutoDecision(
  token: string,
  secret: string,
  nowMs: number
): Promise<AutoDecisionVerification> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== AUTO_DECISION_TOKEN_VERSION) {
    return { ok: false, reason: 'malformed' };
  }
  const [version, encodedPayload, encodedSignature] = parts;
  if (version === undefined || encodedPayload === undefined || encodedSignature === undefined) {
    return { ok: false, reason: 'malformed' };
  }
  const payloadBytes = base64UrlDecode(encodedPayload);
  const signature = base64UrlDecode(encodedSignature);
  if (payloadBytes === null || signature === null) return { ok: false, reason: 'malformed' };
  const key = await importDecisionKey(secret);
  // WebCrypto HMAC verify compares in constant time.
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    signature,
    textEncoder.encode(`${version}.${encodedPayload}`)
  );
  if (!valid) return { ok: false, reason: 'bad_signature' };
  let json: unknown;
  try {
    json = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(payloadBytes)
    );
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const payload = AutoDecisionPayloadSchema.safeParse(json);
  if (!payload.success) return { ok: false, reason: 'malformed' };
  if (payload.data.expiresAt <= nowMs) return { ok: false, reason: 'expired' };
  // The signer never issues a longer lifetime; the margin covers clock skew between the
  // signing worker and the verifying gateway.
  if (payload.data.expiresAt > nowMs + AUTO_DECISION_TTL_MS + AUTO_DECISION_CLOCK_SKEW_MS) {
    return { ok: false, reason: 'malformed' };
  }
  return { ok: true, payload: payload.data };
}

// Client eval API: public on the auto-routing worker, forwarded to the benchmark worker.
// Golden answers and checks never appear in these schemas (ADR 0005 invariant 3).

export const MAX_CLIENT_EVAL_OUTPUT_LENGTH = 1_000_000;

const RouterIdSchema = z.uuid();
const CaseIdSchema = z.string().trim().min(1);
const RepetitionSchema = z.number().int().nonnegative();

/** The measured identity of one plan item; an upload echoes exactly this. */
const ClientEvalItemIdentityShape = {
  entry: CustomRouterEntryRefSchema,
  variant: VariantSchema,
  caseId: CaseIdSchema,
  rep: RepetitionSchema,
};

export const ClientEvalPlanRequestSchema = z.object({
  routerId: RouterIdSchema,
});
export type ClientEvalPlanRequest = z.infer<typeof ClientEvalPlanRequestSchema>;

export const ClientEvalPlanItemSchema = z.object(ClientEvalItemIdentityShape);
export type ClientEvalPlanItem = z.infer<typeof ClientEvalPlanItemSchema>;

export const ClientEvalPairSchema = z.object({
  entry: CustomRouterEntryRefSchema,
  variant: VariantSchema,
});
export type ClientEvalPair = z.infer<typeof ClientEvalPairSchema>;

export const ClientEvalPlanResponseSchema = z.object({
  baseRouter: AutoRouterSchema,
  engineIdentity: z.string().min(1),
  repetitions: z.number().int().positive(),
  items: z.array(ClientEvalPlanItemSchema),
  // Pairs whose newest measurement is from an older engine identity. They keep serving, flagged
  // stale, until the plan's items for them are uploaded.
  staleEntries: z.array(ClientEvalPairSchema).default([]),
});
export type ClientEvalPlanResponse = z.infer<typeof ClientEvalPlanResponseSchema>;

export const ClientEvalCaseRequestSchema = z.object({
  routerId: RouterIdSchema,
  caseId: CaseIdSchema,
});
export type ClientEvalCaseRequest = z.infer<typeof ClientEvalCaseRequestSchema>;

export const ClientEvalCaseResponseSchema = z.object({
  caseId: CaseIdSchema,
  baseRouter: AutoRouterSchema,
  // The exact `kilo run` prompt the platform container sends for this case. The CLI must pass it
  // verbatim so client and platform measurements in one custom router share byte-identical prompts.
  prompt: z.string().min(1),
  timeoutMs: z.number().int().positive(),
});
export type ClientEvalCaseResponse = z.infer<typeof ClientEvalCaseResponseSchema>;

export const ClientEvalResultUploadSchema = z.object({
  routerId: RouterIdSchema,
  engineIdentity: z.string().min(1),
  ...ClientEvalItemIdentityShape,
  output: z.string().max(MAX_CLIENT_EVAL_OUTPUT_LENGTH),
  costUsd: z.number().nonnegative(),
  durationMs: z.number().nonnegative(),
  // Null when the process was killed without an exit code.
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
});
export type ClientEvalResultUpload = z.infer<typeof ClientEvalResultUploadSchema>;

export const ClientEvalResultResponseSchema = z.object({
  score: z.number().min(0).max(1),
});
export type ClientEvalResultResponse = z.infer<typeof ClientEvalResultResponseSchema>;

// Web app REST API, used by the web UI and the CLI.

export const AUTO_ROUTING_CUSTOM_ROUTERS_PATH = '/api/auto-routing/custom-routers';

export function customRouterPath(scope: OwnerType, slug: string): string {
  return `${AUTO_ROUTING_CUSTOM_ROUTERS_PATH}/${scope}/${slug}`;
}

export function customRouterClientEntriesPath(scope: OwnerType, slug: string): string {
  return `${customRouterPath(scope, slug)}/client-entries`;
}

export const CustomRouterEntryStatusSchema = z.enum([
  'missing',
  'pending',
  'running',
  'ready',
  'stale',
  'failed',
]);
export type CustomRouterEntryStatus = z.infer<typeof CustomRouterEntryStatusSchema>;

/**
 * What a pool entry's model can do in this pool right now, independent of any owner's billing
 * state. The web layer folds an owner's paid request into `paused` with a reason; a ready
 * measurement from any payer always wins over a paused or unbenchmarked request for the same
 * concrete model.
 */
export const CustomRouterAvailabilitySchema = z.enum([
  // A current-identity ready measurement serves this variant now.
  'ready',
  // An older engine identity still serves it.
  'stale',
  // No measurement at all, and no request is working on it.
  'unbenchmarked',
  // A measurement is pending or running.
  'benchmarking',
  // A confirmed request that cannot continue until the owner acts or funds it.
  'paused',
  // The resolved pair is permanently unavailable.
  'permanent_failure',
  // The alias moved: the pinned target still serves, and the owner may re-benchmark when ready.
  'alias_rebenchmark_needed',
]);
export type CustomRouterAvailability = z.infer<typeof CustomRouterAvailabilitySchema>;

/** The owner's paid request state the UI may fold into availability; never a measurement fact. */
export type CustomRouterRequestAvailability =
  | { status: 'preparing' | 'active' }
  | { status: 'paused'; reason: 'owner' | 'no_funds' }
  | { status: 'completed' | 'failed' };

/**
 * Folds one owner's paid request into the measurement availability. Readiness is global: a ready
 * or stale measurement — from any payer — stays `ready`/`stale`, so a paused or failed request
 * never hides a model that can serve. Permanent failure also wins over request state. Otherwise a
 * running request is `benchmarking` and a stopped one is `paused` (the UI shows `reason`); the
 * server never invents a separate payment state.
 */
export function customRouterAvailabilityWithRequest(
  availability: CustomRouterAvailability,
  request: CustomRouterRequestAvailability | null
): CustomRouterAvailability {
  if (
    availability === 'ready' ||
    availability === 'stale' ||
    availability === 'permanent_failure' ||
    availability === 'alias_rebenchmark_needed' ||
    request === null
  ) {
    return availability;
  }
  if (request.status === 'preparing' || request.status === 'active') return 'benchmarking';
  if (request.status === 'paused') return 'paused';
  return availability;
}

export const CustomRouterVariantStatusSchema = z.object({
  variant: VariantSchema,
  status: CustomRouterEntryStatusSchema,
  failureReason: z.string().nullable(),
  // True when the variant reuses the platform measurement of the entry's `measuredAs` model.
  linked: z.boolean().default(false),
  // The registry failure behind `status: 'failed'`, with its permanent/retryable kind. Optional so
  // a web release still parses status answers from a worker that predates the field.
  failure: BenchmarkProfileFailureSchema.nullable().optional(),
  // The concrete model this variant dispatches: the entry's serving pin when one applies, else the
  // entry's own model (or its live alias target for a gateway alias).
  servingModel: z.string().nullable().optional(),
  // The exact concrete gateway pair this status row reports (the pinned or current alias target),
  // so a failure names the model that actually failed.
  resolvedModel: z.string().nullable().optional(),
  // True when the pinned target is gone from the catalog, so the live alias target serves instead.
  servingFallback: z.boolean().optional(),
  // Measurement-side availability. Optional for deploy overlap; a missing value is `status`-derived.
  availability: CustomRouterAvailabilitySchema.optional(),
});
export type CustomRouterVariantStatus = z.infer<typeof CustomRouterVariantStatusSchema>;

// Platform models with a ready measurement for one base router: the candidates an entry can link
// to. Variants list the measured variant names; null is the default variant.
export const PlatformMeasurementsResponseSchema = z.object({
  baseRouter: AutoRouterSchema,
  models: z.array(
    z.object({
      model: MeasuredAsModelIdSchema,
      variants: z.array(VariantSchema),
    })
  ),
});
export type PlatformMeasurementsResponse = z.infer<typeof PlatformMeasurementsResponseSchema>;

export const AUTO_ROUTING_PLATFORM_MEASUREMENTS_PATH = '/api/auto-routing/platform-measurements';

// Case and `.`/`_`/`:` versus `-` differ across catalogs: models.dev `claude-opus-4-5`, Kilo
// `claude-opus-4.5`.
function linkKey(id: string): string {
  return id.toLowerCase().replace(/[._:]/g, '-');
}

/**
 * The platform model an entry most likely runs, for the owner to confirm. An exact provider/model
 * match wins; otherwise the model name alone, when it names exactly one platform model.
 */
export function suggestMeasuredAs(
  entry: { provider: string | null; model: string },
  platformModels: readonly string[]
): string | null {
  const full = linkKey(entry.provider === null ? entry.model : `${entry.provider}/${entry.model}`);
  const exact = platformModels.find(model => linkKey(model) === full);
  if (exact) return exact;
  const name = linkKey(entry.model.slice(entry.model.lastIndexOf('/') + 1));
  const byName = platformModels.filter(
    model => linkKey(model.slice(model.lastIndexOf('/') + 1)) === name
  );
  return byName.length === 1 ? (byName[0] ?? null) : null;
}

/**
 * A pool entry whose measured pair is permanently unavailable. New pools cannot add it; existing
 * pools keep the row and show why (ADR 0005). `model`/`variant` name the exact resolved gateway
 * pair, which is not always the entry's own model (an alias resolves to its target).
 */
export const CustomRouterEntryBlockerSchema = z.object({
  kind: z.literal('permanent'),
  model: z.string().trim().min(1),
  variant: VariantSchema,
  failureClass: BenchmarkProfileFailureClassSchema,
  reason: z.string().nullable(),
});
export type CustomRouterEntryBlocker = z.infer<typeof CustomRouterEntryBlockerSchema>;

export const CustomRouterListEntrySchema = z.object({
  key: EntryKeySchema,
  entry: CustomRouterEntrySchema,
  // True when the owner's CLI must run this entry's evals: the platform key cannot serve it.
  needsClientEval: z.boolean(),
  variants: z.array(CustomRouterVariantStatusSchema),
  // The saved serving pin, echoed for the editor; the same value is on `entry.servingPin`.
  servingPin: CustomRouterServingPinSchema.nullable().optional(),
  // The concrete gateway alias target resolved by the status service. Present only for gateway
  // alias entries: explicit null when unresolved, omitted for non-alias/client entries and older
  // Worker responses.
  aliasTarget: z.string().nullable().optional(),
  // The first permanently failed pair of this entry, when one exists.
  blocker: CustomRouterEntryBlockerSchema.nullable().optional(),
});
export type CustomRouterListEntry = z.infer<typeof CustomRouterListEntrySchema>;

export const CustomRouterPausedBenchmarkSchema = z.object({
  reason: z.string().nullable(),
  pausedModels: z.array(ModelIdSchema),
});
export type CustomRouterPausedBenchmark = z.infer<typeof CustomRouterPausedBenchmarkSchema>;

export const CustomRouterActiveBenchmarkSchema = z.object({
  status: z.enum(['preparing', 'active']),
});
export type CustomRouterActiveBenchmark = z.infer<typeof CustomRouterActiveBenchmarkSchema>;

export const CustomRouterSummarySchema = z.object({
  id: RouterIdSchema,
  scope: OwnerTypeSchema,
  slug: CustomRouterSlugSchema,
  name: z.string(),
  modelId: z.string().min(1),
  baseRouter: AutoRouterSchema,
  mode: AutoRoutingModeSchema,
  defaultEntryKey: EntryKeySchema,
  canEdit: z.boolean(),
  entries: z.array(CustomRouterListEntrySchema),
  // Present only when the status service answered with a paused-benchmark summary.
  pausedBenchmark: CustomRouterPausedBenchmarkSchema.nullable().optional(),
  // Present while the pool's latest paid benchmark request is preparing or active.
  activeBenchmark: CustomRouterActiveBenchmarkSchema.nullable().optional(),
});
export type CustomRouterSummary = z.infer<typeof CustomRouterSummarySchema>;

export const CustomRouterListResponseSchema = z.object({
  routers: z.array(CustomRouterSummarySchema),
  canCreate: z.boolean().optional(),
});
export type CustomRouterListResponse = z.infer<typeof CustomRouterListResponseSchema>;

// Create, update, and client-entry registration all return the updated summary.
export const CustomRouterResponseSchema = z.object({
  router: CustomRouterSummarySchema,
});
export type CustomRouterResponse = z.infer<typeof CustomRouterResponseSchema>;

export const CreateCustomRouterRequestSchema = z
  .object({
    scope: OwnerTypeSchema,
    slug: CustomRouterSlugSchema,
    name: CustomRouterNameSchema,
    baseRouter: AutoRouterSchema,
    mode: AutoRoutingModeSchema,
    entries: CustomRouterWriteEntriesSchema,
    defaultEntryKey: WriteEntryKeySchema,
  })
  .superRefine((request, ctx) => {
    addReservedSlugIssue(request.scope, request.slug, ctx);
    addDefaultEntryIssue(request.entries, request.defaultEntryKey, ctx);
  });
export type CreateCustomRouterRequest = z.infer<typeof CreateCustomRouterRequestSchema>;

// Scope and slug are immutable: they form the router's model ID.
export const UpdateCustomRouterRequestSchema = z
  .object({
    name: CustomRouterNameSchema.optional(),
    baseRouter: AutoRouterSchema.optional(),
    mode: AutoRoutingModeSchema.optional(),
    entries: CustomRouterWriteEntriesSchema.optional(),
    defaultEntryKey: WriteEntryKeySchema.optional(),
  })
  .superRefine((request, ctx) => {
    if (Object.values(request).every(value => value === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'Update must change at least one field' });
    }
    // Without the default key an entries-only update could leave the stored default outside the
    // new pool, so the two fields move together.
    if (request.entries !== undefined && request.defaultEntryKey === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultEntryKey'],
        message: 'An entries update must also send defaultEntryKey',
      });
    }
    if (request.entries !== undefined && request.defaultEntryKey !== undefined) {
      addDefaultEntryIssue(request.entries, request.defaultEntryKey, ctx);
    }
  });
export type UpdateCustomRouterRequest = z.infer<typeof UpdateCustomRouterRequestSchema>;

export const RegisterClientEntryRequestSchema = z.object({
  entry: ClientCustomRouterWriteEntrySchema,
});
export type RegisterClientEntryRequest = z.infer<typeof RegisterClientEntryRequestSchema>;

// Internal benchmark worker API, behind the internal API secret. The auto-routing worker and the
// web app resolve the router from PostgreSQL and forward its context: the benchmark worker has no
// PostgreSQL access. The client eval routes reuse the public CUSTOM_ROUTER_EVAL_*_PATH paths.

export const CUSTOM_ROUTER_TABLE_PATH = '/admin/custom-router-table';
export const CUSTOM_ROUTER_STATUS_PATH = '/admin/custom-router-status';
export const CUSTOM_ROUTER_STATUS_BATCH_PATH = '/admin/custom-router-status-batch';
/** Bounds the number of router contexts one status batch request may carry. */
export const MAX_CUSTOM_ROUTER_STATUS_BATCH_SIZE = 20;
// POST with a CustomRouterBenchmarkContext; answers a cheap readiness fingerprint. It reads one
// indexed profile read per entry, never builds a table, and lets the serving Worker notice a newly
// ready measurement without waiting for the table cache to expire. It is not the table's own
// `version` (that hash also covers prices and summaries): it changes exactly when the set of ready
// contributors a pool ranks changes.
export const CUSTOM_ROUTER_TABLE_VERSION_PATH = '/admin/custom-router-table-version';

export const CustomRouterTableVersionResponseSchema = z.object({
  readinessVersion: z.string().min(1),
});
export type CustomRouterTableVersionResponse = z.infer<
  typeof CustomRouterTableVersionResponseSchema
>;
// POST with `{ router: AutoRouter }`; answers that router's monotonic readiness epoch. Every
// committed change to a profile row's status, provenance, or measurement identity bumps it in the
// same D1 transaction, so a serving Worker that sees the same epoch may serve its cached table and
// a different one must re-check the pool. One exact-key read: no catalogue or registry scan.
export const CUSTOM_ROUTER_EPOCH_PATH = '/admin/custom-router-epoch';

export const CustomRouterEpochRequestSchema = z.object({ router: AutoRouterSchema });
export type CustomRouterEpochRequest = z.infer<typeof CustomRouterEpochRequestSchema>;

export const CustomRouterEpochResponseSchema = z.object({
  epoch: z.number().int().nonnegative(),
});
export type CustomRouterEpochResponse = z.infer<typeof CustomRouterEpochResponseSchema>;

// GET ?router=<base router>; answers with PlatformMeasurementsResponseSchema.
export const PLATFORM_MEASUREMENTS_PATH = '/admin/platform-measurements';
// POST; read-only registry lookup for the pool editor's add validation. Resolves each asked model
// (an alias included) to its exact gateway pairs at the live base router and reports the pairs
// whose registry row is permanently unavailable. Never writes and never admits a benchmark.
export const CUSTOM_ROUTER_BLOCKED_MODELS_PATH = '/admin/custom-router-blocked-models';

export const CustomRouterBlockedModelsRequestSchema = z.object({
  router: AutoRouterSchema,
  models: z.array(ModelIdSchema).min(1).max(MAX_CUSTOM_ROUTER_ENTRIES),
});
export type CustomRouterBlockedModelsRequest = z.infer<
  typeof CustomRouterBlockedModelsRequestSchema
>;

export const CustomRouterBlockedModelsResponseSchema = z.object({
  router: AutoRouterSchema,
  blocked: z.array(
    z.object({
      /** The pool model the caller asked about, so an alias reports its own id. */
      model: ModelIdSchema,
      pair: z.object({ model: ModelIdSchema, variant: VariantSchema }),
      failure: BenchmarkProfileFailureSchema,
    })
  ),
});
export type CustomRouterBlockedModelsResponse = z.infer<
  typeof CustomRouterBlockedModelsResponseSchema
>;

const customRouterBenchmarkContextShape = {
  ...OwnerIdentityShape,
  baseRouter: AutoRouterSchema,
  entries: CustomRouterEntriesSchema,
  // Keys of the entries the owner's CLI measures: every client entry, and each gateway entry the
  // platform key cannot serve. Their measurements are owner-scoped client profiles, except the
  // variants a `measuredAs` link serves from the platform measurement.
  clientEvalEntryKeys: z.array(EntryKeySchema),
};

function addClientEvalEntryKeyIssues(
  context: { entries: readonly CustomRouterEntryRef[]; clientEvalEntryKeys: readonly string[] },
  ctx: z.RefinementCtx
): void {
  const entryKeys = new Set(context.entries.map(customRouterEntryKey));
  context.clientEvalEntryKeys.forEach((key, index) => {
    if (!entryKeys.has(key)) {
      ctx.addIssue({
        code: 'custom',
        path: ['clientEvalEntryKeys', index],
        message: 'clientEvalEntryKeys must name a pool entry',
      });
    }
  });
  addDuplicateKeyIssues(context.clientEvalEntryKeys, ctx, key => key, {
    pathPrefix: ['clientEvalEntryKeys'],
    message: key => `Duplicate client eval entry ${key}`,
  });
  const listed = new Set(context.clientEvalEntryKeys);
  context.entries.forEach((entry, index) => {
    if (entry.kind === 'client' && !listed.has(customRouterEntryKey(entry))) {
      ctx.addIssue({
        code: 'custom',
        path: ['entries', index],
        message: 'Client entries are always measured by the owner CLI',
      });
    }
  });
}

export const CustomRouterBenchmarkContextSchema = z
  .object(customRouterBenchmarkContextShape)
  .superRefine(addClientEvalEntryKeyIssues);
export type CustomRouterBenchmarkContext = z.infer<typeof CustomRouterBenchmarkContextSchema>;

/** ADR 0005: the owner's CLI evaluates every entry the platform key cannot serve. */
export function requiresClientEval(entry: CustomRouterEntryRef): boolean {
  return entry.kind === 'client' || isDirectByokModelId(entry.model);
}

/**
 * The immutable pool a benchmark request measures, validated through the shared context schema.
 * Both the auto-routing Worker and the web app resolve routers and forward this context.
 */
export function customRouterBenchmarkContext(
  router: Pick<CustomRouterDefinition, 'ownerType' | 'ownerId' | 'baseRouter' | 'entries'>
): CustomRouterBenchmarkContext {
  const entries = CustomRouterEntriesSchema.parse(router.entries);
  return CustomRouterBenchmarkContextSchema.parse({
    ownerType: router.ownerType,
    ownerId: router.ownerId,
    baseRouter: router.baseRouter,
    entries,
    clientEvalEntryKeys: entries.filter(requiresClientEval).map(customRouterEntryKey),
  });
}

// CUSTOM_ROUTER_TABLE_PATH takes CustomRouterBenchmarkContextSchema and answers with
// CustomRoutingTableResponseSchema: client candidates use customRouterCandidateModel, and rows
// measured under an older engine identity carry `stale: true`.

export const CustomRouterStatusRequestSchema = z
  .object({
    ...customRouterBenchmarkContextShape,
    routerId: RouterIdSchema.optional(),
  })
  .superRefine(addClientEvalEntryKeyIssues);
export type CustomRouterStatusRequest = z.infer<typeof CustomRouterStatusRequestSchema>;

export const CustomRouterStatusResponseSchema = z.object({
  pausedBenchmark: CustomRouterPausedBenchmarkSchema.nullable().optional(),
  activeBenchmark: CustomRouterActiveBenchmarkSchema.nullable().optional(),
  entries: z.array(
    z.object({
      key: EntryKeySchema,
      variants: z.array(CustomRouterVariantStatusSchema),
      // The concrete gateway alias target resolved from the live catalog, or explicit null when
      // unresolved. Present only for gateway alias entries.
      aliasTarget: z.string().nullable().optional(),
      /**
       * Informational only. The concrete target the owner's pre-feature serving data
       * (`benchmark_subscriptions`) recorded for this alias. It is never adopted as a pin: that
       * snapshot is keyed by owner and base router rather than by pool, is overwritten by the last
       * registration batch, and records what the alias resolved to, not what was measured — so it
       * cannot prove which target a given pool served. Presented so an owner can see what the old
       * queue looked at; only an explicit paid confirmation pins a target.
       */
      legacyServingTarget: z.string().nullable().optional(),
      /** True when that legacy data named more than one concrete target, so nothing can be inferred. */
      legacyServingAmbiguous: z.boolean().optional(),
    })
  ),
});
export type CustomRouterStatusResponse = z.infer<typeof CustomRouterStatusResponseSchema>;

export const CustomRouterStatusBatchRequestSchema = z.object({
  requests: z
    .array(CustomRouterStatusRequestSchema)
    .min(1)
    .max(MAX_CUSTOM_ROUTER_STATUS_BATCH_SIZE),
});
export type CustomRouterStatusBatchRequest = z.infer<typeof CustomRouterStatusBatchRequestSchema>;

export const CustomRouterStatusBatchItemSchema = z.discriminatedUnion('ok', [
  CustomRouterStatusResponseSchema.extend({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
export type CustomRouterStatusBatchItem = z.infer<typeof CustomRouterStatusBatchItemSchema>;

export const CustomRouterStatusBatchResponseSchema = z.object({
  results: z.array(CustomRouterStatusBatchItemSchema),
});
export type CustomRouterStatusBatchResponse = z.infer<typeof CustomRouterStatusBatchResponseSchema>;

export const InternalClientEvalPlanRequestSchema = ClientEvalPlanRequestSchema.extend(
  customRouterBenchmarkContextShape
).superRefine(addClientEvalEntryKeyIssues);
export type InternalClientEvalPlanRequest = z.infer<typeof InternalClientEvalPlanRequestSchema>;

export const InternalClientEvalCaseRequestSchema = ClientEvalCaseRequestSchema.extend({
  baseRouter: AutoRouterSchema,
});
export type InternalClientEvalCaseRequest = z.infer<typeof InternalClientEvalCaseRequestSchema>;

// Who pays for judged grading of an upload (ADR 0005 invariant 6), recorded as the usage row's
// user and organization.
export const ClientEvalBillingSchema = z.object({
  userId: z.string().trim().min(1),
  organizationId: z.string().trim().min(1).nullable(),
});
export type ClientEvalBilling = z.infer<typeof ClientEvalBillingSchema>;

export const InternalClientEvalResultRequestSchema = ClientEvalResultUploadSchema.extend({
  ...customRouterBenchmarkContextShape,
  billing: ClientEvalBillingSchema,
}).superRefine((request, ctx) => {
  addClientEvalEntryKeyIssues(request, ctx);
  if (!request.clientEvalEntryKeys.includes(customRouterEntryKey(request.entry))) {
    ctx.addIssue({
      code: 'custom',
      path: ['entry'],
      message: 'entry must be measured by the owner CLI',
    });
  }
});
export type InternalClientEvalResultRequest = z.infer<typeof InternalClientEvalResultRequestSchema>;

export const AUTO_ROUTING_DENIED_MODELS_PATH = '/api/v1/internal/auto-routing/denied-models';

/**
 * What one pool entry dispatches: its pinned concrete target when the benchmark worker still
 * serves that pin, else the entry's own model. Both serving paths call it, so the worker and the
 * gateway cannot disagree about which model a pick names. Client entries are never pinned and are
 * never denied by a gateway model policy.
 */
export function customRouterEntryDispatch(
  entry: CustomRouterEntry,
  options: {
    deniedModelIds?: ReadonlySet<string>;
    /** Entry key -> concrete target the benchmark worker currently serves for that pin. */
    usablePins?: ReadonlyMap<string, string>;
  } = {}
): { model: string; pinned: boolean } | null {
  if (entry.kind === 'client') return { model: customRouterCandidateModel(entry), pinned: false };
  const denied = options.deniedModelIds;
  if (denied?.has(entry.model)) return null;
  const pinnedModel = options.usablePins?.get(customRouterEntryKey(entry));
  if (pinnedModel && pinnedModel !== entry.model) {
    return denied?.has(pinnedModel) ? null : { model: pinnedModel, pinned: true };
  }
  return { model: entry.model, pinned: false };
}

// Server-only: the benchmark worker reports the aliases whose confirmed target now has a usable
// measurement, and the web pins each one on the saved pool. Clients never call it.
export const CUSTOM_ROUTER_POOL_PINS_PATH = '/api/internal/auto-routing/pool-pins';

export const CustomRouterPoolPinsRequestSchema = z.object({
  routerId: z.uuid(),
  ...OwnerIdentityShape,
  /** The pool state the settlement was authorized for; a mismatch pins nothing. */
  poolVersion: z.string().trim().min(1),
  /** The paid benchmark request that was confirmed; replays of it are idempotent. */
  requestId: z.uuid(),
  /** When that request was confirmed. Pins order by this, never by completion time. */
  confirmedAt: z.iso.datetime(),
  aliases: z
    .array(
      z.object({
        model: z.string().trim().min(1),
        /** The concrete gateway model the confirmed measurement names. */
        target: z
          .string()
          .trim()
          .min(1)
          .refine(
            target => !isVirtualAutoModelId(target),
            'target must name a concrete gateway model'
          ),
      })
    )
    .max(MAX_CUSTOM_ROUTER_ENTRIES),
});
export type CustomRouterPoolPinsRequest = z.infer<typeof CustomRouterPoolPinsRequestSchema>;

export const CustomRouterPoolPinsSkippedReasonSchema = z.enum([
  'pool_changed',
  'entry_missing',
  'not_a_gateway_entry',
  'link_applies',
  'unchanged',
  'superseded',
]);
export type CustomRouterPoolPinsSkippedReason = z.infer<
  typeof CustomRouterPoolPinsSkippedReasonSchema
>;

const CUSTOM_ROUTER_POOL_PINS_SKIPPED_REASON_IS_ADOPTION = {
  pool_changed: false,
  entry_missing: false,
  not_a_gateway_entry: false,
  link_applies: false,
  unchanged: true,
  superseded: true,
} as const satisfies Record<CustomRouterPoolPinsSkippedReason, boolean>;

/**
 * Whether a skipped alias still counts as adopting the confirmed pin: `unchanged` was already
 * pinned by this request, and `superseded` lost to a newer confirmation. Every other reason means
 * the alias will never pin. Exhaustive over the shared enum so a new reason needs a classification.
 */
export function isCustomRouterPoolPinsSkippedReasonAdoption(
  reason: CustomRouterPoolPinsSkippedReason
): boolean {
  return CUSTOM_ROUTER_POOL_PINS_SKIPPED_REASON_IS_ADOPTION[reason];
}

export const CustomRouterPoolPinsResponseSchema = z.object({
  routerId: z.uuid(),
  /** False when the saved pool changed since the confirmation: nothing was pinned. */
  poolUnchanged: z.boolean(),
  applied: z.array(z.object({ model: z.string(), target: z.string(), pinnedAt: z.iso.datetime() })),
  skipped: z.array(
    z.object({ model: z.string(), reason: CustomRouterPoolPinsSkippedReasonSchema })
  ),
});
export type CustomRouterPoolPinsResponse = z.infer<typeof CustomRouterPoolPinsResponseSchema>;

// A custom router is checked with both its pool model and its serving pin for every gateway
// entry, so the candidate list can be twice a maximal pool.
export const MAX_DENIED_MODEL_CANDIDATES = MAX_CUSTOM_ROUTER_ENTRIES * 2;

export const AutoRoutingDeniedModelsRequestSchema = z.object({
  userId: z.string().trim().min(1),
  organizationId: z.uuid(),
  modelIds: z.array(ModelIdSchema).max(MAX_DENIED_MODEL_CANDIDATES),
});
export type AutoRoutingDeniedModelsRequest = z.infer<typeof AutoRoutingDeniedModelsRequestSchema>;

export const AutoRoutingDeniedModelsResponseSchema = z.object({
  deniedModelIds: z.array(z.string()),
  classifierProvider: ClassifierProviderSchema.optional(),
  // Null when no policy restricts the classifier; missing only from an older gateway, which leaves
  // the policy unknown.
  allowedClassifiers: AllowedClassifiersSchema.nullable().optional(),
  regionalClassifiers: RegionalClassifiersSchema.optional(),
});
export type AutoRoutingDeniedModelsResponse = z.infer<typeof AutoRoutingDeniedModelsResponseSchema>;
