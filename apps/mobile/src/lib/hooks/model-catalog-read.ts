import { type OrganizationModelAudience } from '@kilocode/app-shared/organizations';
import { type ZodType } from 'zod';

import { TELEMETRY_DESCRIPTION_KEY, type TelemetryDescription } from '@/lib/telemetry/error-sink';
import { isExpectedHttpStatus } from '@/lib/telemetry/network-errors';

/** The model-catalog endpoints the models hook reads. */
export type ModelCatalogEndpoint = 'models' | 'org-defaults';

/**
 * A non-ok answer from a model-catalog read. It declares its own telemetry
 * so the failure is attributed to this read
 * instead of the app-wide catch-all `app-error` grouping: expected statuses
 * (locked keychain, no credits, stale id, rate limit) are warnings, every
 * other status is an error, and the fingerprint names endpoint, status and
 * audience. The fetch wrapper already owns error-status responses, so this
 * declares `report: 'none'`: a second record would duplicate it.
 */
export class ModelCatalogFetchError extends Error {
  readonly [TELEMETRY_DESCRIPTION_KEY]: TelemetryDescription;
  /** The answer's HTTP status, so failure classifiers can name the server answer. */
  readonly status: number;

  constructor(args: {
    endpoint: ModelCatalogEndpoint;
    status: number;
    statusText: string;
    audience?: OrganizationModelAudience;
    message: string;
  }) {
    super(args.message);
    this.name = 'ModelCatalogFetchError';
    this.status = args.status;
    const expected = isExpectedHttpStatus(args.status);
    this[TELEMETRY_DESCRIPTION_KEY] = {
      level: expected ? 'warning' : 'error',
      report: 'none',
      fingerprint: [
        'models-fetch',
        args.endpoint,
        `http.${args.status}`,
        ...(args.audience === undefined ? [] : [args.audience]),
      ],
      tags: {
        'error.subsystem': 'model-catalog',
        'error.operation': args.endpoint,
        'http.status': args.status,
      },
    };
  }
}

/** One catalog body failure, carrying its own telemetry (no `report: 'none'`). */
function catalogBodyError(args: {
  name: string;
  message: string;
  level: 'warning' | 'error';
  variant: 'invalid-json' | 'invalid-schema';
  endpoint: ModelCatalogEndpoint;
  audience?: OrganizationModelAudience;
  cause: unknown;
}): Error & { [TELEMETRY_DESCRIPTION_KEY]?: TelemetryDescription } {
  const wrapped: Error & { [TELEMETRY_DESCRIPTION_KEY]?: TelemetryDescription } = new Error(
    args.message,
    { cause: args.cause }
  );
  wrapped.name = args.name;
  wrapped[TELEMETRY_DESCRIPTION_KEY] = {
    level: args.level,
    fingerprint: [
      'models-fetch',
      args.endpoint,
      args.variant,
      ...(args.audience === undefined ? [] : [args.audience]),
    ],
    tags: { 'error.subsystem': 'model-catalog', 'error.operation': args.endpoint },
  };
  return wrapped;
}

/**
 * Parses one ok catalog body against its schema, naming a truncated body or
 * a schema failure instead of leaking it. Neither reached the fetch wrapper
 * (status was 200): truncated is a warning, off-schema an error, each its
 * own stable fingerprint, with the parse failure kept as `cause`.
 */
export async function parseCatalogResponse<T>(args: {
  response: Response;
  schema: ZodType<T>;
  endpoint: ModelCatalogEndpoint;
  audience?: OrganizationModelAudience;
}): Promise<T> {
  let raw: unknown = undefined;
  try {
    raw = await args.response.json();
  } catch (error) {
    throw catalogBodyError({
      name: 'ModelCatalogInvalidJsonError',
      message: `Failed to parse model catalog JSON: ${args.endpoint}`,
      level: 'warning',
      variant: 'invalid-json',
      endpoint: args.endpoint,
      audience: args.audience,
      cause: error,
    });
  }
  const parsed = args.schema.safeParse(raw);
  if (!parsed.success) {
    throw catalogBodyError({
      name: 'ModelCatalogInvalidSchemaError',
      message: `Model catalog JSON failed schema validation: ${args.endpoint}`,
      level: 'error',
      variant: 'invalid-schema',
      endpoint: args.endpoint,
      audience: args.audience,
      cause: parsed.error,
    });
  }
  return parsed.data;
}
