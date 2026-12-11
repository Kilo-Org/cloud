import {
  UTS_MAX_TOKENS_PER_CALL,
  UtsScopeSchema,
  type UtsEnvironment,
  audienceOfResource,
  audienceOfScope,
  endpointScopesOfResource,
} from '@kilocode/uts-contracts';
import { readBoundedText } from '../request-body';

/**
 * Request parameters of the OAuth endpoints (RFC 6749 section 3.1): a parameter sent without a
 * value counts as absent, and no parameter may repeat, except the RFC 8707 `resource`.
 */

export type Param =
  | { status: 'absent' }
  | { status: 'present'; value: string }
  | { status: 'repeated' };

export type Params = {
  one(name: string): Param;
  all(name: string): string[];
};

export function paramsOf(search: URLSearchParams): Params {
  const values = (name: string) => search.getAll(name).filter(value => value !== '');
  return {
    one(name) {
      const found = values(name);
      if (found.length === 0) return { status: 'absent' };
      if (found.length > 1) return { status: 'repeated' };
      return { status: 'present', value: found[0] };
    },
    all: values,
  };
}

/** A token request carries a handful of short parameters; a larger body is refused. */
const MAX_FORM_BYTES = 16 * 1024;

export type FormRead =
  | { status: 'ok'; params: Params }
  | { status: 'invalid'; description: string };

/** Reads an `application/x-www-form-urlencoded` POST body (RFC 6749 sections 4.1.3 and 6). */
export async function readForm(request: Request): Promise<FormRead> {
  const contentType = request.headers.get('Content-Type') ?? '';
  if (contentType.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
    return { status: 'invalid', description: 'the body must be application/x-www-form-urlencoded' };
  }
  if (Number(request.headers.get('Content-Length') ?? '0') > MAX_FORM_BYTES) {
    return { status: 'invalid', description: 'the body is too large' };
  }
  const body = await readBoundedText(request.body, MAX_FORM_BYTES);
  if (body === null) return { status: 'invalid', description: 'the body is too large' };
  return { status: 'ok', params: paramsOf(new URLSearchParams(body)) };
}

/**
 * A `scope` value (RFC 6749 section 3.3): scopes separated by single spaces, each a UTS scope,
 * none repeated, at most `max`. Null when the value breaks any of these.
 */
export function parseScopes(value: string, max: number): string[] | null {
  const scopes = value.split(' ');
  if (scopes.length > max || new Set(scopes).size !== scopes.length) return null;
  return scopes.every(scope => UtsScopeSchema.safeParse(scope).success) ? scopes : null;
}

/**
 * The audiences that RFC 8707 `resource` values name in `environment`, without repeats; null when
 * a value names no Kilo service there or more than 8 services are named (`audienceOfResource`).
 */
export function audiencesOfResources(
  resources: readonly string[],
  environment: UtsEnvironment
): string[] | null {
  const audiences = new Set<string>();
  for (const resource of resources) {
    const audience = audienceOfResource(resource, environment);
    if (audience === null) return null;
    audiences.add(audience);
  }
  return audiences.size > UTS_MAX_TOKENS_PER_CALL ? null : [...audiences];
}

/**
 * RFC 8707 `invalid_target`: a scope whose audience is not among the named resources, or a named
 * resource that no scope belongs to.
 */
export function targetMismatch(scopes: readonly string[], audiences: readonly string[]): boolean {
  const scopeAudiences = new Set(scopes.map(audienceOfScope));
  return (
    scopes.some(scope => !audiences.includes(audienceOfScope(scope))) ||
    audiences.some(audience => !scopeAudiences.has(audience))
  );
}

/**
 * Checks exact RFC 8707 `resource` indicators against `scopes` in `environment`. Path-specific
 * gateway endpoint resources (such as `/api/v1/profile` or `/api/v1/chat/completions`) admit only
 * their advertised scopes; origin and URN resources admit any scope of their audience.
 */
export function resourceTargetMismatch(
  scopes: readonly string[],
  resources: readonly string[],
  environment: UtsEnvironment
): boolean {
  const allowsScope = (resource: string, scope: string): boolean => {
    const endpointScopes = endpointScopesOfResource(resource, environment);
    if (endpointScopes !== null) return endpointScopes.includes(scope);
    return audienceOfResource(resource, environment) === audienceOfScope(scope);
  };
  return (
    scopes.some(scope => !resources.some(resource => allowsScope(resource, scope))) ||
    resources.some(resource => !scopes.some(scope => allowsScope(resource, scope)))
  );
}
