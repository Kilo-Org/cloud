'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { TRPCClientError } from '@trpc/client';
import { useTRPC } from '@/lib/trpc/utils';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
} from '@/components/ui/card';
import KiloClawbsterIcon from '@/components/icons/KiloClawbsterIcon';
import type { InstallPayload } from '@/lib/kiloclaw/install';
import type { InstallSource } from '@/lib/kiloclaw/install-sources';

type InstallClientProps = {
  source: InstallSource;
  sourceLabel: string;
  payload: InstallPayload;
};

// An install whose send may have happened is never presented as a retry: the
// prompt would be posted twice if the first delivery landed.
const UNCONFIRMED_DELIVERY_MESSAGE =
  'We couldn’t confirm whether this install was delivered. Check your KiloClaw chat before trying again.';

/**
 * Install confirmation. The signed payload was fetched and verified
 * server-side (and paid-access gated) in `page.tsx`; this is a permission-style
 * confirm screen ("you're installing X from kilo.ai" plus what it does and the
 * description) that the user explicitly confirms or cancels.
 *
 * Dispatch happens ONLY on an explicit Confirm click, which fires the
 * `installFromSource` POST mutation, never on GET render. A cross-site POST
 * can't carry the SameSite session cookie, so this closes the CSRF /
 * lure-a-click class that a GET-dispatch route would re-open.
 */
export function InstallClient({ source, sourceLabel, payload }: InstallClientProps) {
  const router = useRouter();
  const trpc = useTRPC();
  // `navigating` keeps the buttons disabled through the post-success redirect
  // so a double-click can't fire a second dispatch while the route changes.
  const [navigating, setNavigating] = useState(false);
  const install = useMutation(trpc.kiloclaw.installFromSource.mutationOptions());

  async function onInstall() {
    try {
      const result = await install.mutateAsync({
        source,
        slug: payload.slug,
        // Bind the dispatch to the exact payload shown here; the server rejects
        // if the byte changed since this page rendered.
        signature: payload.signature,
      });
      setNavigating(true);
      if (result.ok) {
        // Open the conversation the dispatch created, so the user lands
        // directly in the installed chat, not the blank conversation index.
        router.push(`/claw/chat/${result.conversationId}`);
        return;
      }
      if (result.code === 'no_instance') {
        // No active instance yet, so send them to set one up. We intentionally do
        // NOT persist the install intent across the (long, multi-step) onboarding
        // flow; the user finishes setup, then installs again from the byte page.
        router.push('/claw/new');
        return;
      }
      // A non-success that did not navigate: release the buttons so the user can
      // act on the message.
      setNavigating(false);
      if (result.code === 'unconfirmed') {
        // The request may have reached kilo-chat. Never invite a blind retry:
        // the message would be posted twice if the first one landed.
        toast.error(UNCONFIRMED_DELIVERY_MESSAGE);
        return;
      }
      if (result.code === 'retryable') {
        // A typed pre-send failure is the only case that invites a retry.
        toast.error('Could not start the install. Please try again.');
        return;
      }
      toast.error('This install was refused. Please reload the byte page.');
    } catch (err) {
      // A rejected mutation is not proof that nothing was sent: the response may
      // have been lost after kilo-chat accepted the prompt. Only a typed TRPC
      // refusal proves the dispatch never left, so anything else is unconfirmed.
      let message = UNCONFIRMED_DELIVERY_MESSAGE;
      if (err instanceof TRPCClientError) {
        if (err.data?.code === 'NOT_FOUND') {
          message = 'This install link is no longer available.';
        } else if (err.data?.code === 'CONFLICT') {
          message = 'This byte changed since you opened this page. Please reload and try again.';
        } else if (
          err.data?.code === 'FORBIDDEN' ||
          err.data?.code === 'UNAUTHORIZED' ||
          err.data?.code === 'PAYMENT_REQUIRED'
        ) {
          message = 'This install was refused. Please reload the byte page.';
        }
      }
      toast.error(message);
    }
  }

  const busy = install.isPending || navigating;

  return (
    <div className="mx-auto flex min-h-[60vh] w-full max-w-lg items-center px-6 py-12">
      <Card className="w-full text-left">
        <CardHeader>
          <Badge variant="secondary" className="w-fit gap-1.5">
            <KiloClawbsterIcon className="h-4 w-auto" />
            {sourceLabel}
          </Badge>
          <CardTitle className="mt-2 text-xl break-words">{payload.title}</CardTitle>
          <CardDescription className="leading-relaxed">
            You’re installing a {sourceLabel} from kilo.ai. Clicking Confirm Install starts a new
            KiloClaw conversation and runs its prompt on your behalf. If you don’t want to install
            this, then click Cancel.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-muted-foreground text-sm font-medium">
            This {sourceLabel} installs a skill to:
          </p>
          <p className="text-foreground mt-2 text-sm leading-relaxed break-words">
            {payload.description}
          </p>
        </CardContent>
        <CardFooter className="justify-end gap-3">
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => router.push('/claw/chat')}
          >
            Cancel
          </Button>
          <Button type="button" onClick={onInstall} disabled={busy}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {busy ? 'Installing…' : 'Confirm Install'}
          </Button>
        </CardFooter>
      </Card>
    </div>
  );
}
