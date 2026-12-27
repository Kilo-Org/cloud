import { z } from 'zod';
import { Es384PublicJwkSchema } from './assertion-keys';

/**
 * Secrets-manager (Infisical JWT Auth) contracts shared by STS and UTS: login endpoints, production
 * coordinates, login claims, and the key/JWKS shapes both services publish.
 */

/** Path under an issuer origin that publishes its manager (Infisical JWT Auth) login key set. */
export const MANAGER_AUTH_PATH = '/manager-auth';
export const MANAGER_JWKS_PATH = `${MANAGER_AUTH_PATH}/.well-known/jwks.json`;

/** Infisical JWT Auth login endpoint, under a manager base URL. */
export const MANAGER_LOGIN_PATH = '/api/v1/auth/jwt-auth/login';

/** The fields of a manager JWT Auth login answer STS and UTS both read. */
export const ManagerLoginResponseSchema = z.object({
  accessToken: z.string().min(1),
  expiresIn: z.number().int().positive(),
});
export type ManagerLoginResponse = z.infer<typeof ManagerLoginResponseSchema>;

/** Infisical Cloud, EU region: production secrets-manager coordinates both services target. */
export const MANAGER_PRODUCTION_BASE_URL = 'https://eu.infisical.com';

/** The project that holds the manager's folders, the one STS reads and UTS rotates from. */
export const MANAGER_PRODUCTION_PROJECT_ID = '8cf601df-1c5a-4c8f-9e21-7e9af6728b06';

/** The claims Infisical JWT Auth checks on the login JWT; the identity trusts each value exactly. */
export type ManagerLoginClaims = { issuer: string; subject: string; audience: string };

export type ManagerConfig = {
  baseUrl: string;
  projectId: string;
  environmentSlug: string;
  identityId: string;
  login: ManagerLoginClaims;
};

/** Runtime normalization of a configured manager base URL: trailing slashes are not part of the origin. */
export function normalizeManagerBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/** Runtime normalization of a configured manager identity ID. */
export function normalizeManagerIdentityId(identityId: string): string {
  return identityId.trim();
}

/** The audience an identity trusts: `<manager base URL>/identities/<identity id>`. */
export function managerLoginAudience(baseUrl: string, identityId: string): string {
  return `${baseUrl}/identities/${identityId}`;
}

/** The login claims of one identity, derived from the issuer origin and manager base URL. */
export function buildManagerLoginClaims(input: {
  issuerOrigin: string;
  subject: string;
  managerBaseUrl: string;
  identityId: string;
}): ManagerLoginClaims {
  return {
    issuer: `${input.issuerOrigin}${MANAGER_AUTH_PATH}`,
    subject: input.subject,
    audience: managerLoginAudience(input.managerBaseUrl, input.identityId),
  };
}

/** ES256: Infisical JWT Auth documents RSA and ECDSA keys. */
export const MANAGER_LOGIN_ALGORITHM = 'ES256';

/** Infisical checks the JWT once, at login; a short life limits a leaked login JWT. */
export const MANAGER_LOGIN_JWT_LIFETIME_SECONDS = 120;

/**
 * The public half of an ES256 P-256 key as stored or exported (`jose` adds metadata fields, so
 * unknown members are stripped rather than refused).
 */
export const ManagerPublicJwkSchema = z.object({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: z.string().min(1),
  y: z.string().min(1),
});
export type ManagerPublicJwk = z.infer<typeof ManagerPublicJwkSchema>;

/** The private half of an ES256 P-256 key, as stored in the DO's own storage. */
export const ManagerPrivateJwkSchema = ManagerPublicJwkSchema.extend({ d: z.string().min(1) });
export type ManagerPrivateJwk = z.infer<typeof ManagerPrivateJwkSchema>;

const managerKeyMetadata = { kid: z.string().min(1), use: z.literal('sig') };
const P256Coordinate = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** Public JWKS readers accept P-384 ahead of rotation. Stored keys and Infisical login stay ES256. */
export const ManagerJwkSchema = z.discriminatedUnion('alg', [
  z.strictObject({
    ...managerKeyMetadata,
    kty: z.literal('EC'),
    crv: z.literal('P-256'),
    alg: z.literal(MANAGER_LOGIN_ALGORITHM),
    x: P256Coordinate,
    y: P256Coordinate,
  }),
  Es384PublicJwkSchema.extend(managerKeyMetadata),
]);
export type ManagerJwk = z.infer<typeof ManagerJwkSchema>;

/** Empty until the first login JWT is signed, which creates the key. */
export const ManagerJwksSchema = z.strictObject({ keys: z.array(ManagerJwkSchema) });
export type ManagerJwks = z.infer<typeof ManagerJwksSchema>;

/** Builds one published manager login key from a parsed public JWK and its thumbprint `kid`. */
export function toManagerJwk(publicJwk: ManagerPublicJwk, kid: string): ManagerJwk {
  const { kty, crv, x, y } = publicJwk;
  return { kty, crv, x, y, kid, alg: MANAGER_LOGIN_ALGORITHM, use: 'sig' };
}
