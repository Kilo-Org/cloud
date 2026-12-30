import { headers } from 'next/headers';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardTitle, CardDescription, CardFooter } from '@/components/ui/card';
import { extractOrganizationIdFromPathname } from '@/lib/organizations/organization-pathname';

/**
 * Organization-scoped not-found page. Next.js renders this for notFound()
 * calls under /organizations/[id]/* so the 404 keeps the organization sidebar
 * and recovery link instead of falling through to the app-wide dashboard link.
 */
export default async function OrganizationNotFound() {
  const requestHeaders = await headers();
  const organizationId = extractOrganizationIdFromPathname(requestHeaders.get('x-pathname'));
  const href = organizationId ? `/organizations/${organizationId}` : '/';
  const label = organizationId ? 'Back to organization' : 'Back to dashboard';

  return (
    <div className="mx-auto flex min-h-[60vh] w-full max-w-lg items-center px-6 py-12">
      <Card className="w-full text-left">
        <CardHeader>
          <CardTitle className="text-xl break-words">404 — Page not found</CardTitle>
          <CardDescription className="leading-relaxed">
            The page you’re looking for doesn’t exist or may have been moved.
          </CardDescription>
        </CardHeader>
        <CardFooter className="justify-end">
          <Button asChild>
            {/* oxlint-disable-next-line @next/next/no-html-link-for-pages -- Full document navigation keeps the 404 page in its own history entry so browser Back restores it. */}
            <a href={href}>{label}</a>
          </Button>
        </CardFooter>
      </Card>
    </div>
  );
}
