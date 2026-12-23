import * as z from 'zod';
import { ChatGptSharingLimitCodeSchema } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/usage-limit';
import {
  EnkryptGuardrailReportSchema,
  EnkryptOutputGuardrailReportSchema,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/report';
import {
  ByokUnservableReasonSchema,
  RouteFailoverAttemptSchema as CanonicalRouteFailoverAttemptSchema,
  RoutingDecisionByokCandidateSchema,
  RoutingDecisionResultSchema,
  RoutingDecisionStepSchema,
} from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision-schemas';

/**
 * Reads AI provider metadata objects (see `KiloRoutingDecisionRecordSchema`) for display. Older
 * objects lack fields added later, so a missing or unreadable top-level field reads as null, an
 * unreadable step or BYOK candidate drops only itself, and an Enkrypt report that does not match
 * the current report shape is dropped whole. Unknown keys are stripped, which keeps provider
 * response IDs and client session IDs off the page; this includes the gateway's `vercel` metadata
 * object.
 */
function lenientArray<T extends z.ZodType>(item: T) {
  return z
    .array(z.unknown())
    .catch([])
    .transform(values =>
      values.flatMap(value => {
        const parsed = item.safeParse(value);
        return parsed.success ? [parsed.data] : [];
      })
    );
}

const optionalString = z.string().optional().catch(undefined);
const optionalBoolean = z.boolean().optional().catch(undefined);

type UnionKeys<T> = T extends unknown ? keyof T : never;
type UnionValue<T, K extends PropertyKey> = T extends unknown
  ? K extends keyof T
    ? T[K]
    : never
  : never;
type DisplayValue<T> = T extends string
  ? string
  : T extends number
    ? number
    : T extends boolean
      ? boolean
      : T extends readonly (infer Item)[]
        ? [Item] extends [object]
          ? Lenient<Item>[]
          : DisplayValue<Item>[]
        : T extends object
          ? Lenient<T>
          : T;
type Simplify<T> = { [K in keyof T]: T[K] };
type Lenient<T, Loose extends PropertyKey = never> = Simplify<
  {
    [K in keyof T as K extends Loose ? never : K]: DisplayValue<T[K]>;
  } & {
    [K in keyof T as K extends Loose ? K : never]?: DisplayValue<T[K]>;
  } & {
    [K in Exclude<UnionKeys<T>, keyof T>]?: DisplayValue<UnionValue<T, K>> | undefined;
  }
>;

type ZodDef = {
  type: string;
  shape?: Record<string, z.ZodType>;
  options?: readonly z.ZodType[];
  innerType?: z.ZodType;
  element?: z.ZodType;
  values?: readonly unknown[];
};

function defOf(schema: z.ZodType): ZodDef {
  return (schema as unknown as { def: ZodDef }).def;
}

function unwrap(schema: z.ZodType): { inner: z.ZodType; nullable: boolean; optional: boolean } {
  let current = schema;
  let nullable = false;
  let optional = false;
  for (;;) {
    const def = defOf(current);
    if ((def.type !== 'optional' && def.type !== 'nullable') || !def.innerType) break;
    if (def.type === 'nullable') nullable = true;
    if (def.type === 'optional') optional = true;
    current = def.innerType;
  }
  return { inner: current, nullable, optional };
}

/** Every strict-object variant of a schema; unions include discriminated unions and `.or()` chains. */
function objectShapes(schema: z.ZodType): Record<string, z.ZodType>[] | null {
  const def = defOf(schema);
  if (def.type === 'object') return def.shape ? [def.shape] : null;
  if (def.type !== 'union') return null;
  const shapes: Record<string, z.ZodType>[] = [];
  for (const option of def.options ?? []) {
    const nested = objectShapes(option);
    if (!nested) return null;
    shapes.push(...nested);
  }
  return shapes;
}

type ScalarKind = 'string' | 'number' | 'boolean' | 'unknown';
const SCALAR_KINDS: Record<string, ScalarKind> = {
  string: 'string',
  enum: 'string',
  template_literal: 'string',
  number: 'number',
  int: 'number',
  boolean: 'boolean',
};

function scalarKind(schema: z.ZodType): ScalarKind {
  const def = defOf(schema);
  if (def.type === 'literal') {
    const value = def.values?.[0];
    return typeof value === 'string'
      ? 'string'
      : typeof value === 'number'
        ? 'number'
        : typeof value === 'boolean'
          ? 'boolean'
          : 'unknown';
  }
  if (def.type === 'union') {
    const kinds = new Set((def.options ?? []).map(option => scalarKind(unwrap(option).inner)));
    if (kinds.size !== 1) return 'unknown';
    for (const kind of kinds) return kind;
    return 'unknown';
  }
  return SCALAR_KINDS[def.type] ?? 'unknown';
}

function scalarSchema(kind: Exclude<ScalarKind, 'unknown'>): z.ZodType {
  switch (kind) {
    case 'string':
      return z.string();
    case 'number':
      return z.number();
    case 'boolean':
      return z.boolean();
  }
}

type ClassifiedSchema =
  | { kind: 'object'; shapes: Record<string, z.ZodType>[] }
  | { kind: 'array'; elements: z.ZodType[] }
  | { kind: 'scalar'; scalar: Exclude<ScalarKind, 'unknown'> };

function classifySchemas(schemas: readonly z.ZodType[]): ClassifiedSchema {
  let result: ClassifiedSchema | null = null;
  for (const schema of schemas) {
    const { inner } = unwrap(schema);
    const def = defOf(inner);
    const shapes = objectShapes(inner);
    let current: ClassifiedSchema;
    if (shapes) {
      current = { kind: 'object', shapes };
    } else if (def.type === 'array' && def.element) {
      current = { kind: 'array', elements: [def.element] };
    } else {
      const scalar = scalarKind(inner);
      if (scalar === 'unknown') {
        throw new Error(`Unsupported routing-decision field schema type: ${def.type}`);
      }
      current = { kind: 'scalar', scalar };
    }
    if (!result) {
      result = current;
    } else if (result.kind !== current.kind) {
      throw new Error(
        `Incompatible routing-decision field schema kinds: ${result.kind} and ${current.kind}`
      );
    } else if (result.kind === 'object' && current.kind === 'object') {
      result.shapes.push(...current.shapes);
    } else if (result.kind === 'array' && current.kind === 'array') {
      result.elements.push(...current.elements);
    } else if (result.kind === 'scalar' && current.kind === 'scalar') {
      if (result.scalar !== current.scalar) {
        throw new Error(
          `Incompatible routing-decision field scalar kinds: ${result.scalar} and ${current.scalar}`
        );
      }
    }
  }
  if (!result) throw new Error('Expected at least one routing-decision field schema');
  return result;
}

function deriveField(fields: readonly z.ZodType[], required: boolean): z.ZodType {
  const nullable = fields.some(field => unwrap(field).nullable);
  const classified = classifySchemas(fields);
  if (classified.kind === 'object') {
    const base: z.ZodType = deriveObjectSchemaFromShapes(classified.shapes);
    const withNull = nullable ? base.nullable() : base;
    return required ? withNull : withNull.optional().catch(undefined);
  }
  if (classified.kind === 'array') {
    const element = classifySchemas(classified.elements);
    if (element.kind === 'object') {
      const base: z.ZodType = lenientArray(deriveObjectSchemaFromShapes(element.shapes));
      const withNull = nullable ? base.nullable() : base;
      return required ? withNull : withNull.optional();
    }
    if (element.kind === 'scalar') {
      const base: z.ZodType = z.array(scalarSchema(element.scalar));
      const withNull = nullable ? base.nullable() : base;
      return required ? withNull.catch([]) : withNull.optional().catch(undefined);
    }
    throw new Error('Nested routing-decision array fields are not supported');
  }
  const base = scalarSchema(classified.scalar);
  const withNull: z.ZodType = nullable ? base.nullable() : base;
  return required ? withNull : withNull.optional().catch(undefined);
}

function deriveObjectSchemaFromShapes(
  shapes: readonly Record<string, z.ZodType>[],
  looseKeys: readonly PropertyKey[] = []
): z.ZodType {
  const [first, ...rest] = shapes;
  if (!first) throw new Error('Expected a routing-decision schema made of object variants');
  const required = new Set(
    Object.entries(first)
      .filter(([, field]) => !unwrap(field).optional)
      .map(([key]) => key)
  );
  for (const shape of rest) {
    for (const key of [...required]) {
      const field = shape[key];
      if (!field || unwrap(field).optional) required.delete(key);
    }
  }
  const loose = new Set<PropertyKey>(looseKeys);
  const sources = new Map<string, z.ZodType[]>();
  for (const shape of shapes) {
    for (const [key, field] of Object.entries(shape)) {
      const list = sources.get(key);
      if (list) list.push(field);
      else sources.set(key, [field]);
    }
  }
  const fields: Record<string, z.ZodType> = {};
  for (const [key, fieldSources] of sources) {
    fields[key] = deriveField(fieldSources, required.has(key) && !loose.has(key));
  }
  return z.object(fields);
}

/**
 * Derives a display schema from a canonical routing-decision schema, keeping every declared key but
 * reading older records leniently: values that are missing or unreadable become undefined (or null
 * for nullable fields), and only fields required in every variant stay required unless loosened.
 */
function deriveObjectSchema<S extends z.ZodType, Loose extends PropertyKey = never>(
  canonical: S,
  looseKeys: readonly Loose[] = []
): z.ZodType<Lenient<z.infer<S>, Loose>> {
  const shapes = objectShapes(canonical);
  if (!shapes?.length)
    throw new Error('Expected a routing-decision schema made of object variants');
  return deriveObjectSchemaFromShapes(shapes, looseKeys) as unknown as z.ZodType<
    Lenient<z.infer<S>, Loose>
  >;
}

const RoutingStepSchema = deriveObjectSchema(RoutingDecisionStepSchema);
export type RequestLogRoutingStep = z.infer<typeof RoutingStepSchema>;

const ByokCandidateSchema = deriveObjectSchema(RoutingDecisionByokCandidateSchema, [
  'priority',
  'default_rank',
  'route_order',
] as const);
export type RequestLogByokCandidate = z.infer<typeof ByokCandidateSchema>;

const RoutingResultSchema = deriveObjectSchema(RoutingDecisionResultSchema);
export type RequestLogRoutingResult = z.infer<typeof RoutingResultSchema>;

const RouteFailoverAttemptSchema = deriveObjectSchema(CanonicalRouteFailoverAttemptSchema, [
  'provider_type',
  'status',
  'duration_ms',
] as const);
export type RequestLogRouteFailoverAttempt = z.infer<typeof RouteFailoverAttemptSchema>;

const KiloCreditsFallbackReasonSchema = deriveObjectSchema(ByokUnservableReasonSchema);
export type RequestLogKiloCreditsFallbackReason = z.infer<typeof KiloCreditsFallbackReasonSchema>;

const AiProviderMetadataRecordSchema = z.object({
  requested_model: z.string().nullable().catch(null),
  api_kind: z.string().nullable().catch(null),
  owner_type: z.string().nullable().catch(null),
  /** The fall-back-to-Kilo-credits setting as the request applied it; absent on older records. */
  byok_kilo_credits_fallback: optionalBoolean,
  /** Why falling back was allowed: the owner's `setting` or an `auto-model` request. */
  byok_kilo_credits_fallback_source: optionalString,
  steps: lenientArray(RoutingStepSchema),
  byok_candidates: lenientArray(ByokCandidateSchema),
  result: RoutingResultSchema.nullable().catch(null),
  enkrypt: EnkryptGuardrailReportSchema.nullable().catch(null),
  enkrypt_output: EnkryptOutputGuardrailReportSchema.nullable().catch(null),
  byok_failover_attempts: lenientArray(RouteFailoverAttemptSchema),
  upstream_error_code: ChatGptSharingLimitCodeSchema.optional().catch(undefined),
});

export type RequestLogRoutingDetails = z.infer<typeof AiProviderMetadataRecordSchema>;

export type RequestLogNotSentReason =
  | 'enkrypt-block'
  | 'enkrypt-unavailable'
  | 'rejected-before-guardrail';

/**
 * Why the request was not sent to the selected provider, or null when it was sent or the record
 * cannot tell. The gateway awaits the input guardrail's verdict just before the upstream request
 * and rejects on a block or unavailable verdict, so a request that never waited for the verdict
 * (`added_latency_ms` is null) was rejected earlier. Records without the guardrail carry no such
 * signal.
 */
export function requestNotSentReason(
  routing: Pick<RequestLogRoutingDetails, 'enkrypt'>
): RequestLogNotSentReason | null {
  const { enkrypt } = routing;
  if (!enkrypt) return null;
  if (enkrypt.added_latency_ms === null) return 'rejected-before-guardrail';
  switch (enkrypt.verdict) {
    case 'block':
      return 'enkrypt-block';
    case 'unavailable':
      return 'enkrypt-unavailable';
    case 'allow':
    case 'fail_open':
    case 'skip':
      return null;
  }
}

/** Returns null when the object is not JSON or not an object. */
export function parseRoutingDetails(body: string): RequestLogRoutingDetails | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  const parsed = AiProviderMetadataRecordSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}
