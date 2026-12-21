import { pagesAuthServiceResourceMetadata } from '@/lib/pages-auth/pages-auth-caller';

// The answer follows the deployment's configuration, read on each request.
export const dynamic = 'force-dynamic';

/** RFC 9728 metadata of `/api/pages-auth`; see `pagesAuthServiceResourceMetadata`. */
export async function GET(): Promise<Response> {
  return pagesAuthServiceResourceMetadata();
}
