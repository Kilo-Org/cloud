import { type OrganizationModelAudience } from '@kilocode/app-shared/organizations';
import { type ZodType } from 'zod';

import { TELEMETRY_DESCRIPTION_KEY, type TelemetryDescription } from '@/lib/telemetry/error-sink';
import { isExpectedHttpStatus } from '@/lib/telemetry/network-errors';

/** The model-catalog endpoints the models hook reads. */
export type ModelCatalogEndpoint = 'models' | 'org-defaults';

/**
 * A non-ok answer from a model-catalog read.
 *
 * It declares its own telemetry so the failure is attributed to this read
 * instead of the app-wide catch-all `app-error` grouping: the expected statuses
 * the shared network policy treats as answers (a locked keychain or a
 * sign-out teardown, no credits, a stale id, a rate limit) are warnings, every
 * other status is an error, and the fingerprint names the endpoint, the status
 * and, for the models list, the audience. The global fetch wrapper already owns
 * every error-status response (one event for a status that names a defect, a
 * breadcrumb for an expected one), so this declares `report: 'none'`: a second
 * record here would duplicate it.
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

/**
 * Parses one ok catalog body against its schema, naming a truncated body
 * instead of leaking it. The fetch wrapper never reported this: the status
 * was 200, so no network-errors event exists to ride on. The thrown error
 * therefore declares its own telemetry without `report: 'none'` — at warning
 * level, under a stable fingerprint naming the endpoint and, for the models
 * list, the audience — and keeps the parse failure as `cause`.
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
    const wrapped: Error & { [TELEMETRY_DESCRIPTION_KEY]?: TelemetryDescription } = new Error(
      `Failed to parse model catalog JSON: ${args.endpoint}`,
      { cause: error }
    );
    wrapped.name = 'ModelCatalogInvalidJsonError';
    wrapped[TELEMETRY_DESCRIPTION_KEY] = {
      level: 'warning',
      fingerprint: [
        'models-fetch',
        args.endpoint,
        'invalid-json',
        ...(args.audience === undefined ? [] : [args.audience]),
      ],
      tags: { 'error.subsystem': 'model-catalog', 'error.operation': args.endpoint },
    };
    throw wrapped;
  }
  return args.schema.parse(raw);
}
