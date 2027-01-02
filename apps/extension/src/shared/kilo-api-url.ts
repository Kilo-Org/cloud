import { ORGANIZATION_ID_HEADER } from '@kilocode/uts-contracts';

export const DEFAULT_KILO_API_BASE_URL = 'https://app.kilo.ai';
export const DEFAULT_LOCAL_KILO_API_BASE_URL = 'http://localhost:3000';

/** The injectable fetch seam: a request function a caller may replace in a test. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response> | Response;

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '');

export const withOrganizationHeader = (
  headers: Record<string, string>,
  organizationId: string | undefined
): Record<string, string> =>
  organizationId === undefined || organizationId === ''
    ? headers
    : { ...headers, [ORGANIZATION_ID_HEADER]: organizationId };

/**
 * The Kilo web app origin used for links the panel opens (credits, integrations). It is not a
 * credential origin: every product request goes to the signed-in UTS target's resource.
 */
export const getKiloApiBaseUrl = (): string => {
  const configuredUrl = import.meta.env.VITE_KILO_API_BASE_URL;

  if (configuredUrl !== undefined && configuredUrl.trim().length > 0) {
    return trimTrailingSlash(configuredUrl.trim());
  }

  if (import.meta.env.COMMAND === 'serve') {
    return DEFAULT_LOCAL_KILO_API_BASE_URL;
  }

  return DEFAULT_KILO_API_BASE_URL;
};
