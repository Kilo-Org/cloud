'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useMutation } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { useUser } from '@/hooks/useUser';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

const ORGANIZATION_WELCOME_PATH = /^\/organizations\/[0-9a-f-]{36}\/welcome$/;
// The credits page owns the primary purchase CTA; a floating survey would cover
// the purchase options on small viewports.
const CREDITS_PATH = /^\/credits(?:\/|$)/;
// The usage page renders data cards edge to edge; a floating survey would cover
// the breakdown cards and hide their empty/error states.
const USAGE_PATH = /^\/usage(?:\/|$)/;
// The BYOK page keeps keys, connections, and fallback controls in content cards;
// a floating survey would cover their copy, badges, and primary actions.
const BYOK_PATH = /^(?:\/byok|\/organizations\/[0-9a-f-]{36}\/byok)(?:\/|$)/;
// The organizations list is action-dense; a floating survey would cover the
// workspace actions and onboarding preview on both desktop and mobile.
const ORGANIZATIONS_LIST_PATH = /^\/organizations\/?$/;
// Code Reviewer settings and onboarding keep toggles, scope controls and setup
// steps in dense cards; a floating survey would cover them on desktop and mobile.
const CODE_REVIEWS_PATH =
  /^(?:\/code-reviews|\/organizations\/[0-9a-f-]{36}\/code-reviews)(?:\/|$)/;
// The profile page stacks account, Kilo Pass, and billing cards; a floating
// survey would cover the Kilo Pass tiers, cadence toggle, and credit controls.
const PROFILE_PATH = /^\/profile(?:\/|$)/;

export function shouldShowCustomerSourceSurvey(
  customerSource: string | null | undefined,
  pathname: string
): boolean {
  return (
    customerSource === null &&
    !ORGANIZATION_WELCOME_PATH.test(pathname) &&
    !CREDITS_PATH.test(pathname) &&
    !USAGE_PATH.test(pathname) &&
    !BYOK_PATH.test(pathname) &&
    !ORGANIZATIONS_LIST_PATH.test(pathname) &&
    !CODE_REVIEWS_PATH.test(pathname) &&
    !PROFILE_PATH.test(pathname)
  );
}

export function CustomerSourceSurvey() {
  const [source, setSource] = useState('');
  const [dismissed, setDismissed] = useState(false);
  const [isMounted, setIsMounted] = useState(false);
  const pathname = usePathname();
  const { data: user } = useUser();
  const trpc = useTRPC();

  // The pathname can differ between the server and the browser behind a
  // rewrite or proxy, so decide whether to show the overlay after mount to
  // avoid a hydration mismatch on the route-excluded pages.
  useEffect(() => {
    setIsMounted(true);
  }, []);

  const submitSource = useMutation(
    trpc.user.submitCustomerSource.mutationOptions({
      onSuccess: () => setDismissed(true),
    })
  );

  const skipSource = useMutation(
    trpc.user.skipCustomerSource.mutationOptions({
      onSuccess: () => setDismissed(true),
    })
  );

  if (dismissed || !isMounted || !shouldShowCustomerSourceSurvey(user?.customer_source, pathname)) {
    return null;
  }

  return (
    <aside className="fixed right-4 bottom-20 z-40 w-[calc(100vw-2rem)] max-w-sm">
      <Card className="shadow-lg">
        <CardHeader className="p-4 pb-3">
          <CardTitle>Where did you hear about Kilo Code?</CardTitle>
          <CardDescription>A short answer helps us understand what is working.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 p-4 pt-0">
          <div className="space-y-1.5">
            <Label htmlFor="customer-source">Source</Label>
            <Input
              id="customer-source"
              placeholder="GitHub, a teammate, YouTube..."
              value={source}
              onChange={event => setSource(event.target.value)}
              maxLength={1000}
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => skipSource.mutate()}
              disabled={skipSource.isPending || submitSource.isPending}
            >
              Dismiss
            </Button>
            <Button
              onClick={() => submitSource.mutate({ source: source.trim() })}
              disabled={submitSource.isPending || skipSource.isPending || !source.trim()}
              className="disabled:bg-surface-overlay disabled:text-muted-foreground disabled:opacity-100"
            >
              Save answer
            </Button>
          </div>
        </CardContent>
      </Card>
    </aside>
  );
}
