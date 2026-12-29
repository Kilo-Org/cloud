import { chaosAuthServiceResourceMetadata } from '@/lib/chaos-auth/chaos-auth-caller';

// The answer follows the deployment's configuration, read on each request.
export const dynamic = 'force-dynamic';

/** RFC 9728 metadata of `/api/chaos-auth`; see `chaosAuthServiceResourceMetadata`. */
export async function GET(): Promise<Response> {
  return chaosAuthServiceResourceMetadata();
}
