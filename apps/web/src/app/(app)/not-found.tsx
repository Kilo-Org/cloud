import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardTitle, CardDescription, CardFooter } from '@/components/ui/card';

/**
 * Authenticated not-found page. Next.js App Router renders this for notFound()
 * calls inside the (app) route group so the 404 content stays wrapped by
 * (app)/layout.tsx (sidebar and topbar) instead of falling back to the bare
 * root 404 page with no navigation chrome.
 */
export default function AppNotFound() {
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
            <a href="/">Back to dashboard</a>
          </Button>
        </CardFooter>
      </Card>
    </div>
  );
}
