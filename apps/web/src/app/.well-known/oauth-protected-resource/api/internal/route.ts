import { internalServiceResourceMetadata } from '@/lib/internal-api-auth';

// The answer follows the deployment's configuration, read on each request.
export const dynamic = 'force-dynamic';

/** RFC 9728 metadata of `/api/internal`; see `internalServiceResourceMetadata`. */
export async function GET(): Promise<Response> {
  return internalServiceResourceMetadata();
}
