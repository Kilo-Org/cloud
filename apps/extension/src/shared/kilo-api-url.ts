import { resolveConfiguredUrl } from './configured-url';

export const DEFAULT_KILO_API_BASE_URL = 'https://app.kilo.ai';
export const DEFAULT_LOCAL_KILO_API_BASE_URL = 'http://localhost:3000';

/** The injectable fetch seam: a request function a caller may replace in a test. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response> | Response;

/**
 * The Kilo web app origin used for links the panel opens (credits, integrations). It is not a
 * credential origin: every product request goes to the signed-in UTS target's resource.
 */
export const getKiloApiBaseUrl = (): string =>
  resolveConfiguredUrl(
    import.meta.env.VITE_KILO_API_BASE_URL,
    DEFAULT_LOCAL_KILO_API_BASE_URL,
    DEFAULT_KILO_API_BASE_URL
  );
