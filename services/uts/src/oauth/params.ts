import {
  UTS_ACCOUNT_AUDIENCE,
  UTS_ACR_VALUES,
  UTS_MAX_TOKENS_PER_CALL,
  UtsScopeSchema,
  type UtsAcr,
  type UtsEnvironment,
  audienceOfResource,
  audienceOfScope,
  endpointScopesOfResource,
  isOidcScope,
  oidcScopeOfWire,
} from '@kilocode/uts-contracts';
import { readMediaBody } from '../request-body';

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
  | { status: 'ok'; params: Params; searchParams: URLSearchParams }
  | { status: 'invalid'; description: string };

/** Reads an `application/x-www-form-urlencoded` POST body (RFC 6749 sections 4.1.3 and 6). */
export async function readForm(request: Request): Promise<FormRead> {
  const body = await readMediaBody(request, 'form', MAX_FORM_BYTES);
  if (body.status === 'wrong_type') {
    return { status: 'invalid', description: 'the body must be application/x-www-form-urlencoded' };
  }
  if (body.status === 'too_large')
    return { status: 'invalid', description: 'the body is too large' };
  if (body.status === 'unreadable') {
    return { status: 'invalid', description: 'the body could not be read' };
  }
  const searchParams = new URLSearchParams(body.text);
  return { status: 'ok', params: paramsOf(searchParams), searchParams };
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
 * A requested `scope` value: `parseScopes`, except that the OIDC words (`openid`, `email`) map to
 * the one internal OIDC scope they name together (`oidcScopeOfWire`). Preserves the client's
 * supplied order (placing the mapped OIDC scope where `openid` appeared) so `/token` mints
 * `issued_tokens[0]` / `access_token` in the requested order; `/authorize` sorts canonically for
 * storage. Null when a word repeats, an OIDC word set names no OIDC scope (`email` without
 * `openid`), another word is no UTS scope, or more than `max` remain.
 */
export function parseRequestedScopes(value: string, max: number): string[] | null {
  const words = value.split(' ');
  if (new Set(words).size !== words.length) return null;
  const oidc = oidcScopeOfWire(words);
  if (oidc === 'invalid') return null;
  const scopes: string[] = [];
  for (const word of words) {
    if (word === 'email') continue;
    if (word === 'openid') {
      if (oidc !== null) scopes.push(oidc);
      continue;
    }
    // A client names OIDC only by its wire words, never the internal scope they map to.
    if (isOidcScope(word) || !UtsScopeSchema.safeParse(word).success) return null;
    scopes.push(word);
  }
  if (scopes.length === 0 || scopes.length > max) return null;
  return scopes;
}

/** The longest `acr_values` accepted: far above any list naming the levels UTS offers. */
const MAX_ACR_VALUES_LENGTH = 1024;

/** One authentication context class reference: RFC 6749 NQCHAR, so it quotes safely in a challenge. */
const ACR_REFERENCE = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

/**
 * What an `acr_values` request asks for (OIDC Core 3.1.2.1, RFC 9470 section 4): `required` is the
 * weakest requested level UTS offers, which any sign-in at that level or above satisfies;
 * `unmet` names none UTS offers; `invalid` breaks the shape (references separated by single
 * spaces, each NQCHAR and named once, at most 1024 characters).
 */
export type AcrRequest =
  | { status: 'required'; acr: UtsAcr }
  | { status: 'unmet' }
  | { status: 'invalid' };

export function acrRequestOf(value: string): AcrRequest {
  const references = value.split(' ');
  if (
    value.length > MAX_ACR_VALUES_LENGTH ||
    new Set(references).size !== references.length ||
    references.some(reference => !ACR_REFERENCE.test(reference))
  ) {
    return { status: 'invalid' };
  }
  const acr = UTS_ACR_VALUES.find(level => references.includes(level));
  return acr === undefined ? { status: 'unmet' } : { status: 'required', acr };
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
  const seen = new Set<string>();
  for (const resource of resources) {
    if (seen.has(resource)) continue;
    seen.add(resource);
    const audience = audienceOfResource(resource, environment);
    if (audience === null) return null;
    audiences.add(audience);
    if (audiences.size > UTS_MAX_TOKENS_PER_CALL) return null;
  }
  return [...audiences];
}

/**
 * RFC 8707 `invalid_target`: a scope whose audience is not among the named resources, or a named
 * resource that no scope belongs to.
 */
export function targetMismatch(
  requested: readonly string[],
  audiences: readonly string[]
): boolean {
  // An OIDC scope names the issuer's identity claims. It belongs to the issuer audience when
  // that audience is named (the advertised issuer resource), and imposes no other resource.
  const namedAudiences = new Set(audiences);
  const oidcAudience = namedAudiences.has(UTS_ACCOUNT_AUDIENCE) ? UTS_ACCOUNT_AUDIENCE : null;
  const scopeAudiences = new Set<string>();
  for (const scope of new Set(requested)) {
    if (!isOidcScope(scope)) scopeAudiences.add(audienceOfScope(scope));
    else if (oidcAudience !== null) scopeAudiences.add(oidcAudience);
  }
  for (const audience of scopeAudiences) {
    if (!namedAudiences.has(audience)) return true;
  }
  for (const audience of namedAudiences) {
    if (!scopeAudiences.has(audience)) return true;
  }
  return false;
}

/**
 * Checks exact RFC 8707 `resource` indicators against `scopes` in `environment`. Path-specific
 * gateway endpoint resources (such as `/api/v1/profile` or `/api/v1/chat/completions`) admit only
 * their advertised scopes; origin and URN resources admit any scope of their audience.
 */
export function resourceTargetMismatch(
  requested: readonly string[],
  resources: readonly string[],
  environment: UtsEnvironment
): boolean {
  const scopes = new Set<string>();
  const scopesByAudience = new Map<string, string[]>();
  const oidcScopes = new Set<string>();
  for (const scope of requested) {
    if (isOidcScope(scope)) {
      oidcScopes.add(scope);
      continue;
    }
    if (scopes.has(scope)) continue;
    scopes.add(scope);
    const audience = audienceOfScope(scope);
    const matching = scopesByAudience.get(audience);
    if (matching === undefined) scopesByAudience.set(audience, [scope]);
    else matching.push(scope);
  }

  const covered = new Set<string>();
  const seenResources = new Set<string>();
  let oidcResource = false;
  for (const resource of resources) {
    if (seenResources.has(resource)) continue;
    seenResources.add(resource);
    const endpointScopes = endpointScopesOfResource(resource, environment);
    if (endpointScopes !== null) {
      let admits = false;
      for (const scope of endpointScopes) {
        if (scopes.has(scope)) {
          covered.add(scope);
          admits = true;
        }
      }
      if (!admits) return true;
      continue;
    }
    const audience = audienceOfResource(resource, environment);
    const matching = audience === null ? undefined : scopesByAudience.get(audience);
    const matchesOidc = audience === UTS_ACCOUNT_AUDIENCE;
    if (matching === undefined && !(matchesOidc && oidcScopes.size > 0)) return true;
    if (matching !== undefined) for (const scope of matching) covered.add(scope);
    if (matchesOidc) {
      oidcResource = true;
      for (const scope of oidcScopes) covered.add(scope);
    }
  }
  return covered.size !== scopes.size + (oidcResource ? oidcScopes.size : 0);
}
