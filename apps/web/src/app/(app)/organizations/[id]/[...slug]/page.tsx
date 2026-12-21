import { notFound } from 'next/navigation';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';

/**
 * Catch-all for unknown paths under /organizations/[id]/*. Next.js only
 * renders the nearest not-found boundary when a matched route calls
 * notFound(); without this catch-all, unmatched organization URLs bypass
 * (app)/layout.tsx entirely and render the root 404 without app navigation.
 * Verifies authentication first so unauthenticated requests still redirect
 * to sign-in instead of resolving the route.
 */
export default async function OrganizationUnknownRoutePage() {
  await getUserFromAuthOrRedirect();
  notFound();
}
